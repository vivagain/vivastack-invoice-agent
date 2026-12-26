/**
 * @module tests/services/drive-share-library
 * 実際の `@googleapis/drive`・`google-auth-library`・`gaxios` を、このマシンの中の偽のサーバー（`127.0.0.1`）に向けて動かし、
 * `permissions.list`・`create`・`delete` のすべてで自動の再試行が働かないこと（`retry: false`）、時間切れが効くこと、
 * 403 の理由コード（`cannotDeletePermission` と `sharingRateLimitExceeded`）の分類を確かめる。
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { auth, drive } from '@googleapis/drive';
import { afterEach, describe, expect, test } from 'vitest';
import { createDriveShareClient, wrapDrivePermissionsApi } from '../../src/services/drive-share.ts';

type Seen = { method: string; url: string };
type Responder = (request: Seen) => { status: number; body?: unknown } | 'hang';

let server: Server | undefined;
const sockets = new Set<import('node:net').Socket>();

async function stopServer(): Promise<void> {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
}

async function start(responder: Responder, timeoutMs = 2_000) {
  const seen: Seen[] = [];
  server = createServer((request: IncomingMessage, response) => {
    const entry = { method: request.method ?? '', url: request.url ?? '' };
    seen.push(entry);
    request.resume();
    request.on('end', () => {
      const reply = responder(entry);
      if (reply === 'hang') return;
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.body ?? {}));
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const oauth = new auth.OAuth2({ clientId: 'client-id', clientSecret: 'client-secret' });
  oauth.setCredentials({ access_token: 'access-token', expiry_date: Date.now() + 3_600_000 });
  const driveClient = wrapDrivePermissionsApi(drive({ version: 'v3', auth: oauth, rootUrl: origin }));
  const share = createDriveShareClient({ driveClient, timeoutMs });
  return { seen, share };
}

afterEach(stopServer);

describe('the real Drive library, against a server on this machine', () => {
  test.each([500, 503, 429])(
    'calls permissions.list, create, and delete only once on %s (retry: false)',
    async status => {
      const s = await start(() => ({ status, body: { error: { code: status } } }));

      await expect(s.share.listAnyone('file-1')).rejects.toMatchObject({ kind: 'failed', status });
      expect(s.seen.filter(r => r.method === 'GET')).toHaveLength(1);

      await expect(s.share.publish('file-1')).rejects.toMatchObject({ kind: 'failed', status });
      expect(s.seen.filter(r => r.method === 'POST')).toHaveLength(1);
    }
  );

  test.each([500, 503, 429])(
    'calls permissions.delete only once even on %s (DELETE does not auto-retry)',
    async status => {
      const s = await start(request =>
        request.method === 'GET'
          ? { status: 200, body: { permissions: [{ id: 'anyoneWithLink', type: 'anyone' }] } }
          : { status, body: { error: { code: status } } }
      );

      await expect(s.share.unpublish('file-1')).rejects.toMatchObject({ kind: 'failed', status });
      expect(s.seen.filter(r => r.method === 'DELETE')).toHaveLength(1);
    }
  );

  test('classifies 403 cannotDeletePermission as forbidden and 403 sharingRateLimitExceeded as failed', async () => {
    const forbidden = await start(request =>
      request.method === 'GET'
        ? { status: 200, body: { permissions: [{ id: 'anyoneWithLink', type: 'anyone' }] } }
        : { status: 403, body: { error: { code: 403, errors: [{ reason: 'cannotDeletePermission' }] } } }
    );
    await expect(forbidden.share.unpublish('file-1')).rejects.toMatchObject({ kind: 'forbidden', status: 403 });

    await stopServer();

    const limited = await start(request =>
      request.method === 'GET'
        ? { status: 200, body: { permissions: [{ id: 'anyoneWithLink', type: 'anyone' }] } }
        : { status: 403, body: { error: { code: 403, errors: [{ reason: 'sharingRateLimitExceeded' }] } } }
    );
    await expect(limited.share.unpublish('file-1')).rejects.toMatchObject({ kind: 'failed', status: 403 });
  });

  test('aborts a hanging request with only one HTTP call', async () => {
    const s = await start(() => 'hang', 300);

    await expect(s.share.publish('file-1')).rejects.toMatchObject({ kind: 'failed' });
    expect(s.seen).toHaveLength(1);
  });
});

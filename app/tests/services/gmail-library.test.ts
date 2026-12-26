/**
 * @module tests/services/gmail-library
 * 実際の `@googleapis/gmail`・`google-auth-library`・`gaxios` を、このマシンの中の偽のサーバー（`127.0.0.1`。外には接続しない）に向けて動かし、
 * 部品の前提を確かめる。(1) `drafts.create` と `drafts.delete` が、サーバーが 5xx を返しても 1 回しか呼ばれない（ライブラリの自動の再試行が働かない。
 * 働くと、消えた下書きの 2 回目の削除が 404 になり、「自分で消した」と「人が送った」を見分けられない）。(2) 時間切れが効く。
 * (3) トークンの更新の `invalid_grant` と Gmail の 401 が認証切れになり、エラーにリクエストの中身が残らない。
 */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { auth, gmail } from '@googleapis/gmail';
import { afterEach, describe, expect, test } from 'vitest';
import { classifyGmailSendFailure, createGmailClient, wrapGmailApi } from '../../src/services/gmail.ts';

type Seen = { method: string; url: string };
type Responder = (request: Seen) => { status: number; body?: unknown } | 'hang';

let server: Server | undefined;
const sockets = new Set<import('node:net').Socket>();

/** 偽のサーバーを起動し、本物のライブラリのクライアント（API の向き先とトークンの向き先を、このサーバーにしたもの）を作る。 */
async function start(responder: Responder, token: { fresh: boolean } = { fresh: true }) {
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
  const oauth = new auth.OAuth2({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    endpoints: { oauth2TokenUrl: `${origin}/token` }
  });
  oauth.setCredentials(
    token.fresh
      ? { access_token: 'access-token', refresh_token: 'refresh-token', expiry_date: Date.now() + 3_600_000 }
      : { refresh_token: 'refresh-token' }
  );
  const apiClient = wrapGmailApi(gmail({ version: 'v1', auth: oauth, rootUrl: origin }));
  const client = createGmailClient({
    credentials: { clientId: 'client-id', clientSecret: 'client-secret', refreshToken: 'refresh-token' },
    apiClient,
    timeoutMs: 300
  });
  return { seen, client };
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe('the real library, against a server on this machine', () => {
  test('creates a draft with one POST and reads the ID', async () => {
    const s = await start(() => ({ status: 200, body: { id: 'r-created' } }));

    expect(await s.client.createDraft('RAW')).toBe('r-created');
    expect(s.seen).toEqual([{ method: 'POST', url: '/gmail/v1/users/me/drafts' }]);
  });

  test('reads the address of the own mailbox with one GET of the profile', async () => {
    const s = await start(() => ({ status: 200, body: { emailAddress: 'sender@example.com' } }));

    expect(await s.client.getSenderAddress()).toBe('sender@example.com');
    expect(s.seen).toEqual([{ method: 'GET', url: '/gmail/v1/users/me/profile' }]);
  });

  test.each([500, 503, 429, 408])('sends drafts.create once even when the server answers %s', async status => {
    const s = await start(() => ({ status, body: { error: { code: status } } }));

    await expect(s.client.createDraft('RAW')).rejects.toMatchObject({ kind: 'failed', status });
    expect(s.seen.filter(request => request.method === 'POST')).toHaveLength(1);
  });

  test.each([500, 503, 429])('sends drafts.delete once even when the server answers %s', async status => {
    const s = await start(() => ({ status, body: { error: { code: status } } }));

    await expect(s.client.deleteDraft('r-1')).rejects.toMatchObject({ kind: 'failed', status });
    expect(s.seen).toEqual([{ method: 'DELETE', url: '/gmail/v1/users/me/drafts/r-1' }]);
  });

  test.each([500, 503, 429, 408])(
    'sends drafts.get once even when the server answers %s (no GET retry)',
    async status => {
      const s = await start(() => ({ status, body: { error: { code: status } } }));

      await expect(s.client.getDraft('r-1')).rejects.toMatchObject({ kind: 'failed', status });
      expect(s.seen).toEqual([{ method: 'GET', url: '/gmail/v1/users/me/drafts/r-1?format=minimal' }]);
    }
  );

  test('gets an existing draft and detects 404 / 401 / timeout', async () => {
    const ok = await start(() => ({ status: 200, body: { id: 'r-1' } }));
    expect(await ok.client.getDraft('r-1')).toBe('r-1');
    expect(ok.seen).toEqual([{ method: 'GET', url: '/gmail/v1/users/me/drafts/r-1?format=minimal' }]);
    await afterEach_();

    const missing = await start(() => ({ status: 404, body: { error: { code: 404 } } }));
    await expect(missing.client.getDraft('r-1')).rejects.toMatchObject({ kind: 'not_found', status: 404 });
    await afterEach_();

    const unauth = await start(() => ({ status: 401, body: { error: { code: 401 } } }));
    await expect(unauth.client.getDraft('r-1')).rejects.toMatchObject({ kind: 'auth_expired', status: 401 });
    await afterEach_();

    const hang = await start(() => 'hang');
    await expect(hang.client.getDraft('r-1')).rejects.toMatchObject({ kind: 'failed' });
    expect(hang.seen).toHaveLength(1);
  });

  test('sends a draft with one POST and reads gmailMessageId', async () => {
    const s = await start(() => ({ status: 200, body: { id: 'msg-123' } }));

    expect(await s.client.sendDraft('r-1')).toBe('msg-123');
    expect(s.seen).toEqual([{ method: 'POST', url: '/gmail/v1/users/me/drafts/send' }]);
  });

  test.each([
    [400, 'definitive_rejection', 'failed'],
    [401, 'auth_expired', 'auth_expired'],
    [403, 'definitive_rejection', 'failed'],
    [404, 'not_found', 'not_found'],
    [429, 'rate_limited', 'failed'],
    [408, 'unclear_failure', 'failed'],
    [500, 'unclear_failure', 'failed'],
    [503, 'unclear_failure', 'failed']
  ] as const)(
    'sends drafts.send once on %s without retry and classifies it as %s',
    async (status, failureClass, kind) => {
      const s = await start(() => ({ status, body: { error: { code: status } } }));

      const error = await s.client.sendDraft('r-1').catch((e: unknown) => e);

      expect(error).toMatchObject({ name: 'GmailError', kind, status });
      expect(classifyGmailSendFailure(error as never)).toBe(failureClass);
      expect(s.seen).toEqual([{ method: 'POST', url: '/gmail/v1/users/me/drafts/send' }]);
    }
  );

  test('gives up on drafts.send that never answers, after the time limit, with one request', async () => {
    const s = await start(() => 'hang');
    const started = Date.now();

    const error = await s.client.sendDraft('r-1').catch((e: unknown) => e);

    expect(error).toMatchObject({ name: 'GmailError', kind: 'failed' });
    expect(classifyGmailSendFailure(error as never)).toBe('unclear_failure');
    expect(Date.now() - started).toBeLessThan(3000);
    expect(s.seen).toHaveLength(1);
  });

  test('tells a missing draft (404) from the other failures, and an expired access (401) from both', async () => {
    const notFound = await start(() => ({ status: 404, body: { error: { code: 404 } } }));
    await expect(notFound.client.deleteDraft('r-1')).rejects.toMatchObject({ kind: 'not_found', status: 404 });
    await afterEach_();

    const unauthorized = await start(() => ({ status: 401, body: { error: { code: 401 } } }));
    await expect(unauthorized.client.deleteDraft('r-1')).rejects.toMatchObject({ kind: 'auth_expired', status: 401 });
    expect(unauthorized.seen.filter(request => request.method === 'DELETE')).toHaveLength(1);
  });

  test('gives up on a server that never answers, after the time limit, with one request', async () => {
    const s = await start(() => 'hang');
    const started = Date.now();

    await expect(s.client.createDraft('RAW')).rejects.toMatchObject({ kind: 'failed' });

    expect(Date.now() - started).toBeLessThan(3000);
    expect(s.seen).toHaveLength(1);
  });

  test('treats invalid_grant at the refresh of the token as an expired authorization, and does not call Gmail', async () => {
    const s = await start(
      request =>
        request.url === '/token'
          ? { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }
          : { status: 200, body: { id: 'r-created' } },
      { fresh: false }
    );

    const error = await s.client.createDraft('RAW').catch((e: unknown) => e);

    expect(error).toMatchObject({ name: 'GmailError', kind: 'auth_expired' });
    expect(s.seen.every(request => request.url === '/token')).toBe(true);
    expect(JSON.stringify([(error as Error).message, Object.entries(error as object)])).not.toMatch(
      /refresh-token|client-secret/
    );
  });

  test('does not treat a failure of the token server (500) as an expired authorization', async () => {
    const s = await start(request => (request.url === '/token' ? { status: 500, body: {} } : { status: 200 }), {
      fresh: false
    });

    await expect(s.client.createDraft('RAW')).rejects.toMatchObject({ kind: 'failed' });
  });
});

/** 2 つ目のサーバーを立てる前に、1 つ目を閉じる（1 つのテストの中で 2 回 `start` するため）。 */
async function afterEach_(): Promise<void> {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
}

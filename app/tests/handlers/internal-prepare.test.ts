import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { afterEach, describe, expect, test } from 'vitest';
import { createInternalPrepareHandler } from '../../src/handlers/internal-prepare.ts';
import { createCapturingLogger } from '../helpers.ts';

const ALLOWED_CHANNEL = 'C0000001';
const servers: ReturnType<Express['listen']>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        })
    )
  );
});

async function servePrepare() {
  const { logger, lines } = createCapturingLogger();
  const app = express();
  app.use('/internal', express.json({ limit: '64kb' }));
  app.post('/internal/tasks/prepare', createInternalPrepareHandler({ allowedChannelId: ALLOWED_CHANNEL, logger }));

  const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/internal/tasks/prepare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(body)
    });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return { post, lines, logged };
}

const VALID_PAYLOAD = {
  eventId: 'Ev12345_abc-1',
  channelId: ALLOWED_CHANNEL,
  threadTs: '1700000000.000100',
  messageTs: '1700000000.000200',
  requestedBy: 'U0000001',
  text: '10月の請求書をCLSに送ってください taro@example.com'
};

describe('createInternalPrepareHandler', () => {
  test('returns 200 and logs prepare.received without leaking text on valid payload', async () => {
    const { post, lines, logged } = await servePrepare();

    const response = await post(VALID_PAYLOAD);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ status: 'accepted' });
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'INFO',
        message: 'prepare.received',
        request_id: 'Ev12345_abc-1',
        outcome: 'stub'
      })
    ]);
    expect(lines.join('')).not.toContain('taro@example.com');
    expect(lines.join('')).not.toContain('請求書');
    expect(lines.join('')).not.toContain('U0000001');
  });

  test.each([
    ['missing payload fields', {}],
    ['unknown extra field', { ...VALID_PAYLOAD, extra: 'unexpected' }],
    ['wrong channelId', { ...VALID_PAYLOAD, channelId: 'C9999999' }],
    ['Firestore reserved eventId __foo__', { ...VALID_PAYLOAD, eventId: '__reserved__' }],
    ['Firestore reserved eventId ____', { ...VALID_PAYLOAD, eventId: '____' }],
    ['too long eventId', { ...VALID_PAYLOAD, eventId: 'a'.repeat(129) }],
    ['invalid eventId chars', { ...VALID_PAYLOAD, eventId: 'ev/1' }],
    ['invalid threadTs', { ...VALID_PAYLOAD, threadTs: 'not-a-ts' }],
    ['too long threadTs integer part', { ...VALID_PAYLOAD, threadTs: `${'1'.repeat(17)}.000100` }],
    ['too long threadTs fractional part', { ...VALID_PAYLOAD, threadTs: `1700000000.${'1'.repeat(11)}` }],
    ['invalid messageTs', { ...VALID_PAYLOAD, messageTs: '1700000000' }],
    ['too long messageTs integer part', { ...VALID_PAYLOAD, messageTs: `${'1'.repeat(17)}.000200` }],
    ['too long messageTs fractional part', { ...VALID_PAYLOAD, messageTs: `1700000000.${'1'.repeat(11)}` }],
    ['invalid requestedBy', { ...VALID_PAYLOAD, requestedBy: 'A0000001' }],
    ['too short requestedBy', { ...VALID_PAYLOAD, requestedBy: 'U' }],
    ['too long requestedBy', { ...VALID_PAYLOAD, requestedBy: `U${'0'.repeat(33)}` }],
    ['empty text', { ...VALID_PAYLOAD, text: '' }],
    ['whitespace-only text', { ...VALID_PAYLOAD, text: '   \n\t ' }],
    ['text exceeding 4000 chars', { ...VALID_PAYLOAD, text: 'あ'.repeat(4001) }]
  ])('returns 200 fixed JSON and logs ERROR on invalid payload (%s)', async (_label, payload) => {
    const { post, lines, logged } = await servePrepare();

    const response = await post(payload);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(body)).toEqual({ status: 'invalid_payload' });
    expect(body).not.toContain('taro');
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'ERROR',
        message: 'prepare.invalid_payload',
        component: 'prepare'
      })
    ]);
    expect(lines.join('')).not.toContain('taro');
  });
});

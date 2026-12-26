import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createInternalSendHandler } from '../../src/handlers/internal-send.ts';
import type { SendOutcome, SendService } from '../../src/services/send-service.ts';
import { createCapturingLogger } from '../helpers.ts';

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

async function serveSend(handleImpl: SendService['handleSend'] = async () => 'failed') {
  const { logger, lines } = createCapturingLogger();
  const handleSend = vi.fn(handleImpl);
  const app = express();
  app.use('/internal', express.json({ limit: '1kb' }));
  app.post('/internal/tasks/send', createInternalSendHandler({ sendService: { handleSend }, logger }));
  const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown) =>
    fetch(`${base}/internal/tasks/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify(body)
    });
  return { post, handleSend, lines };
}

describe('createInternalSendHandler', () => {
  test('hands the request id to the service and answers with the outcome', async () => {
    const { post, handleSend } = await serveSend();

    const response = await post({ requestId: 'Ev12345_abc-1' });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'failed' });
    expect(handleSend).toHaveBeenCalledExactlyOnceWith('Ev12345_abc-1');
  });

  test.each([
    ['busy', 503],
    ['retryable_error', 503],
    ['failed', 200],
    ['abandoned', 200],
    ['ignored', 200]
  ] as const satisfies readonly (readonly [SendOutcome, number])[])(
    'answers %s with %s, so that only the ones with something left are retried',
    async (outcome, status) => {
      const { post } = await serveSend(async () => outcome);

      const response = await post({ requestId: 'Ev0001' });

      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ status: outcome });
    }
  );

  test.each([
    ['an extra key', { requestId: 'Ev0001', files: [] }],
    ['no request id', {}],
    ['a request id that cannot be a document id', { requestId: '../x' }],
    ['a request id that is not a string', { requestId: 5 }],
    ['a reserved id', { requestId: '__x__' }],
    ['an array', []]
  ])('ends with 200 and an ERROR, without calling the service, for %s', async (_name, body) => {
    const { post, handleSend, lines } = await serveSend();

    const response = await post(body);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'invalid_payload' });
    expect(handleSend).not.toHaveBeenCalled();
    expect(lines.map(line => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ message: 'send.invalid_payload', severity: 'ERROR' })
    );
  });

  test('answers 500 when the service throws, so that Cloud Tasks retries', async () => {
    const { post } = await serveSend(async () => Promise.reject(new Error('Firestore operation timeout')));

    expect((await post({ requestId: 'Ev0001' })).status).toBe(500);
  });
});

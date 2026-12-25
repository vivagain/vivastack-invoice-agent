import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { DecisionTaskPayload } from '../../src/domain/slack-interaction.ts';
import { createReceiverServer } from '../../src/receiver/server.ts';
import type { EnqueueResult } from '../../src/services/tasks-rest.ts';
import { createCapturingLogger } from '../helpers.ts';

const SIGNING_SECRET = 'test-secret-0000';
const ALLOWED_CHANNEL = 'C0000001';
const VERSION = '0123456789abcdef0123456789abcdef01234567';

const servers: Server[] = [];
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

const nowSec = () => Math.floor(Date.now() / 1000);
const sign = (body: string | Buffer, timestamp: number | string, secret = SIGNING_SECRET) =>
  `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(body).digest('hex')}`;

async function serve(
  enqueue = vi.fn(async (): Promise<EnqueueResult> => 'created'),
  enqueueDecision = vi.fn(async (_payload: DecisionTaskPayload) => {})
) {
  const { logger, lines } = createCapturingLogger();
  const server = createReceiverServer({
    signingSecret: SIGNING_SECRET,
    allowedChannelId: ALLOWED_CHANNEL,
    version: VERSION,
    enqueuePrepareTask: enqueue,
    enqueueDecisionTask: enqueueDecision,
    logger
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  /** サーバーが、相手の切断を処理し終えるまで待つ */
  const allClosed = () =>
    vi.waitFor(async () => {
      const count = await new Promise<number>((resolve, reject) =>
        server.getConnections((error, value) => (error ? reject(error) : resolve(value)))
      );
      expect(count).toBe(0);
    });
  const base = `http://127.0.0.1:${port}`;
  const post = (body: string | Buffer, headers: Record<string, string> = {}) =>
    fetch(`${base}/slack/events`, { method: 'POST', headers: { connection: 'close', ...headers }, body });
  const postSigned = (payload: unknown, timestamp = nowSec()) => {
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return post(body, { 'x-slack-request-timestamp': String(timestamp), 'x-slack-signature': sign(body, timestamp) });
  };
  /** `payload` を form で包んで署名した、`/slack/interactions` への POST。 */
  const postForm = (text: string, timestamp = nowSec(), headers: Record<string, string> = {}) =>
    fetch(`${base}/slack/interactions`, {
      method: 'POST',
      headers: {
        connection: 'close',
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': String(timestamp),
        'x-slack-signature': sign(text, timestamp),
        ...headers
      },
      body: text
    });
  const postInteraction = (payload: unknown, timestamp = nowSec(), headers: Record<string, string> = {}) =>
    postForm(
      new URLSearchParams({ payload: typeof payload === 'string' ? payload : JSON.stringify(payload) }).toString(),
      timestamp,
      headers
    );
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return {
    base,
    port,
    post,
    postSigned,
    postForm,
    postInteraction,
    enqueue,
    enqueueDecision,
    lines,
    logged,
    allClosed
  };
}

const mention = (event: Record<string, unknown> = {}, eventId: unknown = 'Ev0001') => ({
  type: 'event_callback',
  event_id: eventId,
  event: {
    type: 'app_mention',
    user: 'U0000001',
    text: '<@U9999999> send invoice to taro@example.com',
    ts: '1700000000.000100',
    channel: ALLOWED_CHANNEL,
    ...event
  }
});

describe('GET /health and unknown routes', () => {
  test('answers the health check with the version', async () => {
    const { base } = await serve();
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ status: 'ok', version: VERSION });
  });

  test.each([
    ['GET', '/slack/events'],
    ['GET', '/slack/interactions'],
    ['POST', '/health'],
    ['GET', '/'],
    ['POST', '/internal/tasks/prepare']
  ])('returns 404 for %s %s without echoing the path', async (method, path) => {
    const { base, enqueue } = await serve();
    const response = await fetch(`${base}${path}`, { method });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('POST /slack/events: signature (TC-NFR-01-01)', () => {
  const body = JSON.stringify(mention());

  test.each<[string, () => Record<string, string>]>([
    ['no signature headers', () => ({})],
    [
      'a signature of another secret',
      () => ({
        'x-slack-request-timestamp': String(nowSec()),
        'x-slack-signature': sign(body, nowSec(), 'wrong-secret-0000')
      })
    ],
    [
      'a timestamp older than 5 minutes',
      () => {
        const old = nowSec() - 301;
        return { 'x-slack-request-timestamp': String(old), 'x-slack-signature': sign(body, old) };
      }
    ],
    [
      'a timestamp more than 5 minutes ahead',
      () => {
        const ahead = nowSec() + 305;
        return { 'x-slack-request-timestamp': String(ahead), 'x-slack-signature': sign(body, ahead) };
      }
    ],
    [
      'a timestamp that is not an integer',
      () => ({
        'x-slack-request-timestamp': `${nowSec()}.5`,
        'x-slack-signature': sign(body, `${nowSec()}.5`)
      })
    ],
    ['a malformed signature', () => ({ 'x-slack-request-timestamp': String(nowSec()), 'x-slack-signature': 'v0=XYZ' })]
  ])('rejects %s with 401', async (_name, headers) => {
    const { post, enqueue, lines } = await serve();
    const response = await post(body, headers());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expect(enqueue).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ severity: 'WARNING', message: 'slack.signature_rejected' });
    expect(lines.join('')).not.toMatch(/taro@example\.com|v0=|test-secret/);
  });

  test('rejects a body that was changed after signing', async () => {
    const { post } = await serve();
    const timestamp = nowSec();
    const response = await post(body.replace('Ev0001', 'Ev0002'), {
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': sign(body, timestamp)
    });
    expect(response.status).toBe(401);
  });

  test('rejects an unsigned url_verification, and answers a signed one with the challenge', async () => {
    const { post, postSigned } = await serve();
    const payload = { type: 'url_verification', challenge: 'abc-challenge' };
    expect((await post(JSON.stringify(payload))).status).toBe(401);

    const response = await postSigned(payload);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ challenge: 'abc-challenge' });
  });

  test('verifies the raw bytes, so multi-byte text is accepted', async () => {
    const { postSigned, enqueue } = await serve();
    const response = await postSigned(mention({ text: '12月の請求書を送ってください 🧾' }));
    expect(response.status).toBe(200);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ text: '12月の請求書を送ってください 🧾' }));
  });
});

describe('POST /slack/events: body', () => {
  test.each([['{broken'], ['null'], ['[]'], ['"text"']])('answers 400 to a signed body %s', async body => {
    const { postSigned, enqueue } = await serve();
    const response = await postSigned(body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'bad_request' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('answers 400 to a url_verification without a usable challenge', async () => {
    const { postSigned } = await serve();
    expect((await postSigned({ type: 'url_verification' })).status).toBe(400);
    expect((await postSigned({ type: 'url_verification', challenge: 'x'.repeat(2000) })).status).toBe(400);
  });

  test('answers 413 to a body over the limit, with or without a declared length', async () => {
    const { post, port, enqueue } = await serve();
    const headers = { 'x-slack-request-timestamp': String(nowSec()), 'x-slack-signature': `v0=${'0'.repeat(64)}` };
    const declared = await post('x'.repeat(64 * 1024 + 1), headers);
    expect(declared.status).toBe(413);
    expect(await declared.json()).toEqual({ error: 'payload_too_large' });

    const chunked = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        const lines = Object.entries(headers).map(([key, value]) => `${key}: ${value}\r\n`);
        socket.write(`POST /slack/events HTTP/1.1\r\nhost: x\r\n${lines.join('')}transfer-encoding: chunked\r\n\r\n`);
        socket.write(`10001\r\n${'x'.repeat(0x10001)}\r\n`);
      });
      let output = '';
      socket.on('data', chunk => {
        output += chunk;
      });
      socket.on('close', () => resolve(output));
      socket.on('error', error => (output === '' ? reject(error) : resolve(output)));
    });
    expect(chunked).toContain('413');
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('POST /slack/events: broken connections', () => {
  const validHeaders = () => `x-slack-request-timestamp: ${nowSec()}\r\nx-slack-signature: v0=${'0'.repeat(64)}\r\n`;

  test('writes no error log when the sender disconnects in the middle of the body', async () => {
    const { port, base, lines, logged, allClosed } = await serve();
    for (let i = 0; i < 3; i++) {
      await new Promise<void>(resolve => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(`POST /slack/events HTTP/1.1\r\nhost: x\r\n${validHeaders()}content-length: 100\r\n\r\nabc`);
          setTimeout(() => socket.destroy(), 20);
        });
        socket.on('close', () => resolve());
      });
    }
    await allClosed();
    // 切断の後も応答できる
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(logged().filter(entry => entry.severity === 'ERROR')).toEqual([]);
    expect(lines).toEqual([]);
  });

  test('survives a sender that disconnects while the task is being created', async () => {
    let finish = (_result: EnqueueResult) => {};
    const started = Promise.withResolvers<void>();
    const { port, base, logged, allClosed } = await serve(
      vi.fn(() => {
        started.resolve();
        return new Promise<EnqueueResult>(resolve => {
          finish = resolve;
        });
      })
    );
    const body = JSON.stringify(mention());
    const timestamp = nowSec();
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `POST /slack/events HTTP/1.1\r\nhost: x\r\nx-slack-request-timestamp: ${timestamp}\r\n` +
          `x-slack-signature: ${sign(body, timestamp)}\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
      );
    });
    await started.promise;
    const closed = new Promise<void>(resolve => socket.on('close', () => resolve()));
    socket.destroy();
    await closed;
    await allClosed();
    finish('created');
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect(logged().filter(entry => entry.severity === 'ERROR')).toEqual([]);
  });
});

describe('POST /slack/events: app_mention', () => {
  test('enqueues a mention in the allowed channel and logs no request text', async () => {
    const { postSigned, enqueue, lines, logged } = await serve();
    const response = await postSigned(mention({ thread_ts: '1690000000.000001' }));
    expect(response.status).toBe(200);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith({
      eventId: 'Ev0001',
      channelId: ALLOWED_CHANNEL,
      threadTs: '1690000000.000001',
      messageTs: '1700000000.000100',
      requestedBy: 'U0000001',
      text: '<@U9999999> send invoice to taro@example.com'
    });
    expect(logged()).toContainEqual(
      expect.objectContaining({
        message: 'slack.enqueued',
        event_id: 'Ev0001',
        outcome: 'enqueued',
        duration_ms: expect.any(Number)
      })
    );
    expect(lines.join('')).not.toMatch(/taro@example\.com|send invoice|test-secret/);
  });

  test('TC-FR-01-02: answers 200 to a repeated event that Cloud Tasks already has', async () => {
    const { postSigned, logged } = await serve(vi.fn(async (): Promise<EnqueueResult> => 'duplicate'));
    expect((await postSigned(mention())).status).toBe(200);
    expect(logged()).toContainEqual(expect.objectContaining({ message: 'slack.event_duplicate', event_id: 'Ev0001' }));
  });

  test('TC-FR-01-01: ignores a channel that is not allowed', async () => {
    const { postSigned, enqueue, logged } = await serve();
    expect((await postSigned(mention({ channel: 'C9999999' }))).status).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
    expect(logged()).toContainEqual(
      expect.objectContaining({ message: 'slack.event_ignored', outcome: 'disallowed_channel' })
    );
  });

  test.each<[string, unknown]>([
    ['a bot message', mention({ bot_id: 'B0000001' })],
    ['a message with a subtype', mention({ subtype: 'message_changed' })],
    ['a blank text', mention({ text: '  ' })],
    ['a text over 4000 characters', mention({ text: 'x'.repeat(4001) })],
    ['an invalid user', mention({ user: 'someone' })],
    ['an invalid ts', mention({ ts: '1' })],
    ['an invalid thread_ts', mention({ thread_ts: 5 })],
    ['a reserved event id', mention({}, '__Ev__')],
    ['a missing event id', mention({}, null)],
    ['another event type', mention({ type: 'message' })],
    ['a missing event', { type: 'event_callback', event_id: 'Ev0001' }],
    ['another payload type', { type: 'app_rate_limited' }]
  ])('answers 200 to %s without enqueueing', async (_name, payload) => {
    const { postSigned, enqueue } = await serve();
    expect((await postSigned(payload)).status).toBe(200);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('answers 500 when enqueueing fails, so that Slack sends the event again', async () => {
    const failure = Object.assign(new Error('secret detail taro@example.com'), { status: 503 });
    const { postSigned, logged, lines } = await serve(vi.fn(async () => Promise.reject(failure)));
    const response = await postSigned(mention());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal_error' });
    expect(logged()).toContainEqual(
      expect.objectContaining({ message: 'slack.enqueue_failed', severity: 'ERROR', event_id: 'Ev0001' })
    );
    expect(lines.join('')).not.toMatch(/taro@example\.com|test-secret/);
  });
});

describe('POST /slack/interactions', () => {
  const CODE = 'k'.repeat(43);
  const press = (patch: Record<string, unknown> = {}, value: unknown = `Ev0001.${CODE}`) => ({
    type: 'block_actions',
    user: { id: 'U0000001' },
    channel: { id: ALLOWED_CHANNEL },
    container: { message_ts: '1700000001.000100' },
    message: { ts: '1700000001.000100', blocks: [] },
    response_url: 'https://hooks.slack.com/actions/T0/B0/secret-url',
    trigger_id: 'trigger-secret',
    actions: [{ type: 'button', action_id: 'approve_invoice', value }],
    ...patch
  });

  test('TC-FR-07-01: enqueues the decision of an approve press with only the fields it needs, and answers 200 without a body', async () => {
    const { postInteraction, enqueueDecision, enqueue } = await serve();

    const response = await postInteraction(press());

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(enqueueDecision).toHaveBeenCalledExactlyOnceWith({
      requestId: 'Ev0001',
      code: CODE,
      action: 'approve',
      userId: 'U0000001',
      channelId: ALLOWED_CHANNEL,
      messageTs: '1700000001.000100'
    });
    expect(JSON.stringify(enqueueDecision.mock.calls)).not.toMatch(/response_url|secret-url|trigger-secret|blocks/);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('TC-FR-07-02: enqueues a reject press', async () => {
    const { postInteraction, enqueueDecision } = await serve();

    await postInteraction(
      press({ actions: [{ type: 'button', action_id: 'reject_invoice', value: `Ev0001.${CODE}` }] })
    );

    expect(enqueueDecision).toHaveBeenCalledWith(expect.objectContaining({ action: 'reject' }));
  });

  test('keeps the code out of the logs, in both the success and the failure', async () => {
    const failure = vi.fn(async (_payload: DecisionTaskPayload) => Promise.reject(new Error(`boom ${CODE}`)));
    const ok = await serve();
    const ng = await serve(undefined, failure);

    await ok.postInteraction(press());
    await ng.postInteraction(press());

    expect(ok.logged()).toContainEqual(
      expect.objectContaining({ message: 'slack.decision_enqueued', request_id: 'Ev0001', outcome: 'enqueued' })
    );
    expect([...ok.lines, ...ng.lines].join('')).not.toContain(CODE);
    expect([...ok.lines, ...ng.lines].join('')).not.toMatch(/secret-url|trigger-secret|test-secret/);
  });

  test.each<[string, () => Record<string, string>]>([
    ['no signature headers', () => ({ 'x-slack-request-timestamp': '', 'x-slack-signature': '' })],
    [
      'a signature of another secret',
      () => ({ 'x-slack-signature': sign('payload=%7B%7D', nowSec(), 'wrong-secret-0000') })
    ],
    [
      'a timestamp older than 5 minutes',
      () => ({ 'x-slack-request-timestamp': String(nowSec() - 301), 'x-slack-signature': `v0=${'0'.repeat(64)}` })
    ]
  ])('TC-NFR-01-01: rejects %s with 401, without enqueueing', async (_name, headers) => {
    const { postInteraction, enqueueDecision, lines } = await serve();

    const response = await postInteraction(press(), nowSec(), headers());

    expect(response.status).toBe(401);
    expect(enqueueDecision).not.toHaveBeenCalled();
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ severity: 'WARNING', message: 'slack.signature_rejected' });
    expect(lines.join('')).not.toContain(CODE);
  });

  test('rejects a form body that was changed after signing', async () => {
    const { base, enqueueDecision } = await serve();
    const timestamp = nowSec();
    const signed = new URLSearchParams({ payload: JSON.stringify(press()) }).toString();

    const response = await fetch(`${base}/slack/interactions`, {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': String(timestamp), 'x-slack-signature': sign(signed, timestamp) },
      body: signed.replace('Ev0001', 'Ev0002')
    });

    expect(response.status).toBe(401);
    expect(enqueueDecision).not.toHaveBeenCalled();
  });

  test('accepts the payload of a preview with 100 files, which is far over the 64 KB of the events', async () => {
    const { postInteraction, enqueueDecision } = await serve();
    const blocks = Array.from({ length: 50 }, (_, i) => ({
      type: 'section',
      text: { type: 'mrkdwn', text: `${i}${'x'.repeat(2900)}` }
    }));
    const raw = press({ message: { ts: '1700000001.000100', blocks } });
    expect(new URLSearchParams({ payload: JSON.stringify(raw) }).toString().length).toBeGreaterThan(64 * 1024);

    const response = await postInteraction(raw);

    expect(response.status).toBe(200);
    expect(enqueueDecision).toHaveBeenCalledTimes(1);
  });

  test('answers 413 to a body over 256 KB, without reading the rest', async () => {
    const { base, enqueueDecision } = await serve();
    const body = 'x'.repeat(256 * 1024 + 1);

    const response = await fetch(`${base}/slack/interactions`, {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': String(nowSec()), 'x-slack-signature': `v0=${'0'.repeat(64)}` },
      body
    });

    expect(response.status).toBe(413);
    expect(enqueueDecision).not.toHaveBeenCalled();
  });

  test('keeps the limit of /slack/events at 64 KB', async () => {
    const { post } = await serve();
    const headers = { 'x-slack-request-timestamp': String(nowSec()), 'x-slack-signature': `v0=${'0'.repeat(64)}` };

    expect((await post('x'.repeat(64 * 1024 + 1), headers)).status).toBe(413);
  });

  test.each([['payload=%7Bbroken'], ['payload=null'], ['payload=%5B%5D'], ['other=1'], ['']])(
    'answers 400 to a signed body %j that has no usable payload',
    async body => {
      const { postForm, enqueueDecision } = await serve();

      const response = await postForm(body);

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'bad_request' });
      expect(enqueueDecision).not.toHaveBeenCalled();
    }
  );

  test.each<[string, unknown, string]>([
    ['another channel', press({ channel: { id: 'C9999999' } }), 'disallowed_channel'],
    [
      'an unknown action_id',
      press({ actions: [{ type: 'button', action_id: 'other', value: `Ev0001.${CODE}` }] }),
      'ignored_event'
    ],
    ['another payload type', press({ type: 'view_submission' }), 'ignored_event']
  ])('answers 200 to %s without enqueueing', async (_name, payload, outcome) => {
    const { postInteraction, enqueueDecision, logged, lines } = await serve();

    const response = await postInteraction(payload);

    expect(response.status).toBe(200);
    expect(enqueueDecision).not.toHaveBeenCalled();
    expect(logged()).toContainEqual(expect.objectContaining({ message: 'slack.interaction_ignored', outcome }));
    expect(lines.join('')).not.toContain(CODE);
  });

  test.each<[string, unknown, string[]]>([
    ['a value that is not usable', press({}, 'x/y.z'), ['button_value']],
    ['a bad user id', press({ user: { id: 'taro' } }), ['user_id']],
    ['a bad message ts', press({ container: { message_ts: 'x' }, message: { ts: 'x' } }), ['message_ts']],
    ['no actions', press({ actions: [] }), ['action_id']],
    ['no channel id', press({ channel: {} }), ['channel_id']]
  ])(
    'logs an ERROR with the field names and answers 200 without enqueueing, for %s',
    async (_name, payload, problems) => {
      const { postInteraction, enqueueDecision, logged, lines } = await serve();

      const response = await postInteraction(payload);

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('');
      expect(enqueueDecision).not.toHaveBeenCalled();
      expect(logged()).toContainEqual(
        expect.objectContaining({
          severity: 'ERROR',
          message: 'slack.interaction_malformed',
          problems,
          outcome: 'invalid_request',
          component: 'slack'
        })
      );
      expect(lines.join('')).not.toMatch(/x\/y\.z|taro|secret-url|trigger-secret/);
      expect(lines.join('')).not.toContain(CODE);
    }
  );

  test('answers 500 when enqueueing fails, so that the person who pressed sees an error', async () => {
    const { postInteraction, logged } = await serve(
      undefined,
      vi.fn(async (_payload: DecisionTaskPayload) => Promise.reject(new Error('down')))
    );

    const response = await postInteraction(press());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal_error' });
    expect(logged()).toContainEqual(
      expect.objectContaining({ message: 'slack.decision_enqueue_failed', severity: 'ERROR', request_id: 'Ev0001' })
    );
  });
});

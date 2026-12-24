import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import {
  createSafeBoltLogger,
  createSlackEventsRouter,
  emptyErrorCode,
  hasValidSlackSignatureHeaders
} from '../../src/handlers/slack-events.ts';
import type { ClaimSlackEventResult, EventStore } from '../../src/services/firestore.ts';
import type { TaskEnqueuer } from '../../src/services/tasks.ts';
import { createCapturingLogger } from '../helpers.ts';

const SIGNING_SECRET = 'test-secret-0000';
const BOT_TOKEN = 'xoxb-dummy';
const ALLOWED_CHANNEL = 'C0000001';
const VERSION = '0123456789abcdef0123456789abcdef01234567';

const servers: ReturnType<Express['listen']>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

function signSlackBody(body: string, timestampSec: number, secret = SIGNING_SECRET): string {
  const digest = createHmac('sha256', secret).update(`v0:${timestampSec}:${body}`).digest('hex');
  return `v0=${digest}`;
}

function createMockDeps() {
  const claimSlackEvent = vi.fn(
    async (_eventId: string, _channelId: string): Promise<ClaimSlackEventResult> => ({
      claimed: true,
      leaseToken: 'lease-1'
    })
  );
  const markEventEnqueued = vi.fn(async () => true);
  const markEventFailed = vi.fn(async () => true);
  const closeStore = vi.fn(async () => {});
  const eventStore: EventStore = {
    claimSlackEvent,
    markEventEnqueued,
    markEventFailed,
    close: closeStore
  };

  const enqueuePrepareTask = vi.fn(async () => {});
  const closeEnqueuer = vi.fn(async () => {});
  const taskEnqueuer: TaskEnqueuer = {
    enqueuePrepareTask,
    close: closeEnqueuer
  };

  return {
    eventStore,
    taskEnqueuer,
    claimSlackEvent,
    markEventEnqueued,
    markEventFailed,
    enqueuePrepareTask
  };
}

function spyConsole() {
  const calls: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      calls.push(`${method}:${args.map(String).join(' ')}`);
    });
  }
  return () => calls;
}

async function serveSlackApp(deps = createMockDeps()) {
  const { logger, lines } = createCapturingLogger();
  const slackRouter = createSlackEventsRouter({
    signingSecret: SIGNING_SECRET,
    botToken: BOT_TOKEN,
    allowedChannelId: ALLOWED_CHANNEL,
    eventStore: deps.eventStore,
    taskEnqueuer: deps.taskEnqueuer,
    logger
  });
  const app = createApp(logger, VERSION, expressApp => {
    expressApp.use(slackRouter);
  });
  const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const postRaw = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/slack/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        connection: 'close',
        ...headers
      },
      body
    });

  const postSigned = (payload: unknown, timestampSec = Math.floor(Date.now() / 1000)) => {
    const body = JSON.stringify(payload);
    return postRaw(body, {
      'x-slack-request-timestamp': String(timestampSec),
      'x-slack-signature': signSlackBody(body, timestampSec)
    });
  };

  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);

  return { postRaw, postSigned, lines, logged, deps };
}

function makeAppMentionPayload(overrides: { event_id?: string; event?: Record<string, unknown> } = {}) {
  return {
    token: 'deprecated-verification-token',
    team_id: 'T0000001',
    api_app_id: 'A0000001',
    type: 'event_callback',
    event_id: overrides.event_id ?? 'Ev0001',
    event_time: Math.floor(Date.now() / 1000),
    event: {
      type: 'app_mention',
      user: 'U0000001',
      text: '<@U9999999> send invoice to taro@example.com',
      ts: '1700000000.000100',
      channel: ALLOWED_CHANNEL,
      ...overrides.event
    }
  };
}

describe('POST /slack/events', () => {
  test('TC-NFR-01-01: rejects unsigned requests, invalid signatures, stale timestamps, and unsigned url_verification with 401 JSON without console output', async () => {
    const getConsoleCalls = spyConsole();
    const { postRaw, postSigned, lines } = await serveSlackApp();
    const nowSec = Math.floor(Date.now() / 1000);
    const body = JSON.stringify(makeAppMentionPayload());

    const unsigned = await postRaw(body);
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toEqual({ error: 'unauthorized' });

    const invalidSig = await postRaw(body, {
      'x-slack-request-timestamp': String(nowSec),
      'x-slack-signature': signSlackBody(body, nowSec, 'wrong-secret-0000')
    });
    expect(invalidSig.status).toBe(401);
    expect(await invalidSig.json()).toEqual({ error: 'unauthorized' });

    const staleTs = nowSec - 60 * 6;
    const staleRes = await postRaw(body, {
      'x-slack-request-timestamp': String(staleTs),
      'x-slack-signature': signSlackBody(body, staleTs)
    });
    expect(staleRes.status).toBe(401);
    expect(await staleRes.json()).toEqual({ error: 'unauthorized' });

    const unsignedUrlVerification = await postRaw(
      JSON.stringify({ type: 'url_verification', challenge: 'abc-challenge' })
    );
    expect(unsignedUrlVerification.status).toBe(401);
    expect(await unsignedUrlVerification.json()).toEqual({ error: 'unauthorized' });

    const futureTs = Math.floor(Date.now() / 1000) + 305;
    const futureRes = await postRaw(body, {
      'x-slack-request-timestamp': String(futureTs),
      'x-slack-signature': signSlackBody(body, futureTs)
    });
    expect(futureRes.status).toBe(401);
    expect(await futureRes.json()).toEqual({ error: 'unauthorized' });

    const floatTsRes = await postRaw(body, {
      'x-slack-request-timestamp': `${nowSec}.5`,
      'x-slack-signature': signSlackBody(body, nowSec)
    });
    expect(floatTsRes.status).toBe(401);
    expect(await floatTsRes.json()).toEqual({ error: 'unauthorized' });

    const badSigFormatRes = await postRaw(body, {
      'x-slack-request-timestamp': String(nowSec),
      'x-slack-signature': 'v0=XYZ'
    });
    expect(badSigFormatRes.status).toBe(401);
    expect(await badSigFormatRes.json()).toEqual({ error: 'unauthorized' });

    const signedUrlVerification = await postSigned({ type: 'url_verification', challenge: 'abc-challenge' });
    expect(signedUrlVerification.status).toBe(200);
    expect(await signedUrlVerification.json()).toEqual({ challenge: 'abc-challenge' });

    expect(getConsoleCalls()).toEqual([]);
    expect(lines.join('')).not.toContain(SIGNING_SECRET);
  });

  test('returns 200 and ignores non-app_mention events', async () => {
    const getConsoleCalls = spyConsole();
    const { postSigned, deps } = await serveSlackApp();

    const res = await postSigned({
      team_id: 'T0000001',
      api_app_id: 'A0000001',
      type: 'event_callback',
      event_id: 'EvReact1',
      event: {
        type: 'reaction_added',
        user: 'U0000001',
        reaction: 'thumbsup',
        item: { type: 'message', channel: ALLOWED_CHANNEL, ts: '1700000000.000100' },
        event_ts: '1700000001.000100'
      }
    });

    expect(res.status).toBe(200);
    expect(deps.claimSlackEvent).not.toHaveBeenCalled();
    expect(deps.enqueuePrepareTask).not.toHaveBeenCalled();
    expect(getConsoleCalls()).toEqual([]);
  });

  test('TC-FR-01-01: returns 200 and ignores app_mention from disallowed channel', async () => {
    const { postSigned, deps, logged } = await serveSlackApp();

    const res = await postSigned(makeAppMentionPayload({ event_id: 'EvDisallowed', event: { channel: 'C9999999' } }));

    expect(res.status).toBe(200);
    expect(deps.claimSlackEvent).not.toHaveBeenCalled();
    expect(deps.enqueuePrepareTask).not.toHaveBeenCalled();
    expect(logged()).toContainEqual(
      expect.objectContaining({
        severity: 'INFO',
        message: 'slack.event_ignored',
        event_id: 'EvDisallowed',
        outcome: 'disallowed_channel',
        component: 'slack'
      })
    );
  });

  test.each([
    ['bot_id present', { event: { bot_id: 'B0000001' } }],
    ['empty bot_id', { event: { bot_id: '' } }],
    ['subtype present', { event: { subtype: 'message_changed' } }],
    ['empty subtype', { event: { subtype: '' } }],
    ['invalid user format', { event: { user: 'B0000001' } }],
    ['missing user', { event: { user: undefined } }],
    ['invalid event_id', { event_id: 'bad/id' }],
    ['reserved event_id', { event_id: '__reserved__' }],
    ['missing ts', { event: { ts: undefined } }],
    ['non-string thread_ts', { event: { thread_ts: 12345 } }],
    ['invalid thread_ts format', { event: { thread_ts: 'invalid' } }],
    ['missing text', { event: { text: undefined } }],
    ['blank text', { event: { text: '   ' } }],
    ['text exceeding MAX_TEXT_LENGTH', { event: { text: 'a'.repeat(4001) } }]
  ])('returns 200 without processing when %s', async (_label, overrides) => {
    const { postSigned, deps } = await serveSlackApp();

    const res = await postSigned(makeAppMentionPayload(overrides));

    expect(res.status).toBe(200);
    expect(deps.claimSlackEvent).not.toHaveBeenCalled();
    expect(deps.enqueuePrepareTask).not.toHaveBeenCalled();
  });

  test('TC-FR-01-04 & NFR-06: claims event, enqueues prepare task with threadTs fallback, responds within 3s, and logs no PII or secrets', async () => {
    const getConsoleCalls = spyConsole();
    const { postSigned, deps, lines, logged } = await serveSlackApp();

    const start = Date.now();
    const res = await postSigned(makeAppMentionPayload({ event_id: 'EvTopLevel' }));
    const elapsedMs = Date.now() - start;

    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(3000);
    expect(deps.claimSlackEvent).toHaveBeenCalledWith('EvTopLevel', ALLOWED_CHANNEL);
    expect(deps.enqueuePrepareTask).toHaveBeenCalledWith({
      eventId: 'EvTopLevel',
      channelId: ALLOWED_CHANNEL,
      threadTs: '1700000000.000100',
      messageTs: '1700000000.000100',
      requestedBy: 'U0000001',
      text: '<@U9999999> send invoice to taro@example.com'
    });
    expect(deps.markEventEnqueued).toHaveBeenCalledWith('EvTopLevel', 'lease-1');
    expect(getConsoleCalls()).toEqual([]);
    const logBlob = lines.join('');
    expect(logBlob).not.toMatch(/taro@example\.com|send invoice|xoxb-dummy|test-secret-0000/);
    expect(logged()).toContainEqual(
      expect.objectContaining({
        severity: 'INFO',
        message: 'slack.enqueued',
        event_id: 'EvTopLevel',
        outcome: 'enqueued',
        component: 'slack'
      })
    );
  });

  test('uses event.thread_ts when replying inside an existing thread', async () => {
    const { postSigned, deps } = await serveSlackApp();

    const res = await postSigned(
      makeAppMentionPayload({
        event_id: 'EvInThread',
        event: { thread_ts: '1699999999.000050', ts: '1700000000.000100' }
      })
    );

    expect(res.status).toBe(200);
    expect(deps.enqueuePrepareTask).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: 'EvInThread',
        threadTs: '1699999999.000050',
        messageTs: '1700000000.000100'
      })
    );
  });

  test.each(['already_handled', 'already_enqueued'] as const)(
    'TC-FR-01-02: returns 200 without re-enqueuing when claim returns %s',
    async reason => {
      const deps = createMockDeps();
      deps.claimSlackEvent.mockResolvedValue({ claimed: false, reason });
      const { postSigned } = await serveSlackApp(deps);

      const res = await postSigned(makeAppMentionPayload({ event_id: 'EvDup' }));

      expect(res.status).toBe(200);
      expect(deps.enqueuePrepareTask).not.toHaveBeenCalled();
    }
  );

  test('returns 503 when claim returns enqueue_in_progress to keep Slack retry active', async () => {
    const deps = createMockDeps();
    deps.claimSlackEvent.mockResolvedValue({ claimed: false, reason: 'enqueue_in_progress' });
    const { postSigned } = await serveSlackApp(deps);

    const res = await postSigned(makeAppMentionPayload({ event_id: 'EvInProgress' }));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'service_unavailable' });
    expect(deps.enqueuePrepareTask).not.toHaveBeenCalled();
  });

  test('TC-FR-01-03: marks FAILED, logs ERROR, and returns 500 when enqueue fails; succeeds on retry', async () => {
    const deps = createMockDeps();
    deps.enqueuePrepareTask.mockRejectedValueOnce(new Error('tasks unavailable for taro@example.com'));
    const { postSigned, logged, lines } = await serveSlackApp(deps);

    const first = await postSigned(makeAppMentionPayload({ event_id: 'EvRetry1' }));
    expect(first.status).toBe(500);
    expect(await first.json()).toEqual({ error: 'internal_error' });
    expect(deps.markEventFailed).toHaveBeenCalledWith('EvRetry1', 'lease-1');
    expect(deps.markEventEnqueued).not.toHaveBeenCalled();
    expect(logged()).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        message: 'slack.enqueue_failed',
        event_id: 'EvRetry1',
        outcome: 'enqueue_failed',
        component: 'slack'
      })
    );
    expect(lines.join('')).not.toContain('taro@example.com');

    const second = await postSigned(makeAppMentionPayload({ event_id: 'EvRetry1' }));
    expect(second.status).toBe(200);
    expect(deps.markEventEnqueued).toHaveBeenCalledWith('EvRetry1', 'lease-1');
  });

  test('returns 200 and logs WARNING without calling markEventFailed when markEventEnqueued fails after task enqueue', async () => {
    const deps = createMockDeps();
    deps.markEventEnqueued.mockRejectedValueOnce(new Error('firestore transient error'));
    const { postSigned, logged } = await serveSlackApp(deps);

    const res = await postSigned(makeAppMentionPayload({ event_id: 'EvMarkFail' }));

    expect(res.status).toBe(200);
    expect(deps.markEventFailed).not.toHaveBeenCalled();
    expect(logged()).toContainEqual(
      expect.objectContaining({
        severity: 'WARNING',
        message: 'slack.enqueue_mark_failed',
        event_id: 'EvMarkFail',
        component: 'slack'
      })
    );
    expect(logged().some(entry => entry.message === 'slack.enqueued')).toBe(false);
  });

  test('returns 200 and logs WARNING without slack.enqueued when markEventEnqueued returns false', async () => {
    const deps = createMockDeps();
    deps.markEventEnqueued.mockResolvedValueOnce(false);
    const { postSigned, logged } = await serveSlackApp(deps);

    const res = await postSigned(makeAppMentionPayload({ event_id: 'EvMarkFalse' }));

    expect(res.status).toBe(200);
    expect(deps.markEventFailed).not.toHaveBeenCalled();
    expect(logged()).toContainEqual(
      expect.objectContaining({
        severity: 'WARNING',
        message: 'slack.enqueue_mark_failed',
        event_id: 'EvMarkFalse',
        component: 'slack'
      })
    );
    expect(logged().some(entry => entry.message === 'slack.enqueued')).toBe(false);
  });

  test('returns 500 and unwraps Bolt UnknownError in slack.process_error when claimSlackEvent rejects with non-coded error', async () => {
    const deps = createMockDeps();
    deps.claimSlackEvent.mockRejectedValueOnce(new TypeError('firestore unavailable for taro@example.com'));
    const { postSigned, logged, lines } = await serveSlackApp(deps);

    const res = await postSigned(makeAppMentionPayload({ event_id: 'EvClaimErr' }));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal_error' });
    expect(logged()).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        message: 'slack.process_error',
        component: 'slack',
        error: expect.objectContaining({ name: 'TypeError' })
      })
    );
    expect(lines.join('')).not.toContain('taro@example.com');
  });

  test('returns 413 payload_too_large when body exceeds 64kb limit', async () => {
    const { postRaw, deps } = await serveSlackApp();
    const nowSec = Math.floor(Date.now() / 1000);
    const oversizedBody = JSON.stringify({
      ...makeAppMentionPayload({ event_id: 'EvTooLarge' }),
      padding: 'x'.repeat(70 * 1024)
    });

    const res = await postRaw(oversizedBody, {
      'x-slack-request-timestamp': String(nowSec),
      'x-slack-signature': signSlackBody(oversizedBody, nowSec)
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'payload_too_large' });
    expect(deps.claimSlackEvent).not.toHaveBeenCalled();
  });

  test('returns 400 bad_request for signed invalid JSON body', async () => {
    const { postRaw } = await serveSlackApp();
    const nowSec = Math.floor(Date.now() / 1000);
    const malformedBody = '{invalid-json';

    const res = await postRaw(malformedBody, {
      'x-slack-request-timestamp': String(nowSec),
      'x-slack-signature': signSlackBody(malformedBody, nowSec)
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad_request' });
  });

  test('still returns 500 and logs slack.enqueue_failed even if markEventFailed also rejects', async () => {
    const deps = createMockDeps();
    deps.enqueuePrepareTask.mockRejectedValueOnce(new Error('tasks down'));
    deps.markEventFailed.mockRejectedValueOnce(new Error('firestore down'));
    const { postSigned, logged } = await serveSlackApp(deps);

    const res = await postSigned(makeAppMentionPayload({ event_id: 'EvBothFail' }));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'internal_error' });
    expect(logged()).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        message: 'slack.enqueue_failed',
        event_id: 'EvBothFail',
        outcome: 'enqueue_failed',
        component: 'slack'
      })
    );
  });
});

describe('createSafeBoltLogger', () => {
  test('NFR-06: drops debug/info and raw arguments on warn/error', () => {
    const { logger, lines } = createCapturingLogger();
    const boltLogger = createSafeBoltLogger(logger);

    boltLogger.setName('bolt-test');
    boltLogger.debug('raw secret xoxb-dummy taro@example.com');
    boltLogger.info('raw info taro@example.com');
    boltLogger.warn('raw warn taro@example.com', { secret: 'test-secret-0000' });
    boltLogger.error('raw error taro@example.com', new Error('sensitive'));

    const entries = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'slack.bolt_warn', component: 'slack' }),
      expect.objectContaining({ severity: 'ERROR', message: 'slack.bolt_error', component: 'slack' })
    ]);
    expect(lines.join('')).not.toMatch(/taro@example\.com|xoxb-dummy|test-secret-0000|sensitive/);
  });
});

describe('hasValidSlackSignatureHeaders', () => {
  const NOW = 1_700_000_000;
  const VALID_SIG = `v0=${'a'.repeat(64)}`;

  test('accepts valid timestamp within +-300s and 64-char lowercase hex signature', () => {
    expect(hasValidSlackSignatureHeaders(String(NOW), VALID_SIG, NOW)).toBe(true);
    expect(hasValidSlackSignatureHeaders(String(NOW - 300), VALID_SIG, NOW)).toBe(true);
    expect(hasValidSlackSignatureHeaders(String(NOW + 300), VALID_SIG, NOW)).toBe(true);
  });

  test.each([
    ['past > 300s', String(NOW - 301), VALID_SIG],
    ['future > 300s', String(NOW + 301), VALID_SIG],
    ['negative timestamp', '-100', VALID_SIG],
    ['float timestamp', `${NOW}.1`, VALID_SIG],
    ['too long timestamp', '1234567890123', VALID_SIG],
    ['array timestamp', [String(NOW)], VALID_SIG],
    ['missing timestamp', undefined, VALID_SIG],
    ['uppercase hex signature', String(NOW), `v0=${'A'.repeat(64)}`],
    ['wrong prefix signature', String(NOW), `v1=${'a'.repeat(64)}`],
    ['short signature', String(NOW), `v0=${'a'.repeat(63)}`],
    ['missing signature', String(NOW), undefined]
  ])('rejects %s', (_label, ts, sig) => {
    expect(hasValidSlackSignatureHeaders(ts, sig, NOW)).toBe(false);
  });
});

describe('emptyErrorCode', () => {
  test('maps status codes to expected error identifiers', () => {
    expect(emptyErrorCode(500)).toBe('internal_error');
    expect(emptyErrorCode(503)).toBe('internal_error');
    expect(emptyErrorCode(413)).toBe('payload_too_large');
    expect(emptyErrorCode(401)).toBe('unauthorized');
    expect(emptyErrorCode(400)).toBe('bad_request');
  });
});

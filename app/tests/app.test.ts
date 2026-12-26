import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import type { LoginTicket } from 'google-auth-library';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp, type InternalAppRoutes } from '../src/app.ts';
import { createInternalDecisionHandler } from '../src/handlers/internal-decision.ts';
import { createInternalPrepareHandler } from '../src/handlers/internal-prepare.ts';
import { createInternalSendHandler } from '../src/handlers/internal-send.ts';
import { createInternalOidcAuth } from '../src/utils/oidc-auth.ts';
import { createCapturingLogger } from './helpers.ts';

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

/** 空いているポートで起動する。リクエストごとに接続を閉じる */
async function serve(addRoutes?: (app: Express) => void, internal?: InternalAppRoutes) {
  const { logger, lines } = createCapturingLogger();
  const app = createApp(logger, VERSION, addRoutes, internal);
  // Express の既定のエラー処理は、test 以外の環境で標準エラー出力に書く。それが使われていないことを確かめるため
  app.set('env', 'development');
  const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string) => fetch(`${base}${path}`, { headers: { connection: 'close' } });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return { get, base, lines, logged };
}

const VERSION = '0123456789abcdef0123456789abcdef01234567';
const ADDRESS = 'taro.yamada@example.com';

function spyOnStandardError(): () => string {
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    written.push(String(chunk));
    return true;
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    written.push(args.map(String).join(' '));
  });
  return () => written.join('');
}

describe('GET /health', () => {
  test('answers 200 with the version and does not reveal the framework', async () => {
    const { get } = await serve();

    const response = await get('/health');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', version: VERSION });
    expect(response.headers.get('x-powered-by')).toBeNull();
  });
});

describe('routes that do not exist', () => {
  test('NFR-06: answers 404 with a fixed JSON body that does not echo the path, and logs nothing', async () => {
    const { get, lines } = await serve();

    const response = await get(`/missing/${ADDRESS}`);
    const body = await response.text();

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(body)).toEqual({ error: 'not_found' });
    expect(body).not.toContain('taro');
    expect(lines).toEqual([]);
  });

  test('still serves the routes added by the caller', async () => {
    const { get } = await serve(app => {
      app.get('/added', (_req, res) => {
        res.json({ added: true });
      });
    });

    expect((await get('/added')).status).toBe(200);
  });
});

describe('error handling', () => {
  test('NFR-06: answers 500 with a fixed body and keeps the address out of the response, the log and stderr', async () => {
    const stderr = spyOnStandardError();
    const { get, lines, logged } = await serve(app => {
      app.get('/boom', () => {
        throw new Error(`could not send to ${ADDRESS}`);
      });
    });

    const response = await get('/boom');
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toEqual({ error: 'internal_error' });
    expect(body).not.toContain(ADDRESS);
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'ERROR',
        message: 'http.unhandled_error',
        error: expect.objectContaining({ name: 'Error' })
      })
    ]);
    expect(lines.join('')).not.toContain('taro');
    expect(stderr()).not.toContain('taro');
  });

  test('answers 500 when something other than an Error is thrown', async () => {
    const { get, lines } = await serve(app => {
      app.get('/boom', () => {
        throw ADDRESS;
      });
    });

    const response = await get('/boom');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal_error' });
    expect(lines.join('')).not.toContain('taro');
  });

  test.each([401, 403, 429])(
    'answers 500, not %i, for an external API error and records its status as an error',
    async status => {
      const { get, logged } = await serve(app => {
        app.get('/external', () => {
          throw Object.assign(new Error(`Forbidden for ${ADDRESS}`), { name: 'GaxiosError', status });
        });
      });

      const response = await get('/external');

      expect(response.status).toBe(500);
      expect(logged()).toEqual([
        expect.objectContaining({
          severity: 'ERROR',
          message: 'http.unhandled_error',
          error: expect.objectContaining({ name: 'GaxiosError', status })
        })
      ]);
    }
  );

  test('NFR-06: answers 400 for a malformed URL and logs only the status as a warning', async () => {
    const stderr = spyOnStandardError();
    const { get, lines, logged } = await serve(app => {
      app.get('/items/:id', (_req, res) => {
        res.json({});
      });
    });

    const response = await get(`/items/${ADDRESS}%E0%A4%A`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'bad_request' });
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'http.bad_request', status: 400 })
    ]);
    expect(lines.join('')).not.toContain('taro');
    expect(stderr()).not.toContain('taro');
  });

  test('answers 400 for a malformed JSON body and 413 for a body that is too large', async () => {
    const { base, logged } = await serve(app => {
      app.post('/echo', express.json({ limit: '1kb' }), (req, res) => {
        res.json(req.body);
      });
    });
    const post = (body: string) =>
      fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body
      });

    const malformed = await post(`{"to": "${ADDRESS}"`);
    const tooLarge = await post(JSON.stringify({ text: 'x'.repeat(5000) }));

    expect(malformed.status).toBe(400);
    expect(tooLarge.status).toBe(413);
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'http.bad_request', status: 400 }),
      expect.objectContaining({ severity: 'WARNING', message: 'http.bad_request', status: 413 })
    ]);
    expect(JSON.stringify(logged())).not.toContain('taro');
  });

  test('answers 500 when decoding fails inside our own code', async () => {
    const { get, logged } = await serve(app => {
      app.get('/decode', (req, res) => {
        res.json({ value: decodeURIComponent(String(req.query.value)) });
      });
    });

    const response = await get('/decode?value=%E0%A4%A');

    expect(response.status).toBe(500);
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'ERROR', error: expect.objectContaining({ name: 'URIError' }) })
    ]);
  });

  test('cuts the connection and logs when an error occurs after part of the response was sent', async () => {
    const { get, logged } = await serve(app => {
      app.get('/partial', (_req, res) => {
        res.write('partial');
        throw new Error(`late failure for ${ADDRESS}`);
      });
    });

    const outcome = get('/partial').then(response => response.text());

    await expect(outcome).rejects.toThrow();
    await expect.poll(() => logged().length).toBe(1);
    expect(logged()[0]).toMatchObject({ severity: 'ERROR', message: 'http.unhandled_error' });
    expect(JSON.stringify(logged())).not.toContain('taro');
  });
});

const PREPARE_BODY_OF_TEST = JSON.stringify({
  eventId: 'Ev123',
  channelId: 'C0000001',
  threadTs: '1700000000.000100',
  messageTs: '1700000000.000200',
  requestedBy: 'U0000001',
  text: 'send invoice'
});

describe('/internal/* protection and routing', () => {
  const AUDIENCE = 'https://invoice-dev.example.com';
  const ALLOWED_SA = 'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com';
  const VALID_JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';

  const INTAKE_SA = 'vivastack-invoice-dev-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com';
  const OTHER_SA = 'vivastack-invoice-dev-other@vivastack-invoice-dev-000001.iam.gserviceaccount.com';
  const INTAKE_JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI0NTYifQ.c2lnbmF0dXJl';
  const OTHER_JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI3ODkifQ.c2lnbmF0dXJl';
  const EMAIL_OF_TOKEN: Readonly<Record<string, string>> = {
    [VALID_JWT]: ALLOWED_SA,
    [INTAKE_JWT]: INTAKE_SA,
    [OTHER_JWT]: OTHER_SA
  };

  async function serveWithInternal(addRoutes?: (app: Express) => void) {
    const { logger, lines } = createCapturingLogger();
    const verifier = {
      verifyIdToken: async ({ idToken }: { idToken: string }) => {
        const email = EMAIL_OF_TOKEN[idToken];
        if (email === undefined) throw new Error('invalid token');
        return { getPayload: () => ({ email, email_verified: true }) } as LoginTicket;
      }
    };
    const { oidcAuth, prepareOidcAuth, decisionOidcAuth } = createInternalOidcAuth(
      { serviceUrl: AUDIENCE, tasksInvokerSaEmail: ALLOWED_SA, tasksIntakeSaEmail: INTAKE_SA },
      logger,
      verifier
    );
    const handlePrepareTask = vi.fn(async () => ({ httpStatus: 200, status: 'accepted' }) as const);
    const prepareHandler = createInternalPrepareHandler({
      allowedChannelId: 'C0000001',
      prepareService: { handlePrepareTask },
      logger
    });
    const handleDecision = vi.fn(async () => 'invalid' as const);
    const decisionHandler = createInternalDecisionHandler({
      allowedChannelId: 'C0000001',
      decisionService: { handleDecision },
      logger
    });
    const handleSend = vi.fn(async () => 'failed' as const);
    const sendHandler = createInternalSendHandler({ sendService: { handleSend }, logger });
    const app = createApp(logger, VERSION, addRoutes, {
      oidcAuth,
      prepareOidcAuth,
      prepareHandler,
      decisionOidcAuth,
      decisionHandler,
      sendHandler
    });
    const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    servers.push(server);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { base, lines, handlePrepareTask, handleDecision, handleSend };
  }

  test('denies /internal/tasks/prepare by default even when internal routes are omitted', async () => {
    const { base } = await serve();
    const response = await fetch(`${base}/internal/tasks/prepare`, {
      method: 'POST',
      headers: { connection: 'close' }
    });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
  });

  test('blocks /internal/* routes registered via addRoutes behind the OIDC guard', async () => {
    const handler = vi.fn((_req, res) => {
      res.json({ ok: true });
    });
    const { base } = await serve(app => {
      app.post('/internal/custom', handler);
    });

    const response = await fetch(`${base}/internal/custom`, {
      method: 'POST',
      headers: { connection: 'close' }
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expect(handler).not.toHaveBeenCalled();
  });

  test('TC-NFR-01-01: rejects /internal/tasks/prepare and /internal/unknown without OIDC token with 401', async () => {
    const { base } = await serveWithInternal();

    const prepareRes = await fetch(`${base}/internal/tasks/prepare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: '{}'
    });
    const unknownRes = await fetch(`${base}/internal/unknown`, {
      method: 'POST',
      headers: { connection: 'close' }
    });

    expect(prepareRes.status).toBe(401);
    expect(await prepareRes.json()).toEqual({ error: 'unauthorized' });
    expect(unknownRes.status).toBe(401);
    expect(await unknownRes.json()).toEqual({ error: 'unauthorized' });
  });

  test.each(['/%69nternal/tasks/prepare', '/INTERNAL/tasks/prepare', '//internal/tasks/prepare'])(
    'TC-NFR-01-01: cannot bypass OIDC guard via path variant %s',
    async path => {
      const { base } = await serveWithInternal();
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({
          eventId: 'Ev1',
          channelId: 'C0000001',
          threadTs: '1.1',
          messageTs: '1.2',
          requestedBy: 'U0000001',
          text: 'hello'
        })
      });

      expect([401, 404]).toContain(response.status);
      const body = await response.json();
      expect(body).toEqual(response.status === 401 ? { error: 'unauthorized' } : { error: 'not_found' });
    }
  );

  test('returns 404 for unknown /internal/* route even with a valid OIDC token', async () => {
    const { base } = await serveWithInternal();
    const response = await fetch(`${base}/internal/unknown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${VALID_JWT}`, connection: 'close' }
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
  });

  test('runs OIDC before 64kb JSON parser and accepts valid /internal/tasks/prepare requests', async () => {
    const { base } = await serveWithInternal();

    const unauthMalformed = await fetch(`${base}/internal/tasks/prepare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: '{invalid-json'
    });
    expect(unauthMalformed.status).toBe(401);

    const tooLarge = await fetch(`${base}/internal/tasks/prepare`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${VALID_JWT}`,
        'content-type': 'application/json',
        connection: 'close'
      },
      body: JSON.stringify({ text: 'x'.repeat(70_000) })
    });
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({ error: 'bad_request' });

    const validRes = await fetch(`${base}/internal/tasks/prepare`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${VALID_JWT}`,
        'content-type': 'application/json',
        connection: 'close'
      },
      body: JSON.stringify({
        eventId: 'Ev123',
        channelId: 'C0000001',
        threadTs: '1700000000.000100',
        messageTs: '1700000000.000200',
        requestedBy: 'U0000001',
        text: 'send invoice'
      })
    });
    expect(validRes.status).toBe(200);
    expect(await validRes.json()).toEqual({ status: 'accepted' });
  });

  describe('which account may call which /internal/* route', () => {
    const PREPARE_BODY = JSON.stringify({
      eventId: 'Ev123',
      channelId: 'C0000001',
      threadTs: '1700000000.000100',
      messageTs: '1700000000.000200',
      requestedBy: 'U0000001',
      text: 'send invoice'
    });
    const call = (base: string, path: string, token: string | undefined, method = 'POST') =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          connection: 'close',
          'content-type': 'application/json',
          ...(token !== undefined && { authorization: `Bearer ${token}` })
        },
        ...(method === 'POST' || method === 'PUT' ? { body: PREPARE_BODY } : {})
      });

    test('lets the intake account call /internal/tasks/prepare, and the tasks account too', async () => {
      const { base, handlePrepareTask } = await serveWithInternal();

      expect((await call(base, '/internal/tasks/prepare', INTAKE_JWT)).status).toBe(200);
      expect((await call(base, '/internal/tasks/prepare', VALID_JWT)).status).toBe(200);
      expect(handlePrepareTask).toHaveBeenCalledTimes(2);
    });

    test('rejects an account that is on neither list with 403 and a missing token with 401', async () => {
      const { base, handlePrepareTask } = await serveWithInternal();

      expect((await call(base, '/internal/tasks/prepare', OTHER_JWT)).status).toBe(403);
      expect((await call(base, '/internal/tasks/prepare', undefined)).status).toBe(401);
      expect((await call(base, '/internal/tasks/prepare', 'bad.token.here')).status).toBe(401);
      expect(handlePrepareTask).not.toHaveBeenCalled();
    });

    // 受け口のアカウントが prepare 以外に届かないこと。許可は、パスを比べず、ルートごとに付けた認証で決める。
    // `/internal` の下は、…-intake に 403（既定の認証）、…-tasks に 404 か 200。`/internal` の外は、どちらにも 404
    test.each([
      ['an unknown route', 'POST', '/internal/unknown', 403, 404],
      ['a route that is added later below prepare', 'POST', '/internal/tasks/prepare/send', 403, 404],
      ['a trailing slash', 'POST', '/internal/tasks/prepare/', 403, 404],
      ['another case', 'POST', '/internal/tasks/PREPARE', 403, 404],
      ['another case of the prefix', 'POST', '/INTERNAL/tasks/prepare', 403, 404],
      ['a double slash in the middle', 'POST', '/internal//tasks/prepare', 403, 404],
      ['a double slash at the start', 'POST', '//internal/tasks/prepare', 404, 404],
      ['a percent-encoded letter', 'POST', '/internal/tasks/%70repare', 403, 404],
      ['a percent-encoded prefix', 'POST', '/%69nternal/tasks/prepare', 404, 404],
      ['a route registered by addRoutes', 'POST', '/internal/custom', 403, 200],
      ['the GET method', 'GET', '/internal/tasks/prepare', 403, 404],
      ['the PUT method', 'PUT', '/internal/tasks/prepare', 403, 404],
      ['the DELETE method', 'DELETE', '/internal/tasks/prepare', 403, 404],
      ['the PATCH method', 'PATCH', '/internal/tasks/prepare', 403, 404],
      ['the HEAD method', 'HEAD', '/internal/tasks/prepare', 403, 404]
    ])(
      'answers the intake account with its own status on %s (%s %s)',
      async (_name, method, path, intakeStatus, tasksStatus) => {
        const custom = vi.fn((_req, res) => {
          res.json({ ok: true });
        });
        const { base, handlePrepareTask } = await serveWithInternal(app => {
          app.post('/internal/custom', custom);
        });

        const intake = await call(base, path, INTAKE_JWT, method);

        expect(intake.status).toBe(intakeStatus);
        expect(handlePrepareTask).not.toHaveBeenCalled();
        expect(custom).not.toHaveBeenCalled();
        // HEAD の応答には本文がない
        if (intakeStatus === 403 && method !== 'HEAD') expect(await intake.json()).toEqual({ error: 'forbidden' });
        expect((await call(base, path, VALID_JWT, method)).status).toBe(tasksStatus);
      }
    );

    // Express は、OPTIONS に、一致したルートのメソッドを自分で答える。POST 以外はルーターを抜けて既定の認証に進むので、認証が先に行われる
    test('checks the account before it answers OPTIONS on /internal/tasks/prepare', async () => {
      const { base, handlePrepareTask } = await serveWithInternal();

      expect((await call(base, '/internal/tasks/prepare', undefined, 'OPTIONS')).status).toBe(401);
      expect((await call(base, '/internal/tasks/prepare', INTAKE_JWT, 'OPTIONS')).status).toBe(403);
      expect((await call(base, '/internal/tasks/prepare', OTHER_JWT, 'OPTIONS')).status).toBe(403);
      expect((await call(base, '/internal/tasks/prepare', VALID_JWT, 'OPTIONS')).status).toBe(404);
      expect(handlePrepareTask).not.toHaveBeenCalled();
    });

    test('still sends other routes of /internal to the tasks account only, and 401 without a token', async () => {
      const custom = vi.fn((_req, res) => {
        res.json({ ok: true });
      });
      const { base } = await serveWithInternal(app => {
        app.post('/internal/custom', custom);
      });

      expect((await call(base, '/internal/custom', VALID_JWT)).status).toBe(200);
      expect((await call(base, '/internal/custom', OTHER_JWT)).status).toBe(403);
      expect((await call(base, '/internal/custom', undefined)).status).toBe(401);
      expect(custom).toHaveBeenCalledTimes(1);
    });

    test('checks the account of the prepare route before it reads the body', async () => {
      const { base, handlePrepareTask } = await serveWithInternal();

      const response = await fetch(`${base}/internal/tasks/prepare`, {
        method: 'POST',
        headers: { authorization: `Bearer ${OTHER_JWT}`, 'content-type': 'application/json', connection: 'close' },
        body: '{invalid-json'
      });

      expect(response.status).toBe(403);
      expect(handlePrepareTask).not.toHaveBeenCalled();
    });
  });

  describe('/internal/tasks/decision (the buttons of Slack)', () => {
    const DECISION_BODY = JSON.stringify({
      requestId: 'Ev123',
      code: 'k'.repeat(43),
      action: 'approve',
      userId: 'U0000001',
      channelId: 'C0000001',
      messageTs: '1700000001.000100'
    });
    const call = (base: string, path: string, token: string | undefined, method = 'POST', body = DECISION_BODY) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          connection: 'close',
          'content-type': 'application/json',
          ...(token !== undefined && { authorization: `Bearer ${token}` })
        },
        ...(method === 'POST' || method === 'PUT' ? { body } : {})
      });

    test('lets only the intake account call decision, and the tasks account gets 403', async () => {
      const { base, handleDecision } = await serveWithInternal();

      const accepted = await call(base, '/internal/tasks/decision', INTAKE_JWT);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ status: 'invalid' });
      expect(handleDecision).toHaveBeenCalledOnce();

      const tasks = await call(base, '/internal/tasks/decision', VALID_JWT);
      expect(tasks.status).toBe(403);
      expect(await tasks.json()).toEqual({ error: 'forbidden' });
      expect((await call(base, '/internal/tasks/decision', OTHER_JWT)).status).toBe(403);
      expect((await call(base, '/internal/tasks/decision', undefined)).status).toBe(401);
      expect((await call(base, '/internal/tasks/decision', 'bad.token.here')).status).toBe(401);
      expect(handleDecision).toHaveBeenCalledOnce();
    });

    test('keeps prepare open to both accounts and send closed to the intake account', async () => {
      const { base, handlePrepareTask, handleDecision, handleSend } = await serveWithInternal();

      expect((await call(base, '/internal/tasks/prepare', INTAKE_JWT, 'POST', PREPARE_BODY_OF_TEST)).status).toBe(200);
      expect((await call(base, '/internal/tasks/prepare', VALID_JWT, 'POST', PREPARE_BODY_OF_TEST)).status).toBe(200);
      expect((await call(base, '/internal/tasks/send', INTAKE_JWT)).status).toBe(403);
      expect(handlePrepareTask).toHaveBeenCalledTimes(2);
      expect(handleDecision).not.toHaveBeenCalled();
      expect(handleSend).not.toHaveBeenCalled();
    });

    test('checks the account before it reads the body, and keeps the body small', async () => {
      const { base, handleDecision } = await serveWithInternal();

      expect((await call(base, '/internal/tasks/decision', OTHER_JWT, 'POST', '{invalid-json')).status).toBe(403);
      expect((await call(base, '/internal/tasks/decision', undefined, 'POST', '{invalid-json')).status).toBe(401);
      expect((await call(base, '/internal/tasks/decision', INTAKE_JWT, 'POST', 'x'.repeat(70_000))).status).toBe(413);
      expect(handleDecision).not.toHaveBeenCalled();
    });

    // 受け口のアカウントが、decision の外に届かないこと。許可は、パスを比べず、ルートごとに付けた認証で決める
    test.each([
      ['a route added later below decision', 'POST', '/internal/tasks/decision/send', 403, 404],
      ['a trailing slash', 'POST', '/internal/tasks/decision/', 403, 404],
      ['another case', 'POST', '/internal/tasks/DECISION', 403, 404],
      ['another case of the prefix', 'POST', '/INTERNAL/tasks/decision', 403, 404],
      ['a double slash in the middle', 'POST', '/internal//tasks/decision', 403, 404],
      ['a double slash at the start', 'POST', '//internal/tasks/decision', 404, 404],
      ['a percent-encoded letter', 'POST', '/internal/tasks/%64ecision', 403, 404],
      ['a percent-encoded prefix', 'POST', '/%69nternal/tasks/decision', 404, 404],
      ['the GET method', 'GET', '/internal/tasks/decision', 403, 404],
      ['the PUT method', 'PUT', '/internal/tasks/decision', 403, 404],
      ['the DELETE method', 'DELETE', '/internal/tasks/decision', 403, 404],
      ['the HEAD method', 'HEAD', '/internal/tasks/decision', 403, 404]
    ])(
      'answers the intake account with its own status on %s (%s %s)',
      async (_name, method, path, intakeStatus, tasksStatus) => {
        const { base, handleDecision } = await serveWithInternal();

        expect((await call(base, path, INTAKE_JWT, method)).status).toBe(intakeStatus);
        expect((await call(base, path, VALID_JWT, method)).status).toBe(tasksStatus);
        expect(handleDecision).not.toHaveBeenCalled();
      }
    );

    test('checks the account before it answers OPTIONS on decision', async () => {
      const { base, handleDecision } = await serveWithInternal();

      expect((await call(base, '/internal/tasks/decision', undefined, 'OPTIONS')).status).toBe(401);
      expect((await call(base, '/internal/tasks/decision', INTAKE_JWT, 'OPTIONS')).status).toBe(403);
      expect((await call(base, '/internal/tasks/decision', VALID_JWT, 'OPTIONS')).status).toBe(404);
      expect(handleDecision).not.toHaveBeenCalled();
    });
  });

  describe('/internal/tasks/send (the send task)', () => {
    const SEND_BODY = JSON.stringify({ requestId: 'Ev123' });
    const call = (base: string, path: string, token: string | undefined, method = 'POST', body = SEND_BODY) =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          connection: 'close',
          'content-type': 'application/json',
          ...(token !== undefined && { authorization: `Bearer ${token}` })
        },
        ...(method === 'POST' ? { body } : {})
      });

    test('lets only the tasks account call send; the intake account and others get 403, no token gets 401', async () => {
      const { base, handleSend } = await serveWithInternal();

      const accepted = await call(base, '/internal/tasks/send', VALID_JWT);
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ status: 'failed' });
      expect(handleSend).toHaveBeenCalledExactlyOnceWith('Ev123');

      expect((await call(base, '/internal/tasks/send', INTAKE_JWT)).status).toBe(403);
      expect((await call(base, '/internal/tasks/send', OTHER_JWT)).status).toBe(403);
      expect((await call(base, '/internal/tasks/send', undefined)).status).toBe(401);
      expect(handleSend).toHaveBeenCalledOnce();
    });

    test('checks the account before it reads the body', async () => {
      const { base, handleSend } = await serveWithInternal();

      expect((await call(base, '/internal/tasks/send', INTAKE_JWT, 'POST', '{invalid-json')).status).toBe(403);
      expect((await call(base, '/internal/tasks/send', VALID_JWT, 'POST', 'x'.repeat(5000))).status).toBe(413);
      expect(handleSend).not.toHaveBeenCalled();
    });

    test.each([
      ['a trailing slash', 'POST', '/internal/tasks/send/'],
      ['another case', 'POST', '/internal/tasks/SEND'],
      ['the GET method', 'GET', '/internal/tasks/send']
    ])('does not run the handler for %s, even for the tasks account', async (_name, method, path) => {
      const { base, handleSend } = await serveWithInternal();

      const response = await call(base, path, VALID_JWT, method);

      expect(response.status).toBe(404);
      expect(handleSend).not.toHaveBeenCalled();
    });
  });
});

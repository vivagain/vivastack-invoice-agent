import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { LoginTicket } from 'google-auth-library';
import { afterEach, expect, test, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config/env.ts';
import { loadReceiverConfig } from '../../src/config/receiver-env.ts';
import {
  createDecisionTaskPayloadSchema,
  createInternalDecisionHandler
} from '../../src/handlers/internal-decision.ts';
import { createInternalPrepareHandler, createPrepareTaskPayloadSchema } from '../../src/handlers/internal-prepare.ts';
import { createInternalSendHandler } from '../../src/handlers/internal-send.ts';
import { composeReceiver } from '../../src/receiver/compose.ts';
import { createInternalOidcAuth, type IdTokenVerifier } from '../../src/utils/oidc-auth.ts';
import { createCapturingLogger, validEnv } from '../helpers.ts';

/** 本体の設定と、受け口の設定。受け口のアカウントと本体の URL は、本体の設定から写す（`infra/` が渡す値と同じ関係） */
const appConfig = loadConfig(validEnv);
const receiverConfig = loadReceiverConfig({
  APP_ENV: validEnv.APP_ENV,
  GCP_PROJECT_ID: validEnv.GCP_PROJECT_ID,
  GCP_REGION: validEnv.GCP_REGION,
  CLOUD_TASKS_QUEUE: validEnv.CLOUD_TASKS_QUEUE,
  TASKS_INVOKER_SA_EMAIL: validEnv.TASKS_INTAKE_SA_EMAIL,
  SERVICE_URL: validEnv.SERVICE_URL,
  ALLOWED_CHANNEL_ID: validEnv.ALLOWED_CHANNEL_ID,
  SLACK_SIGNING_SECRET: validEnv.SLACK_SIGNING_SECRET,
  PORT: '0'
});

type CreatedTask = Readonly<{
  httpRequest: {
    url: string;
    body: string;
    headers: Record<string, string>;
    oidcToken: { serviceAccountEmail: string; audience: string };
  };
}>;

const SIGNED_MENTION = {
  path: '/slack/events',
  body: JSON.stringify({
    type: 'event_callback',
    event_id: 'Ev0001',
    event: {
      type: 'app_mention',
      user: 'U0000001',
      text: '12月の請求書',
      ts: '1700000000.000100',
      channel: 'C0000001'
    }
  })
};

const APPROVE_CODE = 'k'.repeat(43);
/** ボタンの操作。Slack は、`payload` に JSON を入れた form で送る */
const SIGNED_PRESS = {
  path: '/slack/interactions',
  body: new URLSearchParams({
    payload: JSON.stringify({
      type: 'block_actions',
      user: { id: 'U0000001' },
      channel: { id: 'C0000001' },
      container: { message_ts: '1700000001.000100' },
      message: { ts: '1700000001.000100', blocks: [] },
      actions: [{ type: 'button', action_id: 'approve_invoice', value: `Ev0001.${APPROVE_CODE}` }]
    })
  }).toString()
};

/** 受け口に署名つきのリクエストを送り、Cloud Tasks に渡されたタスクを返す */
async function taskMadeByReceiver(request: { path: string; body: string } = SIGNED_MENTION): Promise<CreatedTask> {
  const fetchImpl = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
    String(url).startsWith('http://metadata.google.internal/')
      ? Response.json({ access_token: 'tok', expires_in: 3600 })
      : Response.json({})
  );
  const { server } = composeReceiver(receiverConfig, createCapturingLogger().logger, fetchImpl);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { body } = request;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const digest = createHmac('sha256', receiverConfig.slackSigningSecret)
      .update(`v0:${timestamp}:${body}`)
      .digest('hex');
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${request.path}`, {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${digest}`, connection: 'close' },
      body
    });
    expect(response.status).toBe(200);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
  const call = fetchImpl.mock.calls.find(([target]) => String(target).includes('cloudtasks'));
  // 見つからないときは、原因の分からない JSON の構文エラーでなく、ここで落とす
  expect(call, 'the receiver should have called Cloud Tasks').toBeDefined();
  return JSON.parse(String(call?.[1]?.body)).task as CreatedTask;
}

/** Cloud Tasks が付けるトークンの代わり。Google と同じく、`audience` が違えば失敗し、メールはトークンのものを返す */
const base64Url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const tokenFor = ({ serviceAccountEmail, audience }: CreatedTask['httpRequest']['oidcToken']) =>
  `${base64Url({ alg: 'RS256' })}.${base64Url({ email: serviceAccountEmail, aud: audience })}.c2lnbmF0dXJl`;
const verifier: IdTokenVerifier = {
  verifyIdToken: async ({ idToken, audience }) => {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'));
    if (claims.aud !== audience) throw new Error('wrong audience');
    return { getPayload: () => ({ email: claims.email, email_verified: true }) } as LoginTicket;
  }
};

const servers: ReturnType<ReturnType<typeof createApp>['listen']>[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(server => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      return closed;
    })
  );
});

/** 本体を、設定（`loadConfig` の値）から作った認証で起動する。受け口が作ったタスクと同じ形の呼び出しを送る関数も返す */
async function serveApp() {
  const { logger } = createCapturingLogger();
  const handlePrepareTask = vi.fn(async () => ({ httpStatus: 200, status: 'accepted' }) as const);
  const handleDecision = vi.fn(async () => 'invalid' as const);
  const handleSend = vi.fn(async () => 'ignored' as const);
  const app = createApp(logger, appConfig.version, undefined, {
    ...createInternalOidcAuth(appConfig, logger, verifier),
    prepareHandler: createInternalPrepareHandler({
      allowedChannelId: appConfig.allowedChannelId,
      prepareService: { handlePrepareTask },
      logger
    }),
    decisionHandler: createInternalDecisionHandler({
      allowedChannelId: appConfig.allowedChannelId,
      decisionService: { handleDecision },
      logger
    }),
    sendHandler: createInternalSendHandler({ sendService: { handleSend }, logger })
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = (path: string, token: string, task: CreatedTask) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { ...task.httpRequest.headers, authorization: `Bearer ${token}`, connection: 'close' },
      body: Buffer.from(task.httpRequest.body, 'base64')
    });
  return { send, handlePrepareTask, handleDecision, handleSend };
}

test('a task made by the receiver passes the app checks of the caller, of the audience and of the body', async () => {
  const task = await taskMadeByReceiver();
  const { send, handlePrepareTask } = await serveApp();
  const url = new URL(task.httpRequest.url);

  expect(url.origin).toBe(appConfig.serviceUrl);
  expect((await send(url.pathname, tokenFor(task.httpRequest.oidcToken), task)).status).toBe(200);
  expect(handlePrepareTask).toHaveBeenCalledOnce();
});

test('the token of a task made by the receiver does not reach a route other than prepare', async () => {
  const task = await taskMadeByReceiver();
  const { send, handlePrepareTask } = await serveApp();

  expect((await send('/internal/tasks/other', tokenFor(task.httpRequest.oidcToken), task)).status).toBe(403);
  expect(handlePrepareTask).not.toHaveBeenCalled();
});

test('a token for another audience does not pass the app checks', async () => {
  const task = await taskMadeByReceiver();
  const { send, handlePrepareTask } = await serveApp();
  const url = new URL(task.httpRequest.url);
  const token = tokenFor({ ...task.httpRequest.oidcToken, audience: 'https://other.example.com' });

  expect((await send(url.pathname, token, task)).status).toBe(401);
  expect(handlePrepareTask).not.toHaveBeenCalled();
});

// 設定の 2 つのアカウントを取り違えると、ここが落ちる（受け口が /internal 全体を呼べる、または Cloud Tasks が prepare を呼べなくなる）
test('the intake account of the config reaches only prepare, and the tasks account of the config reaches both', async () => {
  const task = await taskMadeByReceiver();
  const { send, handlePrepareTask } = await serveApp();
  const tokenOf = (serviceAccountEmail: string) => tokenFor({ serviceAccountEmail, audience: appConfig.serviceUrl });
  const intake = tokenOf(appConfig.tasksIntakeSaEmail);
  const tasks = tokenOf(appConfig.tasksInvokerSaEmail);

  expect((await send('/internal/tasks/prepare', intake, task)).status).toBe(200);
  expect((await send('/internal/tasks/other', intake, task)).status).toBe(403);
  expect((await send('/internal/tasks/prepare', tasks, task)).status).toBe(200);
  expect((await send('/internal/tasks/other', tasks, task)).status).toBe(404);
  expect(handlePrepareTask).toHaveBeenCalledTimes(2);
});

/**
 * 今の受け口が作るペイロード。コードから作らずに、固定した値として書く。
 * 受け口と本体のペイロードの形がずれると、本体は依頼を 200 で捨てる（`prepare.invalid_payload`）。
 * ペイロードを変える PR は、計画の「ペイロードの変更の規則」のとおり、本体が新旧の両方を受ける PR を先に出す。
 * そのときは、この値を書き換えずに、新しい値を足す（旧い値は、旧い受け口が動いている間は受け続ける）。
 */
const PAYLOAD_OF_RECEIVER_V1 = {
  eventId: 'Ev0001',
  channelId: 'C0000001',
  threadTs: '1700000000.000100',
  messageTs: '1700000000.000100',
  requestedBy: 'U0000001',
  text: '12月の請求書'
};

test('the body accepts the payload that the receiver makes now (fixed value)', () => {
  const parsed = createPrepareTaskPayloadSchema(appConfig.allowedChannelId).safeParse(PAYLOAD_OF_RECEIVER_V1);

  expect(parsed.error?.issues ?? []).toEqual([]);
});

test('the receiver makes the same payload as the fixed value', async () => {
  const task = await taskMadeByReceiver();

  expect(
    JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8')),
    'the payload changed: release an app that accepts both the old and the new payload first'
  ).toEqual(PAYLOAD_OF_RECEIVER_V1);
});

// 受け口が作る decision のタスクは、本体の decision だけに届く。…-tasks は届かない
test('a decision task made by the receiver passes the app checks of the caller, of the audience and of the body', async () => {
  const task = await taskMadeByReceiver(SIGNED_PRESS);
  const { send, handleDecision, handlePrepareTask } = await serveApp();
  const url = new URL(task.httpRequest.url);

  expect(url.origin).toBe(appConfig.serviceUrl);
  expect(url.pathname).toBe('/internal/tasks/decision');
  expect((await send(url.pathname, tokenFor(task.httpRequest.oidcToken), task)).status).toBe(200);
  expect(handleDecision).toHaveBeenCalledExactlyOnceWith({
    requestId: 'Ev0001',
    code: APPROVE_CODE,
    action: 'approve',
    userId: 'U0000001',
    channelId: 'C0000001',
    messageTs: '1700000001.000100'
  });
  expect(handlePrepareTask).not.toHaveBeenCalled();
});

test('the tasks account of the config does not reach decision, and the intake account does not reach send', async () => {
  const task = await taskMadeByReceiver(SIGNED_PRESS);
  const { send, handleDecision, handleSend } = await serveApp();
  const tokenOf = (serviceAccountEmail: string) => tokenFor({ serviceAccountEmail, audience: appConfig.serviceUrl });

  expect((await send('/internal/tasks/decision', tokenOf(appConfig.tasksInvokerSaEmail), task)).status).toBe(403);
  expect((await send('/internal/tasks/decision', tokenOf(appConfig.tasksIntakeSaEmail), task)).status).toBe(200);
  expect((await send('/internal/tasks/send', tokenOf(appConfig.tasksIntakeSaEmail), task)).status).toBe(403);
  expect(handleDecision).toHaveBeenCalledOnce();
  expect(handleSend).not.toHaveBeenCalled();
});

/** 今の受け口が作る decision のペイロード（固定した値）。形を変えるときは、`PAYLOAD_OF_RECEIVER_V1` と同じ規則に従う。 */
const DECISION_PAYLOAD_OF_RECEIVER_V1 = {
  requestId: 'Ev0001',
  code: APPROVE_CODE,
  action: 'approve',
  userId: 'U0000001',
  channelId: 'C0000001',
  messageTs: '1700000001.000100'
};

test('the body accepts the decision payload that the receiver makes now, and the receiver makes the same one', async () => {
  const task = await taskMadeByReceiver(SIGNED_PRESS);

  expect(
    createDecisionTaskPayloadSchema(appConfig.allowedChannelId).safeParse(DECISION_PAYLOAD_OF_RECEIVER_V1).success
  ).toBe(true);
  expect(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8'))).toEqual(
    DECISION_PAYLOAD_OF_RECEIVER_V1
  );
  expect(task.httpRequest.headers).toEqual({ 'Content-Type': 'application/json' });
});

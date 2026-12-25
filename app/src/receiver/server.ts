/**
 * @module receiver/server
 * Slack の受け口の HTTP サーバー。署名を検証し、依頼を Cloud Tasks に入れて、すぐに応答する。
 * 停止した状態から 3 秒以内に応答するため、Express・Bolt・Google のライブラリを読み込まない。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { parseBlockActionsPayload } from '../domain/slack-interaction.ts';
import { parseAppMentionEvent } from '../domain/slack-mention.ts';
import type { EnqueueDecisionTask, EnqueuePrepareTask } from '../services/tasks-rest.ts';
import type { Logger } from '../utils/logger.ts';
import { hasValidSlackSignatureHeaders, isSlackSignatureValid } from '../utils/slack-signature.ts';

/** `/slack/events` の本文の上限。 */
const EVENTS_BODY_LIMIT_BYTES = 64 * 1024;
/** `/slack/interactions` の本文の上限。ボタンの操作には元のメッセージのブロックが付く（100 件のプレビューで約 59 KB）。 */
const INTERACTIONS_BODY_LIMIT_BYTES = 256 * 1024;
const MAX_CHALLENGE_LENGTH = 1024;
const REQUEST_TIMEOUT_MS = 10_000;

/** {@link createReceiverServer} の設定と依存。 */
export type ReceiverOptions = Readonly<{
  signingSecret: string;
  /** 依頼を受け付けるチャンネル ID。 */
  allowedChannelId: string;
  /** `/health` が返す版。 */
  version: string;
  enqueuePrepareTask: EnqueuePrepareTask;
  /** 承認・拒否のボタンの操作を、本体の `decision` タスクにする関数。 */
  enqueueDecisionTask: EnqueueDecisionTask;
  logger: Logger;
}>;

/** 応答。`body` がなければ、本文なしで返す。 */
type Reply = Readonly<{ status: number; body?: Record<string, unknown> }>;

const OK: Reply = { status: 200, body: {} };
/** ボタンの操作への応答。Slack は本文を使わないので、本文なしにする。 */
const OK_EMPTY: Reply = { status: 200 };
const BAD_REQUEST: Reply = { status: 400, body: { error: 'bad_request' } };
const UNAUTHORIZED: Reply = { status: 401, body: { error: 'unauthorized' } };
const NOT_FOUND: Reply = { status: 404, body: { error: 'not_found' } };
const TOO_LARGE: Reply = { status: 413, body: { error: 'payload_too_large' } };
const INTERNAL_ERROR: Reply = { status: 500, body: { error: 'internal_error' } };

/** 本文を `limitBytes` まで読む。超えたら、残りを読まずに `undefined` を返す。 */
async function readBody(req: IncomingMessage, limitBytes: number): Promise<Buffer | undefined> {
  if (Number(req.headers['content-length'] ?? 0) > limitBytes) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  // 途中でやめても接続を壊さない。413 を返してから閉じる
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limitBytes) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseObject(rawBody: Buffer): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(rawBody.toString('utf8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function handleEvent(payload: Record<string, unknown>, options: ReceiverOptions): Promise<Reply> {
  const { event, event_id: rawEventId } = payload;
  const eventType = typeof event === 'object' && event !== null && 'type' in event ? event.type : undefined;
  if (payload.type !== 'event_callback' || eventType !== 'app_mention') return OK;

  const parsed = parseAppMentionEvent(rawEventId, event, options.allowedChannelId);
  if (parsed.kind === 'ignored') {
    options.logger.info('slack.event_ignored', {
      ...(parsed.eventId !== undefined && { eventId: parsed.eventId }),
      outcome: parsed.outcome,
      component: 'slack'
    });
    return OK;
  }

  const { eventId, channelId, threadTs, messageTs, userId, text } = parsed;
  const startedAt = performance.now();
  try {
    const result = await options.enqueuePrepareTask({
      eventId,
      channelId,
      threadTs,
      messageTs,
      requestedBy: userId,
      text
    });
    const fields = { eventId, durationMs: Math.round(performance.now() - startedAt), component: 'slack' } as const;
    if (result === 'duplicate') options.logger.info('slack.event_duplicate', { ...fields, outcome: 'duplicate' });
    else options.logger.info('slack.enqueued', { ...fields, outcome: 'enqueued' });
    return OK;
  } catch (error) {
    // 500 を返すと、Slack が同じ event_id で再送する
    options.logger.error('slack.enqueue_failed', { eventId, outcome: 'enqueue_failed', component: 'slack', error });
    return INTERNAL_ERROR;
  }
}

/** 鍵の食い違いと、外からの探りに気づけるように残す。署名と本文は出さない。 */
function rejectSignature(logger: Logger): Reply {
  logger.warn('slack.signature_rejected', { status: UNAUTHORIZED.status, outcome: 'rejected', component: 'slack' });
  return UNAUTHORIZED;
}

/**
 * 署名を確かめて、本文（生のバイト列）を返す。誤りがあれば、そのまま返す応答を返す。
 * 形と時刻が誤っていれば、本文を読まずに断る。
 */
async function readSignedBody(
  req: IncomingMessage,
  options: ReceiverOptions,
  limitBytes: number
): Promise<Buffer | Reply> {
  const timestamp = req.headers['x-slack-request-timestamp'];
  const signature = req.headers['x-slack-signature'];
  if (
    typeof timestamp !== 'string' ||
    typeof signature !== 'string' ||
    !hasValidSlackSignatureHeaders(timestamp, signature)
  ) {
    return rejectSignature(options.logger);
  }
  const rawBody = await readBody(req, limitBytes);
  if (rawBody === undefined) return TOO_LARGE;
  if (!isSlackSignatureValid(options.signingSecret, timestamp, signature, rawBody)) {
    return rejectSignature(options.logger);
  }
  return rawBody;
}

async function handleSlackRequest(req: IncomingMessage, options: ReceiverOptions): Promise<Reply> {
  const rawBody = await readSignedBody(req, options, EVENTS_BODY_LIMIT_BYTES);
  if (!Buffer.isBuffer(rawBody)) return rawBody;

  const payload = parseObject(rawBody);
  if (payload === undefined) return BAD_REQUEST;
  if (payload.type === 'url_verification') {
    const { challenge } = payload;
    return typeof challenge === 'string' && challenge.length <= MAX_CHALLENGE_LENGTH
      ? { status: 200, body: { challenge } }
      : BAD_REQUEST;
  }
  return handleEvent(payload, options);
}

/**
 * 承認・拒否のボタンの操作を受ける。本文は `payload=<JSON>` の form。判定は本体が行い、ここでは検査と投入だけを行う。
 * 投入に失敗したら 500 を返し、押した人に Slack のエラーが出る。承認コードはログに出さない。
 */
async function handleInteraction(req: IncomingMessage, options: ReceiverOptions): Promise<Reply> {
  const rawBody = await readSignedBody(req, options, INTERACTIONS_BODY_LIMIT_BYTES);
  if (!Buffer.isBuffer(rawBody)) return rawBody;

  const text = new URLSearchParams(rawBody.toString('utf8')).get('payload');
  const payload = text === null ? undefined : parseObject(Buffer.from(text, 'utf8'));
  if (payload === undefined) return BAD_REQUEST;

  const parsed = parseBlockActionsPayload(payload, options.allowedChannelId);
  if (parsed.kind === 'ignored') {
    options.logger.info('slack.interaction_ignored', { outcome: parsed.outcome, component: 'slack' });
    return OK_EMPTY;
  }
  if (parsed.kind === 'malformed') {
    // 形が誤っている項目の名前だけを残す（値・承認コードは出さない）。再送しても直らないので、200 で終える
    options.logger.error('slack.interaction_malformed', {
      problems: parsed.problems,
      outcome: 'invalid_request',
      component: 'slack'
    });
    return OK_EMPTY;
  }
  const { requestId } = parsed.decision;
  const startedAt = performance.now();
  try {
    await options.enqueueDecisionTask(parsed.decision);
    options.logger.info('slack.decision_enqueued', {
      requestId,
      durationMs: Math.round(performance.now() - startedAt),
      outcome: 'enqueued',
      component: 'slack'
    });
    return OK_EMPTY;
  } catch (error) {
    options.logger.error('slack.decision_enqueue_failed', {
      requestId,
      outcome: 'enqueue_failed',
      component: 'slack',
      error
    });
    return INTERNAL_ERROR;
  }
}

function route(req: IncomingMessage, options: ReceiverOptions): Promise<Reply> | Reply {
  const path = req.url?.split('?', 1)[0];
  if (req.method === 'GET' && path === '/health') {
    return { status: 200, body: { status: 'ok', version: options.version } };
  }
  if (req.method === 'POST' && path === '/slack/events') return handleSlackRequest(req, options);
  if (req.method === 'POST' && path === '/slack/interactions') return handleInteraction(req, options);
  return NOT_FOUND;
}

function send(req: IncomingMessage, res: ServerResponse, reply: Reply): void {
  // 相手がすでに切断している
  if (res.destroyed || res.writableEnded) return;
  // 応答の途中で失敗した。書き足すと例外になるので、切る
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = reply.body === undefined ? '' : JSON.stringify(reply.body);
  res.writeHead(reply.status, {
    ...(reply.body !== undefined && { 'content-type': 'application/json' }),
    'content-length': Buffer.byteLength(body),
    // 本文を読み終えていない接続は、使い回せない
    ...(!req.complete && { connection: 'close' })
  });
  res.end(body);
  // 届いている残りを読み捨てる。残したまま閉じると、応答が相手に届かないことがある
  if (!req.complete) req.resume();
}

/**
 * Slack の受け口の HTTP サーバーを組み立てる（まだ待ち受けない）。
 * `GET /health`・`POST /slack/events`・`POST /slack/interactions` だけに応答し、ほかは（決めたパスの別のメソッドも）404 を返す。
 * 投入に失敗したら 500 を返し、Slack の再送に任せる。10 秒以内に届き終わらないリクエストは、Node.js が 408 で断る。
 *
 * @param options - 署名の鍵・許可するチャンネル・投入する関数（依頼と操作）・ロガー。
 * @returns 呼び出し側が `listen` する {@link Server}。
 */
export function createReceiverServer(options: ReceiverOptions): Server {
  return createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, async (req, res) => {
    res.on('error', () => res.destroy());
    try {
      send(req, res, await route(req, options));
    } catch (error) {
      // 相手が途中で切断した。署名がなくても起こせるので、ログを増やさない（リクエストのログには残る）
      if (req.destroyed && !req.complete) return;
      options.logger.error('http.unhandled_error', { error });
      send(req, res, INTERNAL_ERROR);
    }
  });
}

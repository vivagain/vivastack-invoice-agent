/**
 * @module receiver/server
 * Slack の受け口の HTTP サーバー。署名を検証し、依頼を Cloud Tasks に入れて、すぐに応答する。
 * 停止した状態から 3 秒以内に応答するため、Express・Bolt・Google のライブラリを読み込まない。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { parseAppMentionEvent } from '../domain/slack-mention.ts';
import type { EnqueuePrepareTask } from '../services/tasks-rest.ts';
import type { Logger } from '../utils/logger.ts';
import { hasValidSlackSignatureHeaders, isSlackSignatureValid } from '../utils/slack-signature.ts';

const BODY_LIMIT_BYTES = 64 * 1024;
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
  logger: Logger;
}>;

type Reply = Readonly<{ status: number; body: Record<string, unknown> }>;

const OK: Reply = { status: 200, body: {} };
const BAD_REQUEST: Reply = { status: 400, body: { error: 'bad_request' } };
const UNAUTHORIZED: Reply = { status: 401, body: { error: 'unauthorized' } };
const NOT_FOUND: Reply = { status: 404, body: { error: 'not_found' } };
const TOO_LARGE: Reply = { status: 413, body: { error: 'payload_too_large' } };
const INTERNAL_ERROR: Reply = { status: 500, body: { error: 'internal_error' } };

/** 本文を上限まで読む。超えたら、残りを読まずに `undefined` を返す。 */
async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  if (Number(req.headers['content-length'] ?? 0) > BODY_LIMIT_BYTES) return undefined;
  const chunks: Buffer[] = [];
  let size = 0;
  // 途中でやめても接続を壊さない。413 を返してから閉じる
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_LIMIT_BYTES) return undefined;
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

async function handleSlackRequest(req: IncomingMessage, options: ReceiverOptions): Promise<Reply> {
  const timestamp = req.headers['x-slack-request-timestamp'];
  const signature = req.headers['x-slack-signature'];
  // 形と時刻が誤っていれば、本文を読まずに断る
  if (
    typeof timestamp !== 'string' ||
    typeof signature !== 'string' ||
    !hasValidSlackSignatureHeaders(timestamp, signature)
  ) {
    return rejectSignature(options.logger);
  }
  const rawBody = await readBody(req);
  if (rawBody === undefined) return TOO_LARGE;
  if (!isSlackSignatureValid(options.signingSecret, timestamp, signature, rawBody)) {
    return rejectSignature(options.logger);
  }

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

function route(req: IncomingMessage, options: ReceiverOptions): Promise<Reply> | Reply {
  const path = req.url?.split('?', 1)[0];
  if (req.method === 'GET' && path === '/health') {
    return { status: 200, body: { status: 'ok', version: options.version } };
  }
  if (req.method === 'POST' && path === '/slack/events') return handleSlackRequest(req, options);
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
  const body = JSON.stringify(reply.body);
  res.writeHead(reply.status, {
    'content-type': 'application/json',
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
 * `GET /health` と `POST /slack/events` だけに応答し、ほかは（決めたパスの別のメソッドも）404 を返す。
 * 投入に失敗したら 500 を返し、Slack の再送に任せる。10 秒以内に届き終わらないリクエストは、Node.js が 408 で断る。
 *
 * @param options - 署名の鍵・許可するチャンネル・投入する関数・ロガー。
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

/**
 * @module handlers/slack-events
 * Slack Events API（`/slack/events`）の署名検証、重複排除、および Cloud Tasks への非同期エンキューを担う Express ルーターを提供する。
 */
import {
  App,
  type Logger as BoltLogger,
  ExpressReceiver,
  HTTPReceiverDeferredRequestError,
  LogLevel,
  type ReceiverDispatchErrorHandlerArgs,
  type ReceiverProcessEventErrorHandlerArgs
} from '@slack/bolt';
import express, { type IRouter, type Response } from 'express';
import { type EventStore, isValidEventId } from '../services/firestore.ts';
import type { TaskEnqueuer } from '../services/tasks.ts';
import type { Logger } from '../utils/logger.ts';

const SLACK_EVENTS_PATH = '/slack/events';
const SLACK_BODY_LIMIT = '64kb';
const SLACK_TIMESTAMP_PATTERN = /^\d{1,12}$/;
const SLACK_SIGNATURE_PATTERN = /^v0=[0-9a-f]{64}$/;
const SLACK_TIMESTAMP_TOLERANCE_SECONDS = 300;
const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{1,32}$/;
const SLACK_TS_PATTERN = /^\d{1,16}\.\d{1,10}$/;
const MAX_TEXT_LENGTH = 4000;

class EnqueueInProgressError extends Error {
  readonly code = 'enqueue_in_progress';

  constructor() {
    super('Slack event enqueue already in progress');
    this.name = 'EnqueueInProgressError';
  }
}

class EnqueueTaskError extends Error {
  readonly code = 'enqueue_task_failed';

  constructor(cause: unknown) {
    super('Failed to enqueue prepare task', { cause });
    this.name = 'EnqueueTaskError';
  }
}

/** {@link createSlackEventsRouter} に渡す依存関係および設定オプション。 */
export type SlackEventsRouterOptions = Readonly<{
  /** Slack リクエスト署名検証用の Signing Secret。 */
  signingSecret: string;
  /** Slack Bot ユーザー OAuth トークン。 */
  botToken: string;
  /** 処理対象として許可する Slack チャンネル ID。 */
  allowedChannelId: string;
  /** イベントの重複排除とリース管理を行うストア。 */
  eventStore: EventStore;
  /** `prepare` タスクを投入するエンキューア。 */
  taskEnqueuer: TaskEnqueuer;
  /** 構造化ログ出力用のロガー。 */
  logger: Logger;
}>;

/**
 * `@slack/bolt` と `ExpressReceiver` に渡す安全ロガーを生成する。
 * 生引数には署名・本文・イベントが含まれうるため破棄し、固定イベント名のみ記録する（NFR-06）。
 *
 * @param logger - 出力先のアプリケーションロガー。
 * @returns Bolt 互換のロガーオブジェクト。
 */
export function createSafeBoltLogger(logger: Logger): BoltLogger {
  let level: LogLevel = LogLevel.WARN;
  return {
    debug: () => {},
    info: () => {},
    warn: () => {
      logger.warn('slack.bolt_warn', { component: 'slack' });
    },
    error: () => {
      logger.error('slack.bolt_error', { component: 'slack' });
    },
    setLevel: nextLevel => {
      level = nextLevel;
    },
    getLevel: () => level,
    setName: () => {}
  };
}

function writeJsonResponse(res: ReceiverDispatchErrorHandlerArgs['response'], status: number, errorCode: string): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: errorCode }));
}

/**
 * HTTP ステータスコードに対応する固定エラーコード文字列を返す。
 *
 * @param statusCode - 4xx または 5xx の HTTP ステータスコード。
 * @returns JSON レスポンスの `error` フィールドに設定する固定コード文字列。
 */
export function emptyErrorCode(statusCode: number): string {
  if (statusCode >= 500) return 'internal_error';
  if (statusCode === 413) return 'payload_too_large';
  if (statusCode === 401) return 'unauthorized';
  return 'bad_request';
}

/**
 * Slack リクエストのタイムスタンプおよび署名ヘッダの基本形式と許容時間幅を検証する。
 *
 * @param timestamp - `x-slack-request-timestamp` ヘッダ値。
 * @param signature - `x-slack-signature` ヘッダ値。
 * @param nowSec - 比較基準となる現在 UNIX 時刻（秒）。省略時は現在時刻を使用。
 * @returns ヘッダ形式とタイムスタンプ許容範囲（±300秒）を満たす場合 `true`。
 */
export function hasValidSlackSignatureHeaders(
  timestamp: unknown,
  signature: unknown,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  if (typeof timestamp !== 'string' || !SLACK_TIMESTAMP_PATTERN.test(timestamp)) return false;
  if (Math.abs(nowSec - Number(timestamp)) > SLACK_TIMESTAMP_TOLERANCE_SECONDS) return false;
  return typeof signature === 'string' && SLACK_SIGNATURE_PATTERN.test(signature);
}

function normalizeEmptyErrorResponses(router: IRouter): void {
  router.use(SLACK_EVENTS_PATH, (_req, res, next) => {
    const originalSend = res.send.bind(res);
    res.send = (body?: unknown): Response => {
      if (body === undefined && res.statusCode >= 400) {
        return res.json({ error: emptyErrorCode(res.statusCode) });
      }
      return originalSend(body);
    };
    next();
  });
}

function createDispatchErrorHandler(logger: Logger) {
  return async (args: ReceiverDispatchErrorHandlerArgs): Promise<void> => {
    if (args.error instanceof HTTPReceiverDeferredRequestError) {
      writeJsonResponse(args.response, 404, 'not_found');
      return;
    }
    logger.error('slack.dispatch_error', { component: 'slack', error: args.error });
    writeJsonResponse(args.response, 500, 'internal_error');
  };
}

function unwrapBoltError(error: unknown): unknown {
  if (typeof error === 'object' && error !== null && 'original' in error && error.original !== undefined) {
    return error.original;
  }
  return error;
}

function createProcessEventErrorHandler(logger: Logger) {
  return async (args: ReceiverProcessEventErrorHandlerArgs): Promise<boolean> => {
    const originalError = unwrapBoltError(args.error);
    if (args.response.headersSent) {
      logger.error('slack.post_ack_error', { component: 'slack', error: originalError });
      return false;
    }
    if (originalError instanceof EnqueueInProgressError) {
      writeJsonResponse(args.response, 503, 'service_unavailable');
      return true;
    }
    if (!(originalError instanceof EnqueueTaskError)) {
      logger.error('slack.process_error', { component: 'slack', error: originalError });
    }
    writeJsonResponse(args.response, 500, 'internal_error');
    return true;
  };
}

type ParsedAppMention =
  | {
      kind: 'ok';
      eventId: string;
      channelId: string;
      threadTs: string;
      messageTs: string;
      userId: string;
      text: string;
    }
  | { kind: 'ignored'; outcome: 'disallowed_channel' | 'ignored_event'; eventId?: string };

function parseAppMentionEvent(rawEventId: unknown, rawEvent: unknown, allowedChannelId: string): ParsedAppMention {
  const safeEventId = typeof rawEventId === 'string' && isValidEventId(rawEventId) ? rawEventId : undefined;
  const eventIdField = safeEventId !== undefined ? { eventId: safeEventId } : {};

  if (typeof rawEvent !== 'object' || rawEvent === null) {
    return { kind: 'ignored', outcome: 'ignored_event', ...eventIdField };
  }

  const rawChannel = 'channel' in rawEvent ? rawEvent.channel : undefined;
  const channelId = typeof rawChannel === 'string' ? rawChannel : undefined;
  if (channelId !== allowedChannelId) {
    return { kind: 'ignored', outcome: 'disallowed_channel', ...eventIdField };
  }

  const rawBotId = 'bot_id' in rawEvent ? rawEvent.bot_id : undefined;
  const rawSubtype = 'subtype' in rawEvent ? rawEvent.subtype : undefined;
  const rawUser = 'user' in rawEvent ? rawEvent.user : undefined;
  const rawTs = 'ts' in rawEvent ? rawEvent.ts : undefined;
  const rawThreadTs = 'thread_ts' in rawEvent ? rawEvent.thread_ts : undefined;
  const rawText = 'text' in rawEvent ? rawEvent.text : undefined;

  if (
    safeEventId === undefined ||
    rawBotId !== undefined ||
    rawSubtype !== undefined ||
    typeof rawUser !== 'string' ||
    !SLACK_USER_ID_PATTERN.test(rawUser) ||
    typeof rawTs !== 'string' ||
    !SLACK_TS_PATTERN.test(rawTs) ||
    (rawThreadTs !== undefined && (typeof rawThreadTs !== 'string' || !SLACK_TS_PATTERN.test(rawThreadTs))) ||
    typeof rawText !== 'string' ||
    rawText.trim().length === 0 ||
    rawText.length > MAX_TEXT_LENGTH
  ) {
    return { kind: 'ignored', outcome: 'ignored_event', ...eventIdField };
  }

  return {
    kind: 'ok',
    eventId: safeEventId,
    channelId,
    threadTs: rawThreadTs ?? rawTs,
    messageTs: rawTs,
    userId: rawUser,
    text: rawText
  };
}

async function handleAppMention(
  parsed: Extract<ParsedAppMention, { kind: 'ok' }>,
  options: Pick<SlackEventsRouterOptions, 'eventStore' | 'taskEnqueuer' | 'logger'>
): Promise<void> {
  const claim = await options.eventStore.claimSlackEvent(parsed.eventId, parsed.channelId);
  if (!claim.claimed) {
    if (claim.reason === 'enqueue_in_progress') {
      options.logger.warn('slack.enqueue_in_progress', {
        eventId: parsed.eventId,
        outcome: 'in_progress',
        component: 'slack'
      });
      throw new EnqueueInProgressError();
    }
    options.logger.info('slack.event_duplicate', {
      eventId: parsed.eventId,
      outcome: 'duplicate',
      component: 'slack'
    });
    return;
  }

  try {
    await options.taskEnqueuer.enqueuePrepareTask({
      eventId: parsed.eventId,
      channelId: parsed.channelId,
      threadTs: parsed.threadTs,
      messageTs: parsed.messageTs,
      requestedBy: parsed.userId,
      text: parsed.text
    });
  } catch (error) {
    try {
      await options.eventStore.markEventFailed(parsed.eventId, claim.leaseToken);
    } catch {
      // markEventFailed が失敗しても元エラーの 500 応答と ERROR ログを優先
    }
    options.logger.error('slack.enqueue_failed', {
      eventId: parsed.eventId,
      outcome: 'enqueue_failed',
      component: 'slack',
      error
    });
    throw new EnqueueTaskError(error);
  }

  try {
    const marked = await options.eventStore.markEventEnqueued(parsed.eventId, claim.leaseToken);
    if (!marked) {
      options.logger.warn('slack.enqueue_mark_failed', {
        eventId: parsed.eventId,
        component: 'slack'
      });
      return;
    }
  } catch (error) {
    options.logger.warn('slack.enqueue_mark_failed', {
      eventId: parsed.eventId,
      component: 'slack',
      error
    });
    return;
  }

  options.logger.info('slack.enqueued', {
    eventId: parsed.eventId,
    outcome: 'enqueued',
    component: 'slack'
  });
}

/**
 * `/slack/events` を処理する Express ルーターを生成する。
 * 署名ヘッダ検査・`@slack/bolt` による署名検証・許可チャンネル確認・Firestore リース取得・Cloud Tasks 投入までを行う。
 *
 * @param options - 署名シークレット・ストア・エンキューア等の設定オプション。
 * @returns Express アプリケーションにマウント可能なルーター。
 */
export function createSlackEventsRouter(options: SlackEventsRouterOptions): IRouter {
  const boltLogger = createSafeBoltLogger(options.logger);
  const router = express.Router();
  normalizeEmptyErrorResponses(router);
  router.post(SLACK_EVENTS_PATH, (req, res, next) => {
    if (!hasValidSlackSignatureHeaders(req.headers['x-slack-request-timestamp'], req.headers['x-slack-signature'])) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  });

  const receiver = new ExpressReceiver({
    signingSecret: options.signingSecret,
    processBeforeResponse: true,
    endpoints: SLACK_EVENTS_PATH,
    bodyLimit: SLACK_BODY_LIMIT,
    router,
    logger: boltLogger,
    logLevel: LogLevel.WARN,
    dispatchErrorHandler: createDispatchErrorHandler(options.logger),
    processEventErrorHandler: createProcessEventErrorHandler(options.logger),
    unhandledRequestHandler: args => {
      options.logger.error('slack.unhandled_timeout', { component: 'slack' });
      writeJsonResponse(args.response, 500, 'internal_error');
    }
  });

  const app = new App({
    authorize: async () => ({ botToken: options.botToken }),
    receiver,
    convoStore: false,
    processBeforeResponse: true,
    logger: boltLogger,
    logLevel: LogLevel.WARN,
    ignoreSelf: false
  });

  app.error(async error => {
    throw error;
  });

  app.event('app_mention', async ({ body, event }) => {
    const parsed = parseAppMentionEvent(body.event_id, event, options.allowedChannelId);
    if (parsed.kind === 'ignored') {
      options.logger.info('slack.event_ignored', {
        ...(parsed.eventId !== undefined && { eventId: parsed.eventId }),
        outcome: parsed.outcome,
        component: 'slack'
      });
      return;
    }
    await handleAppMention(parsed, options);
  });

  return receiver.router;
}

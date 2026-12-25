/**
 * @module utils/logger
 * Cloud Logging 互換の JSON 構造化ロガーを提供する。許可されたフィールドのみを実行時検証・マスキングした上で出力する（NFR-06）。
 */
import { type DestinationStream, pino } from 'pino';
import { INVALID, maskText, toSafeError } from './sanitize.ts';

const LOG_COMPONENTS = [
  'slack',
  'gemini',
  'sheets',
  'drive',
  'firestore',
  'tasks',
  'oidc',
  'prepare',
  'decision'
] as const;

/** ログの `component` フィールドに指定可能なコンポーネント識別子。 */
export type LogComponent = (typeof LOG_COMPONENTS)[number];

const LOG_OUTCOMES = [
  'stub',
  'accepted',
  'duplicate',
  'disallowed_channel',
  'ignored_channel',
  'ignored_event',
  'enqueued',
  'enqueue_failed',
  'preview_sent',
  'preview_unsaved',
  'clarification_sent',
  'usage_guidance',
  'already_handled',
  'post_ambiguous',
  'in_progress',
  'retryable_error',
  'terminal_failed',
  'post_unknown',
  'rejected',
  'invalid_request',
  'code_mismatch',
  'not_approver',
  'expired',
  'not_available',
  'ok',
  'error'
] as const;

/** ログの `outcome` フィールドに指定可能な処理結果コード。 */
export type LogOutcome = (typeof LOG_OUTCOMES)[number];

/** ログに出してよい項目。増やすときは NFR-06 の対象（宛先・担当者名・依頼文・本文・共有リンク・ファイル ID・秘密の値）でないことを確かめる */
export type LogFields = {
  requestId?: string;
  eventId?: string;
  customerId?: string;
  fileName?: string;
  targetMonth?: string;
  outcome?: LogOutcome;
  fileCount?: number;
  durationMs?: number;
  retryCount?: number;
  component?: LogComponent;
  appEnv?: string;
  recipientPolicy?: string;
  allowedRecipientCount?: number;
  approverPolicy?: string;
  port?: number;
  status?: number;
  signal?: string;
  problems?: readonly string[];
  error?: unknown;
};

/** 固定の名前だけを渡す（`config.invalid` など）。依頼文やエラーのメッセージを組み込まない */
export type EventName = `${string}.${string}`;

/** アプリケーション全体で使用する構造化ロガーインターフェース。 */
export type Logger = Record<'info' | 'warn' | 'error' | 'fatal', (event: EventName, fields?: LogFields) => void>;

const EVENT_NAME = /^(?=.{1,64}$)[a-z0-9_]+(?:\.[a-z0-9_]+)+$/;
const EVENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TARGET_MONTH = /^\d{4}-\d{2}$/;
const INVALID_EVENT = 'log.invalid_event';
const COMPONENT_SET: ReadonlySet<string> = new Set(LOG_COMPONENTS);
const OUTCOME_SET: ReadonlySet<string> = new Set(LOG_OUTCOMES);

const text = (value: unknown): string => (typeof value === 'string' ? maskText(value) : INVALID);
const eventId = (value: unknown): string => (typeof value === 'string' && EVENT_ID.test(value) ? value : INVALID);
const number = (value: unknown): number | string => (Number.isFinite(value) ? (value as number) : INVALID);
const texts = (value: unknown): string[] | string => (Array.isArray(value) ? value.map(text) : INVALID);
const targetMonth = (value: unknown): string =>
  typeof value === 'string' && TARGET_MONTH.test(value) ? value : INVALID;
const outcome = (value: unknown): string => (typeof value === 'string' && OUTCOME_SET.has(value) ? value : INVALID);
const component = (value: unknown): string => (typeof value === 'string' && COMPONENT_SET.has(value) ? value : INVALID);

/** 出力する項目名と、実行時に値の型を確かめて写す関数 */
const FIELDS = {
  requestId: ['request_id', text],
  eventId: ['event_id', eventId],
  customerId: ['customer_id', text],
  fileName: ['file_name', text],
  targetMonth: ['target_month', targetMonth],
  outcome: ['outcome', outcome],
  fileCount: ['file_count', number],
  durationMs: ['duration_ms', number],
  retryCount: ['retry_count', number],
  component: ['component', component],
  appEnv: ['app_env', text],
  recipientPolicy: ['recipient_policy', text],
  allowedRecipientCount: ['allowed_recipient_count', number],
  approverPolicy: ['approver_policy', text],
  port: ['port', number],
  status: ['status', number],
  signal: ['signal', text],
  problems: ['problems', texts],
  error: ['error', toSafeError]
} as const satisfies Record<keyof LogFields, readonly [string, (value: unknown) => unknown]>;

const SEVERITY: Readonly<Record<string, string>> = { info: 'INFO', warn: 'WARNING', error: 'ERROR', fatal: 'CRITICAL' };

/** 型を通らない値も防ぐため、実行時にも許可した項目と型だけを写す。ログの処理は例外を投げない */
function toOutput(fields: LogFields): Record<string, unknown> {
  try {
    return Object.fromEntries(
      Object.entries(FIELDS).flatMap(([key, [outputKey, convert]]) => {
        const value = fields[key as keyof LogFields];
        return value === undefined ? [] : [[outputKey, convert(value)]];
      })
    );
  } catch {
    return { fields: INVALID };
  }
}

const toMessage = (event: unknown): string =>
  typeof event === 'string' && EVENT_NAME.test(event) ? event : INVALID_EVENT;

/**
 * Cloud Logging 形式（`severity`・`message`・`time`）で構造化ログを出力する {@link Logger} を生成する。
 *
 * @param destination - ログの出力先ストリーム。省略時は標準出力へ書き出す。
 * @returns 生成された {@link Logger} インスタンス。
 */
export function createLogger(destination?: DestinationStream): Logger {
  const options = {
    base: null,
    messageKey: 'message',
    timestamp: () => `,"time":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ severity: SEVERITY[label] ?? 'DEFAULT' }) }
  };
  const output = destination ? pino(options, destination) : pino(options);
  return {
    info: (event, fields = {}) => output.info(toOutput(fields), toMessage(event)),
    warn: (event, fields = {}) => output.warn(toOutput(fields), toMessage(event)),
    error: (event, fields = {}) => output.error(toOutput(fields), toMessage(event)),
    fatal: (event, fields = {}) => output.fatal(toOutput(fields), toMessage(event))
  };
}

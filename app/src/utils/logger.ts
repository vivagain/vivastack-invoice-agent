import { type DestinationStream, pino } from 'pino';
import { INVALID, maskText, toSafeError } from './sanitize.ts';

/** ログに出してよい項目。増やすときは NFR-06 の対象（宛先・担当者名・依頼文・本文・共有リンク・ファイル ID・秘密の値）でないことを確かめる */
export type LogFields = {
  requestId?: string;
  customerId?: string;
  fileName?: string;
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

export type Logger = Record<'info' | 'warn' | 'error' | 'fatal', (event: EventName, fields?: LogFields) => void>;

const EVENT_NAME = /^(?=.{1,64}$)[a-z0-9_]+(?:\.[a-z0-9_]+)+$/;
const INVALID_EVENT = 'log.invalid_event';

const text = (value: unknown): string => (typeof value === 'string' ? maskText(value) : INVALID);
const number = (value: unknown): number | string => (Number.isFinite(value) ? (value as number) : INVALID);
const texts = (value: unknown): string[] | string => (Array.isArray(value) ? value.map(text) : INVALID);

/** 出力する項目名と、実行時に値の型を確かめて写す関数 */
const FIELDS = {
  requestId: ['request_id', text],
  customerId: ['customer_id', text],
  fileName: ['file_name', text],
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

/**
 * @module domain/slack-interaction
 * Slack のボタンの操作（`block_actions`）の形・チャンネル・ボタンの値を検査し、承認・拒否の判定に要る項目だけを取り出す。
 * 受け口が読み込むので、zod などの重いライブラリを import しない。
 */
import { APPROVAL_CODE_PATTERN } from './approval-code.ts';
import { isValidEventId } from './event-id.ts';

/** Slack のユーザー ID の形。受け口の検査と、本体の `decision` タスクの検査が同じものを使う。 */
export const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{1,32}$/;
/** Slack のメッセージの `ts` の形。受け口の検査と、本体の `decision` タスクの検査が同じものを使う。 */
export const SLACK_TS_PATTERN = /^\d{1,16}\.\d{1,10}$/;
const BUTTON_VALUE_SEPARATOR = '.';

/** ボタンの `action_id` と、判定の種類の対応。 */
const ACTIONS = { approve_invoice: 'approve', reject_invoice: 'reject' } as const;

/** 承認か拒否か。 */
export type DecisionAction = (typeof ACTIONS)[keyof typeof ACTIONS];

/**
 * 受け口が `decision` タスクに入れる項目（本体の `/internal/tasks/decision` の本文）。
 * 元のメッセージのブロック・`response_url`・`trigger_id` は入れない。`code` は、コードのない古いボタンのとき `null`。
 */
export type DecisionTaskPayload = Readonly<{
  requestId: string;
  code: string | null;
  action: DecisionAction;
  userId: string;
  channelId: string;
  messageTs: string;
}>;

/** `malformed` の `problems` に入れる、項目の固定の名前（値・承認コードは入れない）。 */
export type MalformedField = 'channel_id' | 'action_id' | 'user_id' | 'message_ts' | 'button_value';

/**
 * 検査を通った操作（`ok`）、処理しない理由（`ignored`）、または承認・拒否のボタンなのに項目の形が想定と違うもの（`malformed`）。
 * `malformed` は、Slack の仕様の変更や不具合の疑いがあるので、受け口が ERROR で残す。
 */
export type ParsedInteraction =
  | { kind: 'ok'; decision: DecisionTaskPayload }
  | { kind: 'ignored'; outcome: 'disallowed_channel' | 'ignored_event' }
  | { kind: 'malformed'; problems: readonly MalformedField[] };

const IGNORED: ParsedInteraction = { kind: 'ignored', outcome: 'ignored_event' };

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * ボタンの値を作る。Slack の上限（2,000 文字）に収まる。
 *
 * @param requestId - 承認依頼の ID（`approval_requests` の文書 ID）。
 * @param code - 承認コードの平文（承認用か拒否用のどちらか）。
 * @returns `{requestId}.{code}`。
 */
export const formatButtonValue = (requestId: string, code: string): string =>
  `${requestId}${BUTTON_VALUE_SEPARATOR}${code}`;

/** ボタンの値を、依頼 ID とコードに分ける。コードのない古い値（依頼 ID だけ）は `code: null`。形が誤っていれば `undefined`。 */
function parseButtonValue(value: unknown): { requestId: string; code: string | null } | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.split(BUTTON_VALUE_SEPARATOR);
  const [requestId, code] = parts;
  if (requestId === undefined || !isValidEventId(requestId)) return undefined;
  if (parts.length === 1) return { requestId, code: null };
  return parts.length === 2 && code !== undefined && APPROVAL_CODE_PATTERN.test(code) ? { requestId, code } : undefined;
}

const isDecisionActionId = (actionId: string): actionId is keyof typeof ACTIONS => Object.hasOwn(ACTIONS, actionId);

/**
 * `block_actions` のペイロードを検査し、承認・拒否の判定に要る項目だけを取り出す。
 * ボタンの値は `actions[0].value` から読む（元のメッセージの `message` のブロックは読まない）。
 *
 * 別の種類の操作・別のチャンネル・知らない `action_id` は `ignored`。許可したチャンネルの承認・拒否のボタンで、
 * ユーザー ID・`ts`・ボタンの値のどれかが誤っていれば `malformed`（`channel.id` と `action_id` を文字列として読めないときも）。
 *
 * @param rawPayload - JSON として読んだ `payload`（未検証）。
 * @param allowedChannelId - 操作を受け付けるチャンネル ID。
 * @returns 本体に伝える項目、無視する理由、または形が誤っている項目の名前。例外は投げない。
 */
export function parseBlockActionsPayload(rawPayload: unknown, allowedChannelId: string): ParsedInteraction {
  const payload = asRecord(rawPayload);
  if (payload?.type !== 'block_actions') return IGNORED;

  const channelId = asRecord(payload.channel)?.id;
  if (typeof channelId !== 'string') return { kind: 'malformed', problems: ['channel_id'] };
  if (channelId !== allowedChannelId) return { kind: 'ignored', outcome: 'disallowed_channel' };

  const action = Array.isArray(payload.actions) ? asRecord(payload.actions[0]) : undefined;
  const actionId = action?.action_id;
  if (typeof actionId !== 'string') return { kind: 'malformed', problems: ['action_id'] };
  if (!isDecisionActionId(actionId)) return IGNORED;

  const userId = asRecord(payload.user)?.id;
  const messageTs = asRecord(payload.container)?.message_ts ?? asRecord(payload.message)?.ts;
  const button = parseButtonValue(action?.value);
  const problems: MalformedField[] = [
    ...(typeof userId === 'string' && SLACK_USER_ID_PATTERN.test(userId) ? [] : (['user_id'] as const)),
    ...(typeof messageTs === 'string' && SLACK_TS_PATTERN.test(messageTs) ? [] : (['message_ts'] as const)),
    ...(button === undefined ? (['button_value'] as const) : [])
  ];
  if (problems.length > 0 || typeof userId !== 'string' || typeof messageTs !== 'string' || button === undefined) {
    return { kind: 'malformed', problems };
  }
  return { kind: 'ok', decision: { ...button, action: ACTIONS[actionId], userId, channelId, messageTs } };
}

/**
 * @module domain/slack-mention
 * Slack の `app_mention` イベントの形・送信者・チャンネルを検証する。
 */
import { isValidEventId } from './event-id.ts';

const SLACK_USER_ID_PATTERN = /^[UW][A-Z0-9]{1,32}$/;
const SLACK_TS_PATTERN = /^\d{1,16}\.\d{1,10}$/;
const MAX_TEXT_LENGTH = 4000;

/** 検証済みのメンション（`ok`）、または処理しない理由（`ignored`）。 */
export type ParsedAppMention =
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

/**
 * `app_mention` イベントを検証し、`prepare` タスクに必要な項目だけを取り出す。
 *
 * @param rawEventId - Slack の `event_id`（未検証）。
 * @param rawEvent - Slack の `event`（未検証）。
 * @param allowedChannelId - 処理を許可するチャンネル ID。
 * @returns 処理する依頼、または無視する理由。例外は投げない。
 */
export function parseAppMentionEvent(
  rawEventId: unknown,
  rawEvent: unknown,
  allowedChannelId: string
): ParsedAppMention {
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

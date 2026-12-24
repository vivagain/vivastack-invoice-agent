/**
 * @module domain/event-id
 * Slack の `event_id` を、Firestore の文書 ID と Cloud Tasks のタスク名に使える形かどうか検証する。
 */
const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FIRESTORE_RESERVED_ID_PATTERN = /^__.*__$/;

/**
 * Firestore ドキュメント ID として安全な Slack イベント ID かどうかを判定する。
 *
 * @param eventId - 検証対象のイベント ID。
 * @returns 許可文字・長さ範囲を満たし Firestore 予約形式（`__*__`）でない場合 `true`。
 */
export function isValidEventId(eventId: string): boolean {
  return EVENT_ID_PATTERN.test(eventId) && !FIRESTORE_RESERVED_ID_PATTERN.test(eventId);
}

/**
 * Slack イベント ID が有効であることを検証し、不正な場合は例外を投げる。
 *
 * @param eventId - 検証対象のイベント ID。
 * @throws {Error} {@link isValidEventId} が `false` を返す場合。
 */
export function assertValidEventId(eventId: string): void {
  if (!isValidEventId(eventId)) {
    throw new Error('Invalid eventId');
  }
}

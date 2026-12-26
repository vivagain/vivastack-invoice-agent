/**
 * @module services/invoice-locks
 * `invoice_locks` の文書の名前と読み方。承認の確定（`decision-store`）がロックを取り、送信の終わり（`send-store`）が外す。
 * 文書 ID は、請求書のキーなら `key_<キー>`、ファイルなら `file_<ファイル ID>`。中身は `{ requestId, lockedAt }`（持ち主の依頼の ID）。
 * 同じ請求書と同じファイルを、同時に 2 つの依頼が送らないための排他で、依頼ごとの排他（`send.leaseToken`）とは別である（D7）。
 */
import { isValidEventId } from '../domain/event-id.ts';

/** ロックのコレクション名。 */
export const INVOICE_LOCKS_COLLECTION = 'invoice_locks';

/**
 * 依頼のファイルが取るロックの文書 ID（請求書のキーとファイル ID の両方。重複なし）。
 *
 * @param files - 依頼のファイル（`fileId` と `invoiceKey` を持つもの）。
 * @returns 文書 ID の配列。
 */
export function lockIdsOf(files: readonly Readonly<{ fileId: string; invoiceKey: string }>[]): string[] {
  return [...new Set(files.flatMap(file => [`key_${file.invoiceKey}`, `file_${file.fileId}`]))];
}

/**
 * ロックの文書から、持ち主の依頼の ID を読む。
 *
 * @param data - 文書の中身（文書がなければ `undefined`）。
 * @returns 持ち主の依頼の ID。文書がない・形が誤っていれば `undefined`。
 */
export function lockOwnerOf(data: Record<string, unknown> | undefined): string | undefined {
  const owner = data?.requestId;
  return typeof owner === 'string' && isValidEventId(owner) ? owner : undefined;
}

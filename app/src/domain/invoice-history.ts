/**
 * @module domain/invoice-history
 * 請求書の送信履歴（`file_states`）から、プレビューの対象ファイルが「未送信・同じ内容を送信済み・訂正版・内容が変わった・結果不明」の
 * どれかを決める純粋なドメインモジュール。訂正版かどうかは、依頼文や LLM ではなく、請求書のキーとハッシュ値を履歴と比べて決める（FR-15）。
 */

/** 共有状態コードの一覧。型と、`services/` の Zod スキーマ（`z.enum`）の両方がここから作る。 */
export const SHARE_STATUSES = ['PRIVATE', 'PUBLIC', 'REVOKED', 'REVOKE_FAILED'] as const;

/** 共有状態コード。 */
export type ShareStatus = (typeof SHARE_STATUSES)[number];

/** 送信履歴の判定の一覧。型と、`services/` の Zod スキーマ（`z.enum`）の両方がここから作る。 */
export const SEND_HISTORIES = ['unsent', 'same_content', 'correction', 'content_changed', 'unknown_result'] as const;

/** 対象のファイルの送信履歴の判定。 */
export type SendHistory = (typeof SEND_HISTORIES)[number];

/** 請求書の採番（ファイル名の `{採番}`）の最大の桁数。16 桁以上は数値で正確に表せず、別の採番が同じ請求書のキーになりうる。 */
export const MAX_SEQUENCE_DIGITS = 15;

/**
 * 請求書のキー（`invoiceKeyOf`。例: `26-0731-1_cls`）の形。`file_states` に保存するので、この形は後から変えない。
 * 採番は {@link MAX_SEQUENCE_DIGITS} 桁まで。
 */
export const INVOICE_KEY_PATTERN = new RegExp(`^\\d{2}-\\d{4}-\\d{1,${MAX_SEQUENCE_DIGITS}}_[a-z0-9_-]+$`);

/** Drive の `sha256Checksum` の形（小文字 64 桁の 16 進）。 */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** 判定に使う送信履歴の 1 件。`file_states` の文書のうち、必要な項目だけを受ける（`services/` に依存しない）。 */
export type SendRecord = Readonly<{
  fileId: string;
  invoiceKey: string;
  lastSentAt: { toMillis(): number } | null;
  lastSendStatus: 'SENT' | 'SEND_UNKNOWN' | null;
  lastSentSha256: string | null;
  lastRequestId: string | null;
  shareStatus: ShareStatus;
  shareExpiresAt: string | null;
}>;

/** 判定の対象のファイル。`sha256` は Drive から取れなかったときや、ハッシュ値が要らない前月の案内では持たない。 */
export type HistoryTarget = Readonly<{ fileId: string; invoiceKey: string; sha256?: string }>;

/**
 * {@link resolveSendHistory} の結果。`last` は、判定に使った最後の送信の記録（なければ `null`。渡した記録そのもの）。
 * `otherRevokeFailed` は、対象のファイル以外で、ID かキーが合う記録のどれかに共有解除の失敗（`REVOKE_FAILED`）があるか
 * （送信を試みた記録に絞る前の、全記録を見る。最後の送信より前のものも含む）。
 */
export type SendHistoryResult<R extends SendRecord = SendRecord> = Readonly<{
  sendHistory: SendHistory;
  last: R | null;
  otherRevokeFailed: boolean;
}>;

/** 文字列を UTF-16 のコード単位の順で比べる（実行環境のロケールに依存しない）。 */
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** 最後の送信を選ぶ並び。新しい送信が先で、同時刻はファイル ID の降順（文字コードの順）にして、入力の並びと実行環境に依存させない。 */
const byNewestSend = (a: SendRecord, b: SendRecord): number =>
  (b.lastSentAt?.toMillis() ?? 0) - (a.lastSentAt?.toMillis() ?? 0) || compareCodeUnits(b.fileId, a.fileId);

/**
 * 対象のファイルの送信履歴を判定する。
 * ファイル ID か請求書のキーが合う記録のうち、送信を試みたもの（`lastSendStatus` と `lastSentAt` がある）で、`lastSentAt` が最も新しいものを
 * 「最後の送信」とし、次の順に決める：最後が `SEND_UNKNOWN` なら結果不明（訂正版とはみなさない）、ハッシュ値が同じなら同じ内容、
 * キーが同じでハッシュ値が違えば訂正版、ID だけが同じでハッシュ値が違えば内容が変わった。
 * 記録にハッシュ値がない、または対象のハッシュ値が不明なときは、同じ内容とはみなさない。
 * あわせて、対象のファイル以外の関連する記録に `REVOKE_FAILED` があるかを `otherRevokeFailed` に返す（判定とは独立）。
 *
 * @param file - 対象のファイル（ID・請求書のキー・任意のハッシュ値）。
 * @param records - ID またはキーで集めた `file_states` の記録（関係のないものが混ざってもよい）。`SendRecord` を満たす型なら何でもよく、`last` にはその型で返る。
 * @returns 判定と、判定に使った最後の送信の記録と、ほかのファイルの共有解除の失敗の有無。
 */
export function resolveSendHistory<R extends SendRecord>(
  file: HistoryTarget,
  records: readonly R[]
): SendHistoryResult<R> {
  const related = records.filter(r => r.fileId === file.fileId || r.invoiceKey === file.invoiceKey);
  const otherRevokeFailed = related.some(r => r.fileId !== file.fileId && r.shareStatus === 'REVOKE_FAILED');
  const last = related.filter(r => r.lastSendStatus !== null && r.lastSentAt !== null).sort(byNewestSend)[0] ?? null;
  if (last === null) return { sendHistory: 'unsent', last, otherRevokeFailed };
  if (last.lastSendStatus === 'SEND_UNKNOWN') return { sendHistory: 'unknown_result', last, otherRevokeFailed };
  if (file.sha256 !== undefined && last.lastSentSha256 === file.sha256) {
    return { sendHistory: 'same_content', last, otherRevokeFailed };
  }
  if (last.invoiceKey === file.invoiceKey) return { sendHistory: 'correction', last, otherRevokeFailed };
  return { sendHistory: 'content_changed', last, otherRevokeFailed };
}

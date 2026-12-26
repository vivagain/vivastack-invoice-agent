/**
 * @module services/gmail-contract
 * Gmail の部品の契約（型・エラー・時間の上限）。送信のサービス（`send-service.ts`）はこれだけを import し、Google のライブラリを読む実体（`gmail.ts`）には依存しない
 * （実体は `index.ts` が渡す）。
 */

/** Gmail の 1 回の呼び出しの上限（ミリ秒）。送信の処理の時間の配分（`send-service.ts`）はこの値を前提にする。 */
export const GMAIL_CALL_TIMEOUT_MS = 15_000;

/**
 * 失敗の種類。
 * - `auth_expired`：トークンの更新が `invalid_grant`、または Gmail が 401。認可のやり直しが要る。
 * - `not_found`：404（下書きがない）。
 * - `failed`：それ以外（時間切れ・通信断・5xx・429・403・400 など）。
 */
export type GmailFailureKind = 'auth_expired' | 'not_found' | 'failed';

/**
 * 下書き送信（`sendDraft`）の失敗の分類。
 * - `auth_expired`：401 / `invalid_grant`。この回は送られていない（確定拒否）。認可切れとして戻す。
 * - `rate_limited`：429。この回は送られていない（確定拒否・再試行可能）。`outcomeUnclear` を前の値に戻して再試行する。
 * - `definitive_rejection`：400・403。この回は送られていない（確定拒否・非再試行）。`outcomeUnclear` を前の値に戻して戻す。
 * - `not_found`：404。下書きがない。`SEND_UNKNOWN` へ進む。
 * - `unclear_failure`：408・5xx・時間切れ・通信断・不正応答など。送られたかが不明。`outcomeUnclear` を立てたまま再試行する。
 */
export type GmailSendFailureClass =
  'auth_expired' | 'rate_limited' | 'definitive_rejection' | 'not_found' | 'unclear_failure';

/** Gmail の呼び出しの失敗。値（宛先・トークン・本文）は持たない。`status` は HTTP の状態（応答がなければ `undefined`）。 */
export class GmailError extends Error {
  readonly kind: GmailFailureKind;
  readonly status: number | undefined;

  constructor(kind: GmailFailureKind, status?: number) {
    super(`Gmail request failed (${kind})`);
    this.name = 'GmailError';
    this.kind = kind;
    this.status = status;
  }
}

/**
 * {@link GmailClient.sendDraft} が投げた {@link GmailError} を、確定拒否（非再試行／再試行可能）・404・不明な一時失敗へ分類する。
 *
 * @param error - `sendDraft` が投げた {@link GmailError}。
 * @returns {@link GmailSendFailureClass}。
 */
export function classifyGmailSendFailure(error: GmailError): GmailSendFailureClass {
  if (error.kind === 'auth_expired') return 'auth_expired';
  if (error.kind === 'not_found') return 'not_found';
  if (error.status === 429) return 'rate_limited';
  if (error.status === 400 || error.status === 403) return 'definitive_rejection';
  return 'unclear_failure';
}

/** Gmail の部品。 */
export type GmailClient = Readonly<{
  /**
   * トークンの持ち主のアドレス（`getProfile`）。差出人にする（トークンと差出人が食い違わない）。
   *
   * @returns 素のアドレス。
   * @throws {GmailError} 失敗したとき、またはアドレスが素の形でないとき。
   */
  getSenderAddress: () => Promise<string>;
  /**
   * 下書きを 1 つ作る。呼び出しは 1 回だけ（再試行しない。応答が失われても、下書きができていることがある）。
   *
   * @param raw - base64url の MIME メッセージ。
   * @returns 下書きの ID。
   * @throws {GmailError} 失敗したとき、または ID の形が不正なとき。
   */
  createDraft: (raw: string) => Promise<string>;
  /**
   * 下書きの有無を確かめる（`format: 'minimal'`）。呼び出しは 1 回だけ（自動再試行しない）。
   *
   * @param draftId - 下書きの ID。
   * @returns 確認できた下書きの ID。
   * @throws {GmailError} 失敗したとき（`not_found`＝下書きがない、`auth_expired`＝認可切れを含む）、または ID の形が不正・不一致のとき。
   */
  getDraft: (draftId: string) => Promise<string>;
  /**
   * 下書きを送信する。呼び出しは 1 回だけ（自動再試行しない）。
   *
   * @param draftId - 下書きの ID。
   * @returns 送信された Gmail メッセージ ID。
   * @throws {GmailError} 失敗したとき（{@link classifyGmailSendFailure} で分類）、または ID の形が不正なとき。
   */
  sendDraft: (draftId: string) => Promise<string>;
  /**
   * 下書きを削除する。呼び出しは 1 回だけ。
   *
   * @param draftId - 下書きの ID。
   * @throws {GmailError} 失敗したとき（`not_found`＝下書きがない、を含む）、または ID の形が不正なとき。
   */
  deleteDraft: (draftId: string) => Promise<void>;
}>;

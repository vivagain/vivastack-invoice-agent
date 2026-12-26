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
 * - `failed`：それ以外（時間切れ・通信断・5xx・429・403 など）。続けて再試行してよい。
 */
export type GmailFailureKind = 'auth_expired' | 'not_found' | 'failed';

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
   * 下書きを削除する。呼び出しは 1 回だけ。
   *
   * @param draftId - 下書きの ID。
   * @throws {GmailError} 失敗したとき（`not_found`＝下書きがない、を含む）、または ID の形が不正なとき。
   */
  deleteDraft: (draftId: string) => Promise<void>;
}>;

/**
 * @module services/drive-share-contract
 * Google Drive の公開・解除の部品の契約（型・エラー・時間の上限）。送信のサービス（`send-service.ts`・`send-runner.ts`）は
 * これだけを import し、Google のライブラリを読む実体（`drive-share.ts`）には依存しない（実体は `index.ts` が渡す）。
 */

/** Drive の権限操作 1 回の呼び出しの上限（ミリ秒）。送信の処理の時間の配分（`send-runner.ts`）はこの値を前提にする。 */
export const DRIVE_SHARE_CALL_TIMEOUT_MS = 15_000;

/**
 * 失敗の種類。
 * - `forbidden`：403（利用の制限を除く）。親フォルダから継承した権限の削除（`cannotDeletePermission`）や共有権限の喪失（`insufficientFilePermissions`）。再試行しても消せない。
 * - `not_found`：404。ファイルまたは権限が見つからない。
 * - `failed`：それ以外（時間切れ・通信断・5xx・429・利用の制限の 403・応答の契約違反・削除後も `anyone` が残っているなど）。再試行できる。
 */
export type DriveShareFailureKind = 'forbidden' | 'not_found' | 'failed';

/** Drive の公開・解除の失敗。値（ファイル ID・権限 ID・URL・トークン）は持たない。`status` は HTTP の状態（応答がなければ `undefined`）。 */
export class DriveShareError extends Error {
  readonly kind: DriveShareFailureKind;
  readonly status: number | undefined;

  constructor(kind: DriveShareFailureKind, status?: number) {
    super(`Drive share request failed (${kind})`);
    this.name = 'DriveShareError';
    this.kind = kind;
    this.status = status;
  }
}

/** `anyone` 権限の概要。 */
export type DriveAnyonePermission = Readonly<{
  id: string;
  role?: string;
  allowFileDiscovery?: boolean;
}>;

/** Drive の公開・解除の部品。 */
export type DriveShareClient = Readonly<{
  /**
   * ファイルの `anyone` 権限の一覧（親フォルダから継承したものを含む）を取得する。
   *
   * @param fileId - Drive のファイル ID。
   * @returns `anyone` 権限の一覧（なければ空配列）。
   * @throws {DriveShareError} 取得に失敗したとき、または応答の形が不正なとき。
   */
  listAnyone: (fileId: string) => Promise<readonly DriveAnyonePermission[]>;
  /**
   * ファイルを「リンクを知っている全員（閲覧者・検索不可）」として公開する。すでに `anyone` 権限があるときも 200（冪等）。
   *
   * @param fileId - Drive のファイル ID。
   * @throws {DriveShareError} 公開に失敗したとき。
   */
  publish: (fileId: string) => Promise<void>;
  /**
   * ファイルの `anyone` 権限をすべて削除し、直後の `permissions.list` で `anyone` がなくなったことを確かめる（404 だけでは成功としない）。
   * 初回の `permissions.list` で `anyone` がなければ削除は呼ばずに成功とする。
   *
   * @param fileId - Drive のファイル ID。
   * @throws {DriveShareError} 権限の削除や一覧の確認に失敗したとき（`forbidden`・`not_found`・`failed`）。
   */
  unpublish: (fileId: string) => Promise<void>;
}>;

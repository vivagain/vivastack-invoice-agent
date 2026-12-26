/**
 * @module services/share-revoker
 * Drive の共有解除・`file_states` 更新・`send_logs` 更新をまとめて行う再利用可能な共有解除部品
 * （Phase 5 スライス 11 の訂正版旧ファイル解除、および Phase 6 の日次解除バッチで共通利用する）。
 */
import { jstIsoDateTime } from '../utils/jst-date.ts';
import type { Logger } from '../utils/logger.ts';
import { type DriveShareClient, DriveShareError } from './drive-share-contract.ts';
import type { FileState } from './firestore.ts';
import type { SendLogShareUpdate, SendLogWriter } from './send-log.ts';
import type { FileShareExpected, FileShareStore } from './send-store.ts';

/** {@link ShareRevoker.revokeFiles} の実行結果。 */
export type ShareRevokeResult = Readonly<{
  /** Drive の共有解除と `file_states` の `'REVOKED'` 更新に成功したファイル。 */
  revokedFiles: readonly FileState[];
  /** Drive の共有解除または `file_states` 更新に失敗したファイル（`REVOKE_FAILED` 対象）。 */
  failedFiles: readonly FileState[];
  /** 事前検証（`canRevokeFile`）や `unpublish` 失敗時の競合・非公開により解除をスキップしたファイル。 */
  skippedFiles: readonly FileState[];
  /** `unpublish` 実行後に `file_states` が `'stale'`（他送信が上書き済み）だったファイル。後続送信の有効リンク誤解除の可能性を示す。 */
  staleAfterUnpublishFiles: readonly FileState[];
  /** 処理継続ガード（`canContinue`）が `false`（または失敗）を返したため未処理のまま残したファイル。 */
  deferredFiles: readonly FileState[];
  /** `send_logs` の更新が成功したか（更新対象がなければ `true`）。失敗時は非致命として `false` を返す。 */
  logUpdated: boolean;
  /** `send_logs` の更新に失敗した件数（`logUpdated` が `true` なら `0`、失敗時は更新対象だった件数）。 */
  logUpdateFailedCount: number;
}>;

/** {@link ShareRevoker.revokeFiles} の呼び出しオプション。 */
export type ShareRevokeCallOptions = Readonly<{
  /** ログ相関用の任意のリクエスト ID（`invoice_locks` の除外には使わない）。 */
  requestId?: string;
  /**
   * 進行中ロックの判定で除外する自依頼のリクエスト ID。
   * ログ相関用の {@link ShareRevokeCallOptions.requestId} とは分離しており、未指定時はすべてのアクティブなロックを競合とみなす（Phase 6 日次バッチ向け）。
   */
  excludeLockRequestId?: string;
  /** 各ファイルの解除直前に呼ぶ継続ガード。`false` または例外時は残りの解除を打ち切り `deferredFiles` に返す。 */
  canContinue?: () => Promise<boolean>;
}>;

/** 再利用可能な共有解除サービス。 */
export type ShareRevoker = Readonly<{
  /**
   * 指定されたファイル一覧の Drive `anyone` 権限を直列で解除し、`file_states` を `'REVOKED'`（失敗時は `'REVOKE_FAILED'`）へ更新し、
   * 最後に `send_logs` の該当行を 1 回の `batchUpdate` で更新する。
   * 各ファイルの直前で事前検証（`canRevokeFile`）と継続ガード（`canContinue`）を確認し、1 件の失敗で残りのファイル処理を止めず、`send_logs` 更新の失敗でも例外を投げない。
   *
   * @param targets - 共有解除対象の `file_states`（同一 `fileId` の重複は除く）。
   * @param callOptions - ログ相関用リクエスト ID・ロック除外 ID・任意の継続ガード（{@link ShareRevokeCallOptions}）。
   * @returns 解除成功・失敗・スキップ・`unpublish` 後 stale・未処理ファイル一覧と `send_logs` 更新結果（{@link ShareRevokeResult}）。
   */
  revokeFiles: (targets: readonly FileState[], callOptions?: ShareRevokeCallOptions) => Promise<ShareRevokeResult>;
}>;

/** {@link createShareRevoker} の依存関係。 */
export type ShareRevokerOptions = Readonly<{
  driveShare: Pick<DriveShareClient, 'unpublish'>;
  fileShareStore: FileShareStore;
  sendLog: Pick<SendLogWriter, 'updateShareStatuses'>;
  logger: Logger;
  /** 現在時刻（テスト差し替え用）。 */
  clock?: () => Date;
}>;

type OneFileOutcome =
  | { kind: 'revoked'; logUpdate: SendLogShareUpdate }
  | { kind: 'failed'; logUpdate?: SendLogShareUpdate }
  | { kind: 'skipped' }
  | { kind: 'stale_after_unpublish' }
  | { kind: 'already_revoked' };

/**
 * {@link ShareRevoker} を生成する。
 *
 * @param options - Drive 共有クライアント・Firestore 共有状態ストア・`send_logs` ライター・ロガー・時計。
 * @returns {@link ShareRevoker} 実装オブジェクト。
 */
export function createShareRevoker(options: ShareRevokerOptions): ShareRevoker {
  const { driveShare, fileShareStore, sendLog, logger, clock = () => new Date() } = options;

  function warnAttempt(
    component: 'drive' | 'firestore',
    error: unknown,
    requestId: string | undefined,
    problems?: readonly string[]
  ): void {
    logger.warn('send.attempt_failed', {
      ...(requestId !== undefined && { requestId }),
      outcome: 'retryable_error',
      component,
      ...(problems !== undefined && { problems }),
      error
    });
  }

  function warnSkipped(reason: string, requestId: string | undefined): void {
    logger.warn('send.old_revoke_skipped', {
      ...(requestId !== undefined && { requestId }),
      outcome: 'in_progress',
      component: 'firestore',
      problems: [reason]
    });
  }

  async function handleUnpublishFailure(
    file: FileState,
    expected: FileShareExpected,
    unpublishError: unknown,
    requestId: string | undefined
  ): Promise<OneFileOutcome> {
    const driveProblems = unpublishError instanceof DriveShareError ? [unpublishError.kind] : undefined;
    try {
      const updated = await fileShareStore.updateFileShareStatus({
        fileId: file.fileId,
        shareStatus: 'REVOKE_FAILED',
        expected
      });
      if (updated === 'already_revoked') return { kind: 'already_revoked' };
      warnAttempt('drive', unpublishError, requestId, driveProblems);
      if (updated === 'stale' || updated === 'not_public') {
        warnSkipped(updated === 'stale' ? 'stale_file_state' : 'not_public', requestId);
        return { kind: 'skipped' };
      }
      if (updated === 'missing') return { kind: 'failed' };
    } catch (storeError) {
      warnAttempt('drive', unpublishError, requestId, driveProblems);
      warnAttempt('firestore', storeError, requestId);
      return { kind: 'failed' };
    }
    return { kind: 'failed', logUpdate: { fileId: file.fileId, shareStatus: 'REVOKE_FAILED' } };
  }

  async function markRevoked(
    file: FileState,
    expected: FileShareExpected,
    requestId: string | undefined
  ): Promise<OneFileOutcome> {
    const now = clock();
    try {
      const updated = await fileShareStore.updateFileShareStatus({
        fileId: file.fileId,
        shareStatus: 'REVOKED',
        revokedAt: now,
        expected
      });
      if (updated === 'stale') {
        warnSkipped('stale_file_state', requestId);
        return { kind: 'stale_after_unpublish' };
      }
      if (updated === 'not_public') {
        warnSkipped('not_public', requestId);
        return { kind: 'skipped' };
      }
      if (updated === 'missing') return { kind: 'failed' };
      return {
        kind: 'revoked',
        logUpdate: { fileId: file.fileId, shareStatus: 'REVOKED', revokedAt: jstIsoDateTime(now) }
      };
    } catch (storeError) {
      warnAttempt('firestore', storeError, requestId);
      return { kind: 'failed' };
    }
  }

  async function revokeOneFile(
    file: FileState,
    requestId: string | undefined,
    excludeLockRequestId: string | undefined
  ): Promise<OneFileOutcome> {
    const expected: FileShareExpected = {
      lastRequestId: file.lastRequestId,
      lastSentAtMillis: file.lastSentAt?.toMillis() ?? null
    };
    try {
      const allowed = await fileShareStore.canRevokeFile({
        fileId: file.fileId,
        invoiceKey: file.invoiceKey,
        expected,
        ...(excludeLockRequestId !== undefined && { excludeRequestId: excludeLockRequestId })
      });
      if (!allowed) {
        warnSkipped('cannot_revoke', requestId);
        return { kind: 'skipped' };
      }
    } catch (checkError) {
      warnAttempt('firestore', checkError, requestId);
      return { kind: 'failed' };
    }

    try {
      await driveShare.unpublish(file.fileId);
    } catch (unpublishError) {
      return handleUnpublishFailure(file, expected, unpublishError, requestId);
    }

    return markRevoked(file, expected, requestId);
  }

  async function canProcessNext(canContinue: (() => Promise<boolean>) | undefined): Promise<boolean> {
    if (canContinue === undefined) return true;
    try {
      return await canContinue();
    } catch {
      return false;
    }
  }

  async function syncSendLog(
    logUpdates: readonly SendLogShareUpdate[],
    requestId: string | undefined
  ): Promise<boolean> {
    if (logUpdates.length === 0) return true;
    try {
      await sendLog.updateShareStatuses(logUpdates);
      return true;
    } catch (error) {
      logger.warn('send.log_failed', {
        ...(requestId !== undefined && { requestId }),
        outcome: 'retryable_error',
        component: 'sheets',
        error
      });
      return false;
    }
  }

  async function revokeFiles(
    targets: readonly FileState[],
    callOptions?: ShareRevokeCallOptions
  ): Promise<ShareRevokeResult> {
    const uniqueTargets = [...new Map(targets.map(file => [file.fileId, file])).values()];
    if (uniqueTargets.length === 0) {
      return {
        revokedFiles: [],
        failedFiles: [],
        skippedFiles: [],
        staleAfterUnpublishFiles: [],
        deferredFiles: [],
        logUpdated: true,
        logUpdateFailedCount: 0
      };
    }

    const { requestId, excludeLockRequestId, canContinue } = callOptions ?? {};
    const revokedFiles: FileState[] = [];
    const failedFiles: FileState[] = [];
    const skippedFiles: FileState[] = [];
    const staleAfterUnpublishFiles: FileState[] = [];
    const deferredFiles: FileState[] = [];
    const logUpdates: SendLogShareUpdate[] = [];

    for (let index = 0; index < uniqueTargets.length; index++) {
      const file = uniqueTargets[index];
      if (file === undefined) continue;
      if (!(await canProcessNext(canContinue))) {
        deferredFiles.push(...uniqueTargets.slice(index));
        break;
      }
      const outcome = await revokeOneFile(file, requestId, excludeLockRequestId);
      if (outcome.kind === 'revoked') {
        revokedFiles.push(file);
        logUpdates.push(outcome.logUpdate);
      } else if (outcome.kind === 'failed') {
        failedFiles.push(file);
        if (outcome.logUpdate !== undefined) logUpdates.push(outcome.logUpdate);
      } else if (outcome.kind === 'stale_after_unpublish') {
        staleAfterUnpublishFiles.push(file);
      } else if (outcome.kind === 'skipped') {
        skippedFiles.push(file);
      }
    }

    const logUpdated = await syncSendLog(logUpdates, requestId);
    return {
      revokedFiles,
      failedFiles,
      skippedFiles,
      staleAfterUnpublishFiles,
      deferredFiles,
      logUpdated,
      logUpdateFailedCount: logUpdated ? 0 : logUpdates.length
    };
  }

  return { revokeFiles };
}

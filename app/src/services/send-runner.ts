/**
 * @module services/send-runner
 * 送信のタスク（`/internal/tasks/send`）で排他を取れた 1 回分の進行
 * （`CHECKING` → `DRAFTED` → `PUBLISHING` → `SENDING` → `SENT_SAVED` → `SENT`、および `ROLLING_BACK` → `FAILED`／`SEND_UNKNOWN`）を実行する。
 * 通知文面・プレビュー更新の組み立ては `send-messages.ts` へ分離している。
 */
import { Timestamp } from '@google-cloud/firestore';
import { buildThreadNotice, bulletOf } from '../domain/preview-formatter.ts';
import { addDays, jstDate } from '../utils/jst-date.ts';
import type { Logger } from '../utils/logger.ts';
import { buildRawMessage } from '../utils/mime.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import { DRIVE_SHARE_CALL_TIMEOUT_MS, type DriveShareClient, DriveShareError } from './drive-share-contract.ts';
import type { ApprovalRequest, FileState, SendPhase } from './firestore.ts';
import { classifyGmailSendFailure, GMAIL_CALL_TIMEOUT_MS, type GmailClient, GmailError } from './gmail-contract.ts';
import {
  type Ending,
  FAILURES,
  isDraftUnconfirmed,
  isFailureReason,
  type MailContent,
  type Stop
} from './send-messages.ts';
import type {
  SaveSentResult,
  SendClaim,
  SendFailureReason,
  SendFileShareState,
  SendPatch,
  SendStore
} from './send-store.ts';
import type { SlackPoster } from './slack-poster.ts';

/** 排他を取れた回数の上限（`CHECKING`・`DRAFTED`・`PUBLISHING`・`SENDING`）。この回の処理で一時的な失敗が続いたら、`FAILED`（または「戻す順番」）にする。 */
const MAX_ATTEMPTS = 4;
/**
 * 「戻す順番」（`ROLLING_BACK`）および `SENT_SAVED` 記録補完の上限。送信のキューは、最後の実行まで続く
 * （最初の実行から 0・60・180・420・720・1020・1320 秒で 7 回。`infra/README.md`）。
 */
const MAX_ROLLBACK_ATTEMPTS = 7;
/** 承認の確定から、この時間を過ぎた依頼は送らない（Cloud Tasks の再試行は、最長でも約 40 分で終わる）。 */
const STALE_AFTER_MS = 45 * 60_000;
/** 排他を取ってから、外に影響する操作をしてよい時間（排他は 330 秒。1 リクエストの上限は 300 秒）。 */
const PROCESSING_DEADLINE_MS = 240_000;
/** Firestore の 1 回の保存・確認の上限（`firestore.ts` の既定の 2 秒）。時間の配分に使う。 */
const FIRESTORE_CALL_LIMIT_MS = 2000;
/**
 * 外に影響する操作（下書きの作成・取得・送信・削除、Drive の一覧・公開・解除）を始めるときに、処理の期限まで残っていなければならない時間。
 * 1 ファイルの解除（`permissions.list` → `delete` → `list` の直列 3 回。1 回 15 秒）と、続く保存・確認（1 回 2 秒の上限が 3 回）と、
 * 余裕（4 秒）を足したもの（55 秒）。送信（`sendDraft` 15 秒 + `saveSent` 2 回 4 秒 + 確認・保存 4 秒 = 23 秒）も、
 * 確定拒否後の削除（15 秒 + 保存）も、この内に収まる。残りが足りなければ、始めずに 503 にして、排他を外す。
 */
export const OUTWARD_RESERVE_MS = 3 * DRIVE_SHARE_CALL_TIMEOUT_MS + 3 * FIRESTORE_CALL_LIMIT_MS + 4000;
/**
 * 送信前の照合（履歴の読み直しと Drive の確認）の全体の上限。処理の期限（240 秒）から、続く操作の分（{@link OUTWARD_RESERVE_MS}）と、
 * 確認・保存の Firestore の呼び出し分（20 秒）を引く（165 秒）。
 */
const RECONCILE_LIMIT_MS = PROCESSING_DEADLINE_MS - OUTWARD_RESERVE_MS - 20_000;
const RECONCILE_TIMEOUT_MESSAGE = 'Send reconciliation timeout';
/** メールの差出人の表示名（PRD）。アドレスは `getProfile` で取る（D11）。 */
const SENDER_NAME = '株式会社VivaStack';

// 時間の配分上、下書きの作成・送信（2 * 15s + 3 * 2s + 4s = 40s）も公開の予約（55s）の内にあることを型・定数で保証
const _GMAIL_RESERVE_CHECK: number = 2 * GMAIL_CALL_TIMEOUT_MS;
void _GMAIL_RESERVE_CHECK;

/** 送信のタスクの結果。 */
export type SendOutcome = 'sent' | 'failed' | 'busy' | 'retryable_error' | 'abandoned' | 'ignored';

/** 排他・処理の期限が自分のものでなくなったことを表す（何も書かずに、503 で終える）。 */
class LeaseLostError extends Error {
  constructor() {
    super('The send lease is no longer held');
    this.name = 'LeaseLostError';
  }
}

/** 1 回目の送信前照合の結果。問題なければ `file_states` のマップを返す（`wasPublic` 判定で再利用する）。 */
export type ReconcileResult =
  | Readonly<{ stop: Stop; fileStatesById?: undefined }>
  | Readonly<{ stop?: undefined; fileStatesById: ReadonlyMap<string, FileState> }>;

/** この回の保存を反映した今の進行状態（`claim.send` は、この回の保存の前の値）。 */
type RunState = {
  leaseHeld: boolean;
  phase: SendPhase;
  shareExpiresAt: string | null;
  draftId: string | null;
  draftDeleted: boolean;
  draftCreateAttempts: number;
  failureReason: string | null;
  files: readonly SendFileShareState[] | null;
  outcomeUnclear: boolean;
  sendAttemptedAt: Timestamp | null;
  finalRollbackAttempted: boolean;
  sentCompleted: boolean;
};

/** {@link runClaimedSend} が使う依存関係。 */
export type SendRunnerDeps = Readonly<{
  sendStore: SendStore;
  gmail: GmailClient;
  driveShare: DriveShareClient;
  slackPoster: Pick<SlackPoster, 'postThreadMessage'>;
  shareTtlDays: number;
  logger: Logger;
  clock: () => Date;
  failureReasonOf: (request: ApprovalRequest) => SendFailureReason | undefined;
  reconcile: (request: ApprovalRequest) => Promise<ReconcileResult>;
  checkDriveFiles: (request: ApprovalRequest) => Promise<Stop | undefined>;
  getFileStates: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, FileState>>;
  buildMail: (request: ApprovalRequest, shareExpiresAt: string) => MailContent | undefined;
  concludeEnding: (request: ApprovalRequest, ending: Ending) => Promise<SendOutcome>;
  concludeSent: (
    request: ApprovalRequest,
    leaseToken: string,
    options: { logDraftUnconfirmed?: boolean; finalAttempt?: boolean; deadline: Date }
  ) => Promise<SendOutcome>;
}>;

/**
 * 排他を取れた 1 回の送信処理を実行する。503 で終えるすべての道で `finally` により自分の排他を外す。
 *
 * @param claim - 排他取得済みの請求情報。
 * @param deps - ストア・クライアント・ロガー・照合などの依存関数。
 * @returns {@link SendOutcome}。
 */
export async function runClaimedSend(
  claim: Extract<SendClaim, { kind: 'claimed' }>,
  deps: SendRunnerDeps
): Promise<SendOutcome> {
  const {
    sendStore,
    gmail,
    driveShare,
    slackPoster,
    shareTtlDays,
    logger,
    clock,
    failureReasonOf,
    reconcile,
    checkDriveFiles,
    getFileStates,
    buildMail,
    concludeEnding,
    concludeSent
  } = deps;
  const { request, send, leaseToken } = claim;
  const { requestId } = request;
  const now = clock();
  const deadline = new Date(now.getTime() + PROCESSING_DEADLINE_MS);
  const guard = { requestId, leaseToken, deadline };
  const state: RunState = {
    leaseHeld: true,
    phase: send.phase,
    shareExpiresAt: send.shareExpiresAt,
    draftId: send.draftId,
    draftDeleted: send.draftDeletedAt !== null,
    draftCreateAttempts: send.draftCreateAttempts,
    failureReason: send.failureReason,
    files: send.files,
    outcomeUnclear: send.outcomeUnclear,
    sendAttemptedAt: send.sendAttemptedAt,
    finalRollbackAttempted: false,
    sentCompleted: false
  };

  /** 排他と処理の期限を確かめて `send` を書く。自分の排他でなくなっていれば、何も書かずに例外にする。 */
  async function save(patch: SendPatch): Promise<void> {
    if ((await sendStore.patchSend(guard, patch)) === 'lease_lost') throw new LeaseLostError();
  }

  /** 外に影響する操作の直前の確認。残りの時間が足りなければ、始めずに例外にする。 */
  async function ensureLease(): Promise<void> {
    if (!(await sendStore.hasLease(guard, OUTWARD_RESERVE_MS))) throw new LeaseLostError();
  }

  /** 終わりの状態（既定 `FAILED`）にして排他とロックを外し、知らせる。 */
  async function fail(
    { reason, changedFileIds = [], problems }: Stop,
    status: Ending['status'] = 'FAILED',
    revokeOutcome: { revokeFailedFileIds?: readonly string[]; revokedFileIds?: readonly string[] } = {}
  ): Promise<SendOutcome> {
    const revokeFailedFileIds = revokeOutcome.revokeFailedFileIds ?? [];
    const revokedFileIds = revokeOutcome.revokedFileIds ?? [];
    const saved = await sendStore.failAndUnlock({
      requestId,
      leaseToken,
      reason,
      deadline,
      status,
      ...(changedFileIds.length > 0 && { changedFileIds }),
      ...(revokeFailedFileIds.length > 0 && { revokeFailedFileIds }),
      ...(revokedFileIds.length > 0 && { revokedFileIds })
    });
    if (saved === 'lease_lost') {
      logger.warn('send.lease_lost', { requestId, outcome: 'in_progress', component: 'send' });
      return 'retryable_error';
    }
    state.leaseHeld = false;
    const { level, event } = FAILURES[reason];
    logger[level](event, {
      requestId,
      retryCount: send.attempts,
      ...(problems !== undefined && { problems }),
      outcome: 'terminal_failed',
      component: 'send'
    });
    if (revokeFailedFileIds.length > 0) {
      logger.error('send.revoke_failed', {
        requestId,
        retryCount: send.attempts,
        fileCount: revokeFailedFileIds.length,
        outcome: 'terminal_failed',
        component: 'send'
      });
    }
    const draftUnconfirmed = isDraftUnconfirmed(state.draftCreateAttempts, state.draftId);
    if (draftUnconfirmed) {
      logger.warn('send.draft_unconfirmed', {
        requestId,
        retryCount: send.attempts,
        outcome: 'terminal_failed',
        component: 'send'
      });
    }
    const updatedRequest: ApprovalRequest = {
      ...request,
      send: {
        ...send,
        phase: state.phase,
        shareExpiresAt: state.shareExpiresAt,
        draftId: state.draftId,
        draftCreateAttempts: state.draftCreateAttempts,
        failureReason: reason,
        changedFileIds: [...changedFileIds],
        files: state.files !== null ? [...state.files] : null,
        revokeFailedFileIds: [...revokeFailedFileIds],
        outcomeUnclear: state.outcomeUnclear,
        sendAttemptedAt: state.sendAttemptedAt
      }
    };
    return concludeEnding(updatedRequest, {
      status,
      reason,
      changedFileIds,
      shareKeptOnUnknown: status === 'SEND_UNKNOWN' && state.files !== null,
      draftLeft: status === 'FAILED' && state.draftId !== null && !state.draftDeleted,
      draftUnconfirmed,
      revokeFailedFileIds
    });
  }

  /** 送られたかが分からない終わり方（`SEND_UNKNOWN`）。 */
  const endUnknown = (reason: 'draft_missing' | 'send_unconfirmed' = 'draft_missing'): Promise<SendOutcome> =>
    fail({ reason }, 'SEND_UNKNOWN');

  /**
   * 下書きを消す。戻す順番の全 3 分類に従う：
   * - 不明な試行がある（`state.outcomeUnclear === true`）：
   *   - 404 は前の記録の有無によらず `missing`（`SEND_UNKNOWN`）。
   *   - 401（`auth_expired`）も 503 で再試行する（例外を投げ、7 回目上限で `SEND_UNKNOWN`）。
   * - 送信未試行／確定拒否のみ（`state.outcomeUnclear === false`）：
   *   - 404 で前の記録（`send.draftDeleteAttemptedAt`）があれば自分で消したとみなし `'deleted'`。
   *   - 404 で前の記録がなければ `draft_missing` を先に保存して `'missing'`（`SEND_UNKNOWN`）。
   *   - 401（`auth_expired`）は `'left'`（消さずに共有解除へ進み、残った下書きの片付けを人に頼む）。
   */
  async function deleteDraft(id: string): Promise<'deleted' | 'left' | 'missing'> {
    await ensureLease();
    await save({ draftDeleteAttempted: true });
    try {
      await gmail.deleteDraft(id);
    } catch (error) {
      if (!(error instanceof GmailError)) throw error;
      if (error.kind === 'auth_expired') {
        if (state.outcomeUnclear) throw error;
        logger.error('send.draft_left', { requestId, outcome: 'error', component: 'send' });
        return 'left';
      }
      if (error.kind !== 'not_found') throw error;
      if (state.outcomeUnclear || send.draftDeleteAttemptedAt === null) {
        await save({ failureReason: 'draft_missing', changedFileIds: [] });
        state.failureReason = 'draft_missing';
        return 'missing';
      }
    }
    await save({ draftDeleted: true });
    state.draftDeleted = true;
    return 'deleted';
  }

  /**
   * `wasPublic: false` のファイルだけを直列で解除し、`permissions.list` で消えたことを確かめる。
   * 403（`forbidden`）はそのファイルだけ `revokeFailed` に記録し、残りのファイルの解除を続ける。
   * 一時的な失敗は全ファイルを試したあとに例外にする（7 回目なら、未解除のファイルをすべて `REVOKE_FAILED` にする）。
   */
  async function unpublishFiles(allowTransientFailure: boolean): Promise<{
    revokeFailedFileIds: readonly string[];
    revokedFileIds: readonly string[];
    hadTransientFailure: boolean;
  }> {
    const targets = (state.files ?? []).filter(file => !file.wasPublic);
    const revokedFileIds: string[] = [];
    const permanentFailedIds: string[] = [];
    const transientFailedIds: string[] = [];
    let transientError: unknown;

    for (const target of targets) {
      await ensureLease();
      try {
        await driveShare.unpublish(target.fileId);
        revokedFileIds.push(target.fileId);
      } catch (error) {
        if (error instanceof LeaseLostError) throw error;
        if (error instanceof DriveShareError && error.kind === 'forbidden') {
          permanentFailedIds.push(target.fileId);
          continue;
        }
        transientFailedIds.push(target.fileId);
        transientError ??= error;
      }
    }

    if (transientFailedIds.length > 0 && !allowTransientFailure) {
      throw transientError;
    }

    return {
      revokeFailedFileIds: [...permanentFailedIds, ...transientFailedIds],
      revokedFileIds,
      hadTransientFailure: transientFailedIds.length > 0
    };
  }

  /** 「戻す順番」：`ROLLING_BACK` を保存 → 下書きを消す → `wasPublic: false` のファイルを解除 → 終わりの状態にしてロックを外す → 知らせて記録する。 */
  async function rollback(stop: Stop, finalAttempt = false): Promise<SendOutcome> {
    if (state.outcomeUnclear && state.draftId === null) {
      return endUnknown('draft_missing');
    }
    if (finalAttempt) state.finalRollbackAttempted = true;
    if (state.phase !== 'ROLLING_BACK') {
      await save({ phase: 'ROLLING_BACK', failureReason: stop.reason, changedFileIds: stop.changedFileIds ?? [] });
      state.phase = 'ROLLING_BACK';
      state.failureReason = stop.reason;
    }
    let hadTransientFailure = false;
    if (state.draftId !== null && !state.draftDeleted) {
      try {
        if ((await deleteDraft(state.draftId)) === 'missing') return endUnknown('draft_missing');
      } catch (error) {
        if (!finalAttempt || error instanceof LeaseLostError) throw error;
        // 7 回目の上限で不明な試行があり、下書きを消せないときは共有を残して SEND_UNKNOWN
        if (state.outcomeUnclear) {
          await save({ failureReason: 'send_unconfirmed', changedFileIds: [] });
          state.failureReason = 'send_unconfirmed';
          return endUnknown('send_unconfirmed');
        }
        hadTransientFailure = true;
        logger.warn('send.attempt_failed', {
          requestId,
          retryCount: send.attempts,
          outcome: 'retryable_error',
          component: 'send',
          ...(error instanceof GmailError && { problems: [error.kind] }),
          error
        });
      }
    }
    const revokeOutcome = await unpublishFiles(finalAttempt);
    const finalStop =
      hadTransientFailure || revokeOutcome.hadTransientFailure
        ? { ...stop, reason: 'retries_exhausted' as const }
        : stop;
    return fail(finalStop, 'FAILED', revokeOutcome);
  }

  /**
   * 期限（共有の有効期限）を 1 回だけ保存し、メールを組み立て、下書きを作って ID を保存する（送信の順番の 5）。
   * 作らずに中止するときは、その内容を返す（リンクが欠けている・Gmail の認可が切れている）。
   */
  async function createDraft(): Promise<Stop | undefined> {
    const shareExpiresAt = send.shareExpiresAt ?? addDays(jstDate(now), shareTtlDays);
    const mail = buildMail(request, shareExpiresAt);
    if (mail === undefined) return { reason: 'email_incomplete' };
    if (send.shareExpiresAt === null) {
      await save({ shareExpiresAt });
      state.shareExpiresAt = shareExpiresAt;
    }
    await ensureLease();
    try {
      const address = await gmail.getSenderAddress();
      await save({ draftCreateAttempts: state.draftCreateAttempts + 1 });
      state.draftCreateAttempts += 1;
      const id = await gmail.createDraft(buildRawMessage({ from: { name: SENDER_NAME, address }, ...mail }));
      await save({ draftId: id, phase: 'DRAFTED' });
      state.draftId = id;
      state.phase = 'DRAFTED';
    } catch (error) {
      if (!(error instanceof GmailError) || error.kind !== 'auth_expired') throw error;
      if (state.draftCreateAttempts > send.draftCreateAttempts) {
        await save({ draftCreateAttempts: send.draftCreateAttempts });
        state.draftCreateAttempts = send.draftCreateAttempts;
      }
      return { reason: 'gmail_auth_expired' };
    }
    return undefined;
  }

  /** 送信前から人が共有していたファイル（`file_states` がなし/`PRIVATE` で Drive に `anyone` がある）をスレッドに知らせる。 */
  async function notifyUnexpectedPublicShare(files: readonly ApprovalRequest['files'][number][]): Promise<void> {
    const text = [
      '⚠️ 送信前から「リンクを知っている全員」に共有されているファイルがありました（システムが共有した記録がありません）。人が共有したものとみなし、送信後も共有を残します。不要であれば送信後に手動で共有を解除してください。',
      ...files.map(file => bulletOf(file.fileName))
    ].join('\n');
    try {
      await slackPoster.postThreadMessage({
        channelId: request.channelId,
        threadTs: request.threadTs,
        ...buildThreadNotice([request.requestedBy, ...(request.approvedBy === null ? [] : [request.approvedBy])], text)
      });
    } catch (error) {
      logger.warn('send.notice_failed', { requestId, outcome: 'retryable_error', component: 'send', error });
    }
  }

  /**
   * 最初の公開の前に 1 回だけ `wasPublic` を決めて保存し（`PUBLISHING` へ進める）、各ファイルを直列に公開する（送信の順番の 6）。
   * 再試行では保存済みの `state.files` を使い、Drive を見直して `wasPublic` を上書きしない。
   */
  async function publishFiles(fileStatesById?: ReadonlyMap<string, FileState>): Promise<void> {
    if (state.files === null) {
      const states = fileStatesById ?? (await getFileStates(request.files.map(file => file.fileId)));
      const resolved: SendFileShareState[] = [];
      const unexpectedPublic: ApprovalRequest['files'][number][] = [];
      for (const file of request.files) {
        await ensureLease();
        const anyone = await driveShare.listAnyone(file.fileId);
        if (anyone.length === 0) {
          resolved.push({ fileId: file.fileId, wasPublic: false });
          continue;
        }
        const status = states.get(file.fileId)?.shareStatus;
        if (status === 'PUBLIC') {
          resolved.push({ fileId: file.fileId, wasPublic: true });
        } else if (status === 'REVOKE_FAILED' || status === 'REVOKED') {
          resolved.push({ fileId: file.fileId, wasPublic: false });
        } else {
          resolved.push({ fileId: file.fileId, wasPublic: true });
          unexpectedPublic.push(file);
        }
      }
      if (unexpectedPublic.length > 0) {
        logger.warn('send.unexpected_public_share', {
          requestId,
          fileCount: unexpectedPublic.length,
          outcome: 'in_progress',
          component: 'drive'
        });
        await notifyUnexpectedPublicShare(unexpectedPublic);
      }
      await save({ files: resolved, phase: 'PUBLISHING' });
      state.files = resolved;
      state.phase = 'PUBLISHING';
    }

    for (const file of state.files) {
      await ensureLease();
      await driveShare.publish(file.fileId);
    }
  }

  /** 戻すための残り時間を残した上限で照合処理を実行する。 */
  async function runWithRemainingLimit<T>(fn: () => Promise<T>): Promise<T> {
    const remainingForCheck = deadline.getTime() - clock().getTime() - OUTWARD_RESERVE_MS - FIRESTORE_CALL_LIMIT_MS;
    if (remainingForCheck <= 0) throw new LeaseLostError();
    return runWithTimeout(Math.min(RECONCILE_LIMIT_MS, remainingForCheck), RECONCILE_TIMEOUT_MESSAGE, fn);
  }

  /** 公開後の 2 回目の照合（送信の順番の 7）。戻すための残り時間を残した上限で打ち切る。 */
  const reconcileSecond = (): Promise<Stop | undefined> => runWithRemainingLimit(() => checkDriveFiles(request));

  /**
   * 送信の実行（送信の順番の 8〜11）。
   * 直前確認 → `SENDING`・`sendAttemptedAt`・`outcomeUnclear: true` を保存（失敗したら送らない）→ `sendDraft` →
   * 応答分類に応じて `saveSent`（失敗時は 1 回だけリトライ）／`SEND_UNKNOWN`／`outcomeUnclear` を前の値に戻してロールバックまたは 503／503 再試行。
   */
  async function executeSend(): Promise<SendOutcome> {
    if (state.draftId === null) {
      return endUnknown('draft_missing');
    }
    await ensureLease();
    const prevOutcomeUnclear = state.outcomeUnclear;
    await save({ phase: 'SENDING', sendAttempted: true, outcomeUnclear: true });
    state.phase = 'SENDING';
    state.outcomeUnclear = true;
    state.sendAttemptedAt ??= Timestamp.fromDate(clock());

    let gmailMessageId: string;
    try {
      gmailMessageId = await gmail.sendDraft(state.draftId);
    } catch (error) {
      if (!(error instanceof GmailError)) throw error;
      const failureClass = classifyGmailSendFailure(error);
      if (failureClass === 'not_found') {
        await save({ failureReason: 'draft_missing', changedFileIds: [] });
        state.failureReason = 'draft_missing';
        return endUnknown('draft_missing');
      }
      if (failureClass === 'unclear_failure') {
        throw error;
      }
      // 400・401・403・429 は確定拒否（この回は送られていない）。outcomeUnclear をこの回の前の値に戻す
      await save({ outcomeUnclear: prevOutcomeUnclear });
      state.outcomeUnclear = prevOutcomeUnclear;
      if (failureClass === 'rate_limited') {
        throw error;
      }
      if (failureClass === 'auth_expired') {
        return rollback({ reason: 'gmail_auth_expired' });
      }
      return rollback({ reason: 'gmail_rejected' });
    }

    // 送信成功（200）：成功を 1 トランザクションで保存する。失敗したら同じ処理の中で 1 回だけやり直し、だめなら 503
    state.sentCompleted = true;
    let savedResult: SaveSentResult;
    try {
      savedResult = await sendStore.saveSent({ requestId, leaseToken, gmailMessageId, deadline });
    } catch {
      savedResult = await sendStore.saveSent({ requestId, leaseToken, gmailMessageId, deadline });
    }
    if (savedResult.kind === 'lease_lost') {
      throw new LeaseLostError();
    }
    state.phase = 'SENT_SAVED';
    state.outcomeUnclear = false;
    const outcome = await concludeSent(savedResult.request, leaseToken, {
      logDraftUnconfirmed: true,
      finalAttempt: false,
      deadline
    });
    if (outcome === 'sent') state.leaseHeld = false;
    return outcome;
  }

  /** 上限の回数に達して失敗が続いたときの終わり方。上限に達していなければ `undefined`（503 で、次の回に任せる）。 */
  async function giveUp(): Promise<SendOutcome | undefined> {
    if (send.attempts < (state.phase === 'ROLLING_BACK' ? MAX_ROLLBACK_ATTEMPTS : MAX_ATTEMPTS)) return undefined;
    try {
      if (state.failureReason === 'draft_missing') return await endUnknown('draft_missing');
      if (state.failureReason === 'send_unconfirmed') return await endUnknown('send_unconfirmed');
      if (state.phase === 'ROLLING_BACK') {
        if (state.finalRollbackAttempted) return undefined;
        return await rollback({ reason: 'retries_exhausted', changedFileIds: send.changedFileIds }, true);
      }
      return state.phase === 'DRAFTED' || state.phase === 'PUBLISHING' || state.phase === 'SENDING'
        ? await rollback({ reason: 'retries_exhausted' })
        : await fail({ reason: 'retries_exhausted' });
    } catch (failError) {
      logger.warn('send.fail_unsaved', {
        requestId,
        retryCount: send.attempts,
        outcome: 'retryable_error',
        component: 'send',
        error: failError
      });
      return undefined;
    }
  }

  try {
    if (state.phase === 'SENT_SAVED') {
      // 送信成功後は 45 分を過ぎていても記録と知らせだけを行う
      const outcome = await concludeSent({ ...request, send }, leaseToken, {
        finalAttempt: send.attempts >= MAX_ROLLBACK_ATTEMPTS,
        deadline
      });
      if (outcome === 'sent') state.leaseHeld = false;
      return outcome;
    }
    if (
      (state.phase === 'ROLLING_BACK' || state.phase === 'SENDING') &&
      (state.failureReason === 'draft_missing' || state.failureReason === 'send_unconfirmed')
    ) {
      return await endUnknown(state.failureReason);
    }
    const stale = now.getTime() - send.startedAt.toMillis() >= STALE_AFTER_MS;
    if (stale && (state.draftId !== null || state.files !== null)) {
      logger.error('send.stale_abandoned', { requestId, outcome: 'error', component: 'send' });
      return 'abandoned';
    }
    if (state.phase === 'ROLLING_BACK') {
      const reason = send.failureReason;
      const isFinal = send.attempts >= MAX_ROLLBACK_ATTEMPTS;
      return await rollback(
        {
          reason: reason !== null && isFailureReason(reason) ? reason : 'retries_exhausted',
          changedFileIds: send.changedFileIds
        },
        isFinal
      );
    }
    if (state.phase === 'SENDING') {
      if (state.outcomeUnclear) {
        if (state.draftId === null) return await endUnknown('draft_missing');
        await ensureLease();
        try {
          await gmail.getDraft(state.draftId);
        } catch (error) {
          if (error instanceof GmailError && error.kind === 'not_found') {
            await save({ failureReason: 'draft_missing', changedFileIds: [] });
            state.failureReason = 'draft_missing';
            return await endUnknown('draft_missing');
          }
          throw error;
        }
      }
      const reason = failureReasonOf(request);
      if (reason !== undefined) return await rollback({ reason });
      const check = await runWithRemainingLimit(() => reconcile(request));
      if (check.stop !== undefined) return await rollback(check.stop);
      return await executeSend();
    }

    const reason = stale ? 'stale_request' : failureReasonOf(request);
    if (reason !== undefined) {
      return await (state.phase === 'CHECKING' ? fail({ reason }) : rollback({ reason }));
    }
    const firstCheck = await runWithTimeout(RECONCILE_LIMIT_MS, RECONCILE_TIMEOUT_MESSAGE, () => reconcile(request));
    if (firstCheck.stop !== undefined) {
      return await (state.phase === 'CHECKING' ? fail(firstCheck.stop) : rollback(firstCheck.stop));
    }
    const fileStatesById = firstCheck.fileStatesById;

    if (state.phase === 'CHECKING') {
      const refused = await createDraft();
      if (refused !== undefined) return await fail(refused);
    }
    await publishFiles(fileStatesById);
    const secondStop = await reconcileSecond();
    if (secondStop !== undefined) return await rollback(secondStop);
    return await executeSend();
  } catch (error) {
    if (error instanceof LeaseLostError) {
      logger.warn('send.lease_lost', { requestId, outcome: 'in_progress', component: 'send' });
      return 'retryable_error';
    }
    logger.warn('send.attempt_failed', {
      requestId,
      retryCount: send.attempts,
      outcome: 'retryable_error',
      component: 'send',
      ...((error instanceof GmailError || error instanceof DriveShareError) && { problems: [error.kind] }),
      error
    });
    if (state.sentCompleted) {
      // 送信成功後の保存が 2 回とも失敗した場合、ロールバックせず 503 で次回の drafts.get 404 -> SEND_UNKNOWN へ委ねる
      return 'retryable_error';
    }
    return (state.leaseHeld ? await giveUp() : undefined) ?? 'retryable_error';
  } finally {
    if (state.leaseHeld) {
      await sendStore.release(requestId, leaseToken).catch((error: unknown) => {
        logger.warn('send.release_failed', { requestId, outcome: 'error', component: 'send', error });
      });
    }
  }
}

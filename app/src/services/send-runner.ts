/**
 * @module services/send-runner
 * 送信のタスク（`/internal/tasks/send`）で排他を取れた 1 回分の進行（`CHECKING` → `DRAFTED` → `PUBLISHING` → `ROLLING_BACK` → 終わりの状態）を実行する。
 * `send-service.ts` から実行状態（{@link RunState}）と進行の関数群を切り出したモジュール。
 */
import { buildThreadNotice, bulletOf } from '../domain/preview-formatter.ts';
import { addDays, jstDate } from '../utils/jst-date.ts';
import type { EventName, Logger } from '../utils/logger.ts';
import { buildRawMessage } from '../utils/mime.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import { DRIVE_SHARE_CALL_TIMEOUT_MS, type DriveShareClient, DriveShareError } from './drive-share-contract.ts';
import type { ApprovalRequest, FileState, SendPhase } from './firestore.ts';
import { GMAIL_CALL_TIMEOUT_MS, type GmailClient, GmailError } from './gmail-contract.ts';
import type { SendClaim, SendFailureReason, SendFileShareState, SendPatch, SendStore } from './send-store.ts';
import type { SlackPoster } from './slack-poster.ts';

/** 排他を取れた回数の上限（`CHECKING`・`DRAFTED`・`PUBLISHING`）。この回の処理で一時的な失敗が続いたら、`FAILED`（`DRAFTED`・`PUBLISHING` は「戻す順番」）にする。 */
const MAX_ATTEMPTS = 4;
/**
 * 「戻す順番」（`ROLLING_BACK`）の上限。送信のキューは、最後の実行まで続く（最初の実行から 0・60・180・420・720・1020・1320 秒で 7 回。`infra/README.md`）。
 * 戻す途中でやめると、下書きや公開やロックが残るので、7 回目まで続ける。
 */
const MAX_ROLLBACK_ATTEMPTS = 7;
/** 承認の確定から、この時間を過ぎた依頼は送らない（Cloud Tasks の再試行は、最長でも約 40 分で終わる）。 */
const STALE_AFTER_MS = 45 * 60_000;
/** 排他を取ってから、外に影響する操作をしてよい時間（排他は 330 秒。1 リクエストの上限は 300 秒）。 */
const PROCESSING_DEADLINE_MS = 240_000;
/** Firestore の 1 回の保存・確認の上限（`firestore.ts` の既定の 2 秒）。時間の配分に使う。 */
const FIRESTORE_CALL_LIMIT_MS = 2000;
/**
 * 外に影響する操作（下書きの作成・削除、Drive の一覧・公開・解除）を始めるときに、処理の期限まで残っていなければならない時間。
 * 1 ファイルの解除（`permissions.list` → `delete` → `list` の直列 3 回。1 回 15 秒）と、続く保存・確認（1 回 2 秒の上限が 3 回）と、
 * 余裕（4 秒）を足したもの（55 秒）。下書きの作成（Gmail 2 回 30 秒 + 保存 3 回 6 秒 + 余裕 4 秒 = 40 秒）と公開（15 秒）もこの内に収まる。
 * 残りが足りなければ、始めずに 503 にして、排他を外す。
 */
const OUTWARD_RESERVE_MS = 3 * DRIVE_SHARE_CALL_TIMEOUT_MS + 3 * FIRESTORE_CALL_LIMIT_MS + 4000;
/**
 * 送信前の照合（履歴の読み直しと Drive の確認）の全体の上限。処理の期限（240 秒）から、続く操作の分（{@link OUTWARD_RESERVE_MS}）と、
 * 確認・保存の Firestore の呼び出し分（20 秒）を引く（165 秒）。4 回目の処理でも、照合に上限まで掛かった後の呼び出しと保存が、
 * 期限（240 秒）の内に終わり、`FAILED` または `ROLLING_BACK` を保存できる。
 * 上限を過ぎても、始めた読み取りは裏で終わるまで続く（結果は捨てる）。照合に書き込みを足すときは、signal で止めること。
 */
const RECONCILE_LIMIT_MS = PROCESSING_DEADLINE_MS - OUTWARD_RESERVE_MS - 20_000;
const RECONCILE_TIMEOUT_MESSAGE = 'Send reconciliation timeout';
/** メールの差出人の表示名（PRD）。アドレスは `getProfile` で取る（D11）。 */
const SENDER_NAME = '株式会社VivaStack';

// 時間の配分上、下書きの作成（2 * 15s + 3 * 2s + 4s = 40s）も公開の予約（55s）の内にあることを型・定数で保証
const _GMAIL_RESERVE_CHECK: number = 2 * GMAIL_CALL_TIMEOUT_MS;
void _GMAIL_RESERVE_CHECK;

/** 送信のタスクの結果。 */
export type SendOutcome = 'failed' | 'busy' | 'retryable_error' | 'abandoned' | 'ignored';

/** 中止の内容。`changedFileIds` は照合で違いのあったファイル、`problems` はログに残す固定の違いの種類。 */
export type Stop = Readonly<{
  reason: SendFailureReason;
  changedFileIds?: readonly string[];
  problems?: readonly string[];
}>;

/** 組み立て済みの送信メール内容。 */
export type MailContent = Readonly<{
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  body: string;
}>;

/** 終わりの状態（`FAILED`・`SEND_UNKNOWN`）の内容。知らせと `send_logs` の記録の両方を、これから作る。 */
export type Ending = Readonly<{
  status: 'FAILED' | 'SEND_UNKNOWN';
  /** 固定の理由コード。手で片付けたものなど、分からないときは `null`。 */
  reason: string | null;
  changedFileIds: readonly string[];
  /** 公開に進んだ後に `SEND_UNKNOWN` となり、Drive の共有を維持している（手動での確認・解除を案内する）。 */
  shareKeptOnUnknown: boolean;
  /** 下書きを消せずに残っている（人が片付ける）。 */
  draftLeft: boolean;
  /** ID の分からない下書きが残っている可能性がある（{@link isDraftUnconfirmed}）。 */
  draftUnconfirmed: boolean;
  /** 戻す途中で共有を解除できなかったファイルの ID（`REVOKE_FAILED`）。 */
  revokeFailedFileIds: readonly string[];
}>;

type Failure = Readonly<{ level: 'info' | 'warn' | 'error'; event: EventName; text: string }>;

/**
 * 中止の理由ごとの、ログの重大度と、スレッドに出す文。ERROR は警告が鳴るので、人の片付けか調査が要るものだけにする。
 * 文に、依頼の値（宛先・会社名・ファイル名）は入れない。
 */
const FAILURES: Readonly<Record<SendFailureReason, Failure>> = {
  send_not_ready: {
    level: 'info',
    event: 'send.not_ready',
    text: '送信の機能は準備中です。この依頼は送られていません。'
  },
  recipient_not_allowed: {
    level: 'warn',
    event: 'send.recipient_not_allowed',
    text: '宛先が許可リストにないため、送信を中止しました。何も送られていません。'
  },
  approver_removed: {
    level: 'warn',
    event: 'send.approver_removed',
    text: '承認した人が承認者でなくなったため、送信を中止しました。今の承認者で、もう一度依頼してください。'
  },
  history_changed: {
    level: 'warn',
    event: 'send.history_changed',
    text: '同じ請求書が、別の依頼で送信済みか、送信の結果が不明になっていたため、送信を中止しました。何も送られていません。もう一度依頼してください（次のプレビューに警告が出ます）。'
  },
  files_changed: {
    level: 'warn',
    event: 'send.files_changed',
    text: 'PDF が変わっていたか、確かめられなかったため、送信を中止しました。何も送られていません。次のファイルを確かめて、もう一度依頼してください。'
  },
  retries_exhausted: {
    level: 'error',
    event: 'send.retries_exhausted',
    text: '処理が続けて失敗したため、送信を中止しました。何も送られていません。'
  },
  stale_request: {
    level: 'error',
    event: 'send.stale_request',
    text: '承認から 45 分を過ぎたため、送信を中止しました。何も送られていません。'
  },
  gmail_auth_expired: {
    level: 'error',
    event: 'send.gmail_auth_expired',
    text: 'Gmail の認可が切れているか、無効になっています。管理者が認可をやり直してから、もう一度依頼してください。何も送られていません。'
  },
  email_incomplete: {
    level: 'warn',
    event: 'send.email_incomplete',
    text: 'メールに入れるファイルのリンクが取れなかったため、送信を中止しました。何も送られていません。もう一度依頼してください。'
  },
  draft_missing: {
    level: 'error',
    event: 'send.draft_missing',
    text: '下書きが見つからず、メールが送られたかどうかを確かめられません。送信元の Gmail の「送信済み」を確かめてください。届いていなければ、もう一度依頼してください。'
  }
};

/** 下書きを消せずに終えたときに、知らせに足す文（人が片付ける）。 */
const DRAFT_LEFT_TEXT =
  '送信元の Gmail の下書きに、送られていない下書きが残っています（削除できませんでした）。人が削除してください。';

/**
 * ID の分からない下書きが、送信元に残っている可能性があるときに、知らせに足す文（言い切らない。人が確かめる）。
 * 下書きを作る呼び出しが、応答の前に切れたか、ID を保存できなかったときに起きる。
 */
const DRAFT_UNCONFIRMED_TEXT =
  '下書きを作る処理の結果を確かめられなかったことがあり、送信元の Gmail の下書きに、この依頼の下書きが残っている可能性があります。確かめて、あれば送らずに削除してください。';

/** 戻す途中で共有を解除できなかったファイルがあるときに、知らせに足す重大な警告（人が手動で解除する）。 */
const REVOKE_FAILED_TEXT =
  '🚨 重大な警告: 一部のファイルの共有解除に失敗し、リンクが公開されたまま残っている可能性があります（REVOKE_FAILED）。Drive で該当ファイルの共有設定を手動で解除してください。';

/** 公開に進んだ後に `draft_missing` で `SEND_UNKNOWN` となったときに、知らせに足す案内。 */
const SHARE_KEPT_ON_UNKNOWN_TEXT = 'Drive の共有は維持しています。未送信であれば手動で共有を解除してください。';

/** 理由が分からない（手で片付けた `manual_cleanup` など）ときの文。何も送られていないとは言い切らない。 */
const UNKNOWN_FAILURE_TEXT = '送信は中止されました。詳しくは管理者に確かめてください。';

const isFailureReason = (reason: string | null): reason is SendFailureReason =>
  reason !== null && Object.hasOwn(FAILURES, reason);

const failureTextOf = (reason: string | null): string =>
  isFailureReason(reason) ? FAILURES[reason].text : UNKNOWN_FAILURE_TEXT;

/** 下書きを作ろうとした回数が、保存できた ID の数（あれば 1、なければ 0）より多いか。多ければ、ID の分からない下書きが残っている可能性がある。 */
const isDraftUnconfirmed = (createAttempts: number, draftId: string | null): boolean =>
  createAttempts > (draftId === null ? 0 : 1);

/**
 * 終わりの知らせの全文を組み立てる。照合で違いのあったファイル、および共有解除に失敗したファイルは、名前を 1 行ずつ添える（プレビューのときの名前）。
 *
 * @param request - 承認依頼。
 * @param ending - 終わりの状態の内容。
 * @returns Slack スレッドに投稿する本文。
 */
export const noticeTextOf = (request: ApprovalRequest, ending: Ending): string =>
  [
    failureTextOf(ending.reason),
    ...request.files.filter(file => ending.changedFileIds.includes(file.fileId)).map(file => bulletOf(file.fileName)),
    ...(ending.status === 'SEND_UNKNOWN' && ending.shareKeptOnUnknown ? [SHARE_KEPT_ON_UNKNOWN_TEXT] : []),
    ...(ending.draftLeft ? [DRAFT_LEFT_TEXT] : []),
    ...(ending.draftUnconfirmed ? [DRAFT_UNCONFIRMED_TEXT] : []),
    ...(ending.revokeFailedFileIds.length > 0
      ? [
          REVOKE_FAILED_TEXT,
          ...request.files
            .filter(file => ending.revokeFailedFileIds.includes(file.fileId))
            .map(file => bulletOf(file.fileName))
        ]
      : [])
  ].join('\n');

/**
 * 保存された `send` から、終わりの状態の内容を読む（知らせ・記録をやり直すとき）。
 *
 * @param request - 承認依頼。
 * @param status - 終わりの状態。
 * @returns {@link Ending}。
 */
export const endingOf = (request: ApprovalRequest, status: Ending['status']): Ending => {
  const reason = request.send?.failureReason ?? null;
  return {
    status,
    reason,
    changedFileIds: request.send?.changedFileIds ?? [],
    shareKeptOnUnknown: status === 'SEND_UNKNOWN' && (request.send?.files ?? null) !== null,
    draftLeft:
      (request.send?.draftId ?? null) !== null && request.send?.draftDeletedAt === null && reason !== 'draft_missing',
    draftUnconfirmed: isDraftUnconfirmed(request.send?.draftCreateAttempts ?? 0, request.send?.draftId ?? null),
    revokeFailedFileIds: request.send?.revokeFailedFileIds ?? []
  };
};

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
  // 保存した中止の理由。`draft_missing` を保存した後は、どの道でも、`SEND_UNKNOWN` で終える（下書きを消し直さない）
  failureReason: string | null;
  files: readonly SendFileShareState[] | null;
  finalRollbackAttempted: boolean;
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
    concludeEnding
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
    finalRollbackAttempted: false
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
        revokeFailedFileIds: [...revokeFailedFileIds]
      }
    };
    return concludeEnding(updatedRequest, {
      status,
      reason,
      changedFileIds,
      shareKeptOnUnknown: status === 'SEND_UNKNOWN' && state.files !== null,
      draftLeft: state.draftId !== null && !state.draftDeleted && reason !== 'draft_missing',
      draftUnconfirmed,
      revokeFailedFileIds
    });
  }

  /** 下書きが見つからず、送られたかが分からない終わり方（`SEND_UNKNOWN`）。 */
  const endUnknown = (): Promise<SendOutcome> => fail({ reason: 'draft_missing' }, 'SEND_UNKNOWN');

  /**
   * 下書きを消す。直前に、排他と残りの時間を確かめ、「消そうとした」ことを保存する。404 のとき、前の回までに保存された記録（`send.draftDeleteAttemptedAt`）があれば、
   * 自分で消したとみなして進む。なければ人が送った可能性があるので、先に `draft_missing`（変わったファイルは空）を保存して `missing`
   * （終わりの保存が失敗しても、次の回が、この回の「消そうとした」記録を「前の記録」と読み違えて `FAILED` にしないため。`draft_missing` の保存そのものが失敗したときだけは、読み違えが残る）。
   * 認可が切れていて消せなければ `left`（消さずに戻す。残った下書きは人が片付ける）。それ以外の失敗は例外にして、再試行する。
   */
  async function deleteDraft(id: string): Promise<'deleted' | 'left' | 'missing'> {
    await ensureLease();
    await save({ draftDeleteAttempted: true });
    try {
      await gmail.deleteDraft(id);
    } catch (error) {
      if (!(error instanceof GmailError)) throw error;
      if (error.kind === 'auth_expired') {
        logger.error('send.draft_left', { requestId, outcome: 'error', component: 'send' });
        return 'left';
      }
      if (error.kind !== 'not_found') throw error;
      if (send.draftDeleteAttemptedAt === null) {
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
    if (finalAttempt) state.finalRollbackAttempted = true;
    if (state.phase !== 'ROLLING_BACK') {
      await save({ phase: 'ROLLING_BACK', failureReason: stop.reason, changedFileIds: stop.changedFileIds ?? [] });
      state.phase = 'ROLLING_BACK';
      state.failureReason = stop.reason;
    }
    let hadTransientFailure = false;
    if (state.draftId !== null && !state.draftDeleted) {
      try {
        if ((await deleteDraft(state.draftId)) === 'missing') return endUnknown();
      } catch (error) {
        if (!finalAttempt || error instanceof LeaseLostError) throw error;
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
      // 作る呼び出しの前に、回数を保存する（保存は排他と処理の期限をもう一度確かめるので、作る直前の確認にもなる）。
      // 応答が失われて ID を保存できなかった下書きは、この回数が ID の数より多いことで分かる（終わりの知らせに出す）
      await save({ draftCreateAttempts: state.draftCreateAttempts + 1 });
      state.draftCreateAttempts += 1;
      const id = await gmail.createDraft(buildRawMessage({ from: { name: SENDER_NAME, address }, ...mail }));
      await save({ draftId: id, phase: 'DRAFTED' });
      state.draftId = id;
      state.phase = 'DRAFTED';
    } catch (error) {
      if (!(error instanceof GmailError) || error.kind !== 'auth_expired') throw error;
      // 認可切れの応答は、下書きができていない。作る呼び出しで数えていたら、数えた分を戻す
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

  /** 公開後の 2 回目の照合（送信の順番の 7）。戻すための残り時間を残した上限で打ち切る。 */
  async function reconcileSecond(): Promise<Stop | undefined> {
    const remainingForCheck = deadline.getTime() - clock().getTime() - OUTWARD_RESERVE_MS - FIRESTORE_CALL_LIMIT_MS;
    if (remainingForCheck <= 0) throw new LeaseLostError();
    return runWithTimeout(Math.min(RECONCILE_LIMIT_MS, remainingForCheck), RECONCILE_TIMEOUT_MESSAGE, () =>
      checkDriveFiles(request)
    );
  }

  /** 上限の回数に達して失敗が続いたときの終わり方。上限に達していなければ `undefined`（503 で、次の回に任せる）。 */
  async function giveUp(): Promise<SendOutcome | undefined> {
    if (send.attempts < (state.phase === 'ROLLING_BACK' ? MAX_ROLLBACK_ATTEMPTS : MAX_ATTEMPTS)) return undefined;
    try {
      // `draft_missing` を保存した後は、`SEND_UNKNOWN` で終える
      if (state.failureReason === 'draft_missing') return await endUnknown();
      if (state.phase === 'ROLLING_BACK') {
        if (state.finalRollbackAttempted) return undefined;
        return await rollback({ reason: 'retries_exhausted', changedFileIds: send.changedFileIds }, true);
      }
      // 下書き・公開がある（`DRAFTED`・`PUBLISHING`）ときは、「戻す順番」に入る
      return state.phase === 'DRAFTED' || state.phase === 'PUBLISHING'
        ? await rollback({ reason: 'retries_exhausted' })
        : await fail({ reason: 'retries_exhausted' });
    } catch (failError) {
      // 保存できなければ、次の再試行（があれば）で、もう一度試す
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
    if (state.phase === 'SENDING' || state.phase === 'SENT_SAVED') {
      // この段階は、まだ動かない（スライス 10）。ここへ来る依頼は、手で片付ける
      logger.error('send.unsupported_phase', { requestId, outcome: 'invalid_request', component: 'send' });
      return 'abandoned';
    }
    if (state.phase === 'ROLLING_BACK' && state.failureReason === 'draft_missing') {
      // 前の回が、下書きが見つからないことを保存した後、終われなかった。下書きは消さず、45 分の規則にも関わらず、`SEND_UNKNOWN` で終える
      return await endUnknown();
    }
    const stale = now.getTime() - send.startedAt.toMillis() >= STALE_AFTER_MS;
    if (stale && (state.draftId !== null || state.files !== null)) {
      // 下書きや公開があるのに 45 分を過ぎた。何もせず（下書きも共有もロックも残す）、後始末か手での片付けに任せる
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
    // 上から順に見る（45 分 → 承認者 → 宛先 → 履歴・Drive）。どれにも当たらなければ 1 回目の照合を通過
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
    // 送信は、まだない（スライス 10）。送らずに、公開と下書きを戻して「準備中」で終える
    return await rollback({ reason: 'send_not_ready' });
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
    return (state.leaseHeld ? await giveUp() : undefined) ?? 'retryable_error';
  } finally {
    if (state.leaseHeld) {
      await sendStore.release(requestId, leaseToken).catch((error: unknown) => {
        logger.warn('send.release_failed', { requestId, outcome: 'error', component: 'send', error });
      });
    }
  }
}

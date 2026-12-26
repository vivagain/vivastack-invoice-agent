/**
 * @module services/send-service
 * `/internal/tasks/send`（承認が確定した依頼の送信）の骨組み（Phase 5 のスライス 5・6）。排他・再試行・終わらせ方と、宛先の確認、
 * 送信前の照合（送信の履歴の読み直しと、Drive の PDF の照合）を行う。
 * 下書き・公開・送信はまだ動かない（スライス 8 以降）ので、照合を通っても、理由 `send_not_ready` で `FAILED` にして知らせる。
 * 中止（`FAILED`）は、知らせと `send_logs` への記録を、それぞれ行う。一方の失敗で、もう一方は止めず、中止の判定も変えない（失敗した分だけを再試行する）。
 * Drive は照合の読み取りだけ、Gmail は呼ばない。顧客マスタ（Sheets）は読まない。送信に使う値は、プレビューのときに `approval_requests` に保存した値だけである（D15）。
 */
import type { ApproverPolicy, RecipientPolicy } from '../config/env.ts';
import { collectRecipients } from '../domain/invoice-email.ts';
import { resolveSendHistory } from '../domain/invoice-history.ts';
import { buildThreadNotice, bulletOf } from '../domain/preview-formatter.ts';
import type { EventName, Logger } from '../utils/logger.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import type { DriveFileChecker } from './drive-files.ts';
import type { ApprovalRequest, ApprovalStore, SendState } from './firestore.ts';
import type { SendLogWriter } from './send-log.ts';
import type { SendClaim, SendFailureReason, SendStore } from './send-store.ts';
import type { SlackPoster } from './slack-poster.ts';

/** 排他を取れた回数の上限。この回の処理で一時的な失敗が続いたら、`FAILED` にする。 */
const MAX_ATTEMPTS = 4;
/** 承認の確定から、この時間を過ぎた依頼は送らない（Cloud Tasks の再試行は、最長でも約 40 分で終わる）。 */
const STALE_AFTER_MS = 45 * 60_000;
/** 排他を取ってから、外に影響する操作をしてよい時間（排他は 330 秒。1 リクエストの上限は 300 秒）。 */
const PROCESSING_DEADLINE_MS = 240_000;
/**
 * 送信前の照合（履歴の読み直しと Drive の確認）の全体の上限。処理の期限（240 秒）より短くして、期限を過ぎる前に例外にする
 * （過ぎると `failAndUnlock` が `lease_lost` を返し、4 回目でも `retries_exhausted` にならず、`PROCESSING` とロックが残る）。
 * 上限を過ぎても、始めた読み取りは裏で終わるまで続く（結果は捨てる）。照合に書き込みを足すときは、signal で止めること。
 */
const RECONCILE_LIMIT_MS = PROCESSING_DEADLINE_MS - 40_000;
const RECONCILE_TIMEOUT_MESSAGE = 'Send reconciliation timeout';

/**
 * 送信のタスクの結果。`busy`（ほかの実行が続いている）と `retryable_error`（続きが残っている）は、ハンドラが 503 にする。
 * それ以外は 200 で終える（`failed`: 中止して知らせた、`abandoned`: 直らない異常を記録した、`ignored`: することがない）。
 */
export type SendOutcome = 'failed' | 'busy' | 'retryable_error' | 'abandoned' | 'ignored';

/** 送信のサービス。 */
export type SendService = Readonly<{
  /**
   * 承認が確定した依頼の送信を進める。排他を取れなければ `busy`（`attempts` は増えない）。
   * 503 で終えるすべての道で、自分の排他を外す。直らない失敗は、記録して `abandoned`（200）で終える。
   *
   * @param requestId - 承認依頼の ID。
   * @returns {@link SendOutcome}。
   * @throws {Error} 排他を取る前の Firestore の読み書きに失敗したとき（Cloud Tasks が再試行する）。
   */
  handleSend: (requestId: string) => Promise<SendOutcome>;
}>;

/** {@link createSendService} の依存関係と設定。 */
export type SendServiceOptions = Readonly<{
  sendStore: SendStore;
  /** 送信の履歴（`file_states`）の読み直し。 */
  approvalStore: Pick<ApprovalStore, 'getFileStates' | 'findFileStatesByInvoiceKeys'>;
  /** Drive の PDF の照合（`files.get` の読み取りだけ）。 */
  driveFileChecker: DriveFileChecker;
  /** `send_logs` への記録。 */
  sendLog: Pick<SendLogWriter, 'record'>;
  slackPoster: Pick<SlackPoster, 'postThreadMessage'>;
  /** 承認を許す人。承認の後に外れた人の依頼は送らない（D3）。 */
  approvers: ApproverPolicy;
  /** 宛先の許可リスト。 */
  recipients: RecipientPolicy;
  logger: Logger;
  /** 現在時刻（テスト差し替え用）。 */
  clock?: () => Date;
}>;

/** 中止の内容。`changedFileIds` は照合で違いのあったファイル、`problems` はログに残す固定の違いの種類。 */
type Stop = Readonly<{
  reason: SendFailureReason;
  changedFileIds?: readonly string[];
  problems?: readonly string[];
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
  }
};

/** 理由が分からない（手で片付けた `manual_cleanup` など）ときの文。何も送られていないとは言い切らない。 */
const UNKNOWN_FAILURE_TEXT = '送信は中止されました。詳しくは管理者に確かめてください。';

const isFailureReason = (reason: string | null): reason is SendFailureReason =>
  reason !== null && Object.hasOwn(FAILURES, reason);

const failureTextOf = (reason: string | null): string =>
  isFailureReason(reason) ? FAILURES[reason].text : UNKNOWN_FAILURE_TEXT;

/** 中止の知らせの全文。照合で違いのあったファイルは、名前を 1 行ずつ添える（プレビューのときの名前）。 */
const noticeTextOf = (request: ApprovalRequest, reason: string | null, changedFileIds: readonly string[]): string =>
  [
    failureTextOf(reason),
    ...request.files.filter(file => changedFileIds.includes(file.fileId)).map(file => bulletOf(file.fileName))
  ].join('\n');

/**
 * {@link SendService} を生成する。
 *
 * @param options - ストア・履歴・Drive の照合・Slack・承認者・宛先の許可リスト・ロガー。
 * @returns {@link SendService} 実装オブジェクト。
 */
export function createSendService(options: SendServiceOptions): SendService {
  const {
    sendStore,
    approvalStore,
    driveFileChecker,
    sendLog,
    slackPoster,
    approvers,
    recipients,
    logger,
    clock = () => new Date()
  } = options;

  /** 中止の理由を決める。上から順に見る（45 分 → 承認者 → 宛先）。どれにも当たらなければ `undefined`。 */
  function failureReasonOf(request: ApprovalRequest, send: SendState, now: Date): SendFailureReason | undefined {
    if (now.getTime() - send.startedAt.toMillis() >= STALE_AFTER_MS) return 'stale_request';
    if (
      approvers.kind === 'users' &&
      (request.approvedBy === null || !approvers.userIds.includes(request.approvedBy))
    ) {
      return 'approver_removed';
    }
    const addresses = collectRecipients(request.customer);
    const allowed =
      recipients.kind === 'unrestricted' || addresses.every(address => recipients.emails.includes(address));
    return addresses.length === 0 || !allowed ? 'recipient_not_allowed' : undefined;
  }

  /**
   * 送信前の照合（送信の順番の 3・4）。履歴 → Drive の順に見て、違いがあれば中止の内容を返す。照合できなければ（Firestore・Drive の失敗）例外にして、再試行に任せる。
   * `file_states` は書かない（中止した依頼を、送信済みとして扱わない。TC-FR-08-11）。
   */
  async function reconcile(request: ApprovalRequest): Promise<Stop | undefined> {
    const [byId, byKey] = await Promise.all([
      approvalStore.getFileStates(request.files.map(file => file.fileId)),
      approvalStore.findFileStatesByInvoiceKeys(request.files.map(file => file.invoiceKey))
    ]);
    const records = [...byId.values(), ...byKey];
    // 最後の送信が、プレビューのときと別の依頼になっていれば、別の依頼が先に送った（送ろうとした）
    const historyChanged = request.files.some(
      ({ fileId, invoiceKey, lastRequestId }) =>
        (resolveSendHistory({ fileId, invoiceKey }, records).last?.lastRequestId ?? null) !== lastRequestId
    );
    if (historyChanged) return { reason: 'history_changed' };
    const mismatches = await driveFileChecker.checkFiles(
      request.files.map(({ fileId, fileName, sha256 }) => ({ fileId, fileName, sha256 })),
      request.requestId
    );
    if (mismatches.length === 0) return undefined;
    return {
      reason: 'files_changed',
      changedFileIds: mismatches.map(mismatch => mismatch.fileId),
      problems: [...new Set(mismatches.map(mismatch => mismatch.problem))]
    };
  }

  /**
   * 中止の知らせをスレッドに出し、`notifiedAt` を保存する。どちらの失敗も、再試行で、投稿と保存の両方をやり直す
   * （保存だけの失敗でも、投稿は 2 回になる。出ないよりよい）。
   */
  async function notifyFailure(
    request: ApprovalRequest,
    reason: string | null,
    changedFileIds: readonly string[]
  ): Promise<SendOutcome> {
    const { requestId } = request;
    try {
      await slackPoster.postThreadMessage({
        channelId: request.channelId,
        threadTs: request.threadTs,
        ...buildThreadNotice(
          [request.requestedBy, ...(request.approvedBy === null ? [] : [request.approvedBy])],
          noticeTextOf(request, reason, changedFileIds)
        )
      });
      await sendStore.markNotified(requestId);
    } catch (error) {
      logger.warn('send.notice_failed', { requestId, outcome: 'retryable_error', component: 'send', error });
      return 'retryable_error';
    }
    return 'failed';
  }

  /** `send_logs` に記録し、`logRecordedAt` を保存する。失敗しても、中止の判定は変えない（再試行で、この分だけをやり直す）。 */
  async function recordFailure(request: ApprovalRequest, reason: string | null): Promise<SendOutcome> {
    const { requestId } = request;
    try {
      await sendLog.record(request, { status: 'FAILED', note: reason ?? '' });
      await sendStore.markLogRecorded(requestId);
    } catch (error) {
      logger.warn('send.log_failed', { requestId, outcome: 'retryable_error', component: 'sheets', error });
      return 'retryable_error';
    }
    return 'failed';
  }

  /** 中止の結果の、済んでいない分（知らせ・記録）をそれぞれ行う。一方の失敗で、もう一方を止めない。 */
  async function concludeFailure(
    request: ApprovalRequest,
    reason: string | null,
    changedFileIds: readonly string[]
  ): Promise<SendOutcome> {
    const notified =
      request.notifiedAt === null ? await notifyFailure(request, reason, changedFileIds) : ('failed' as const);
    const recorded = request.logRecordedAt === null ? await recordFailure(request, reason) : ('failed' as const);
    return notified === 'failed' && recorded === 'failed' ? 'failed' : 'retryable_error';
  }

  /** 排他を取れた回の処理。 */
  async function runClaimed(claim: Extract<SendClaim, { kind: 'claimed' }>): Promise<SendOutcome> {
    const { request, send, leaseToken } = claim;
    const { requestId } = request;
    const now = clock();
    const deadline = new Date(now.getTime() + PROCESSING_DEADLINE_MS);
    let leaseHeld = true;

    /** `FAILED` にして排他とロックを外し、知らせる。 */
    async function fail({ reason, changedFileIds = [], problems }: Stop): Promise<SendOutcome> {
      const saved = await sendStore.failAndUnlock({
        requestId,
        leaseToken,
        reason,
        deadline,
        ...(changedFileIds.length > 0 && { changedFileIds })
      });
      if (saved === 'lease_lost') {
        logger.warn('send.lease_lost', { requestId, outcome: 'in_progress', component: 'send' });
        return 'retryable_error';
      }
      leaseHeld = false;
      const { level, event } = FAILURES[reason];
      logger[level](event, {
        requestId,
        retryCount: send.attempts,
        ...(problems !== undefined && { problems }),
        outcome: 'terminal_failed',
        component: 'send'
      });
      return concludeFailure(request, reason, changedFileIds);
    }

    try {
      if (send.phase !== 'CHECKING') {
        // この段階は、まだ動かない（スライス 8 以降）。ここへ来る依頼は、手で片付ける
        logger.error('send.unsupported_phase', { requestId, outcome: 'invalid_request', component: 'send' });
        return 'abandoned';
      }
      const reason = failureReasonOf(request, send, now);
      if (reason !== undefined) return await fail({ reason });
      // 照合を通っても、送信の機能はまだない（スライス 8 以降）。送らずに「準備中」で終える
      const stop = await runWithTimeout(RECONCILE_LIMIT_MS, RECONCILE_TIMEOUT_MESSAGE, () => reconcile(request));
      return await fail(stop ?? { reason: 'send_not_ready' });
    } catch (error) {
      logger.warn('send.attempt_failed', {
        requestId,
        retryCount: send.attempts,
        outcome: 'retryable_error',
        component: 'send',
        error
      });
      if (leaseHeld && send.attempts >= MAX_ATTEMPTS) {
        try {
          return await fail({ reason: 'retries_exhausted' });
        } catch (failError) {
          // 保存できなければ、次の再試行（があれば）で、もう一度試す
          logger.warn('send.fail_unsaved', {
            requestId,
            retryCount: send.attempts,
            outcome: 'retryable_error',
            component: 'send',
            error: failError
          });
        }
      }
      return 'retryable_error';
    } finally {
      if (leaseHeld) {
        await sendStore.release(requestId, leaseToken).catch((error: unknown) => {
          logger.warn('send.release_failed', { requestId, outcome: 'error', component: 'send', error });
        });
      }
    }
  }

  /** `PROCESSING` でない依頼。`FAILED` で、知らせか記録が済んでいなければ、その分だけをやり直す。ほかは何もしない。 */
  async function settle(request: ApprovalRequest): Promise<SendOutcome> {
    const { requestId } = request;
    if (request.status === 'FAILED' && (request.notifiedAt === null || request.logRecordedAt === null)) {
      logger.info('send.renotify', { requestId, outcome: 'in_progress', component: 'send' });
      return concludeFailure(request, request.send?.failureReason ?? null, request.send?.changedFileIds ?? []);
    }
    // `PENDING`・`POSTING` の依頼に、送信のタスクが来るはずはない
    const unexpected = request.status === 'PENDING' || request.status === 'POSTING';
    logger[unexpected ? 'warn' : 'info']('send.not_processing', {
      requestId,
      problems: [request.status],
      outcome: unexpected ? 'invalid_request' : 'already_handled',
      component: 'send'
    });
    return 'ignored';
  }

  async function handleSend(requestId: string): Promise<SendOutcome> {
    const claim = await sendStore.claim(requestId);
    switch (claim.kind) {
      case 'claimed':
        return runClaimed(claim);
      case 'settled':
        return settle(claim.request);
      case 'busy':
        // 前の実行が落ちたときは、排他が切れる（330 秒）まで続く。503 で、再試行に任せる
        logger.warn('send.lease_busy', { requestId, outcome: 'in_progress', component: 'send' });
        return 'busy';
      case 'unusable':
        logger.error('send.invalid_request', {
          requestId,
          problems: claim.problems,
          outcome: 'invalid_request',
          component: 'send'
        });
        return 'abandoned';
    }
  }

  return { handleSend };
}

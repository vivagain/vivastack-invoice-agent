/**
 * @module services/send-service
 * `/internal/tasks/send`（承認が確定した依頼の送信）の骨組み（Phase 5 のスライス 5）。排他・再試行・終わらせ方と、宛先の確認だけを行う。
 * 照合・下書き・公開・送信はまだ動かない（スライス 6 以降）ので、確認を通っても、理由 `send_not_ready` で `FAILED` にして知らせる。
 * Drive・Gmail・Sheets（顧客マスタ・`send_logs`）は呼ばない。送信に使う値は、プレビューのときに `approval_requests` に保存した値だけである（D15）。
 */
import type { ApproverPolicy, RecipientPolicy } from '../config/env.ts';
import { collectRecipients } from '../domain/invoice-email.ts';
import { buildThreadNotice } from '../domain/preview-formatter.ts';
import type { EventName, Logger } from '../utils/logger.ts';
import type { ApprovalRequest, SendState } from './firestore.ts';
import type { SendClaim, SendFailureReason, SendStore } from './send-store.ts';
import type { SlackPoster } from './slack-poster.ts';

/** 排他を取れた回数の上限。この回の処理で一時的な失敗が続いたら、`FAILED` にする。 */
const MAX_ATTEMPTS = 4;
/** 承認の確定から、この時間を過ぎた依頼は送らない（Cloud Tasks の再試行は、最長でも約 40 分で終わる）。 */
const STALE_AFTER_MS = 45 * 60_000;
/** 排他を取ってから、外に影響する操作をしてよい時間（排他は 330 秒。1 リクエストの上限は 300 秒）。 */
const PROCESSING_DEADLINE_MS = 240_000;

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
  slackPoster: Pick<SlackPoster, 'postThreadMessage'>;
  /** 承認を許す人。承認の後に外れた人の依頼は送らない（D3）。 */
  approvers: ApproverPolicy;
  /** 宛先の許可リスト。 */
  recipients: RecipientPolicy;
  logger: Logger;
  /** 現在時刻（テスト差し替え用）。 */
  clock?: () => Date;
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

/**
 * {@link SendService} を生成する。
 *
 * @param options - ストア・Slack・承認者・宛先の許可リスト・ロガー。
 * @returns {@link SendService} 実装オブジェクト。
 */
export function createSendService(options: SendServiceOptions): SendService {
  const { sendStore, slackPoster, approvers, recipients, logger, clock = () => new Date() } = options;

  /** 中止の理由を決める。上から順に見る（45 分 → 承認者 → 宛先）。どれにも当たらなければ「準備中」。 */
  function failureReasonOf(request: ApprovalRequest, send: SendState, now: Date): SendFailureReason {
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
    return addresses.length === 0 || !allowed ? 'recipient_not_allowed' : 'send_not_ready';
  }

  /**
   * 中止の知らせをスレッドに出し、`notifiedAt` を保存する。どちらの失敗も、再試行で、投稿と保存の両方をやり直す
   * （保存だけの失敗でも、投稿は 2 回になる。出ないよりよい）。
   */
  async function notifyFailure(request: ApprovalRequest, reason: string | null): Promise<SendOutcome> {
    const { requestId } = request;
    try {
      await slackPoster.postThreadMessage({
        channelId: request.channelId,
        threadTs: request.threadTs,
        ...buildThreadNotice(
          [request.requestedBy, ...(request.approvedBy === null ? [] : [request.approvedBy])],
          failureTextOf(reason)
        )
      });
      await sendStore.markNotified(requestId);
    } catch (error) {
      logger.warn('send.notice_failed', { requestId, outcome: 'retryable_error', component: 'send', error });
      return 'retryable_error';
    }
    return 'failed';
  }

  /** 排他を取れた回の処理。 */
  async function runClaimed(claim: Extract<SendClaim, { kind: 'claimed' }>): Promise<SendOutcome> {
    const { request, send, leaseToken } = claim;
    const { requestId } = request;
    const now = clock();
    const deadline = new Date(now.getTime() + PROCESSING_DEADLINE_MS);
    let leaseHeld = true;

    /** `FAILED` にして排他とロックを外し、知らせる。 */
    async function fail(reason: SendFailureReason): Promise<SendOutcome> {
      if ((await sendStore.failAndUnlock({ requestId, leaseToken, reason, deadline })) === 'lease_lost') {
        logger.warn('send.lease_lost', { requestId, outcome: 'in_progress', component: 'send' });
        return 'retryable_error';
      }
      leaseHeld = false;
      const { level, event } = FAILURES[reason];
      logger[level](event, { requestId, retryCount: send.attempts, outcome: 'terminal_failed', component: 'send' });
      return notifyFailure(request, reason);
    }

    try {
      if (send.phase !== 'CHECKING') {
        // この段階は、まだ動かない（スライス 8 以降）。ここへ来る依頼は、手で片付ける
        logger.error('send.unsupported_phase', { requestId, outcome: 'invalid_request', component: 'send' });
        return 'abandoned';
      }
      return await fail(failureReasonOf(request, send, now));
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
          return await fail('retries_exhausted');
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

  /** `PROCESSING` でない依頼。`FAILED` で知らせが済んでいなければ、その分だけをやり直す。ほかは何もしない。 */
  async function settle(request: ApprovalRequest): Promise<SendOutcome> {
    const { requestId } = request;
    if (request.status === 'FAILED' && request.notifiedAt === null) {
      logger.info('send.renotify', { requestId, outcome: 'in_progress', component: 'send' });
      return notifyFailure(request, request.send?.failureReason ?? null);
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

/**
 * @module services/send-service
 * `/internal/tasks/send`（承認が確定した依頼の送信）。排他・再試行・終わらせ方と、宛先の確認、送信前の照合、
 * Gmail 下書きの作成・取得・送信・削除、Drive の公開・解除、`send_logs` への記録、プレビュー更新と完了通知、
 * および訂正版送信後の旧ファイル共有解除を行う（Phase 5 スライス 5〜11）。
 *
 * 動く段階は `CHECKING` → `DRAFTED` → `PUBLISHING` → `SENDING` → `SENT_SAVED` → `SENT`、および `ROLLING_BACK` → `FAILED`／`SEND_UNKNOWN`。
 * 送信成功の保存（`SENT_SAVED`）後は共有を戻さず、プレビュー更新・完了通知・`send_logs` 記録・訂正版の旧ファイル共有解除が済んでから `SENT` へ遷移する。
 * 顧客マスタ（Sheets の `customers`）は読まず、`approval_requests` に保存した値だけを使う（D15）。
 */
import type { ApproverPolicy, RecipientPolicy } from '../config/env.ts';
import { allRecipients, buildSendableEmail, collectRecipients, IncompleteEmailError } from '../domain/invoice-email.ts';
import { resolveSendHistory } from '../domain/invoice-history.ts';
import { sanitizeDriveUrl } from '../domain/preview-formatter.ts';
import type { Logger } from '../utils/logger.ts';
import { isPlainAddress } from '../utils/mime.ts';
import type { DriveFileChecker } from './drive-files.ts';
import type { DriveShareClient } from './drive-share-contract.ts';
import type { ApprovalRequest, ApprovalStore } from './firestore.ts';
import type { GmailClient } from './gmail-contract.ts';
import type { SendLogWriter } from './send-log.ts';
import {
  type Ending,
  endingOf,
  isDraftUnconfirmed,
  type MailContent,
  noticeTextOf,
  OLD_REVOKE_LOG_FAILED_TEXT,
  OLD_REVOKE_LOOKUP_FAILED_TEXT,
  oldRevokeDeferredNoticeTextOf,
  oldRevokeFailedNoticeTextOf,
  oldRevokeStaleNoticeTextOf,
  previewUpdateOf,
  SENT_RECORD_FAILED_TEXT,
  type Stop,
  sentNoticeTextOf,
  threadNoticeOf
} from './send-messages.ts';
import { OUTWARD_RESERVE_MS, type ReconcileResult, runClaimedSend, type SendOutcome } from './send-runner.ts';
import type { SendFailureReason, SendStore } from './send-store.ts';
import { createShareRevoker, type ShareRevokeResult } from './share-revoker.ts';
import type { SlackMessageUpdater, SlackPoster } from './slack-poster.ts';

export type { SendOutcome };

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
  /** Drive の公開と解除（`permissions.list`・`create`・`delete` だけ）。 */
  driveShare: DriveShareClient;
  /** `send_logs` への記録および共有状態の更新。 */
  sendLog: Pick<SendLogWriter, 'record' | 'updateShareStatuses'>;
  slackPoster: Pick<SlackPoster, 'postThreadMessage'> & SlackMessageUpdater;
  /** Gmail の下書き（作成・取得・送信・削除）と差出人のアドレス。 */
  gmail: GmailClient;
  appEnv: 'dev' | 'prod';
  /** 共有の有効日数。下書きの前に 1 回だけ、期限の日付にして保存する。 */
  shareTtlDays: number;
  /** メール末尾の署名（設定で必須）。 */
  mailSignature: string;
  /** 承認を許す人。承認の後に外れた人の依頼は送らない（D3）。 */
  approvers: ApproverPolicy;
  /** 宛先の許可リスト。 */
  recipients: RecipientPolicy;
  logger: Logger;
  /** 現在時刻（テスト差し替え用）。 */
  clock?: () => Date;
}>;

/** Drive のリンクを、メールに書ける形にする。Drive の https のリンクだけを通す（Slack 用の `&amp;` は戻す）。 */
const mailUrlOf = (link: string | null): string | null =>
  sanitizeDriveUrl(link ?? undefined)?.replaceAll('&amp;', '&') ?? null;

/**
 * {@link SendService} を生成する。
 *
 * @param options - ストア・履歴・Drive の照合と共有・Slack・承認者・宛先の許可リスト・ロガー。
 * @returns {@link SendService} 実装オブジェクト。
 */
export function createSendService(options: SendServiceOptions): SendService {
  const {
    sendStore,
    approvalStore,
    driveFileChecker,
    driveShare,
    sendLog,
    slackPoster,
    gmail,
    appEnv,
    shareTtlDays,
    mailSignature,
    approvers,
    recipients,
    logger,
    clock = () => new Date()
  } = options;
  const shareRevoker = createShareRevoker({
    driveShare,
    fileShareStore: sendStore,
    sendLog,
    logger,
    clock
  });

  /** 中止の理由を決める。上から順に見る（承認者 → 宛先）。どれにも当たらなければ `undefined`。 */
  function failureReasonOf(request: ApprovalRequest): SendFailureReason | undefined {
    if (
      approvers.kind === 'users' &&
      (request.approvedBy === null || !approvers.userIds.includes(request.approvedBy))
    ) {
      return 'approver_removed';
    }
    const { to, cc } = collectRecipients(request.customer);
    const addresses = allRecipients({ to, cc });
    const allowed =
      recipients.kind === 'unrestricted' || addresses.every(address => recipients.emails.includes(address));
    return to.length === 0 || !addresses.every(isPlainAddress) || !allowed ? 'recipient_not_allowed' : undefined;
  }

  /** Drive の PDF の照合だけを行う（1 回目・2 回目の照合で共有）。 */
  async function checkDriveFiles(request: ApprovalRequest): Promise<Stop | undefined> {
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
   * 送信前の照合（送信の順番の 3・4）。履歴 → Drive の順に見て、違いがあれば中止の内容を返す。
   */
  async function reconcile(request: ApprovalRequest): Promise<ReconcileResult> {
    const [byId, byKey] = await Promise.all([
      approvalStore.getFileStates(request.files.map(file => file.fileId)),
      approvalStore.findFileStatesByInvoiceKeys(request.files.map(file => file.invoiceKey))
    ]);
    const records = [...byId.values(), ...byKey];
    const historyChanged = request.files.some(
      ({ fileId, invoiceKey, lastRequestId }) =>
        (resolveSendHistory({ fileId, invoiceKey }, records).last?.lastRequestId ?? null) !== lastRequestId
    );
    if (historyChanged) return { stop: { reason: 'history_changed' } };
    const stop = await checkDriveFiles(request);
    return stop !== undefined ? { stop } : { fileStatesById: byId };
  }

  /**
   * 送るメールを、保存した値だけから組み立てる（D15）。ファイルのリンクが欠けている（Drive のリンクでない）ときは `undefined`。
   */
  function buildMail(request: ApprovalRequest, shareExpiresAt: string): MailContent | undefined {
    try {
      const { subject, body } = buildSendableEmail({
        appEnv,
        customer: request.customer,
        targetMonth: request.targetMonth,
        files: request.files.map(file => ({
          fileName: file.fileName,
          url: mailUrlOf(file.webViewLink),
          isCorrection: file.sendHistory === 'correction'
        })),
        expiresAt: shareExpiresAt,
        signature: mailSignature
      });
      return { ...collectRecipients(request.customer), subject, body };
    } catch (error) {
      if (error instanceof IncompleteEmailError) return undefined;
      throw error;
    }
  }

  /** 元のプレビューメッセージを更新し、スレッドにお知らせを出し、`notifiedAt` を保存する。 */
  async function notifyEnding(request: ApprovalRequest, ending: Ending): Promise<boolean> {
    const { requestId } = request;
    try {
      const preview = previewUpdateOf(request, ending.status === 'SEND_UNKNOWN' ? 'send_unknown' : 'failed');
      if (preview !== undefined) await slackPoster.updateMessage(preview);
      await slackPoster.postThreadMessage({
        channelId: request.channelId,
        threadTs: request.threadTs,
        ...threadNoticeOf(request, noticeTextOf(request, ending))
      });
      await sendStore.markNotified(requestId);
      return true;
    } catch (error) {
      logger.warn('send.notice_failed', { requestId, outcome: 'retryable_error', component: 'send', error });
      return false;
    }
  }

  /** `send_logs` に記録し、`logRecordedAt` を保存する。 */
  async function recordEnding(request: ApprovalRequest, ending: Ending): Promise<boolean> {
    const { requestId } = request;
    try {
      await sendLog.record(request, { status: ending.status, note: ending.reason ?? '' });
      await sendStore.markLogRecorded(requestId);
      return true;
    } catch (error) {
      logger.warn('send.log_failed', { requestId, outcome: 'retryable_error', component: 'sheets', error });
      return false;
    }
  }

  /** 終わりの状態の、済んでいない分（知らせ・記録）をそれぞれ行う。一方の失敗で、もう一方を止めない。 */
  async function concludeEnding(request: ApprovalRequest, ending: Ending): Promise<SendOutcome> {
    const notified = request.notifiedAt === null ? await notifyEnding(request, ending) : true;
    const recorded = request.logRecordedAt === null ? await recordEnding(request, ending) : true;
    return notified && recorded ? 'failed' : 'retryable_error';
  }

  /** 送信成功後の通知・プレビュー更新・記録。 */
  async function notifySent(request: ApprovalRequest, draftUnconfirmed: boolean): Promise<boolean> {
    const { requestId } = request;
    try {
      const preview = previewUpdateOf(request, 'sent');
      if (preview !== undefined) await slackPoster.updateMessage(preview);
      await slackPoster.postThreadMessage({
        channelId: request.channelId,
        threadTs: request.threadTs,
        ...threadNoticeOf(request, sentNoticeTextOf(draftUnconfirmed))
      });
      await sendStore.markNotified(requestId);
      return true;
    } catch (error) {
      logger.warn('send.notice_failed', { requestId, outcome: 'retryable_error', component: 'send', error });
      return false;
    }
  }

  async function recordSentLog(request: ApprovalRequest): Promise<boolean> {
    const { requestId } = request;
    try {
      await sendLog.record(request, { status: 'APPROVED_SENT' });
      await sendStore.markLogRecorded(requestId);
      return true;
    } catch (error) {
      logger.warn('send.log_failed', { requestId, outcome: 'retryable_error', component: 'sheets', error });
      return false;
    }
  }

  /** 訂正版送信後の旧ファイル解除で、次の 1 件を始める前に必要な残り処理時間（{@link OUTWARD_RESERVE_MS} と整合する 55 秒）。 */
  const OLD_REVOKE_RESERVE_MS = OUTWARD_RESERVE_MS;

  async function postThreadWarning(request: ApprovalRequest, text: string): Promise<void> {
    await slackPoster
      .postThreadMessage({
        channelId: request.channelId,
        threadTs: request.threadTs,
        ...threadNoticeOf(request, text)
      })
      .catch((noticeError: unknown) => {
        logger.warn('send.notice_failed', {
          requestId: request.requestId,
          outcome: 'error',
          component: 'send',
          error: noticeError
        });
      });
  }

  /** 旧ファイル共有解除の結果に応じて、情報ログ・ERROR ログ・スレッド警告（失敗／未処理／競合／台帳更新失敗）を出力する。 */
  async function reportOldRevokeOutcome(request: ApprovalRequest, result: ShareRevokeResult): Promise<void> {
    const { requestId } = request;
    if (result.revokedFiles.length > 0) {
      logger.info('send.old_revoked', {
        requestId,
        fileCount: result.revokedFiles.length,
        outcome: 'ok',
        component: 'send'
      });
    }
    if (result.staleAfterUnpublishFiles.length > 0) {
      logger.error('send.old_revoke_stale', {
        requestId,
        fileCount: result.staleAfterUnpublishFiles.length,
        outcome: 'error',
        component: 'send'
      });
      await postThreadWarning(request, oldRevokeStaleNoticeTextOf(result.staleAfterUnpublishFiles));
    }
    const unresolvedCount = result.failedFiles.length + result.deferredFiles.length;
    if (unresolvedCount > 0) {
      logger.error('send.old_revoke_failed', {
        requestId,
        fileCount: unresolvedCount,
        outcome: 'error',
        component: 'send'
      });
    }
    if (result.failedFiles.length > 0) {
      await postThreadWarning(request, oldRevokeFailedNoticeTextOf(result.failedFiles));
    }
    if (result.deferredFiles.length > 0) {
      await postThreadWarning(request, oldRevokeDeferredNoticeTextOf(result.deferredFiles));
    }
    if (!result.logUpdated) {
      logger.error('send.old_revoke_log_failed', {
        requestId,
        fileCount: result.logUpdateFailedCount,
        outcome: 'error',
        component: 'sheets'
      });
      await postThreadWarning(request, OLD_REVOKE_LOG_FAILED_TEXT);
    }
  }

  /**
   * 訂正版（`sendHistory === 'correction'`）の送信成功後に、同じ請求書キーの旧ファイル（`PUBLIC` または `REVOKE_FAILED`）の共有を解除する。
   * 自依頼の送信時刻（`send.sentAt`）より前の別依頼ファイルだけを対象とし、今回の依頼に含まれるファイル ID と
   * 他依頼がロック中または更新済みのファイルは除外する。解除失敗・打ち切り・記録失敗時も依頼自体は `SENT` へ遷移させる（TC-FR-15-03〜05）。
   */
  async function revokeOldCorrectionFiles(request: ApprovalRequest, leaseToken: string, deadline: Date): Promise<void> {
    const correctionKeys = [
      ...new Set(request.files.filter(file => file.sendHistory === 'correction').map(file => file.invoiceKey))
    ];
    if (correctionKeys.length === 0) return;

    const { requestId } = request;
    const sentAt = request.send?.sentAt ?? null;
    if (sentAt === null) {
      logger.error('send.old_revoke_failed', { requestId, outcome: 'error', component: 'firestore' });
      await postThreadWarning(request, OLD_REVOKE_LOOKUP_FAILED_TEXT);
      return;
    }

    let candidates: Awaited<ReturnType<ApprovalStore['findFileStatesByInvoiceKeys']>>;
    try {
      candidates = await approvalStore.findFileStatesByInvoiceKeys(correctionKeys);
    } catch (error) {
      logger.error('send.old_revoke_failed', { requestId, outcome: 'error', component: 'firestore', error });
      await postThreadWarning(request, OLD_REVOKE_LOOKUP_FAILED_TEXT);
      return;
    }

    const currentFileIds = new Set(request.files.map(file => file.fileId));
    const sentAtMs = sentAt.toMillis();
    const targets = candidates.filter(
      state =>
        !currentFileIds.has(state.fileId) &&
        state.lastRequestId !== requestId &&
        (state.lastSentAt === null || state.lastSentAt.toMillis() < sentAtMs) &&
        (state.shareStatus === 'PUBLIC' || state.shareStatus === 'REVOKE_FAILED')
    );
    if (targets.length === 0) return;

    const canContinue = async (): Promise<boolean> => {
      try {
        return await sendStore.hasLease({ requestId, leaseToken, deadline }, OLD_REVOKE_RESERVE_MS);
      } catch (error) {
        logger.warn('send.attempt_failed', { requestId, outcome: 'retryable_error', component: 'firestore', error });
        return false;
      }
    };

    const result = await shareRevoker.revokeFiles(targets, {
      requestId,
      excludeLockRequestId: requestId,
      canContinue
    });
    await reportOldRevokeOutcome(request, result);
  }

  /**
   * 送信成功保存後（`SENT_SAVED`）の完了処理（順番の 10・11）：
   * プレビュー更新・完了通知（未済なら）→ `send_logs` 記録（未済なら）→ 訂正版の旧ファイル共有解除 → `status = 'SENT'` 遷移。
   * 7 回目の上限でも記録・通知が失敗したら、「送信は完了、記録だけ失敗」と知らせて ERROR を残し 200（`abandoned`、`PROCESSING` のまま）。
   */
  async function concludeSent(
    request: ApprovalRequest,
    leaseToken: string,
    opts: { logDraftUnconfirmed?: boolean; finalAttempt?: boolean; deadline: Date }
  ): Promise<SendOutcome> {
    const { requestId } = request;
    const draftUnconfirmed = isDraftUnconfirmed(request.send?.draftCreateAttempts ?? 0, request.send?.draftId ?? null);
    if (opts.logDraftUnconfirmed && draftUnconfirmed) {
      logger.warn('send.draft_unconfirmed', {
        requestId,
        retryCount: request.send?.attempts ?? 0,
        outcome: 'ok',
        component: 'send'
      });
    }
    const notified = request.notifiedAt === null ? await notifySent(request, draftUnconfirmed) : true;
    const recorded = request.logRecordedAt === null ? await recordSentLog(request) : true;
    if (notified && recorded) {
      await revokeOldCorrectionFiles(request, leaseToken, opts.deadline);
      try {
        const marked = await sendStore.markSent(requestId, leaseToken);
        if (marked === 'lease_lost') {
          logger.warn('send.lease_lost', { requestId, outcome: 'in_progress', component: 'send' });
          return 'retryable_error';
        }
      } catch (error) {
        if (opts.finalAttempt) {
          logger.error('send.sent_record_exhausted', {
            requestId,
            retryCount: request.send?.attempts ?? 0,
            outcome: 'error',
            component: 'firestore',
            error
          });
          return 'abandoned';
        }
        logger.warn('send.attempt_failed', { requestId, outcome: 'retryable_error', component: 'firestore', error });
        return 'retryable_error';
      }
      logger.info('send.sent', { requestId, outcome: 'ok', component: 'send' });
      return 'sent';
    }
    if (opts.finalAttempt) {
      logger.error('send.sent_record_exhausted', {
        requestId,
        retryCount: request.send?.attempts ?? 0,
        outcome: 'error',
        component: 'send'
      });
      await slackPoster
        .postThreadMessage({
          channelId: request.channelId,
          threadTs: request.threadTs,
          ...threadNoticeOf(request, SENT_RECORD_FAILED_TEXT)
        })
        .catch((error: unknown) => {
          logger.warn('send.notice_failed', { requestId, outcome: 'error', component: 'send', error });
        });
      return 'abandoned';
    }
    return 'retryable_error';
  }

  /** `PROCESSING` でない依頼。終わりの状態（`FAILED`・`SEND_UNKNOWN`）で、知らせか記録が済んでいなければ、その分だけをやり直す。 */
  async function settle(request: ApprovalRequest): Promise<SendOutcome> {
    const { requestId } = request;
    if (
      (request.status === 'FAILED' || request.status === 'SEND_UNKNOWN') &&
      (request.notifiedAt === null || request.logRecordedAt === null)
    ) {
      logger.info('send.renotify', { requestId, outcome: 'in_progress', component: 'send' });
      return concludeEnding(request, endingOf(request, request.status));
    }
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
        return runClaimedSend(claim, {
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
          getFileStates: approvalStore.getFileStates,
          buildMail,
          concludeEnding,
          concludeSent
        });
      case 'settled':
        return settle(claim.request);
      case 'busy':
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

/**
 * @module services/prepare-service
 * `/internal/tasks/prepare` の業務フロー（実行リース取得・依頼解析・顧客照合・聞き返し投稿・統一エラー分類）を提供する。
 */
import { ErrorCode } from '@slack/web-api';
import {
  type CustomerMatchResult,
  checkCustomerConflict,
  matchCustomer,
  matchCustomerById
} from '../domain/customer-matcher.ts';
import { MAX_REQUEST_TEXT_LENGTH, type RequestTargetResult, resolveRequestTarget } from '../domain/invoice-request.ts';
import {
  buildClarificationMessage,
  buildSystemErrorMessage,
  type ClarificationInput,
  type SlackMessagePayload
} from '../domain/preview-formatter.ts';
import type { PrepareTaskPayload } from '../handlers/internal-prepare.ts';
import type { LogComponent, Logger, LogOutcome } from '../utils/logger.ts';
import type { DriveFolderReader } from './drive.ts';
import type { DriveContentHasher } from './drive-content.ts';
import { type ApprovalStore, LeaseLostError, type PrepareStore } from './firestore.ts';
import { type GeminiExtractor, GeminiOutputError } from './gemini.ts';
import { createPreviewFlow, type PostOnceResult } from './preview-flow.ts';
import { type CustomerSheetReader, SheetsSchemaError } from './sheets.ts';
import { type SlackPoster, SlackPostRejectedError } from './slack-poster.ts';

const MAX_PREPARE_RETRY_COUNT = 4;
const MAX_CAUSE_DEPTH = 3;
const TERMINAL_HTTP_STATUSES = new Set([400, 401, 403, 404]);
const SLACK_TERMINAL_HTTP_STATUSES = new Set([400, 401, 403]);

/** 統一エラー分類の結果型。 */
export type PrepareErrorClassification =
  | { kind: 'terminal'; component: LogComponent }
  | { kind: 'definite_slack_reject'; retryable: boolean; component: 'slack' }
  | { kind: 'ambiguous_post'; component: 'slack' }
  | { kind: 'retryable'; component: LogComponent };

/** `prepare` タスク処理の HTTP レスポンス結果。 */
export type PrepareTaskResult = Readonly<{
  httpStatus: 200 | 503;
  status:
    | 'accepted'
    | 'already_handled'
    | 'post_ambiguous'
    | 'in_progress'
    | 'clarification_sent'
    | 'usage_guidance'
    | 'retryable_error'
    | 'terminal_failed'
    | 'post_unknown'
    | 'preview_sent'
    | 'preview_unsaved';
}>;

/** {@link createPrepareService} に注入する依存関係と設定。 */
export type PrepareServiceOptions = Readonly<{
  prepareStore: PrepareStore;
  geminiExtractor: GeminiExtractor;
  customerSheetReader: CustomerSheetReader;
  slackPoster: SlackPoster;
  driveFolderReader: DriveFolderReader;
  driveContentHasher: DriveContentHasher;
  approvalStore: ApprovalStore;
  invoiceFilePrefixes: readonly string[];
  appEnv: 'dev' | 'prod';
  shareTtlDays: number;
  mailSignature?: string | undefined;
  logger: Logger;
  clock?: () => Date;
}>;

/** `/internal/tasks/prepare` の実処理を行うサービスインターフェース。 */
export type PrepareService = Readonly<{
  /**
   * 指定タスクを冪等・リーストークン検証付きで処理する。
   *
   * @param task - 準備タスクペイロード。
   * @param retryCount - Cloud Tasks リトライ回数。
   * @returns HTTP ステータスと処理状態 {@link PrepareTaskResult}。
   * @throws {Error} `claimPrepare` 等のストア呼び出しが例外を投げた場合。
   */
  handlePrepareTask: (task: PrepareTaskPayload, retryCount: number) => Promise<PrepareTaskResult>;
}>;

function readProp(target: object, key: string): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return undefined;
  }
}

function readHttpStatus(error: object, depth = 0, seen = new Set<object>()): number | undefined {
  if (depth > MAX_CAUSE_DEPTH || seen.has(error)) {
    return undefined;
  }
  seen.add(error);

  for (const key of ['status', 'statusCode']) {
    const val = readProp(error, key);
    if (typeof val === 'number' && Number.isInteger(val)) return val;
  }
  const response = readProp(error, 'response');
  if (typeof response === 'object' && response !== null) {
    const status = readProp(response, 'status');
    if (typeof status === 'number' && Number.isInteger(status)) return status;
  }
  const cause = readProp(error, 'cause');
  if (typeof cause === 'object' && cause !== null) {
    return readHttpStatus(cause, depth + 1, seen);
  }
  return undefined;
}

function hasDataOkFalse(error: object): boolean {
  const data = readProp(error, 'data');
  return typeof data === 'object' && data !== null && readProp(data, 'ok') === false;
}

/**
 * 発生した例外を統一ポリシーに従って分類する。エラーメッセージ等の機密情報は参照・出力しない。
 *
 * @param error - 捕捉された例外。
 * @param context - 発生フェーズ（投稿前 `before_post` または Slack 投稿中 `slack_post`）。
 * @returns 分類結果 {@link PrepareErrorClassification}。
 */
export function classifyPrepareError(
  error: unknown,
  context: { phase?: 'before_post' | 'slack_post' } = {}
): PrepareErrorClassification {
  const phase = context.phase ?? 'before_post';

  if (phase === 'slack_post') {
    if (error instanceof SlackPostRejectedError) {
      return { kind: 'definite_slack_reject', retryable: false, component: 'slack' };
    }
    if (typeof error === 'object' && error !== null) {
      const code = readProp(error, 'code');
      if (code === ErrorCode.PlatformError || hasDataOkFalse(error)) {
        return { kind: 'definite_slack_reject', retryable: false, component: 'slack' };
      }
      if (code === ErrorCode.RateLimitedError) {
        return { kind: 'definite_slack_reject', retryable: true, component: 'slack' };
      }
      const status = readHttpStatus(error);
      if (status === 429) {
        return { kind: 'definite_slack_reject', retryable: true, component: 'slack' };
      }
      if (status !== undefined && SLACK_TERMINAL_HTTP_STATUSES.has(status)) {
        return { kind: 'definite_slack_reject', retryable: false, component: 'slack' };
      }
    }
    return { kind: 'ambiguous_post', component: 'slack' };
  }

  if (error instanceof LeaseLostError) return { kind: 'terminal', component: 'firestore' };
  if (error instanceof SheetsSchemaError) return { kind: 'terminal', component: 'sheets' };
  if (error instanceof GeminiOutputError) return { kind: 'terminal', component: 'gemini' };

  if (typeof error === 'object' && error !== null) {
    const name = readProp(error, 'name');
    if (name === 'LeaseLostError') return { kind: 'terminal', component: 'firestore' };
    if (name === 'SheetsSchemaError') return { kind: 'terminal', component: 'sheets' };
    if (name === 'GeminiOutputError') return { kind: 'terminal', component: 'gemini' };
    if (name === 'DriveLimitError' || name === 'DriveSchemaError') return { kind: 'terminal', component: 'drive' };
    if (name === 'FileStateSchemaError') return { kind: 'terminal', component: 'firestore' };

    const status = readHttpStatus(error);
    if (status !== undefined && TERMINAL_HTTP_STATUSES.has(status)) {
      return { kind: 'terminal', component: 'prepare' };
    }
  }

  return { kind: 'retryable', component: 'prepare' };
}

function targetToClarification(
  target: Exclude<RequestTargetResult, { kind: 'explicit_files' | 'by_month' }>
): ClarificationInput {
  switch (target.kind) {
    case 'request_too_long':
      return { kind: 'request_too_long', maxLength: target.maxLength };
    case 'invalid_filename':
      return { kind: 'invalid_filename', invalidTokens: target.invalidTokens, expectedFormat: target.expectedFormat };
    case 'usage_guidance':
      return { kind: 'usage_guidance' };
    case 'inconsistent_filenames':
      return { kind: 'inconsistent_filenames' };
    case 'conflict_with_filename':
      return { kind: 'conflict_with_filename', conflictReason: target.conflictReason };
    case 'missing_customer':
      return { kind: 'missing_customer' };
    case 'missing_month':
      return { kind: 'missing_month', targetYear: target.targetYear };
    case 'relative_year_unresolved':
      return { kind: 'relative_year_unresolved' };
    case 'relative_month_unresolved':
      return { kind: 'relative_month_unresolved' };
  }
}

function customerErrorToClarification(match: Exclude<CustomerMatchResult, { kind: 'matched' }>): ClarificationInput {
  switch (match.kind) {
    case 'not_found':
      return { kind: 'customer_not_found' };
    case 'ambiguous':
      return { kind: 'customer_ambiguous' };
    case 'duplicate_id':
      return { kind: 'customer_duplicate_id', customerId: match.customerId };
    case 'inactive':
      return { kind: 'customer_inactive', companyName: match.companyName };
    case 'invalid_emails':
      return { kind: 'customer_invalid_emails', companyName: match.companyName };
  }
}

/**
 * `/internal/tasks/prepare` の実処理を担う {@link PrepareService} を生成する。
 *
 * @param options - ストア・外部サービス・ロガー等の依存関係。
 * @returns {@link PrepareService} 実装オブジェクト。
 */
export function createPrepareService(options: PrepareServiceOptions): PrepareService {
  const clock = options.clock ?? (() => new Date());
  const { prepareStore, geminiExtractor, customerSheetReader, slackPoster, invoiceFilePrefixes, logger } = options;
  // プレビュー経路も下で宣言する投稿の共通処理を通し、二重投稿の不変条件を共有する
  const previewFlow = createPreviewFlow({
    driveFolderReader: options.driveFolderReader,
    driveContentHasher: options.driveContentHasher,
    approvalStore: options.approvalStore,
    invoiceFilePrefixes,
    appEnv: options.appEnv,
    shareTtlDays: options.shareTtlDays,
    mailSignature: options.mailSignature,
    logger,
    helpers: {
      postClarification: (task, leaseToken, retryCount, message) =>
        postOnceAndFinish(task, leaseToken, retryCount, message, 'clarification_sent', 'clarification_sent'),
      postOnce,
      markTerminalFailed: safeMarkTerminalFailed
    }
  });

  async function safeMarkTerminalFailed(eventId: string, leaseToken: string, replyMessageTs?: string): Promise<void> {
    try {
      await prepareStore.markPrepareDone(eventId, leaseToken, {
        state: 'TERMINAL_FAILED',
        ...(replyMessageTs !== undefined && { replyMessageTs })
      });
    } catch (error) {
      if (error instanceof LeaseLostError) {
        logger.warn('prepare.lease_lost', { eventId, outcome: 'terminal_failed', component: 'firestore' });
      } else {
        logger.error('prepare.terminal_mark_failed', {
          eventId,
          outcome: 'terminal_failed',
          component: 'firestore',
          error
        });
      }
    }
  }

  async function sendErrorNotice(task: PrepareTaskPayload, leaseToken: string): Promise<PrepareTaskResult> {
    try {
      await prepareStore.markPostAttempted(task.eventId, leaseToken);
    } catch (error) {
      if (error instanceof LeaseLostError) {
        logger.warn('prepare.lease_lost', {
          eventId: task.eventId,
          outcome: 'terminal_failed',
          component: 'firestore'
        });
        return { httpStatus: 200, status: 'terminal_failed' };
      }
      logger.error('prepare.error_notice_failed', {
        eventId: task.eventId,
        outcome: 'terminal_failed',
        component: 'firestore',
        error
      });
      await safeMarkTerminalFailed(task.eventId, leaseToken);
      return { httpStatus: 200, status: 'terminal_failed' };
    }

    const errorMessage = buildSystemErrorMessage();
    let replyMessageTs: string | undefined;
    try {
      const posted = await slackPoster.postThreadMessage({
        channelId: task.channelId,
        threadTs: task.threadTs,
        text: errorMessage.text,
        blocks: errorMessage.blocks
      });
      replyMessageTs = posted.ts;
    } catch (noticeError) {
      logger.error('prepare.error_notice_failed', {
        eventId: task.eventId,
        outcome: 'terminal_failed',
        component: 'slack',
        error: noticeError
      });
      await safeMarkTerminalFailed(task.eventId, leaseToken);
      return { httpStatus: 200, status: 'terminal_failed' };
    }

    await safeMarkTerminalFailed(task.eventId, leaseToken, replyMessageTs);
    return { httpStatus: 200, status: 'terminal_failed' };
  }

  async function handleRetryableError(
    task: PrepareTaskPayload,
    leaseToken: string,
    retryCount: number,
    component: LogComponent,
    error: unknown
  ): Promise<PrepareTaskResult> {
    if (retryCount >= MAX_PREPARE_RETRY_COUNT) {
      logger.error('prepare.terminal_failed', {
        eventId: task.eventId,
        outcome: 'terminal_failed',
        retryCount,
        component,
        error
      });
      return sendErrorNotice(task, leaseToken);
    }

    try {
      await prepareStore.releasePrepareForRetry(task.eventId, leaseToken);
    } catch (releaseError) {
      if (releaseError instanceof LeaseLostError) {
        logger.warn('prepare.lease_lost', {
          eventId: task.eventId,
          outcome: 'terminal_failed',
          component: 'firestore'
        });
        return { httpStatus: 200, status: 'terminal_failed' };
      }
      logger.error('prepare.release_retry_failed', {
        eventId: task.eventId,
        outcome: 'retryable_error',
        retryCount,
        component: 'firestore',
        error: releaseError
      });
    }

    logger.warn('prepare.retryable_error', {
      eventId: task.eventId,
      outcome: 'retryable_error',
      retryCount,
      component,
      error
    });
    return { httpStatus: 503, status: 'retryable_error' };
  }

  async function handlePostFailure(
    task: PrepareTaskPayload,
    leaseToken: string,
    retryCount: number,
    postError: unknown
  ): Promise<PrepareTaskResult> {
    const classified = classifyPrepareError(postError, { phase: 'slack_post' });
    if (classified.kind === 'definite_slack_reject') {
      try {
        await prepareStore.clearPostAttempted(task.eventId, leaseToken);
      } catch (clearError) {
        if (clearError instanceof LeaseLostError) {
          logger.warn('prepare.lease_lost', {
            eventId: task.eventId,
            outcome: 'terminal_failed',
            component: 'firestore'
          });
          return { httpStatus: 200, status: 'terminal_failed' };
        }
        logger.error('prepare.clear_post_attempted_failed', {
          eventId: task.eventId,
          outcome: 'post_unknown',
          component: 'firestore',
          error: clearError
        });
        return { httpStatus: 200, status: 'post_unknown' };
      }

      if (classified.retryable) {
        return handleRetryableError(task, leaseToken, retryCount, 'slack', postError);
      }
      logger.error('prepare.terminal_failed', {
        eventId: task.eventId,
        outcome: 'terminal_failed',
        retryCount,
        component: 'slack',
        error: postError
      });
      return sendErrorNotice(task, leaseToken);
    }

    try {
      await prepareStore.markPostUnknown(task.eventId, leaseToken);
    } catch (markUnknownError) {
      if (markUnknownError instanceof LeaseLostError) {
        logger.warn('prepare.lease_lost', {
          eventId: task.eventId,
          outcome: 'post_unknown',
          component: 'firestore'
        });
      } else {
        logger.error('prepare.post_unknown_mark_failed', {
          eventId: task.eventId,
          outcome: 'post_unknown',
          component: 'firestore',
          error: markUnknownError
        });
      }
    }
    logger.error('prepare.post_unknown', {
      eventId: task.eventId,
      outcome: 'post_unknown',
      component: 'prepare',
      error: postError
    });
    return { httpStatus: 200, status: 'post_unknown' };
  }

  /** `beforePost`（`postAttempted` の確定）の後に `chat.postMessage` を 1 回だけ呼ぶ。失敗は分類して最終結果にする。 */
  async function postOnce(
    task: PrepareTaskPayload,
    leaseToken: string,
    retryCount: number,
    message: SlackMessagePayload,
    beforePost: () => Promise<void>
  ): Promise<PostOnceResult> {
    await beforePost();
    try {
      const posted = await slackPoster.postThreadMessage({
        channelId: task.channelId,
        threadTs: task.threadTs,
        text: message.text,
        blocks: message.blocks
      });
      return { posted: true, ts: posted.ts };
    } catch (postError) {
      return { posted: false, result: await handlePostFailure(task, leaseToken, retryCount, postError) };
    }
  }

  async function postOnceAndFinish(
    task: PrepareTaskPayload,
    leaseToken: string,
    retryCount: number,
    message: SlackMessagePayload,
    outcome: Extract<LogOutcome, 'clarification_sent' | 'usage_guidance' | 'accepted'>,
    resultStatus: 'clarification_sent' | 'usage_guidance' | 'accepted'
  ): Promise<PrepareTaskResult> {
    const posted = await postOnce(task, leaseToken, retryCount, message, () =>
      prepareStore.markPostAttempted(task.eventId, leaseToken)
    );
    if (!posted.posted) return posted.result;
    const replyMessageTs = posted.ts;

    try {
      await prepareStore.markPrepareDone(task.eventId, leaseToken, {
        state: 'DONE',
        ...(replyMessageTs !== undefined && { replyMessageTs })
      });
    } catch (doneError) {
      if (doneError instanceof LeaseLostError) {
        logger.warn('prepare.lease_lost', {
          eventId: task.eventId,
          outcome: 'terminal_failed',
          component: 'firestore'
        });
        return { httpStatus: 200, status: 'terminal_failed' };
      }
      logger.error('prepare.done_mark_failed', {
        eventId: task.eventId,
        outcome,
        component: 'firestore',
        error: doneError
      });
      return { httpStatus: 200, status: resultStatus };
    }

    logger.info('prepare.completed', {
      eventId: task.eventId,
      outcome,
      component: 'prepare'
    });
    return { httpStatus: 200, status: resultStatus };
  }

  async function runWorkflow(
    task: PrepareTaskPayload,
    leaseToken: string,
    retryCount: number
  ): Promise<PrepareTaskResult> {
    if (task.text.length > MAX_REQUEST_TEXT_LENGTH) {
      const msg = buildClarificationMessage({ kind: 'request_too_long', maxLength: MAX_REQUEST_TEXT_LENGTH });
      return postOnceAndFinish(task, leaseToken, retryCount, msg, 'clarification_sent', 'clarification_sent');
    }

    const now = clock();
    const extracted = await geminiExtractor.extract(task.text, now);
    const target = resolveRequestTarget({
      text: task.text,
      extracted,
      invoiceFilePrefixes,
      now
    });

    if (target.kind !== 'explicit_files' && target.kind !== 'by_month') {
      const targetClarification = targetToClarification(target);
      const msg = buildClarificationMessage(targetClarification);
      const isUsage = targetClarification.kind === 'usage_guidance';
      return postOnceAndFinish(
        task,
        leaseToken,
        retryCount,
        msg,
        isUsage ? 'usage_guidance' : 'clarification_sent',
        isUsage ? 'usage_guidance' : 'clarification_sent'
      );
    }

    const rows = await customerSheetReader.fetchCustomers();
    const customerMatch =
      target.kind === 'explicit_files'
        ? matchCustomerById(target.customerId, rows)
        : matchCustomer(target.customerQuery, rows);

    if (customerMatch.kind !== 'matched') {
      const msg = buildClarificationMessage(customerErrorToClarification(customerMatch));
      return postOnceAndFinish(task, leaseToken, retryCount, msg, 'clarification_sent', 'clarification_sent');
    }

    if (target.kind === 'explicit_files' && checkCustomerConflict(target.customerId, extracted.customerQuery, rows)) {
      const msg = buildClarificationMessage({ kind: 'conflict_with_filename', conflictReason: 'customer' });
      return postOnceAndFinish(task, leaseToken, retryCount, msg, 'clarification_sent', 'clarification_sent');
    }

    return previewFlow.run({ task, leaseToken, retryCount, target, customer: customerMatch.customer, now });
  }

  async function handlePrepareTask(task: PrepareTaskPayload, retryCount: number): Promise<PrepareTaskResult> {
    const claim = await prepareStore.claimPrepare(task.eventId);
    if (!claim.claimed) {
      if (claim.reason === 'already_handled') {
        logger.info('prepare.already_handled', {
          eventId: task.eventId,
          outcome: 'already_handled',
          component: 'prepare'
        });
        return { httpStatus: 200, status: 'already_handled' };
      }
      if (claim.reason === 'post_ambiguous') {
        logger.error('prepare.post_ambiguous', {
          eventId: task.eventId,
          outcome: 'post_ambiguous',
          component: 'prepare'
        });
        return { httpStatus: 200, status: 'post_ambiguous' };
      }
      logger.warn('prepare.in_progress', {
        eventId: task.eventId,
        outcome: 'in_progress',
        component: 'prepare'
      });
      return { httpStatus: 503, status: 'in_progress' };
    }

    const leaseToken = claim.leaseToken;
    try {
      return await runWorkflow(task, leaseToken, retryCount);
    } catch (error) {
      if (error instanceof LeaseLostError) {
        logger.warn('prepare.lease_lost', {
          eventId: task.eventId,
          outcome: 'terminal_failed',
          component: 'firestore'
        });
        return { httpStatus: 200, status: 'terminal_failed' };
      }

      const classified = classifyPrepareError(error, { phase: 'before_post' });
      if (classified.kind === 'terminal') {
        logger.error('prepare.terminal_failed', {
          eventId: task.eventId,
          outcome: 'terminal_failed',
          retryCount,
          component: classified.component,
          error
        });
        return sendErrorNotice(task, leaseToken);
      }

      return handleRetryableError(task, leaseToken, retryCount, classified.component, error);
    }
  }

  return { handlePrepareTask };
}

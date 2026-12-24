/**
 * @module services/preview-flow
 * 顧客確定後の Drive 照合・前月案内・送信履歴の取得・プレビュー投稿と `approval_requests` の保存。
 * 投稿の共通処理（エラー分類・リース・`postAttempted`）は {@link PreviewPostingHelpers} として注入される。
 */
import type { MatchedCustomer } from '../domain/customer-matcher.ts';
import { type DrivePdfFile, type MatchedDriveFile, matchDriveFiles } from '../domain/drive-matcher.ts';
import { previousYearMonth, type RequestTargetResult } from '../domain/invoice-request.ts';
import {
  buildClarificationMessage,
  buildPreviewMessage,
  type ClarificationInput,
  type FilePreviewState,
  type SlackMessagePayload
} from '../domain/preview-formatter.ts';
import type { PrepareTaskPayload } from '../handlers/internal-prepare.ts';
import { addDays, jstDate } from '../utils/jst-date.ts';
import type { Logger } from '../utils/logger.ts';
import type { DriveFolderReader } from './drive.ts';
import { type ApprovalRequestDraft, type ApprovalStore, LeaseLostError } from './firestore.ts';
import type { PrepareTaskResult } from './prepare-service.ts';

const SAVE_PREVIEW_ATTEMPTS = 2;

/** 承認依頼の `files` の 1 件を、プレビュー表示用の状態にする。 */
function toPreviewFile(file: ApprovalRequestDraft['files'][number]): FilePreviewState {
  return {
    fileId: file.fileId,
    fileName: file.fileName,
    ...(file.webViewLink !== null && { webViewLink: file.webViewLink }),
    lastSentAtJst: file.lastSentAt ? jstDate(file.lastSentAt.toDate()) : null,
    lastSendStatus: file.lastSendStatus,
    shareStatus: file.shareStatus,
    shareExpiresAt: file.shareExpiresAt
  };
}

/** {@link PreviewPostingHelpers.postOnce} の結果。`posted: false` のときは、呼び出し側がそのまま返す最終結果を持つ。 */
export type PostOnceResult = { posted: true; ts: string | undefined } | { posted: false; result: PrepareTaskResult };

/** `prepare-service` が持つ投稿の共通処理。二重投稿を防ぐ不変条件（`postAttempted`・確定拒否・結果不明）を集約する。 */
export type PreviewPostingHelpers = Readonly<{
  /** 聞き返し・案内を 1 回だけ投稿して `DONE` で終える。 */
  postClarification: (
    task: PrepareTaskPayload,
    leaseToken: string,
    retryCount: number,
    message: SlackMessagePayload
  ) => Promise<PrepareTaskResult>;
  /** `beforePost`（`postAttempted` の確定）の後に 1 回だけ投稿する。失敗時は分類済みの最終結果を返す。 */
  postOnce: (
    task: PrepareTaskPayload,
    leaseToken: string,
    retryCount: number,
    message: SlackMessagePayload,
    beforePost: () => Promise<void>
  ) => Promise<PostOnceResult>;
  /** `TERMINAL_FAILED` への遷移を試みる。失敗（リース喪失を含む）は記録するだけで投げない。 */
  markTerminalFailed: (eventId: string, leaseToken: string, replyMessageTs?: string) => Promise<void>;
}>;

/** {@link createPreviewFlow} の依存関係と設定。 */
export type PreviewFlowOptions = Readonly<{
  driveFolderReader: DriveFolderReader;
  approvalStore: ApprovalStore;
  invoiceFilePrefixes: readonly string[];
  appEnv: 'dev' | 'prod';
  shareTtlDays: number;
  mailSignature?: string | undefined;
  logger: Logger;
  helpers: PreviewPostingHelpers;
}>;

/** {@link PreviewFlow.run} の入力。 */
export type PreviewFlowInput = Readonly<{
  task: PrepareTaskPayload;
  leaseToken: string;
  retryCount: number;
  target: Extract<RequestTargetResult, { kind: 'explicit_files' | 'by_month' }>;
  customer: MatchedCustomer;
  now: Date;
}>;

/** 顧客確定後のプレビュー経路。 */
export type PreviewFlow = Readonly<{
  /**
   * Drive 照合から投稿・保存までを行う。聞き返しは投稿して `DONE` にし、プレビューは `POSTING` → 投稿 → `PENDING` の順で確定する。
   *
   * @param input - タスク・リーストークン・確定済みの対象と顧客・現在時刻。
   * @returns HTTP ステータスと処理状態。
   * @throws {Error} Drive・`file_states` の取得失敗、またはリース喪失。呼び出し側が統一エラー分類で扱う。
   */
  run: (input: PreviewFlowInput) => Promise<PrepareTaskResult>;
}>;

/** タスク・顧客・照合結果から、`approval_requests` に保存する前の承認依頼を組み立てる。 */
function buildDraft(
  input: Pick<PreviewFlowInput, 'task' | 'customer' | 'target'>,
  files: ApprovalRequestDraft['files'],
  previewEstimatedExpiresAt: string
): ApprovalRequestDraft {
  const { task, customer, target } = input;
  return {
    requestId: task.eventId,
    eventId: task.eventId,
    channelId: task.channelId,
    threadTs: task.threadTs,
    requestedBy: task.requestedBy,
    customer: {
      customerId: customer.customerId,
      companyName: customer.companyName,
      contactName: customer.contactName,
      toEmails: [...customer.toEmails],
      ccEmails: [...customer.ccEmails]
    },
    targetMonth: target.targetMonth,
    files,
    previewEstimatedExpiresAt
  };
}

/**
 * プレビュー経路 {@link PreviewFlow} を生成する。
 *
 * @param options - Drive・Firestore・設定・投稿の共通処理。
 * @returns {@link PreviewFlow} 実装オブジェクト。
 */
export function createPreviewFlow(options: PreviewFlowOptions): PreviewFlow {
  const { driveFolderReader, approvalStore, invoiceFilePrefixes, helpers, logger } = options;

  const byMonth = (customer: MatchedCustomer, targetMonth: string) =>
    ({ kind: 'by_month', customerId: customer.customerId, targetMonth }) as const;

  /** 月の指定がなく当月に PDF がないとき、前月の未送信・結果不明の PDF があれば案内を返す。 */
  async function prevMonthGuidance(
    driveFiles: readonly DrivePdfFile[],
    target: PreviewFlowInput['target'],
    customer: MatchedCustomer
  ): Promise<ClarificationInput | undefined> {
    if (target.kind !== 'by_month' || !target.monthWasInferred) return undefined;
    const prevTargetMonth = previousYearMonth(target.targetMonth);
    const previous = matchDriveFiles(driveFiles, byMonth(customer, prevTargetMonth), invoiceFilePrefixes);
    if (previous.kind !== 'matched') return undefined;
    const states = await approvalStore.getFileStates(previous.files.map(f => f.fileId));
    const sendStatuses = previous.files.map(f => states.get(f.fileId)?.lastSendStatus ?? null);
    const { companyName } = customer;
    if (sendStatuses.includes(null)) return { kind: 'prev_month_available', prevTargetMonth, companyName };
    if (sendStatuses.includes('SEND_UNKNOWN')) return { kind: 'prev_month_unknown_only', prevTargetMonth, companyName };
    return undefined;
  }

  /** 照合済みの PDF に `file_states` の送信履歴・共有状態を付けて、承認依頼の `files` にする。 */
  async function buildFiles(matched: readonly MatchedDriveFile[]): Promise<ApprovalRequestDraft['files']> {
    const states = await approvalStore.getFileStates(matched.map(f => f.fileId));
    return matched.map(file => {
      const state = states.get(file.fileId);
      return {
        fileId: file.fileId,
        fileName: file.fileName,
        webViewLink: file.webViewLink ?? null,
        alreadySent: (state?.lastSendStatus ?? null) !== null,
        lastSentAt: state?.lastSentAt ?? null,
        lastSendStatus: state?.lastSendStatus ?? null,
        shareStatus: state?.shareStatus ?? 'PRIVATE',
        shareExpiresAt: state?.shareExpiresAt ?? null
      };
    });
  }

  /** 投稿が確定した後に `PENDING` への保存を試みる（最大 {@link SAVE_PREVIEW_ATTEMPTS} 回。リース喪失では再試行しない）。 */
  async function savePreview(params: Parameters<ApprovalStore['saveApprovalPreview']>[0]) {
    let lastError: unknown;
    for (let attempt = 0; attempt < SAVE_PREVIEW_ATTEMPTS; attempt++) {
      try {
        await approvalStore.saveApprovalPreview(params);
        return { saved: true } as const;
      } catch (error) {
        lastError = error;
        if (error instanceof LeaseLostError) break;
      }
    }
    return { saved: false, error: lastError } as const;
  }

  /** 投稿が確定した後の保存と結果の記録。ここでは追い投稿も再投稿もしない。 */
  async function finishPosted(
    input: PreviewFlowInput,
    ts: string | undefined,
    fileCount: number
  ): Promise<PrepareTaskResult> {
    const { task, leaseToken, target } = input;
    // ts がなければ保存できないので、再試行せず保存の失敗とは別のログ（missing_message_ts）にする
    const outcome =
      ts === undefined
        ? ({ saved: false, error: undefined, problems: ['missing_message_ts'] } as const)
        : await savePreview({ eventId: task.eventId, leaseToken, requestId: task.eventId, previewMessageTs: ts });
    const logFields = { eventId: task.eventId, requestId: task.eventId } as const;
    if (outcome.saved) {
      logger.info('prepare.preview_posted', {
        ...logFields,
        targetMonth: target.targetMonth,
        fileCount,
        outcome: 'preview_sent',
        component: 'prepare'
      });
      return { httpStatus: 200, status: 'preview_sent' };
    }
    logger.error('prepare.preview_unsaved', {
      ...logFields,
      outcome: 'preview_unsaved',
      component: 'firestore',
      ...('problems' in outcome && { problems: outcome.problems }),
      ...(outcome.error !== undefined && { error: outcome.error })
    });
    await helpers.markTerminalFailed(task.eventId, leaseToken, ts);
    return { httpStatus: 200, status: 'preview_unsaved' };
  }

  async function run(input: PreviewFlowInput): Promise<PrepareTaskResult> {
    const { task, leaseToken, retryCount, target, customer, now } = input;
    const post = (message: SlackMessagePayload) => helpers.postClarification(task, leaseToken, retryCount, message);
    const clarify = (clarification: ClarificationInput) => post(buildClarificationMessage(clarification));

    // Drive の一覧は 1 回だけ取得し、前月の確認でも再利用する
    const driveFiles = await driveFolderReader.listPdfFiles();
    const match = matchDriveFiles(
      driveFiles,
      target.kind === 'by_month'
        ? byMonth(customer, target.targetMonth)
        : { kind: 'explicit_files', filenames: target.filenames },
      invoiceFilePrefixes
    );
    if (match.kind === 'missing_files') {
      return clarify({ kind: 'missing_files', missingFilenames: match.missingFilenames });
    }
    if (match.kind === 'duplicate_conflict') {
      return clarify({ kind: 'duplicate_conflict', conflictingFilenames: match.conflictingFilenames });
    }
    if (match.kind === 'not_found') {
      const guidance = await prevMonthGuidance(driveFiles, target, customer);
      return clarify(guidance ?? { kind: 'files_not_found', targetMonth: target.targetMonth });
    }

    const files = await buildFiles(match.files);
    const previewEstimatedExpiresAt = addDays(jstDate(now), options.shareTtlDays);
    const message = buildPreviewMessage({
      requestId: task.eventId,
      requestedBy: task.requestedBy,
      appEnv: options.appEnv,
      customer,
      targetMonth: target.targetMonth,
      files: files.map(toPreviewFile),
      previewEstimatedExpiresAt,
      shareTtlDays: options.shareTtlDays,
      mailSignature: options.mailSignature
    });
    // 承認ボタンのない案内（表示上限超過）は承認依頼を作らず、聞き返しとして投稿する
    if (!message.blocks.some(block => block.type === 'actions')) return post(message);

    const request = buildDraft(input, files, previewEstimatedExpiresAt);
    const posted = await helpers.postOnce(task, leaseToken, retryCount, message, () =>
      approvalStore.beginApprovalPosting({ eventId: task.eventId, leaseToken, request })
    );
    if (!posted.posted) return posted.result;

    return finishPosted(input, posted.ts, files.length);
  }

  return { run };
}

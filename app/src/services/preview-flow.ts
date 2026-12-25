/**
 * @module services/preview-flow
 * 顧客確定後の Drive 照合・前月案内・送信履歴の取得・プレビュー投稿と `approval_requests` の保存。
 * 投稿の共通処理（エラー分類・リース・`postAttempted`）は {@link PreviewPostingHelpers} として注入される。
 */
import { generateApprovalCode, hashApprovalCode } from '../domain/approval-code.ts';
import type { MatchedCustomer } from '../domain/customer-matcher.ts';
import { type DrivePdfFile, type MatchedDriveFile, matchDriveFiles } from '../domain/drive-matcher.ts';
import { resolveSendHistory, type SendHistoryResult } from '../domain/invoice-history.ts';
import { previousYearMonth, type RequestTargetResult } from '../domain/invoice-request.ts';
import {
  buildClarificationMessage,
  buildPreviewMessage,
  type ClarificationInput,
  type FilePreviewState,
  type SlackMessagePayload
} from '../domain/preview-formatter.ts';
import type { PrepareTaskPayload } from '../handlers/internal-prepare.ts';
import { addDays, jstDate, jstDateTime } from '../utils/jst-date.ts';
import type { Logger } from '../utils/logger.ts';
import type { DriveFolderReader } from './drive.ts';
import type { DriveContentHasher } from './drive-content.ts';
import { type ApprovalRequestDraft, type ApprovalStore, type FileState, LeaseLostError } from './firestore.ts';
import type { PrepareTaskResult } from './prepare-service.ts';

const SAVE_PREVIEW_ATTEMPTS = 2;

/** 照合済みのファイルと、その送信履歴の判定（最後の送信は `file_states` の文書そのもの）。判定がないファイルは作れない。 */
type FileWithHistory<F extends MatchedDriveFile> = Readonly<{ file: F; history: SendHistoryResult<FileState> }>;

/** ハッシュ値（Drive の `sha256Checksum`。なければ PDF の中身から計算したもの）がある、照合済みのファイル。 */
type HashedDriveFile = MatchedDriveFile & Readonly<{ sha256: string }>;

const hasSha256 = (file: MatchedDriveFile): file is HashedDriveFile => file.sha256 !== undefined;

/** 承認依頼の `files` の 1 件を、プレビュー表示用の状態にする。 */
function toPreviewFile(file: ApprovalRequestDraft['files'][number]): FilePreviewState {
  return {
    fileId: file.fileId,
    fileName: file.fileName,
    ...(file.webViewLink !== null && { webViewLink: file.webViewLink }),
    sendHistory: file.sendHistory,
    lastSentAtJst: file.lastSentAt ? jstDateTime(file.lastSentAt.toDate()) : null,
    lastSendStatus: file.lastSendStatus,
    lastFileId: file.lastFileId,
    lastShareStatus: file.lastShareStatus,
    lastShareExpiresAt: file.lastShareExpiresAt,
    shareStatus: file.shareStatus,
    shareExpiresAt: file.shareExpiresAt,
    otherRevokeFailed: file.otherRevokeFailed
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
  /** Drive がハッシュ値を返さない PDF の、中身からの計算。 */
  driveContentHasher: DriveContentHasher;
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

/** プレビューのボタンに入れる承認コードの平文（承認用と拒否用は別の値）。投稿するメッセージにだけ使い、保存はハッシュ値だけにする。 */
type ApprovalCodes = Readonly<{ approveCode: string; rejectCode: string }>;

/** タスク・顧客・照合結果から、`approval_requests` に保存する前の承認依頼を組み立てる。承認コードはハッシュ値だけを入れる。 */
function buildDraft(
  input: Pick<PreviewFlowInput, 'task' | 'customer' | 'target'>,
  files: ApprovalRequestDraft['files'],
  previewEstimatedExpiresAt: string,
  codes: ApprovalCodes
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
    approveCodeHash: hashApprovalCode(codes.approveCode),
    rejectCodeHash: hashApprovalCode(codes.rejectCode),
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
  const { driveFolderReader, driveContentHasher, approvalStore, invoiceFilePrefixes, helpers, logger } = options;

  const byMonth = (customer: MatchedCustomer, targetMonth: string) =>
    ({ kind: 'by_month', customerId: customer.customerId, targetMonth }) as const;

  /**
   * Drive がハッシュ値を返さなかったファイルだけ、中身から計算して足す。
   *
   * @returns 渡したものと同じ順のファイル。計算できないファイルは、ハッシュ値のないまま返す。
   */
  async function completeHashes(
    files: readonly MatchedDriveFile[],
    eventId: string
  ): Promise<readonly MatchedDriveFile[]> {
    const missing = files.filter(f => !hasSha256(f)).map(f => f.fileId);
    if (missing.length === 0) return files;
    const computed = await driveContentHasher.hashPdfContents(missing, eventId);
    return files.map(file => {
      const sha256 = file.sha256 ?? computed.get(file.fileId);
      return sha256 === undefined ? file : { ...file, sha256 };
    });
  }

  /**
   * `file_states` をファイル ID とキーの両方で読み（並行）、ファイルごとに送信履歴を判定する。
   * 前月の案内（ハッシュ値を使わない判定）と、プレビューの `files` の組み立てで同じ関数を使う。
   *
   * @returns 対象と同じ順の、ファイルと判定の組（判定のないファイルは作れない）と、対象のファイル自身の `file_states`（ID で引いたもの）。
   */
  async function resolveHistories<F extends MatchedDriveFile>(
    matched: readonly F[]
  ): Promise<{ entries: readonly FileWithHistory<F>[]; own: ReadonlyMap<string, FileState> }> {
    const [own, byKey] = await Promise.all([
      approvalStore.getFileStates(matched.map(f => f.fileId)),
      approvalStore.findFileStatesByInvoiceKeys(matched.map(f => f.invoiceKey))
    ]);
    const records = [...new Map([...byKey.map(r => [r.fileId, r] as const), ...own]).values()];
    return { entries: matched.map(file => ({ file, history: resolveSendHistory(file, records) })), own };
  }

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
    // 前月の案内は、キーで送信済みの請求書を未送信としない（D14）。ハッシュ値の違いは見ない
    const { entries } = await resolveHistories(previous.files);
    const results = entries.map(({ history }) => history.sendHistory);
    const { companyName } = customer;
    if (results.includes('unsent')) return { kind: 'prev_month_available', prevTargetMonth, companyName };
    if (results.includes('unknown_result')) return { kind: 'prev_month_unknown_only', prevTargetMonth, companyName };
    return undefined;
  }

  /**
   * 照合済みの PDF に送信履歴の判定と共有状態を付けて、承認依頼の `files` にする。
   * 共有の状態は、対象のファイル自身（`shareStatus`）と、最後に送ったファイル（`lastShareStatus`。別のファイルのことがある）を分けて持つ。
   */
  async function buildFiles(matched: readonly HashedDriveFile[]): Promise<ApprovalRequestDraft['files']> {
    const { entries, own } = await resolveHistories(matched);
    return entries.map(({ file, history: { sendHistory, last, otherRevokeFailed } }) => {
      const self = own.get(file.fileId);
      return {
        fileId: file.fileId,
        fileName: file.fileName,
        webViewLink: file.webViewLink ?? null,
        invoiceKey: file.invoiceKey,
        sha256: file.sha256,
        sendHistory,
        alreadySent: (last?.lastSendStatus ?? null) !== null,
        lastSentAt: last?.lastSentAt ?? null,
        lastSendStatus: last?.lastSendStatus ?? null,
        lastFileId: last?.fileId ?? null,
        lastRequestId: last?.lastRequestId ?? null,
        lastShareStatus: last?.shareStatus ?? null,
        lastShareExpiresAt: last?.shareExpiresAt ?? null,
        shareStatus: self?.shareStatus ?? 'PRIVATE',
        shareExpiresAt: self?.shareExpiresAt ?? null,
        otherRevokeFailed
      };
    });
  }

  /** 承認依頼の `files` から、ボタン付きのプレビュー（件名・本文は訂正版の判定を含む）を組み立てる。 */
  function buildPreview(
    input: PreviewFlowInput,
    files: ApprovalRequestDraft['files'],
    previewEstimatedExpiresAt: string,
    codes: ApprovalCodes
  ): SlackMessagePayload {
    return buildPreviewMessage({
      requestId: input.task.eventId,
      ...codes,
      requestedBy: input.task.requestedBy,
      appEnv: options.appEnv,
      customer: input.customer,
      targetMonth: input.target.targetMonth,
      files: files.map(toPreviewFile),
      previewEstimatedExpiresAt,
      shareTtlDays: options.shareTtlDays,
      mailSignature: options.mailSignature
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

    // ハッシュ値を取れないファイルは、プレビューと送信で同じ PDF だと確かめられないので、承認依頼を作らず知らせて終える（TC-FR-06-06）
    const completed = await completeHashes(match.files, task.eventId);
    const hashed = completed.filter(hasSha256);
    if (hashed.length !== completed.length) {
      return clarify({
        kind: 'checksum_unavailable',
        fileNames: completed.filter(f => !hasSha256(f)).map(f => f.fileName)
      });
    }

    const files = await buildFiles(hashed);
    const previewEstimatedExpiresAt = addDays(jstDate(now), options.shareTtlDays);
    const codes = { approveCode: generateApprovalCode(), rejectCode: generateApprovalCode() };
    const message = buildPreview(input, files, previewEstimatedExpiresAt, codes);
    // 承認ボタンのない案内（表示上限超過）は承認依頼を作らず、聞き返しとして投稿する
    if (!message.blocks.some(block => block.type === 'actions')) return post(message);

    const request = buildDraft(input, files, previewEstimatedExpiresAt, codes);
    const posted = await helpers.postOnce(task, leaseToken, retryCount, message, () =>
      approvalStore.beginApprovalPosting({ eventId: task.eventId, leaseToken, request })
    );
    if (!posted.posted) return posted.result;

    return finishPosted(input, posted.ts, files.length);
  }

  return { run };
}

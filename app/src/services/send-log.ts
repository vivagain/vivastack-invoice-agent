/**
 * @module services/send-log
 * `send_logs` タブへの記録および共有状態の更新（FR-12・FR-15。Phase 5 のスライス 6・10・11、Phase 6）。送信成功（`APPROVED_SENT`）・
 * 結果不明（`SEND_UNKNOWN`）・拒否（`REJECTED`）・失敗（`FAILED`）をファイルごとに 1 行で追記し、
 * 訂正版旧ファイル解除・日次解除バッチでは該当ファイルの `share_status`・`revoked_at` を 1 回の `batchUpdate` で更新する。
 * `send_logs` は人が読むための監査用の台帳で、判定の正本は Firestore である（書き換えても動作は変わらない）。
 * まれに、同じ `request_id`・`drive_file_id` の行が重なることがある（拒否・中止の記録が同時に 2 つ走ったとき）。1 件として読み、判定には使わない。
 *
 * - 1 通分の行をまとめて 1 回で追記する。追記の前に、`request_id`・`drive_file_id` の列だけを読み直し、ない組だけを書く
 *   （追記の応答が時間切れでも書けていることがあるので、やり直しで行を増やさない）。行番号は保存しない。
 * - 読み書きの範囲は、コードに固定した `send_logs!` で始まるものだけにする。列は 1 行目の見出しから決め、足りなければ書かずに ERROR にする。
 * - 書き込みは `RAW`（`=` で始まる会社名などを数式にしない）。
 */
import { auth, sheets } from '@googleapis/sheets';
import { jstIsoDateTime, laterShareExpiresAt } from '../utils/jst-date.ts';
import type { Logger } from '../utils/logger.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import type { ApprovalRequest } from './firestore.ts';

/** Sheets の読み書きの OAuth スコープ。Sheets の権限はファイル単位なので、範囲は {@link TAB} で固定する。 */
export const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

/** `send_logs` タブの 1 行目の見出し（`infra/README.md` の手順 9 と同じ）。 */
export const SEND_LOG_HEADERS = [
  'request_id',
  'target_month',
  'customer_id',
  'company_name',
  'drive_file_id',
  'file_name',
  'to_emails',
  'cc_emails',
  'requested_by',
  'approved_by',
  'send_status',
  'sent_at',
  'share_status',
  'share_expires_at',
  'revoked_at',
  'gmail_message_id',
  'note'
] as const;

type Header = (typeof SEND_LOG_HEADERS)[number];

/**
 * 記録する結果。`APPROVED_SENT` は送信成功、`REJECTED` は拒否、`FAILED` は中止、`SEND_UNKNOWN` は結果不明。
 * `note` は固定の理由（`send.failureReason`）。成功・拒否では空。
 */
export type SendLogEntry =
  | Readonly<{ status: 'APPROVED_SENT'; note?: string }>
  | Readonly<{ status: 'REJECTED' | 'FAILED' | 'SEND_UNKNOWN'; note: string }>;

/** `send_logs` の共有状態更新内容（Phase 5 の訂正版旧ファイル解除・Phase 6 の日次解除バッチで共有）。 */
export type SendLogShareUpdate =
  | Readonly<{ fileId: string; shareStatus: 'REVOKED'; revokedAt: string }>
  | Readonly<{ fileId: string; shareStatus: 'REVOKE_FAILED' }>;

const TAB = 'send_logs!';
const TIMEOUT_MESSAGE = 'Google Sheets request timeout';
const DEFAULT_TIMEOUT_MS = 15_000;
/** 追記するときに、表の先頭を探す起点。 */
const APPEND_RANGE = `${TAB}A1`;

/** `send_logs` の 1 行目が、必要な見出しを 1 つずつ持っていないことを表すエラー。値は含めない。 */
export class SendLogSchemaError extends Error {
  constructor() {
    super('Invalid send_logs header');
    this.name = 'SendLogSchemaError';
  }
}

/** テスト差し替え用の Sheets API 最小クライアント型。 */
export type SendLogSheetsClient = Readonly<{
  spreadsheets: Readonly<{
    values: Readonly<{
      get: (
        params: { spreadsheetId: string; range: string },
        options?: { timeout?: number; signal?: AbortSignal }
      ) => Promise<{ data: { values?: unknown[][] | null | undefined } }>;
      batchGet: (
        params: { spreadsheetId: string; ranges: string[] },
        options?: { timeout?: number; signal?: AbortSignal }
      ) => Promise<{ data: { valueRanges?: { values?: unknown[][] | null | undefined }[] | null | undefined } }>;
      append: (
        params: {
          spreadsheetId: string;
          range: string;
          valueInputOption: 'RAW';
          insertDataOption: 'INSERT_ROWS';
          requestBody: { values: string[][] };
        },
        options?: { timeout?: number; signal?: AbortSignal }
      ) => Promise<unknown>;
      batchUpdate: (
        params: {
          spreadsheetId: string;
          requestBody: {
            valueInputOption: 'RAW';
            data: { range: string; values: string[][] }[];
          };
        },
        options?: { timeout?: number; signal?: AbortSignal }
      ) => Promise<unknown>;
    }>;
  }>;
}>;

/** {@link createSendLogWriter} の設定。 */
export type SendLogWriterOptions = Readonly<{
  spreadsheetId: string;
  logger: Logger;
  /** 1 回の呼び出しの上限（ミリ秒、既定 15 秒）。 */
  timeoutMs?: number;
  /** テスト用の Sheets クライアント差し替え。 */
  sheetsClient?: SendLogSheetsClient;
}>;

/** `send_logs` への記録。 */
export type SendLogWriter = Readonly<{
  /**
   * 依頼の結果を、ファイルごとに 1 行で追記する。すでに同じ `request_id`・`drive_file_id` の行があれば、その組は書かない。
   *
   * @param request - 承認依頼（宛先・ファイル・依頼者・承認者を読む）。
   * @param entry - 結果（`APPROVED_SENT`・`REJECTED`・`FAILED`・`SEND_UNKNOWN`）と固定の理由（`APPROVED_SENT` は省略可）。
   * @throws {SendLogSchemaError} 見出しが足りない・重複している（何も書かない。ERROR を残す）。
   * @throws {Error} 時間切れ・Sheets の通信失敗（書けたかは不明。もう一度呼べば、組を読み直して、足りない分だけを書く）。
   */
  record: (request: ApprovalRequest, entry: SendLogEntry) => Promise<void>;
  /**
   * 対象ファイル（`drive_file_id` 一致）の未解除行について、`share_status`（および `'REVOKED'` 時は `revoked_at`）を
   * 1 回の `batchUpdate`（`RAW`・`send_logs!` 範囲固定）で更新する。行番号は保存せず、更新直前に見出しと必要列だけを読み直す。
   * - `'REVOKED'` 指定時：`share_status` が `'PUBLIC'` または `'REVOKE_FAILED'` の行を更新する。
   * - `'REVOKE_FAILED'` 指定時：`share_status` が `'PUBLIC'` の行を更新する。
   *
   * @param updates - 更新対象のファイル ID と共有状態の一覧。空なら通信しない。
   * @throws {SendLogSchemaError} 見出しが足りない・重複しているとき（何も書かず ERROR を残す）。
   * @throws {Error} 時間切れ・Sheets の通信失敗のとき。
   */
  updateShareStatuses: (updates: readonly SendLogShareUpdate[]) => Promise<void>;
}>;

/** 列の番号（0 始まり）を、A1 表記の列の文字にする。 */
const columnLetter = (index: number): string =>
  (index < 26 ? '' : columnLetter(Math.floor(index / 26) - 1)) + String.fromCharCode(65 + (index % 26));

/** `request_id`・`drive_file_id` の組を、重複の判定に使うキーにする。 */
const pairKey = (requestId: string, fileId: string): string => `${requestId}\u0000${fileId}`;

const isHeader = (name: string): name is Header => (SEND_LOG_HEADERS as readonly string[]).includes(name);

/**
 * `send_logs` の `share_status` と `share_expires_at` を決める。
 * 公開に進んでいない（`REJECTED`・`send.files` がない）ときはプレビューのときの状態をそのまま使う。
 * `APPROVED_SENT` および公開後に `SEND_UNKNOWN` になったときは共有を維持するため `PUBLIC` とし、
 * 期限はプレビュー時点の有効な期限（`PUBLIC`・`REVOKE_FAILED` のみ）と `send.shareExpiresAt` の遅い方を使う。
 * 公開に進んで戻した（`FAILED` かつ `send.files` がある）ときは、解除に失敗したものは `REVOKE_FAILED`、
 * 以前からの公開が残るもの（`wasPublic: true`）は `PUBLIC`、それ以外（この回で解除したもの）は `PRIVATE` とする。
 */
function shareOf(
  file: ApprovalRequest['files'][number],
  request: ApprovalRequest,
  entry: SendLogEntry
): Pick<Record<Header, string>, 'share_status' | 'share_expires_at'> {
  const activePreviewExpiry =
    file.shareStatus === 'PUBLIC' || file.shareStatus === 'REVOKE_FAILED' ? file.shareExpiresAt : null;
  if (entry.status === 'APPROVED_SENT') {
    return {
      share_status: 'PUBLIC',
      share_expires_at: laterShareExpiresAt(activePreviewExpiry, request.send?.shareExpiresAt ?? null) ?? ''
    };
  }
  if (
    (entry.status === 'FAILED' || entry.status === 'SEND_UNKNOWN') &&
    request.send?.files !== null &&
    request.send?.files !== undefined
  ) {
    const sendFile = request.send.files.find(item => item.fileId === file.fileId);
    if (entry.status === 'SEND_UNKNOWN') {
      if (sendFile !== undefined) {
        return {
          share_status: 'PUBLIC',
          share_expires_at: laterShareExpiresAt(activePreviewExpiry, request.send.shareExpiresAt) ?? ''
        };
      }
    } else {
      if (request.send.revokeFailedFileIds.includes(file.fileId)) {
        return { share_status: 'REVOKE_FAILED', share_expires_at: file.shareExpiresAt ?? '' };
      }
      if (sendFile?.wasPublic) {
        return { share_status: 'PUBLIC', share_expires_at: file.shareExpiresAt ?? '' };
      }
      return { share_status: 'PRIVATE', share_expires_at: '' };
    }
  }
  const remains = file.shareStatus === 'PUBLIC' || file.shareStatus === 'REVOKE_FAILED';
  return {
    share_status: remains ? file.shareStatus : 'PRIVATE',
    share_expires_at: remains ? (file.shareExpiresAt ?? '') : ''
  };
}

/** 記録する行（見出し → 値）。拒否では、承認者の列は空にする（`approvedBy` は拒否した人で、承認した人ではない）。 */
function toRecords(request: ApprovalRequest, entry: SendLogEntry): Record<Header, string>[] {
  const sentAt =
    entry.status === 'APPROVED_SENT' && request.send?.sentAt ? jstIsoDateTime(request.send.sentAt.toDate()) : '';
  const messageId = entry.status === 'APPROVED_SENT' ? (request.send?.gmailMessageId ?? '') : '';
  return request.files.map(file => ({
    request_id: request.requestId,
    target_month: request.targetMonth,
    customer_id: request.customer.customerId,
    company_name: request.customer.companyName,
    drive_file_id: file.fileId,
    file_name: file.fileName,
    to_emails: request.customer.toEmails.join(','),
    cc_emails: request.customer.ccEmails.join(','),
    requested_by: request.requestedBy,
    approved_by: entry.status === 'REJECTED' ? '' : (request.approvedBy ?? ''),
    send_status: entry.status,
    sent_at: sentAt,
    ...shareOf(file, request, entry),
    revoked_at: '',
    gmail_message_id: messageId,
    note: entry.note ?? ''
  }));
}

/**
 * `send_logs` への記録 {@link SendLogWriter} を生成する。
 *
 * @param options - スプレッドシート ID・ロガー・上限・クライアント差し替え。
 * @returns {@link SendLogWriter} の実装。
 */
export function createSendLogWriter(options: SendLogWriterOptions): SendLogWriter {
  const { spreadsheetId, logger, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const client: SendLogSheetsClient =
    options.sheetsClient ?? sheets({ version: 'v4', auth: new auth.GoogleAuth({ scopes: [SHEETS_SCOPE] }) });

  /** 時間の上限を付けて呼ぶ（認証の待ちや応答の読み込みにも効く）。 */
  const limited = <T>(call: (callOptions: { timeout: number; signal: AbortSignal }) => Promise<T>): Promise<T> =>
    runWithTimeout(timeoutMs, TIMEOUT_MESSAGE, signal => call({ timeout: timeoutMs, signal }));

  /** 1 行目の見出し。必要な見出しが 1 つずつなければ、何も書かずに止める（余分な列は残す）。 */
  async function readHeader(): Promise<readonly string[]> {
    const { data } = await limited(callOptions =>
      client.spreadsheets.values.get({ spreadsheetId, range: `${TAB}1:1` }, callOptions)
    );
    const header = (data.values?.[0] ?? []).map(cell => String(cell ?? '').trim());
    if (!SEND_LOG_HEADERS.every(name => header.filter(cell => cell === name).length === 1)) {
      logger.error('send_log.header_invalid', { component: 'sheets', outcome: 'error' });
      throw new SendLogSchemaError();
    }
    return header;
  }

  /** すでに書かれている `request_id`・`drive_file_id` の組。 */
  async function readRecordedPairs(header: readonly string[]): Promise<ReadonlySet<string>> {
    const letters = (['request_id', 'drive_file_id'] as const).map(name => columnLetter(header.indexOf(name)));
    const { data } = await limited(callOptions =>
      client.spreadsheets.values.batchGet(
        { spreadsheetId, ranges: letters.map(letter => `${TAB}${letter}:${letter}`) },
        callOptions
      )
    );
    const [requestIds = [], fileIds = []] = (data.valueRanges ?? []).map(range => range.values ?? []);
    return new Set(requestIds.map((cell, row) => pairKey(String(cell[0] ?? ''), String(fileIds[row]?.[0] ?? ''))));
  }

  async function record(request: ApprovalRequest, entry: SendLogEntry): Promise<void> {
    const header = await readHeader();
    const recorded = await readRecordedPairs(header);
    const rows = toRecords(request, entry)
      .filter(row => !recorded.has(pairKey(row.request_id, row.drive_file_id)))
      .map(row => header.map(name => (isHeader(name) ? row[name] : '')));
    if (rows.length === 0) return;
    await limited(callOptions =>
      client.spreadsheets.values.append(
        {
          spreadsheetId,
          range: APPEND_RANGE,
          valueInputOption: 'RAW',
          insertDataOption: 'INSERT_ROWS',
          requestBody: { values: rows }
        },
        callOptions
      )
    );
  }

  async function updateShareStatuses(updates: readonly SendLogShareUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    const updateByFileId = new Map<string, SendLogShareUpdate>();
    for (const update of updates) {
      const existing = updateByFileId.get(update.fileId);
      if (existing === undefined || (existing.shareStatus !== 'REVOKED' && update.shareStatus === 'REVOKED')) {
        updateByFileId.set(update.fileId, update);
      }
    }
    const header = await readHeader();
    const [fileIdCol, shareStatusCol] = (['drive_file_id', 'share_status'] as const).map(name =>
      columnLetter(header.indexOf(name))
    );
    const revokedAtCol = columnLetter(header.indexOf('revoked_at'));
    const { data: readData } = await limited(callOptions =>
      client.spreadsheets.values.batchGet(
        { spreadsheetId, ranges: [`${TAB}${fileIdCol}:${fileIdCol}`, `${TAB}${shareStatusCol}:${shareStatusCol}`] },
        callOptions
      )
    );
    if (readData.valueRanges?.length !== 2) throw new SendLogSchemaError();
    const [fileIds = [], shareStatuses = []] = readData.valueRanges.map(range => range.values ?? []);
    const batchData: { range: string; values: string[][] }[] = [];
    for (let row = 1; row < fileIds.length; row++) {
      const fileId = String(fileIds[row]?.[0] ?? '').trim();
      if (fileId === '') continue;
      const update = updateByFileId.get(fileId);
      if (update === undefined) continue;
      const currentStatus = String(shareStatuses[row]?.[0] ?? '').trim();
      const eligible =
        update.shareStatus === 'REVOKED'
          ? currentStatus === 'PUBLIC' || currentStatus === 'REVOKE_FAILED'
          : currentStatus === 'PUBLIC';
      if (!eligible) continue;
      const rowNumber = row + 1;
      batchData.push({ range: `${TAB}${shareStatusCol}${rowNumber}`, values: [[update.shareStatus]] });
      if (update.shareStatus === 'REVOKED') {
        batchData.push({ range: `${TAB}${revokedAtCol}${rowNumber}`, values: [[update.revokedAt]] });
      }
    }
    if (batchData.length === 0) return;
    await limited(callOptions =>
      client.spreadsheets.values.batchUpdate(
        {
          spreadsheetId,
          requestBody: {
            valueInputOption: 'RAW',
            data: batchData
          }
        },
        callOptions
      )
    );
  }

  return { record, updateShareStatuses };
}

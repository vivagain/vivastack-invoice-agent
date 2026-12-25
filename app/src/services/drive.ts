/**
 * @module services/drive
 * Google Drive API（`drive.readonly`）で請求書フォルダ直下の PDF 一覧を読み取り専用で取得する（書き込み系なし: TC-FR-06-01）。
 */
import { auth, drive, type drive_v3 } from '@googleapis/drive';
import type { DrivePdfFile } from '../domain/drive-matcher.ts';
import { SHA256_HEX_PATTERN } from '../domain/invoice-history.ts';

/** Google Drive 読み取り専用 OAuth スコープ。 */
export const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

const FOLDER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const PAGE_SIZE = 1000;
const DEFAULT_PAGE_TIMEOUT_MS = 15_000;
const DEFAULT_DEADLINE_MS = 40_000;
const DEFAULT_MAX_PAGES = 20;

/** 上限または全体の締切に達しても、読むもの（一覧の続きのページ・PDF の中身）が残ったことを表すエラー。値は含めない。 */
export class DriveLimitError extends Error {
  constructor() {
    super('Drive reading exceeded the page limit or overall deadline');
    this.name = 'DriveLimitError';
  }
}

/** 一覧の要素が契約（`id`・`name` が文字列）に合わないことを表すエラー。部分的な一覧で対象を決めないために止める。値は含めない。 */
export class DriveSchemaError extends Error {
  constructor() {
    super('Drive listing contained an invalid file entry');
    this.name = 'DriveSchemaError';
  }
}

/** テスト差し替え用の Drive `files.list` 最小クライアント型。 */
export type DriveListClient = Readonly<{
  files: Readonly<{
    list: (
      params: { q: string; pageSize: number; fields: string; pageToken?: string },
      options?: { timeout?: number; signal?: AbortSignal }
    ) => Promise<{
      data: {
        files?: unknown[] | null | undefined;
        nextPageToken?: string | null | undefined;
        incompleteSearch?: boolean | null | undefined;
      };
    }>;
  }>;
}>;

/**
 * 読み取り専用（{@link DRIVE_READONLY_SCOPE}）の Drive クライアントを生成する。
 *
 * @returns 実行環境のアカウントで認証するクライアント。通信は、最初の要求まで行わない。
 */
export const createReadonlyDriveClient = (): drive_v3.Drive =>
  drive({ version: 'v3', auth: new auth.GoogleAuth({ scopes: [DRIVE_READONLY_SCOPE] }) });

/**
 * 時間の上限を付けて Drive への要求を行う。認証の待ちや、応答の中身の読み込みにも効く。
 *
 * @param timeoutMs - 上限（ミリ秒）。
 * @param run - 要求。上限を過ぎると、渡した signal が中止になる。
 * @returns `run` の結果。
 * @throws {Error} 上限を過ぎた場合（値は含めない）、または `run` が失敗した場合。
 */
export async function runWithTimeout<T>(timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Google Drive request timeout'));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/** {@link createDriveFolderReader} の設定。`folderId` 以外は既定値（15s/ページ・全体 40s・20 ページ）とテスト用の差し替え。 */
export type DriveFolderReaderOptions = Readonly<{
  folderId: string;
  pageTimeoutMs?: number;
  deadlineMs?: number;
  maxPages?: number;
  driveClient?: DriveListClient;
  /** 単調増加クロック（ミリ秒）。 */
  now?: () => number;
}>;

/** 請求書フォルダの PDF 一覧取得サービス。 */
export type DriveFolderReader = Readonly<{
  /**
   * フォルダ直下の PDF（ゴミ箱を除く）を全ページ取得する。部分一覧は返さない。
   *
   * @returns `id`・`name`（と文字列の `webViewLink`、小文字 64 桁の 16 進の `sha256Checksum` を `sha256` として）を持つ PDF 一覧。
   * @throws {DriveLimitError} ページ上限または全体締切に達しても続きのページが残る場合、または Drive が検索の不完全（`incompleteSearch`）を返した場合。
   * @throws {DriveSchemaError} 要素の `id`・`name` が文字列でない場合。
   * @throws {Error} ページのタイムアウトまたは Drive API 通信失敗時。
   */
  listPdfFiles: () => Promise<DrivePdfFile[]>;
}>;

/**
 * 一覧の 1 要素を {@link DrivePdfFile} にする。`sha256Checksum` は小文字 64 桁の 16 進のときだけ `sha256` に入れる。
 * ハッシュ値がない・形が違うことは一覧の失敗にしない（関係のないファイル 1 つで、すべての依頼を止めないため）。
 * 普通の PDF でも、Drive が値を返さないことがある。依頼の対象なら、中身から計算する（`services/drive-content.ts`）。
 */
function toPdfFile(entry: unknown): DrivePdfFile {
  if (typeof entry !== 'object' || entry === null) throw new DriveSchemaError();
  const { id, name, webViewLink, sha256Checksum } = entry as Record<string, unknown>;
  if (typeof id !== 'string' || typeof name !== 'string') throw new DriveSchemaError();
  return {
    id,
    name,
    ...(typeof webViewLink === 'string' && { webViewLink }),
    ...(typeof sha256Checksum === 'string' && SHA256_HEX_PATTERN.test(sha256Checksum) && { sha256: sha256Checksum })
  };
}

/**
 * 読み取り専用の Drive PDF 一覧取得サービス {@link DriveFolderReader} を生成する。
 *
 * @param options - フォルダ ID・タイムアウト・上限・クライアント差し替え設定。
 * @returns {@link DriveFolderReader} 実装オブジェクト。
 * @throws {Error} `folderId` が `[A-Za-z0-9_-]+` に合わない場合（クエリ注入の防止。値は含めない）。
 */
export function createDriveFolderReader(options: DriveFolderReaderOptions): DriveFolderReader {
  if (!FOLDER_ID_PATTERN.test(options.folderId)) {
    throw new Error('Invalid Drive folder id');
  }
  const pageTimeoutMs = options.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const now = options.now ?? (() => performance.now());
  const client: DriveListClient = options.driveClient ?? createReadonlyDriveClient();
  const query = `'${options.folderId}' in parents and mimeType = 'application/pdf' and trashed = false`;

  const fetchPage = (pageToken: string | undefined, timeoutMs: number) =>
    runWithTimeout(timeoutMs, signal =>
      client.files.list(
        {
          q: query,
          pageSize: PAGE_SIZE,
          fields: 'nextPageToken, incompleteSearch, files(id, name, webViewLink, sha256Checksum)',
          ...(pageToken !== undefined && { pageToken })
        },
        { timeout: timeoutMs, signal }
      )
    );

  async function listPdfFiles(): Promise<DrivePdfFile[]> {
    const startedAt = now();
    const files: DrivePdfFile[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const remainingMs = deadlineMs - (now() - startedAt);
      if (remainingMs <= 0) throw new DriveLimitError();
      const { data } = await fetchPage(pageToken, Math.min(pageTimeoutMs, remainingMs));
      if (data.incompleteSearch === true) throw new DriveLimitError();
      for (const entry of data.files ?? []) files.push(toPdfFile(entry));
      if (!data.nextPageToken) return files;
      pageToken = data.nextPageToken;
    }
    throw new DriveLimitError();
  }

  return { listPdfFiles };
}

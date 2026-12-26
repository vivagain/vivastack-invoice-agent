/**
 * @module services/drive-content
 * PDF の中身を Drive から読み、SHA-256 を計算する（FR-08）。Drive が `sha256Checksum` を返さない PDF があるため、
 * その PDF だけに使う。中身は保存せず、読みながら計算して捨てる。
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Logger } from '../utils/logger.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import { DRIVE_TIMEOUT_MESSAGE, DriveLimitError } from './drive.ts';

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_FILE_TIMEOUT_MS = 30_000;
const DEFAULT_DEADLINE_MS = 60_000;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
/** 403 のうち、やり直しても、そのファイルの中身を読めない理由。 */
const REFUSED_REASONS: ReadonlySet<string> = new Set([
  'cannotDownloadFile',
  'cannotDownloadAbusiveFile',
  'fileNotDownloadable'
]);
/** 403 のうち、待てば読めるようになる利用の制限。 */
const LIMIT_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'sharingRateLimitExceeded',
  'dailyLimitExceeded'
]);

/** Drive のエラー応答の本文のうち、理由だけ。 */
const errorBodySchema = z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })) }) });
/**
 * Drive のクライアントが投げるエラーのうち、分類に使う部分。応答の本文は、中身をストリームで読む要求では `message` に
 * JSON の文字列として入り、ほかの要求では `response.data` に入る（`@googleapis/drive` 28 で確認）。
 */
const driveErrorSchema = z.object({
  status: z.number(),
  message: z.string().catch(''),
  response: z.object({ data: z.unknown() }).optional().catch(undefined)
});

/** テスト差し替え用の、中身を読む Drive `files.get` の最小クライアント型。 */
export type DriveContentClient = Readonly<{
  files: Readonly<{
    get: (
      params: { fileId: string; alt: 'media' },
      options: { responseType: 'stream'; timeout: number; signal: AbortSignal }
    ) => Promise<{ data: AsyncIterable<Uint8Array> }>;
  }>;
}>;

/** {@link createDriveContentHasher} の設定。`driveClient`・`logger` 以外は既定値（20 MiB/件・30s/件・全体 60s）の差し替え。 */
export type DriveContentHasherOptions = Readonly<{
  driveClient: DriveContentClient;
  logger: Logger;
  maxBytes?: number;
  fileTimeoutMs?: number;
  deadlineMs?: number;
  /** 単調増加クロック（ミリ秒）。 */
  now?: () => number;
}>;

/** PDF の中身から SHA-256 を計算するサービス。 */
export type DriveContentHasher = Readonly<{
  /**
   * PDF を 1 件ずつ読み、SHA-256 を計算する。
   *
   * @param fileIds - 読む PDF のファイル ID。
   * @param eventId - ログに残す依頼の ID。
   * @returns ファイル ID → SHA-256（小文字 64 桁の 16 進）。上限より大きい PDF と、見つからない・ダウンロードを禁止された PDF は含まない。
   * @throws {DriveLimitError} 次の PDF を読む前に、全体の締切を過ぎた場合。
   * @throws {Error} タイムアウト・通信の失敗・利用の制限（やり直せる）、または権限の問題（403）。途中までの中身のハッシュ値は返さない。
   */
  hashPdfContents: (fileIds: readonly string[], eventId: string) => Promise<ReadonlyMap<string, string>>;
}>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** エラー応答の理由。読み取れなければ空（呼び出し側は、分からない失敗として扱う）。 */
function readReasons({ message, response }: z.infer<typeof driveErrorSchema>): readonly string[] {
  const body = errorBodySchema.safeParse(response?.data ?? parseJson(message));
  return body.success ? body.data.error.errors.map(e => e.reason) : [];
}

/** 読み込みの失敗を分ける。`refused` はこのファイルだけの問題、`limited` は待てば直る制限、`failed` はそのほか。 */
function classifyReadError(error: unknown): Readonly<{ kind: 'refused' | 'limited' | 'failed'; status?: number }> {
  const parsed = driveErrorSchema.safeParse(error);
  if (!parsed.success) return { kind: 'failed' };
  const { status } = parsed.data;
  if (status === NOT_FOUND) return { kind: 'refused', status };
  if (status !== FORBIDDEN) return { kind: 'failed', status };
  const reasons = readReasons(parsed.data);
  if (reasons.some(reason => LIMIT_REASONS.has(reason))) return { kind: 'limited', status };
  if (reasons.some(reason => REFUSED_REASONS.has(reason))) return { kind: 'refused', status };
  return { kind: 'failed', status };
}

/**
 * PDF の中身から SHA-256 を計算する {@link DriveContentHasher} を生成する。
 *
 * @param options - 読み取り専用の Drive クライアント・ロガー・上限の差し替え。
 * @returns {@link DriveContentHasher} の実装。
 */
export function createDriveContentHasher(options: DriveContentHasherOptions): DriveContentHasher {
  const { driveClient, logger } = options;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const fileTimeoutMs = options.fileTimeoutMs ?? DEFAULT_FILE_TIMEOUT_MS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const now = options.now ?? (() => performance.now());

  /** 1 件を読む。上限を超えたら、残りを読まずに `undefined` を返す。 */
  async function hashContent(fileId: string, timeout: number, signal: AbortSignal): Promise<string | undefined> {
    const { data } = await driveClient.files.get({ fileId, alt: 'media' }, { responseType: 'stream', timeout, signal });
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of data) {
      size += chunk.byteLength;
      if (size > maxBytes) return undefined;
      hash.update(chunk);
    }
    return hash.digest('hex');
  }

  /** 1 件のハッシュ値。やり直しても得られないときは、理由をログに残して `undefined` を返す。 */
  async function hashOrExplain(fileId: string, eventId: string, timeoutMs: number): Promise<string | undefined> {
    try {
      const sha256 = await runWithTimeout(timeoutMs, DRIVE_TIMEOUT_MESSAGE, signal =>
        hashContent(fileId, timeoutMs, signal)
      );
      if (sha256 === undefined) logger.warn('drive.hash_file_too_large', { eventId, component: 'drive' });
      return sha256;
    } catch (error) {
      const { kind, status } = classifyReadError(error);
      const fields = { eventId, component: 'drive', ...(status !== undefined && { status }) } as const;
      if (kind === 'limited') {
        logger.warn('drive.hash_rate_limited', fields);
        // 403 のまま（`cause` に入れても）投げると、やり直さない失敗として扱われる。ステータスのないエラーに替えて、再試行に任せる
        throw new Error('Google Drive usage limit reached');
      }
      if (kind === 'failed') throw error;
      logger.warn('drive.hash_read_refused', fields);
      return undefined;
    }
  }

  async function hashPdfContents(fileIds: readonly string[], eventId: string): Promise<ReadonlyMap<string, string>> {
    const startedAt = now();
    const hashes = new Map<string, string>();
    for (const fileId of fileIds) {
      const remainingMs = deadlineMs - (now() - startedAt);
      if (remainingMs <= 0) throw new DriveLimitError();
      const sha256 = await hashOrExplain(fileId, eventId, Math.min(fileTimeoutMs, remainingMs));
      if (sha256 !== undefined) hashes.set(fileId, sha256);
    }
    logger.info('drive.hashes_computed', {
      eventId,
      component: 'drive',
      fileCount: hashes.size,
      durationMs: Math.round(now() - startedAt)
    });
    return hashes;
  }

  return { hashPdfContents };
}

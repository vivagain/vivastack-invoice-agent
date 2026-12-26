/**
 * @module services/drive-files
 * 送信前の照合（FR-08。Phase 5 のスライス 6）。承認の後に、対象のファイルの名前・ゴミ箱・親フォルダ・ハッシュ値が、
 * プレビューのときと同じかを Drive の `files.get`（`drive.readonly`）で確かめる。読み取りだけで、作成・更新・共有の操作は呼ばない。
 * Drive が `sha256Checksum` を返さないファイルは、プレビューと同じ {@link DriveContentHasher} で中身から計算する。
 */
import { z } from 'zod';
import { SHA256_HEX_PATTERN } from '../domain/invoice-history.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import { DRIVE_TIMEOUT_MESSAGE } from './drive.ts';
import type { DriveContentHasher } from './drive-content.ts';

const DEFAULT_FILE_TIMEOUT_MS = 15_000;
const NOT_FOUND = 404;
const FIELDS = 'id, name, trashed, parents, sha256Checksum';

/** 照合の対象。プレビューのときに `approval_requests` に保存した値。 */
export type DriveFileTarget = Readonly<{ fileId: string; fileName: string; sha256: string }>;

/**
 * 照合で見つかった違い。`unreadable`（見つからない・応答が契約に合わない）・`trashed`・`moved`（請求書のフォルダの直下にない）・
 * `renamed`・`content_changed`（ハッシュ値が違う、または確かめられない）。
 */
export type DriveFileProblem = 'unreadable' | 'trashed' | 'moved' | 'renamed' | 'content_changed';

/** 違いが見つかったファイル。 */
export type DriveFileMismatch = Readonly<{ fileId: string; problem: DriveFileProblem }>;

/** テスト差し替え用の、Drive `files.get`（メタデータの読み取り）の最小クライアント型。 */
export type DriveGetClient = Readonly<{
  files: Readonly<{
    get: (
      params: { fileId: string; fields: string },
      options: { timeout: number; signal: AbortSignal }
    ) => Promise<{ data: unknown }>;
  }>;
}>;

/** {@link createDriveFileChecker} の設定。 */
export type DriveFileCheckerOptions = Readonly<{
  /** 請求書のフォルダの ID（対象のファイルは、この直下にあること）。 */
  folderId: string;
  driveClient: DriveGetClient;
  /** Drive がハッシュ値を返さないファイルの中身から計算する。 */
  contentHasher: Pick<DriveContentHasher, 'hashPdfContents'>;
  /** 1 件の読み取りの上限（ミリ秒、既定 15 秒）。 */
  timeoutMs?: number;
}>;

/** 照合のサービス。 */
export type DriveFileChecker = Readonly<{
  /**
   * 対象のファイルを順に確かめ、違いのあるものをすべて返す（最初の 1 件で止めない）。
   *
   * @param targets - プレビューのときの ID・名前・ハッシュ値。
   * @param requestId - ログに残す依頼の ID。
   * @returns 違いのあるファイル（なければ空）。
   * @throws {Error} 見つからない（404）以外の Drive の失敗・時間切れ・利用の制限（確かめられなかったので、再試行に任せる）。
   */
  checkFiles: (targets: readonly DriveFileTarget[], requestId: string) => Promise<readonly DriveFileMismatch[]>;
}>;

/** `files.get` の応答のうち、比べる項目。`sha256Checksum` は、なくても、形が違っても「返さなかった」として扱う。 */
const metadataSchema = z.object({
  id: z.string(),
  name: z.string(),
  trashed: z.boolean(),
  parents: z.array(z.string()).optional(),
  sha256Checksum: z.string().regex(SHA256_HEX_PATTERN).optional().catch(undefined)
});

const isNotFound = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'status' in error && error.status === NOT_FOUND;

/**
 * 送信前の照合のサービス {@link DriveFileChecker} を生成する。
 *
 * @param options - フォルダ ID・読み取り専用のクライアント・ハッシュ値の計算・上限。
 * @returns {@link DriveFileChecker} の実装。
 */
export function createDriveFileChecker(options: DriveFileCheckerOptions): DriveFileChecker {
  const { folderId, driveClient, contentHasher, timeoutMs = DEFAULT_FILE_TIMEOUT_MS } = options;

  /** 1 件のメタデータ。見つからない・契約に合わないときは `undefined`。 */
  async function readMetadata(fileId: string): Promise<z.infer<typeof metadataSchema> | undefined> {
    try {
      const { data } = await runWithTimeout(timeoutMs, DRIVE_TIMEOUT_MESSAGE, signal =>
        driveClient.files.get({ fileId, fields: FIELDS }, { timeout: timeoutMs, signal })
      );
      const parsed = metadataSchema.safeParse(data);
      return parsed.success && parsed.data.id === fileId ? parsed.data : undefined;
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  async function checkFiles(
    targets: readonly DriveFileTarget[],
    requestId: string
  ): Promise<readonly DriveFileMismatch[]> {
    const mismatches: DriveFileMismatch[] = [];
    const needsHash: DriveFileTarget[] = [];
    for (const target of targets) {
      const metadata = await readMetadata(target.fileId);
      if (metadata === undefined) mismatches.push({ fileId: target.fileId, problem: 'unreadable' });
      else if (metadata.trashed) mismatches.push({ fileId: target.fileId, problem: 'trashed' });
      else if (!metadata.parents?.includes(folderId)) mismatches.push({ fileId: target.fileId, problem: 'moved' });
      else if (metadata.name !== target.fileName) mismatches.push({ fileId: target.fileId, problem: 'renamed' });
      else if (metadata.sha256Checksum === undefined) needsHash.push(target);
      else if (metadata.sha256Checksum !== target.sha256) {
        mismatches.push({ fileId: target.fileId, problem: 'content_changed' });
      }
    }
    if (needsHash.length > 0) {
      const hashes = await contentHasher.hashPdfContents(
        needsHash.map(target => target.fileId),
        requestId
      );
      for (const target of needsHash) {
        // 計算できなかった（大きすぎる・ダウンロードできない）ものは、同じと言えないので、違いとして扱う
        if (hashes.get(target.fileId) !== target.sha256)
          mismatches.push({ fileId: target.fileId, problem: 'content_changed' });
      }
    }
    return targets.flatMap(target => mismatches.filter(mismatch => mismatch.fileId === target.fileId));
  }

  return { checkFiles };
}

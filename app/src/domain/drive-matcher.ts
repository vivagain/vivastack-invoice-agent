/**
 * @module domain/drive-matcher
 * Drive フォルダ内の PDF 一覧を対象年月・請求先コード・指定ファイル名で厳密照合する純粋ドメインモジュール。
 */
import { type ParsedInvoiceFilename, parseInvoiceFilename } from './invoice-request.ts';

/** Google Drive API から取得した PDF ファイルの最小表現。 */
export type DrivePdfFile = Readonly<{ id: string; name: string; webViewLink?: string }>;

/** 命名規則・対象条件を満たした Drive ファイル。 */
export type MatchedDriveFile = Readonly<{
  fileId: string;
  fileName: string;
  webViewLink?: string;
  parsed: ParsedInvoiceFilename;
}>;

/** Drive ファイル照合の検索条件。 */
export type DriveMatchRequest =
  | { kind: 'by_month'; customerId: string; targetMonth: string }
  | { kind: 'explicit_files'; filenames: readonly string[] };

/** Drive ファイル照合の判定結果。 */
export type DriveMatchResult =
  | { kind: 'matched'; files: readonly MatchedDriveFile[] }
  | { kind: 'not_found' }
  | { kind: 'missing_files'; missingFilenames: readonly string[] }
  | { kind: 'duplicate_conflict'; conflictingFilenames: readonly string[] };

const duplicateKey = (p: ParsedInvoiceFilename): string =>
  `${p.yy}|${p.mmdd}|${p.seqNumber}|${p.customerId.toLowerCase()}`;
const yearMonthOf = (p: ParsedInvoiceFilename): string => `${p.year}-${String(p.month).padStart(2, '0')}`;

const compareFiles = (a: MatchedDriveFile, b: MatchedDriveFile): number =>
  a.parsed.yy.localeCompare(b.parsed.yy) ||
  a.parsed.mmdd.localeCompare(b.parsed.mmdd) ||
  a.parsed.seqNumber - b.parsed.seqNumber ||
  a.parsed.prefix.localeCompare(b.parsed.prefix) ||
  a.fileName.localeCompare(b.fileName);

function findConflicts(files: readonly MatchedDriveFile[]): string[] {
  const byKey = new Map<string, MatchedDriveFile[]>();
  for (const file of files) {
    const key = duplicateKey(file.parsed);
    const list = byKey.get(key) ?? [];
    list.push(file);
    byKey.set(key, list);
  }
  return [...byKey.values()].flatMap(g => (g.length > 1 ? g.map(f => f.fileName) : []));
}

/**
 * Drive フォルダ直下の PDF 一覧から送信対象ファイルを抽出し、重複衝突・欠落・ソート順を解決する。
 * @param driveFiles Drive PDF 一覧 @param request 検索条件 @param invoiceFilePrefixes 許可プレフィックス一覧 @returns 照合結果
 */
export function matchDriveFiles(
  driveFiles: readonly DrivePdfFile[],
  request: DriveMatchRequest,
  invoiceFilePrefixes: readonly string[]
): DriveMatchResult {
  const parsedAll = driveFiles.flatMap((file): MatchedDriveFile[] => {
    const parsed = parseInvoiceFilename(file.name, invoiceFilePrefixes);
    if (!parsed) return [];
    return [
      {
        fileId: file.id,
        fileName: file.name,
        ...(file.webViewLink !== undefined && { webViewLink: file.webViewLink }),
        parsed
      }
    ];
  });

  if (request.kind === 'by_month') {
    const targetId = request.customerId.toLowerCase();
    const scoped = parsedAll.filter(
      f => f.parsed.customerId.toLowerCase() === targetId && yearMonthOf(f.parsed) === request.targetMonth
    );
    if (scoped.length === 0) return { kind: 'not_found' };
    const conflicts = findConflicts(scoped);
    return conflicts.length > 0
      ? { kind: 'duplicate_conflict', conflictingFilenames: conflicts }
      : { kind: 'matched', files: [...scoped].sort(compareFiles) };
  }

  const requestedKeys = new Set(
    request.filenames.flatMap(name => {
      const p = parseInvoiceFilename(name, invoiceFilePrefixes);
      return p ? [duplicateKey(p)] : [];
    })
  );
  const keyScope = parsedAll.filter(f => requestedKeys.has(duplicateKey(f.parsed)));
  const conflicts = findConflicts(keyScope);
  if (conflicts.length > 0) return { kind: 'duplicate_conflict', conflictingFilenames: conflicts };

  const byExactName = new Map(keyScope.map(f => [f.fileName.toLowerCase(), f]));
  const missingFilenames: string[] = [];
  const matched: MatchedDriveFile[] = [];
  const seenIds = new Set<string>();
  for (const name of request.filenames) {
    const found = byExactName.get(name.toLowerCase());
    if (!found) missingFilenames.push(name);
    else if (!seenIds.has(found.fileId)) {
      seenIds.add(found.fileId);
      matched.push(found);
    }
  }
  return missingFilenames.length > 0
    ? { kind: 'missing_files', missingFilenames }
    : { kind: 'matched', files: [...matched].sort(compareFiles) };
}

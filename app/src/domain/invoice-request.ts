/**
 * @module domain/invoice-request
 * 依頼文の正規化・ファイル名候補抽出・厳密検証・対象年月の決定的解決を行う純粋ドメインモジュール。
 */
import { z } from 'zod';
import { jstYearMonth } from '../utils/jst-date.ts';
import { MAX_SEQUENCE_DIGITS } from './invoice-history.ts';

/** 依頼文の最大許容文字数。 */
export const MAX_REQUEST_TEXT_LENGTH = 1000;

/** Gemini 構造化出力の検証スキーマ（`reason` はデバッグ専用でログ・Slack に出力しない）。 */
export const ExtractedRequestSchema = z.object({
  intent: z.enum(['send_invoice', 'unknown']),
  customerQuery: z.string().max(100).nullable(),
  targetYear: z.number().int().min(2000).max(2100).nullable(),
  targetMonth: z.number().int().min(1).max(12).nullable(),
  reason: z.string().max(500)
});

/** Gemini から抽出された依頼構造化データ。 */
export type ExtractedRequest = z.infer<typeof ExtractedRequestSchema>;

/** 命名規則の検証を通過した請求書ファイル名の分解結果。 */
export type ParsedInvoiceFilename = Readonly<{
  raw: string;
  prefix: string;
  yy: string;
  year: number;
  month: number;
  mmdd: string;
  seq: string;
  seqNumber: number;
  customerId: string;
}>;

/** `resolveRequestTarget` への入力パラメータ。 */
export type ResolveRequestTargetInput = Readonly<{
  text: string;
  extracted: ExtractedRequest;
  invoiceFilePrefixes: readonly string[];
  now: Date;
}>;

/** 依頼文の決定的な解決結果。 */
export type RequestTargetResult =
  | { kind: 'request_too_long'; maxLength: number }
  | { kind: 'invalid_filename'; invalidTokens: readonly string[]; expectedFormat: string }
  | { kind: 'usage_guidance' }
  | { kind: 'inconsistent_filenames' }
  | { kind: 'conflict_with_filename'; conflictReason: 'year_or_month' }
  | { kind: 'explicit_files'; customerId: string; targetMonth: string; filenames: readonly string[] }
  | { kind: 'missing_customer' }
  | { kind: 'missing_month'; targetYear: number }
  | { kind: 'relative_year_unresolved' }
  | { kind: 'relative_month_unresolved' }
  | { kind: 'by_month'; customerQuery: string; targetMonth: string; monthWasInferred: boolean };

const isInvisibleOrControlCode = (code: number): boolean =>
  (code >= 0x0000 && code <= 0x0008) ||
  code === 0x000b ||
  code === 0x000c ||
  (code >= 0x000e && code <= 0x001f) ||
  (code >= 0x007f && code <= 0x009f) ||
  code === 0x00ad ||
  code === 0x034f ||
  code === 0x061c ||
  code === 0x180e ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x206f) ||
  code === 0xfeff;

function stripInvisibleAndControl(text: string): { cleaned: string; found: boolean } {
  let found = false;
  let cleaned = '';
  for (let i = 0; i < text.length; i++) {
    if (isInvisibleOrControlCode(text.charCodeAt(i))) found = true;
    else cleaned += text[i];
  }
  return { cleaned, found };
}

const CANDIDATE_RE =
  /[A-Za-z0-9_./\\-]*\.pdf[A-Za-z0-9_./\\-]*|(?:[A-Za-z0-9_.-]+\/)*[A-Za-z]+\d{2,4}-\d{3,4}(?:-\d+)?(?:_[A-Za-z0-9_-]+)?(?:\.[A-Za-z0-9_-]+)*/gi;
/**
 * 年を表す相対的な言葉。モデルが `targetYear` を取りこぼしたとき、別の年を黙って探さないために使う（「再来年」は「来年」を含む）。
 * 「前年比」「来月末までに10月分」のように、対象の年月と関係のない語でも聞き返す。取り違えより聞き返しを選ぶためで、年を書けば進める。
 */
const RELATIVE_YEAR_WORD_RE = /去年|昨年|前年|一昨年|おととし|今年|本年|来年|翌年|きょねん|さくねん|ことし|らいねん/;
/** 未来の月を表す言葉。年の補完で 1 年前の月になるのを防ぐために使う（「再来月」は「来月」を含む）。 */
const FUTURE_MONTH_WORD_RE = /来月|翌月|翌々月|次月|らいげつ/;
/** 採番は {@link MAX_SEQUENCE_DIGITS} 桁まで。16 桁以上は数値で正確に表せず、別の採番が同じ請求書のキーになりうる。 */
const STRICT_FILENAME_RE = new RegExp(
  `^([A-Za-z]+)(\\d{2})-(\\d{2})(\\d{2})-(\\d{1,${MAX_SEQUENCE_DIGITS}})_([A-Za-z0-9_-]+)\\.pdf$`,
  'i'
);
const formatYm = (year: number, month: number): string => `${year}-${String(month).padStart(2, '0')}`;

/** 許可プレフィックス群から命名規則案内文字列を生成する。1 つだけなら `VS{YY}…`、複数なら `{VS|VG}{YY}…`。@param prefixes 許可プレフィックス配列 @returns 形式案内 */
export const formatExpectedFilenameFormat = (prefixes: readonly string[]): string =>
  `${prefixes.length === 1 ? prefixes[0] : `{${prefixes.join('|')}}`}{YY}-{MMDD}-{採番}_{請求先コード}.pdf`;

/**
 * `YYYY-MM` 形式（例: `2026-10`）の文字列から前月を返す（年跨ぎ対応）。呼び出し元で `YYYY-MM` 形式を保証すること。
 * @param targetMonth `YYYY-MM` 形式の対象月
 * @returns 前月の `YYYY-MM` 形式文字列
 */
export function previousYearMonth(targetMonth: string): string {
  const [yStr, mStr] = targetMonth.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  return month === 1 ? formatYm(year - 1, 12) : formatYm(year, month - 1);
}

/** 正規化済み依頼文からファイル名候補トークンを抽出する。@param text 正規化済み文字列 @returns 候補一覧 */
export const extractFilenameCandidates = (text: string): string[] => [...text.matchAll(CANDIDATE_RE)].map(m => m[0]);

/**
 * トークンが請求書 PDF の命名規則と暦日に厳密一致するか検証し分解する。
 * @param token 検証対象文字列 @param prefixes 許可プレフィックス一覧 @returns 分解結果または `null`
 */
export function parseInvoiceFilename(token: string, prefixes: readonly string[]): ParsedInvoiceFilename | null {
  const match = STRICT_FILENAME_RE.exec(token);
  if (!match) return null;
  const [, rawPrefix, yy, mm, dd, seq, customerId] = match;
  if (!rawPrefix || !yy || !mm || !dd || !seq || !customerId) return null;
  const prefix = rawPrefix.toUpperCase();
  if (!prefixes.includes(prefix)) return null;
  const year = 2000 + Number(yy);
  const month = Number(mm);
  try {
    Temporal.PlainDate.from({ year, month, day: Number(dd) }, { overflow: 'reject' });
  } catch {
    return null;
  }
  return { raw: token, prefix, yy, year, month, mmdd: `${mm}${dd}`, seq, seqNumber: Number(seq), customerId };
}

/**
 * 依頼文と Gemini 抽出結果から対象ファイル・取引先・対象年月を決定的に解決する。
 * ファイル名のない依頼で `targetYear` が `null` なのに、年を表す相対的な言葉（去年・今年など）か
 * 未来の月を表す言葉（来月・翌月など）が本文にあるときは、別の年月を推測せず聞き返す。
 * @param input 依頼文・抽出結果・許可プレフィックス・実行時刻 @returns 解決結果
 */
export function resolveRequestTarget(input: ResolveRequestTargetInput): RequestTargetResult {
  if (input.text.length > MAX_REQUEST_TEXT_LENGTH)
    return { kind: 'request_too_long', maxLength: MAX_REQUEST_TEXT_LENGTH };
  const expectedFormat = formatExpectedFilenameFormat(input.invoiceFilePrefixes);
  const { cleaned, found: hasInvisibleOrControl } = stripInvisibleAndControl(input.text);
  const candidates = extractFilenameCandidates(cleaned.normalize('NFKC'));
  if (hasInvisibleOrControl) return { kind: 'invalid_filename', invalidTokens: candidates, expectedFormat };

  const validFiles: ParsedInvoiceFilename[] = [];
  const invalidTokens: string[] = [];
  for (const token of candidates) {
    const parsed = parseInvoiceFilename(token, input.invoiceFilePrefixes);
    if (parsed) validFiles.push(parsed);
    else invalidTokens.push(token);
  }
  if (invalidTokens.length > 0) return { kind: 'invalid_filename', invalidTokens, expectedFormat };
  if (input.extracted.intent !== 'send_invoice') return { kind: 'usage_guidance' };

  const first = validFiles[0];
  if (first) {
    const baseCustomer = first.customerId.toLowerCase();
    const same = validFiles.every(
      f => f.customerId.toLowerCase() === baseCustomer && f.year === first.year && f.month === first.month
    );
    if (!same) return { kind: 'inconsistent_filenames' };
    const { targetYear, targetMonth } = input.extracted;
    if ((targetYear !== null && targetYear !== first.year) || (targetMonth !== null && targetMonth !== first.month)) {
      return { kind: 'conflict_with_filename', conflictReason: 'year_or_month' };
    }
    const seen = new Set<string>();
    const filenames = validFiles
      .map(f => f.raw)
      .filter(raw => {
        const key = raw.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    return {
      kind: 'explicit_files',
      customerId: first.customerId,
      targetMonth: formatYm(first.year, first.month),
      filenames
    };
  }

  const customerQuery = input.extracted.customerQuery?.trim() ?? '';
  if (customerQuery === '') return { kind: 'missing_customer' };
  const { targetYear, targetMonth } = input.extracted;
  const normalized = cleaned.normalize('NFKC');
  if (targetYear === null) {
    if (RELATIVE_YEAR_WORD_RE.test(normalized)) return { kind: 'relative_year_unresolved' };
    if (FUTURE_MONTH_WORD_RE.test(normalized)) return { kind: 'relative_month_unresolved' };
  }
  if (targetYear !== null && targetMonth === null) return { kind: 'missing_month', targetYear };

  const current = jstYearMonth(input.now);
  const year = targetYear ?? (targetMonth !== null && targetMonth > current.month ? current.year - 1 : current.year);
  const month = targetMonth ?? current.month;
  return {
    kind: 'by_month',
    customerQuery,
    targetMonth: formatYm(year, month),
    monthWasInferred: targetMonth === null
  };
}

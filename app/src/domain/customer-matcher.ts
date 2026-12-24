/**
 * @module domain/customer-matcher
 * 顧客マスタ行の正規化・完全一致照合・曖昧/重複ID/無効判定・厳密メール検証を行う純粋ドメインモジュール。
 */
import { z } from 'zod';

/** Sheets `customers` タブから読み込んだ生の顧客行データ。 */
export type RawCustomerRow = Readonly<{
  customerId: string;
  companyName: string;
  aliases: string;
  contactName: string;
  toEmailsRaw: string;
  ccEmailsRaw: string;
  isActive: string;
}>;

/** 検証を通過し確定した顧客情報。 */
export type MatchedCustomer = Readonly<{
  customerId: string;
  companyName: string;
  contactName: string;
  toEmails: readonly string[];
  ccEmails: readonly string[];
}>;

/** 顧客マスタ照合の結果。 */
export type CustomerMatchResult =
  | { kind: 'matched'; customer: MatchedCustomer }
  | { kind: 'not_found' }
  | { kind: 'ambiguous' }
  | { kind: 'duplicate_id'; customerId: string }
  | { kind: 'inactive'; customerId: string; companyName: string }
  | { kind: 'invalid_emails'; customerId: string; companyName: string };

const EMAIL_SCHEMA = z.email();
const normalizeCustomerId = (id: string): string => id.normalize('NFKC').trim().toLowerCase();

/** 顧客識別子を照合用に正規化する（NFKC・空白除去・末尾敬称除去・小文字化）。@param value 対象文字列 @returns 正規化済み文字列 */
export const normalizeCustomerToken = (value: string): string =>
  value
    .normalize('NFKC')
    .trim()
    .replace(/(?:\s*(?:様|御中))+$/u, '')
    .trim()
    .toLowerCase();

function rowKeys(row: RawCustomerRow): Set<string> {
  const keys = new Set<string>();
  for (const raw of [row.customerId, row.companyName, ...row.aliases.split(',')]) {
    const n = normalizeCustomerToken(raw);
    if (n !== '') keys.add(n);
  }
  return keys;
}

function parseStrictEmails(raw: string, required: boolean): string[] | null {
  if (raw.trim() === '') return required ? null : [];
  const emails: string[] = [];
  for (const part of raw.split(',')) {
    const parsed = EMAIL_SCHEMA.safeParse(part.trim());
    if (!parsed.success) return null;
    emails.push(parsed.data);
  }
  return emails;
}

function finalizeMatchedRow(
  matches: readonly RawCustomerRow[],
  allRows: readonly RawCustomerRow[]
): CustomerMatchResult {
  if (matches.length === 0) return { kind: 'not_found' };
  if (matches.length > 1) {
    const normalizedIds = new Set(matches.map(r => normalizeCustomerId(r.customerId)));
    if (normalizedIds.size === 1) {
      const onlyId = matches[0]?.customerId.normalize('NFKC').trim() ?? '';
      if (onlyId !== '') return { kind: 'duplicate_id', customerId: onlyId };
    }
    return { kind: 'ambiguous' };
  }
  const row = matches[0];
  if (!row) return { kind: 'not_found' };
  const customerId = row.customerId.normalize('NFKC').trim();
  const idLower = customerId.toLowerCase();
  if (idLower === '') return { kind: 'not_found' };
  if (allRows.filter(r => normalizeCustomerId(r.customerId) === idLower).length > 1)
    return { kind: 'duplicate_id', customerId };
  const companyName = row.companyName.trim();
  if (row.isActive.trim().toUpperCase() !== 'TRUE') return { kind: 'inactive', customerId, companyName };

  const toEmails = parseStrictEmails(row.toEmailsRaw, true);
  const ccEmails = parseStrictEmails(row.ccEmailsRaw, false);
  if (toEmails === null || ccEmails === null) return { kind: 'invalid_emails', customerId, companyName };
  return {
    kind: 'matched',
    customer: { customerId, companyName, contactName: row.contactName.trim(), toEmails, ccEmails }
  };
}

/** 取引先クエリを顧客マスタと完全一致照合する。@param query 取引先表現 @param rows 顧客マスタ全行 @returns 照合結果 */
export function matchCustomer(query: string, rows: readonly RawCustomerRow[]): CustomerMatchResult {
  const normalized = normalizeCustomerToken(query);
  return normalized === ''
    ? { kind: 'not_found' }
    : finalizeMatchedRow(
        rows.filter(r => rowKeys(r).has(normalized)),
        rows
      );
}

/** 請求先コードのみで顧客マスタを完全一致照合する。@param customerId 請求先コード @param rows 顧客マスタ全行 @returns 照合結果 */
export function matchCustomerById(customerId: string, rows: readonly RawCustomerRow[]): CustomerMatchResult {
  const target = normalizeCustomerId(customerId);
  return target === ''
    ? { kind: 'not_found' }
    : finalizeMatchedRow(
        rows.filter(r => normalizeCustomerId(r.customerId) === target),
        rows
      );
}

/**
 * ファイル名指定時の本文側取引先表現がファイル名の請求先コードと食い違っていないか判定する。
 * @param explicitCustomerId ファイル名の請求先コード @param textCustomerQuery 本文中の取引先表現 @param rawCustomers 顧客マスタ全行 @returns 食い違い時は `true`
 */
export function checkCustomerConflict(
  explicitCustomerId: string,
  textCustomerQuery: string | null,
  rawCustomers: readonly RawCustomerRow[]
): boolean {
  if (textCustomerQuery === null || textCustomerQuery.trim() === '') return false;
  const result = matchCustomer(textCustomerQuery, rawCustomers);
  return (
    result.kind !== 'matched' ||
    normalizeCustomerId(result.customer.customerId) !== normalizeCustomerId(explicitCustomerId)
  );
}

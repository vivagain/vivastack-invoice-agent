/**
 * @module services/sheets
 * Google Sheets API（`spreadsheets.readonly`）を用いて `customers` タブから顧客マスタ行を読み取るサービスを提供する。
 */
import { google } from 'googleapis';
import type { RawCustomerRow } from '../domain/customer-matcher.ts';

/** Google Sheets 読み取り専用 OAuth スコープ。 */
export const SHEETS_READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';

const CUSTOMERS_RANGE = 'customers';
const DEFAULT_SHEETS_TIMEOUT_MS = 15_000;
const REQUIRED_HEADERS = [
  'customer_id',
  'company_name',
  'aliases',
  'contact_name',
  'to_emails',
  'cc_emails',
  'is_active'
] as const;

type RequiredHeader = (typeof REQUIRED_HEADERS)[number];

/** `customers` タブのヘッダー欠落・重複または不完全行を表すスキーマエラー。PII は含めない。 */
export class SheetsSchemaError extends Error {
  constructor() {
    super('Invalid customers spreadsheet schema');
    this.name = 'SheetsSchemaError';
  }
}

/** テスト差し替え用の Sheets API 最小クライアント型。 */
export type SheetsValuesClient = Readonly<{
  spreadsheets: Readonly<{
    values: Readonly<{
      get: (
        params: { spreadsheetId: string; range: string },
        options?: { timeout?: number; signal?: AbortSignal }
      ) => Promise<{ data: { values?: unknown[][] | null | undefined } }>;
    }>;
  }>;
}>;

/** {@link createCustomerSheetReader} の設定オプション。 */
export type CustomerSheetReaderOptions = Readonly<{
  /** 対象スプレッドシート ID。 */
  spreadsheetId: string;
  /** API タイムアウト時間（ミリ秒、省略時は `15000`）。 */
  timeoutMs?: number;
  /** テスト用の Sheets クライアント差し替え。 */
  sheetsClient?: SheetsValuesClient;
}>;

/** 顧客マスタ取得サービスインターフェース。 */
export type CustomerSheetReader = Readonly<{
  /**
   * `customers` タブの全有効行（完全空行除く）を {@link RawCustomerRow} 配列として取得する。
   *
   * @returns 顧客マスタ行の配列。
   * @throws {SheetsSchemaError} ヘッダー欠落・重複または `customer_id` 欠落の不完全行がある場合。
   * @throws {Error} リクエストタイムアウトまたは Google Sheets API 通信失敗時。
   */
  fetchCustomers: () => Promise<RawCustomerRow[]>;
}>;

function requireHeaderIndex(indexByHeader: ReadonlyMap<string, number>, header: RequiredHeader): number {
  const idx = indexByHeader.get(header);
  if (idx === undefined) {
    throw new SheetsSchemaError();
  }
  return idx;
}

function resolveHeaderIndices(headerRow: readonly unknown[]): Record<RequiredHeader, number> {
  const indexByHeader = new Map<string, number>();
  for (let i = 0; i < headerRow.length; i++) {
    const name = String(headerRow[i] ?? '').trim();
    if (name === '') continue;
    if (indexByHeader.has(name)) {
      throw new SheetsSchemaError();
    }
    indexByHeader.set(name, i);
  }

  return {
    customer_id: requireHeaderIndex(indexByHeader, 'customer_id'),
    company_name: requireHeaderIndex(indexByHeader, 'company_name'),
    aliases: requireHeaderIndex(indexByHeader, 'aliases'),
    contact_name: requireHeaderIndex(indexByHeader, 'contact_name'),
    to_emails: requireHeaderIndex(indexByHeader, 'to_emails'),
    cc_emails: requireHeaderIndex(indexByHeader, 'cc_emails'),
    is_active: requireHeaderIndex(indexByHeader, 'is_active')
  };
}

function cellString(row: readonly unknown[], index: number): string {
  const value = row[index];
  return value === undefined || value === null ? '' : String(value);
}

function parseCustomerRows(values: readonly unknown[][]): RawCustomerRow[] {
  const headerRow = values[0];
  if (!headerRow) {
    throw new SheetsSchemaError();
  }
  const idx = resolveHeaderIndices(headerRow);
  const rows: RawCustomerRow[] = [];

  for (const rawRow of values.slice(1)) {
    const hasAnyNonEmptyCell = rawRow.some(cell => String(cell ?? '').trim() !== '');
    if (!hasAnyNonEmptyCell) continue;

    const customerId = cellString(rawRow, idx.customer_id);
    if (customerId.trim() === '') {
      throw new SheetsSchemaError();
    }

    rows.push({
      customerId,
      companyName: cellString(rawRow, idx.company_name),
      aliases: cellString(rawRow, idx.aliases),
      contactName: cellString(rawRow, idx.contact_name),
      toEmailsRaw: cellString(rawRow, idx.to_emails),
      ccEmailsRaw: cellString(rawRow, idx.cc_emails),
      isActive: cellString(rawRow, idx.is_active)
    });
  }
  return rows;
}

/**
 * 顧客マスタ読取サービス {@link CustomerSheetReader} を生成する。
 *
 * @param options - スプレッドシート ID・タイムアウト・クライアント差し替え設定。
 * @returns {@link CustomerSheetReader} 実装オブジェクト。
 */
export function createCustomerSheetReader(options: CustomerSheetReaderOptions): CustomerSheetReader {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SHEETS_TIMEOUT_MS;
  const client: SheetsValuesClient =
    options.sheetsClient ??
    google.sheets({
      version: 'v4',
      auth: new google.auth.GoogleAuth({ scopes: [SHEETS_READONLY_SCOPE] })
    });

  async function fetchCustomers(): Promise<RawCustomerRow[]> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Google Sheets request timeout'));
      }, timeoutMs);
    });

    try {
      const response = await Promise.race([
        client.spreadsheets.values.get(
          { spreadsheetId: options.spreadsheetId, range: CUSTOMERS_RANGE },
          { timeout: timeoutMs, signal: controller.signal }
        ),
        timeoutPromise
      ]);
      const values = response.data.values;
      if (!values || values.length === 0) {
        throw new SheetsSchemaError();
      }
      return parseCustomerRows(values);
    } finally {
      clearTimeout(timer);
    }
  }

  return { fetchCustomers };
}

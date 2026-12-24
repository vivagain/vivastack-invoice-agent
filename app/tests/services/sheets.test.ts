import { auth, sheets as createSheetsClient } from '@googleapis/sheets';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createCustomerSheetReader, SHEETS_READONLY_SCOPE, SheetsSchemaError } from '../../src/services/sheets.ts';

vi.mock('@googleapis/sheets', () => ({
  sheets: vi.fn(() => ({ spreadsheets: { values: { get: vi.fn(async () => ({ data: { values: [] } })) } } })),
  auth: {
    GoogleAuth: vi.fn(function GoogleAuth(this: { scopes?: unknown }, options: { scopes?: unknown }) {
      this.scopes = options.scopes;
    })
  }
}));

afterEach(() => {
  vi.restoreAllMocks();
});

const VALID_HEADERS = ['customer_id', 'company_name', 'aliases', 'contact_name', 'to_emails', 'cc_emails', 'is_active'];

function createFakeSheets(values: unknown[][] | undefined, delayMs?: number) {
  const get = vi.fn(async () => {
    if (delayMs !== undefined) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    return { data: { values } };
  });
  return {
    sheets: { spreadsheets: { values: { get } } },
    get
  };
}

describe('createCustomerSheetReader', () => {
  test('uses spreadsheets.readonly scope constant', () => {
    expect(SHEETS_READONLY_SCOPE).toBe('https://www.googleapis.com/auth/spreadsheets.readonly');
  });

  test('uses a GoogleAuth limited to the read-only scope when no client is injected', () => {
    createCustomerSheetReader({ spreadsheetId: 'S1' });

    const authOptions = vi.mocked(auth.GoogleAuth).mock.calls.at(-1)?.[0];
    expect(authOptions).toEqual({ scopes: [SHEETS_READONLY_SCOPE] });
    const sheetsOptions = vi.mocked(createSheetsClient).mock.calls.at(-1)?.[0] as { version: string; auth: unknown };
    expect(sheetsOptions.version).toBe('v4');
    expect(sheetsOptions.auth).toBeInstanceOf(auth.GoogleAuth);
    expect(sheetsOptions.auth).toMatchObject({ scopes: [SHEETS_READONLY_SCOPE] });
  });

  test('resolves columns by header name regardless of column order and preserves raw email strings', async () => {
    const { sheets, get } = createFakeSheets([
      ['is_active', 'cc_emails', 'to_emails', 'company_name', 'customer_id', 'contact_name', 'aliases'],
      [
        'TRUE',
        ' cc1@example.com , cc2@example.com ',
        ' a@example.com, b@example.com ',
        '株式会社CLS',
        'CLS',
        '山田',
        'シーエルエス'
      ],
      ['', '', '', '', '', '', ''],
      ['FALSE', '', 'invalid-not-split-here', '株式会社ABC', 'ABC', '', '']
    ]);
    const reader = createCustomerSheetReader({ spreadsheetId: 'sheet-id-1', sheetsClient: sheets });

    const rows = await reader.fetchCustomers();

    expect(get).toHaveBeenCalledWith(
      { spreadsheetId: 'sheet-id-1', range: 'customers' },
      expect.objectContaining({ timeout: 15_000 })
    );
    expect(rows).toEqual([
      {
        customerId: 'CLS',
        companyName: '株式会社CLS',
        aliases: 'シーエルエス',
        contactName: '山田',
        toEmailsRaw: ' a@example.com, b@example.com ',
        ccEmailsRaw: ' cc1@example.com , cc2@example.com ',
        isActive: 'TRUE'
      },
      {
        customerId: 'ABC',
        companyName: '株式会社ABC',
        aliases: '',
        contactName: '',
        toEmailsRaw: 'invalid-not-split-here',
        ccEmailsRaw: '',
        isActive: 'FALSE'
      }
    ]);
  });

  test.each([
    ['empty sheet', undefined],
    ['headerless sheet', []],
    ['missing required header', [['customer_id', 'company_name', 'aliases', 'contact_name', 'to_emails', 'is_active']]],
    [
      'duplicate header',
      [['customer_id', 'customer_id', 'company_name', 'aliases', 'contact_name', 'to_emails', 'cc_emails', 'is_active']]
    ],
    ['duplicate non-required header', [...[VALID_HEADERS.concat(['aliases'])]]]
  ])('throws SheetsSchemaError on %s', async (_label, values) => {
    const { sheets } = createFakeSheets(values);
    const reader = createCustomerSheetReader({ spreadsheetId: 'sheet-id-1', sheetsClient: sheets });

    await expect(reader.fetchCustomers()).rejects.toBeInstanceOf(SheetsSchemaError);
  });

  test('throws SheetsSchemaError without PII when customer_id is empty but another cell has a value', async () => {
    const { sheets } = createFakeSheets([
      VALID_HEADERS,
      ['', '株式会社漏洩テスト', '', '鈴木', 'secret-pii@example.com', '', 'TRUE']
    ]);
    const reader = createCustomerSheetReader({ spreadsheetId: 'sheet-id-1', sheetsClient: sheets });

    let caught: unknown;
    try {
      await reader.fetchCustomers();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SheetsSchemaError);
    expect((caught as Error).message).not.toContain('secret-pii@example.com');
    expect((caught as Error).message).not.toContain('漏洩テスト');
  });

  test('times out after timeoutMs and clears timeout timer', async () => {
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const { sheets } = createFakeSheets([VALID_HEADERS], 100);
    const reader = createCustomerSheetReader({ spreadsheetId: 'sheet-id-1', sheetsClient: sheets, timeoutMs: 20 });

    await expect(reader.fetchCustomers()).rejects.toThrow(/timeout/i);
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });
});

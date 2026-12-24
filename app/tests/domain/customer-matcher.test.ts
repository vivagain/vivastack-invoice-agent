/**
 * @module tests/domain/customer-matcher
 * 顧客マスタの正規化・完全一致・曖昧/重複ID/無効判定・メール厳密検証・取引先食い違い判定をテストする。
 */
import { describe, expect, it } from 'vitest';
import {
  checkCustomerConflict,
  matchCustomer,
  matchCustomerById,
  normalizeCustomerToken,
  type RawCustomerRow
} from '../../src/domain/customer-matcher.ts';

const clsRow: RawCustomerRow = {
  customerId: 'CLS',
  companyName: '株式会社CLS',
  aliases: 'CLS,,シーエルエス,CLS様,',
  contactName: '山田 太郎',
  toEmailsRaw: 'accounting@cls.example.com, billing@cls.example.com',
  ccEmailsRaw: '',
  isActive: 'TRUE'
};

const baseRows: readonly RawCustomerRow[] = [
  clsRow,
  {
    customerId: 'CLS2',
    companyName: '株式会社CLS2',
    aliases: 'CLS2,シーエルエスツー',
    contactName: '',
    toEmailsRaw: 'info@cls2.example.com',
    ccEmailsRaw: 'sales@cls2.example.com',
    isActive: 'TRUE'
  },
  {
    customerId: 'BAD',
    companyName: '株式会社不良',
    aliases: '不良',
    contactName: '',
    toEmailsRaw: 'not-an-email',
    ccEmailsRaw: '',
    isActive: 'TRUE'
  }
];

describe('normalizeCustomerToken', () => {
  it('normalizes NFKC width, whitespace, trailing honorifics, and case', () => {
    expect(normalizeCustomerToken(' ＣＬＳ　様 ')).toBe('cls');
    expect(normalizeCustomerToken('株式会社CLS 御中')).toBe('株式会社cls');
  });
});

describe('matchCustomer', () => {
  it('TC-FR-04-01 & TC-FR-04-03: matches alias and handles multiple To emails with empty CC', () => {
    const result = matchCustomer('シーエルエス', baseRows);
    expect(result).toEqual({
      kind: 'matched',
      customer: {
        customerId: 'CLS',
        companyName: '株式会社CLS',
        contactName: '山田 太郎',
        toEmails: ['accounting@cls.example.com', 'billing@cls.example.com'],
        ccEmails: []
      }
    });
  });

  it('TC-FR-05-02: distinguishes CLS from CLS2 without substring mixing', () => {
    const r1 = matchCustomer('CLS', baseRows);
    const r2 = matchCustomer('CLS2', baseRows);
    expect(r1.kind === 'matched' && r1.customer.customerId).toBe('CLS');
    expect(r2.kind === 'matched' && r2.customer.customerId).toBe('CLS2');
  });

  it('does not fail due to invalid emails in unrelated customer rows (lazy validation)', () => {
    const result = matchCustomer('CLS2', baseRows);
    expect(result.kind).toBe('matched');
  });

  it('TC-FR-04-02: checks ambiguous matches and duplicate customer_id before is_active filter', () => {
    const rows: readonly RawCustomerRow[] = [
      {
        customerId: 'DUP',
        companyName: '重複A',
        aliases: '共通別名',
        contactName: '',
        toEmailsRaw: 'a@example.com',
        ccEmailsRaw: '',
        isActive: 'TRUE'
      },
      {
        customerId: 'OTHER',
        companyName: '重複B',
        aliases: '共通別名',
        contactName: '',
        toEmailsRaw: 'b@example.com',
        ccEmailsRaw: '',
        isActive: 'FALSE'
      }
    ];
    expect(matchCustomer('共通別名', rows)).toEqual({ kind: 'ambiguous' });

    const dupIdRows: readonly RawCustomerRow[] = [
      {
        customerId: 'CLS',
        companyName: '株式会社CLS',
        aliases: 'アクティブ別名',
        contactName: '',
        toEmailsRaw: 'a@example.com',
        ccEmailsRaw: '',
        isActive: 'TRUE'
      },
      {
        customerId: 'cls',
        companyName: '旧株式会社CLS',
        aliases: '旧別名',
        contactName: '',
        toEmailsRaw: 'b@example.com',
        ccEmailsRaw: '',
        isActive: 'FALSE'
      }
    ];
    expect(matchCustomer('アクティブ別名', dupIdRows)).toEqual({ kind: 'duplicate_id', customerId: 'CLS' });
    expect(matchCustomerById('CLS', dupIdRows)).toEqual({ kind: 'duplicate_id', customerId: 'CLS' });

    const sharedAliasDupIdRows: readonly RawCustomerRow[] = [
      {
        customerId: 'CLS',
        companyName: '株式会社CLS',
        aliases: '共通エイリアス',
        contactName: '',
        toEmailsRaw: 'a@example.com',
        ccEmailsRaw: '',
        isActive: 'TRUE'
      },
      {
        customerId: 'ＣＬＳ',
        companyName: '旧株式会社CLS',
        aliases: '共通エイリアス',
        contactName: '',
        toEmailsRaw: 'b@example.com',
        ccEmailsRaw: '',
        isActive: 'FALSE'
      }
    ];
    expect(matchCustomer('共通エイリアス', sharedAliasDupIdRows)).toEqual({
      kind: 'duplicate_id',
      customerId: 'CLS'
    });
    expect(matchCustomerById('ｃｌｓ', sharedAliasDupIdRows)).toEqual({
      kind: 'duplicate_id',
      customerId: 'CLS'
    });
  });

  it('rejects empty query and rows with empty customerId', () => {
    const emptyIdRows: readonly RawCustomerRow[] = [
      {
        customerId: '   ',
        companyName: '空コード会社',
        aliases: '空コード',
        contactName: '',
        toEmailsRaw: 'a@example.com',
        ccEmailsRaw: '',
        isActive: 'TRUE'
      }
    ];
    expect(matchCustomer('', baseRows)).toEqual({ kind: 'not_found' });
    expect(matchCustomerById('', baseRows)).toEqual({ kind: 'not_found' });
    expect(matchCustomer('空コード', emptyIdRows)).toEqual({ kind: 'not_found' });
  });

  it('TC-FR-04-02: rejects inactive customers', () => {
    const rows: readonly RawCustomerRow[] = [{ ...clsRow, isActive: 'FALSE' }];
    expect(matchCustomer('CLS', rows)).toEqual({
      kind: 'inactive',
      customerId: 'CLS',
      companyName: '株式会社CLS'
    });
  });

  it('TC-FR-04-04: rejects empty to_emails, empty comma elements, and invalid email addresses', () => {
    const invalidCases = [
      { toEmailsRaw: '', ccEmailsRaw: '' },
      { toEmailsRaw: 'valid@example.com,,other@example.com', ccEmailsRaw: '' },
      { toEmailsRaw: 'valid@example.com,', ccEmailsRaw: '' },
      { toEmailsRaw: 'valid@example.com,bad-email', ccEmailsRaw: '' },
      { toEmailsRaw: 'valid@example.com', ccEmailsRaw: 'cc@example.com,,' },
      { toEmailsRaw: 'valid@example.com', ccEmailsRaw: 'bad-cc' }
    ];
    for (const c of invalidCases) {
      const rows: readonly RawCustomerRow[] = [{ ...clsRow, ...c }];
      expect(matchCustomer('CLS', rows)).toEqual({
        kind: 'invalid_emails',
        customerId: 'CLS',
        companyName: '株式会社CLS'
      });
    }
  });
});

describe('matchCustomerById & checkCustomerConflict', () => {
  it('looks up by customerId only (with NFKC) and detects TC-FR-03-04 conflicts', () => {
    expect(matchCustomerById('cls', baseRows).kind).toBe('matched');
    expect(matchCustomerById(' ＣＬＳ ', baseRows).kind).toBe('matched');
    expect(matchCustomerById('シーエルエス', baseRows)).toEqual({ kind: 'not_found' });

    expect(checkCustomerConflict('CLS', null, baseRows)).toBe(false);
    expect(checkCustomerConflict('CLS', '', baseRows)).toBe(false);
    expect(checkCustomerConflict('CLS', '   ', baseRows)).toBe(false);
    expect(checkCustomerConflict('CLS', 'シーエルエス', baseRows)).toBe(false);
    expect(checkCustomerConflict('CLS', 'CLS2', baseRows)).toBe(true);
    expect(checkCustomerConflict('CLS', '存在しない会社', baseRows)).toBe(true);
  });
});

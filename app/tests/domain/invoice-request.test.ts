/**
 * @module tests/domain/invoice-request
 * 依頼文の正規化・ファイル名候補抽出・厳密検証・対象年月の決定的解決をテストする。
 */
import { describe, expect, it } from 'vitest';
import {
  ExtractedRequestSchema,
  extractFilenameCandidates,
  MAX_REQUEST_TEXT_LENGTH,
  parseInvoiceFilename,
  previousYearMonth,
  resolveRequestTarget
} from '../../src/domain/invoice-request.ts';

const PREFIXES = ['VS', 'VG'] as const;

describe('ExtractedRequestSchema', () => {
  it('accepts valid structured output and rejects oversized fields', () => {
    const valid = ExtractedRequestSchema.parse({
      intent: 'send_invoice',
      customerQuery: 'CLS',
      targetYear: 2026,
      targetMonth: 10,
      reason: '本文に10月とCLSがあるため'
    });
    expect(valid.intent).toBe('send_invoice');
    expect(() =>
      ExtractedRequestSchema.parse({
        intent: 'send_invoice',
        customerQuery: 'a'.repeat(101),
        targetYear: null,
        targetMonth: null,
        reason: 'ok'
      })
    ).toThrow();
    expect(() =>
      ExtractedRequestSchema.parse({
        intent: 'send_invoice',
        customerQuery: null,
        targetYear: null,
        targetMonth: null,
        reason: 'r'.repeat(501)
      })
    ).toThrow();
  });
});

describe('extractFilenameCandidates', () => {
  it('extracts filenames adjacent to Japanese particles without false positives on dates or codes', () => {
    expect(extractFilenameCandidates('VS26-0731-01_CLS.pdfを送って')).toEqual(['VS26-0731-01_CLS.pdf']);
    expect(extractFilenameCandidates('2026-07-31のCLS2向け請求書を送って')).toEqual([]);
  });

  it('captures malformed extensions, traversal paths, and extensionless invoice tokens', () => {
    expect(extractFilenameCandidates('VS26-0731-01_CLS.pdf.exe を確認')).toEqual(['VS26-0731-01_CLS.pdf.exe']);
    expect(extractFilenameCandidates('VS26-0731-01_CLS.pdf_bak を確認')).toEqual(['VS26-0731-01_CLS.pdf_bak']);
    expect(extractFilenameCandidates('VS26-0731-01_CLS.pdf-copy を確認')).toEqual(['VS26-0731-01_CLS.pdf-copy']);
    expect(extractFilenameCandidates('VS26-0731-01_CLS.pdf2 を確認')).toEqual(['VS26-0731-01_CLS.pdf2']);
    expect(extractFilenameCandidates('VS26-0731-01_CLS.pdf/../../other を確認')).toEqual([
      'VS26-0731-01_CLS.pdf/../../other'
    ]);
    expect(extractFilenameCandidates('VS26-0731-01_CLS.pdf\\evil.exe を確認')).toEqual([
      'VS26-0731-01_CLS.pdf\\evil.exe'
    ]);
    expect(extractFilenameCandidates('../foo.pdf を送って')).toEqual(['../foo.pdf']);
    expect(extractFilenameCandidates('path/VS26-0731-01_CLS.pdf を送って')).toEqual(['path/VS26-0731-01_CLS.pdf']);
    expect(extractFilenameCandidates('VS26-0731-01_CLS を送って')).toEqual(['VS26-0731-01_CLS']);
    expect(extractFilenameCandidates('ABCDEFG26-0731-01_CLS_01 を送って')).toEqual(['ABCDEFG26-0731-01_CLS_01']);
  });
});

describe('parseInvoiceFilename', () => {
  it('parses valid VS/VG filenames and validates calendar dates including leap years', () => {
    const parsed = parseInvoiceFilename('VS26-0731-01_CLS.pdf', PREFIXES);
    expect(parsed).toEqual({
      raw: 'VS26-0731-01_CLS.pdf',
      prefix: 'VS',
      yy: '26',
      year: 2026,
      month: 7,
      mmdd: '0731',
      seq: '01',
      seqNumber: 1,
      customerId: 'CLS'
    });
    expect(parseInvoiceFilename('VS24-0229-01_CLS.pdf', PREFIXES)?.month).toBe(2);
    expect(parseInvoiceFilename('VS25-0229-01_CLS.pdf', PREFIXES)).toBeNull();
    expect(parseInvoiceFilename('VS26-0230-01_CLS.pdf', PREFIXES)).toBeNull();
    expect(parseInvoiceFilename('AB26-0731-01_CLS.pdf', PREFIXES)).toBeNull();
    expect(parseInvoiceFilename('VG26-0731-01_CLS.pdf', ['VS'])).toBeNull();
  });
});

describe('previousYearMonth', () => {
  it('handles normal months and January year boundary', () => {
    expect(previousYearMonth('2026-10')).toBe('2026-09');
    expect(previousYearMonth('2026-01')).toBe('2025-12');
  });
});

describe('resolveRequestTarget', () => {
  it('TC-FR-03-01: prioritizes valid filename and preserves exact filename target', () => {
    const result = resolveRequestTarget({
      text: 'VS26-0731-01_CLS.pdf を送って',
      extracted: { intent: 'send_invoice', customerQuery: null, targetYear: null, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(result).toEqual({
      kind: 'explicit_files',
      customerId: 'CLS',
      targetMonth: '2026-07',
      filenames: ['VS26-0731-01_CLS.pdf']
    });
  });

  it('TC-FR-03-02: resolves explicit year+month and resolves future month without year to previous year', () => {
    const explicit = resolveRequestTarget({
      text: '2026年7月分の請求書をCLSに送ってください',
      extracted: { intent: 'send_invoice', customerQuery: 'CLS', targetYear: 2026, targetMonth: 7, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(explicit).toEqual({
      kind: 'by_month',
      customerQuery: 'CLS',
      targetMonth: '2026-07',
      monthWasInferred: false
    });

    const result = resolveRequestTarget({
      text: '12月の請求書をCLSに送ってください',
      extracted: { intent: 'send_invoice', customerQuery: 'CLS', targetYear: null, targetMonth: 12, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2027-01-10T01:00:00Z')
    });
    expect(result).toEqual({
      kind: 'by_month',
      customerQuery: 'CLS',
      targetMonth: '2026-12',
      monthWasInferred: false
    });
  });

  it('TC-FR-03-03: uses JST current year/month across UTC midnight boundary when month is omitted', () => {
    // 2026-09-30T16:00:00Z is 2026-10-01T01:00:00+09:00 (JST)
    const result = resolveRequestTarget({
      text: 'CLSの請求書を送ってください',
      extracted: { intent: 'send_invoice', customerQuery: 'CLS', targetYear: null, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-09-30T16:00:00Z')
    });
    expect(result).toEqual({
      kind: 'by_month',
      customerQuery: 'CLS',
      targetMonth: '2026-10',
      monthWasInferred: true
    });
  });

  it('rejects year-only requests without inferring the current month', () => {
    const result = resolveRequestTarget({
      text: '2026年の請求書をCLSに送ってください',
      extracted: { intent: 'send_invoice', customerQuery: 'CLS', targetYear: 2026, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(result).toEqual({ kind: 'missing_month', targetYear: 2026 });
  });

  it('TC-FR-03-04: detects year or month conflict between prose and explicit filename', () => {
    const yearConflict = resolveRequestTarget({
      text: '2025年の VS26-0731-01_CLS.pdf を送って',
      extracted: { intent: 'send_invoice', customerQuery: null, targetYear: 2025, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(yearConflict).toEqual({ kind: 'conflict_with_filename', conflictReason: 'year_or_month' });

    const monthConflict = resolveRequestTarget({
      text: '8月分の VS26-0731-01_CLS.pdf を送って',
      extracted: { intent: 'send_invoice', customerQuery: null, targetYear: null, targetMonth: 8, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(monthConflict).toEqual({ kind: 'conflict_with_filename', conflictReason: 'year_or_month' });
  });

  it('TC-FR-05-06: rejects multiple filenames with differing customers or months', () => {
    const diffCustomer = resolveRequestTarget({
      text: 'VS26-0731-01_CLS.pdf と VS26-0731-01_ABC.pdf を送って',
      extracted: { intent: 'send_invoice', customerQuery: null, targetYear: null, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(diffCustomer).toEqual({ kind: 'inconsistent_filenames' });

    const diffMonth = resolveRequestTarget({
      text: 'VS26-0731-01_CLS.pdf と VS26-0831-01_CLS.pdf を送って',
      extracted: { intent: 'send_invoice', customerQuery: null, targetYear: null, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(diffMonth).toEqual({ kind: 'inconsistent_filenames' });
  });

  it('TC-FR-05-08: fails closed on invalid filenames (.pdf variants, traversal, invisible/bidi/control chars, 0230)', () => {
    const inputs = [
      'AB26-0731-01_CLS.pdfを送って',
      'VS26-0731-01_CLS.pdf.exeを送って',
      'VS26-0731-01_CLS.pdf_bakを送って',
      'VS26-0731-01_CLS.pdf-copyを送って',
      'VS26-0731-01_CLS.pdf2を送って',
      'VS26-0731-01_CLS.pdf/../../otherを送って',
      'VS26-0731-01_CLS.pdf\\evil.exeを送って',
      '../VS26-0731-01_CLS.pdfを送って',
      'VS26-\u200B0731-01_CLS.pdfを送って',
      'VS26-\u202E0731-01_CLS.pdfを送って',
      'VS26-\u00000731-01_CLS.pdfを送って',
      'VS26-\u00AD0731-01_CLS.pdfを送って',
      'VS26-\u20660731-01_CLS.pdfを送って',
      'ＡＢ２６－０７３１－０１＿ＣＬＳ．ｐｄｆを送って',
      'VS26-0230-01_CLS.pdfを送って',
      'VS26-0731-01_CLSを送って',
      'ABCDEFG26-0731-01_CLS_01を送って'
    ];
    for (const text of inputs) {
      const result = resolveRequestTarget({
        text,
        extracted: { intent: 'send_invoice', customerQuery: 'CLS', targetYear: null, targetMonth: null, reason: 'ok' },
        invoiceFilePrefixes: PREFIXES,
        now: new Date('2026-10-15T01:00:00Z')
      });
      expect(result.kind).toBe('invalid_filename');
    }
  });

  it('allows newlines/tabs in normal requests and deduplicates repeated explicit filenames', () => {
    const result = resolveRequestTarget({
      text: 'お世話になっております。\n\tVS26-0731-01_CLS.pdf と vs26-0731-01_cls.pdf を送って',
      extracted: { intent: 'send_invoice', customerQuery: null, targetYear: null, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(result).toEqual({
      kind: 'explicit_files',
      customerId: 'CLS',
      targetMonth: '2026-07',
      filenames: ['VS26-0731-01_CLS.pdf']
    });
  });

  it('TC-FR-02-01 & TC-FR-02-02: handles unknown intent (even with valid filename) and missing customer', () => {
    const guidance = resolveRequestTarget({
      text: 'VS26-0731-01_CLS.pdf の意味は？',
      extracted: { intent: 'unknown', customerQuery: null, targetYear: null, targetMonth: null, reason: 'question' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(guidance).toEqual({ kind: 'usage_guidance' });

    const missingCustomer = resolveRequestTarget({
      text: '10月の請求書を送って',
      extracted: { intent: 'send_invoice', customerQuery: null, targetYear: 2026, targetMonth: 10, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(missingCustomer).toEqual({ kind: 'missing_customer' });
  });

  it('rejects texts exceeding MAX_REQUEST_TEXT_LENGTH', () => {
    const result = resolveRequestTarget({
      text: 'あ'.repeat(MAX_REQUEST_TEXT_LENGTH + 1),
      extracted: { intent: 'send_invoice', customerQuery: 'CLS', targetYear: null, targetMonth: null, reason: 'ok' },
      invoiceFilePrefixes: PREFIXES,
      now: new Date('2026-10-15T01:00:00Z')
    });
    expect(result).toEqual({ kind: 'request_too_long', maxLength: MAX_REQUEST_TEXT_LENGTH });
  });
});

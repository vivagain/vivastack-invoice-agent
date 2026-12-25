/**
 * @module tests/domain/invoice-email
 * メールの件名・本文の組み立て（通常・訂正版・訂正版の混在）と、日付の和文表記をテストする。
 */
import { describe, expect, it } from 'vitest';
import { buildInvoiceEmail, type InvoiceEmailInput, jpDate, jpYm } from '../../src/domain/invoice-email.ts';

const base: InvoiceEmailInput = {
  appEnv: 'dev',
  customer: { companyName: '株式会社CLS', contactName: '' },
  targetMonth: '2026-07',
  files: [{ fileName: 'VS26-0731-01_CLS.pdf', url: null, isCorrection: false }],
  expiresAt: '2026-11-14',
  signature: '株式会社VivaStack\n担当: 経理'
};

describe('jpYm・jpDate', () => {
  it('writes the year and month, and the full date, without zero padding', () => {
    expect(jpYm('2026-07')).toBe('2026年7月');
    expect(jpDate('2026-11-04')).toBe('2026年11月4日');
  });
});

describe('buildInvoiceEmail (regular)', () => {
  it('uses the regular subject and sentence, the placeholder for an unpublished URL and the given signature', () => {
    const email = buildInvoiceEmail(base);

    expect(email.subject).toBe('[DEV] 請求書送付・VivaStack（202607）');
    expect(email.body).toContain('株式会社CLS\nご担当者様\n');
    expect(email.body).toContain(
      '\n2026年7月分の請求書をご案内いたします。\n下記URLよりダウンロードをお願いいたします。'
    );
    expect(email.body).toContain('・VS26-0731-01_CLS.pdf\n  （承認・公開後に発行）');
    expect(email.body).toContain('※有効期限：2026年11月14日まで（期限を過ぎた場合は再送をご依頼ください）');
    expect(email.body.endsWith('ご査収のほどよろしくお願いいたします。\n\n株式会社VivaStack\n担当: 経理')).toBe(true);
    expect(email.body).not.toContain('訂正');
  });

  it('puts the URL under the file name, trims the contact name and omits [DEV] in prod', () => {
    const email = buildInvoiceEmail({
      ...base,
      appEnv: 'prod',
      customer: { companyName: '株式会社CLS', contactName: '  山田 太郎 ' },
      files: [{ fileName: 'a.pdf', url: 'https://example.test/x', isCorrection: false }]
    });

    expect(email.subject).toBe('請求書送付・VivaStack（202607）');
    expect(email.body).toContain('株式会社CLS\n山田 太郎 様');
    expect(email.body).toContain('・a.pdf\n  https://example.test/x');
    expect(email.body).not.toContain('承認・公開後に発行');
  });
});

describe('buildInvoiceEmail (regular, more cases)', () => {
  it('R1-12: lists several files in order, each with its own URL line, in the regular wording', () => {
    const { body } = buildInvoiceEmail({
      ...base,
      files: [
        { fileName: 'VS26-0731-01_CLS.pdf', url: 'https://example.test/1', isCorrection: false },
        { fileName: 'VS26-0731-02_CLS.pdf', url: null, isCorrection: false }
      ]
    });

    expect(body).toContain(
      '・VS26-0731-01_CLS.pdf\n  https://example.test/1\n・VS26-0731-02_CLS.pdf\n  （承認・公開後に発行）\n\n※有効期限'
    );
    expect(body).toContain('2026年7月分の請求書をご案内いたします。');
    expect(body).not.toContain('訂正');
  });

  it('R1-12: addresses the person in charge generically when the contact name is only whitespace', () => {
    const { body } = buildInvoiceEmail({ ...base, customer: { companyName: '株式会社CLS', contactName: ' \u3000 ' } });

    expect(body).toContain('株式会社CLS\nご担当者様\n');
  });
});

describe('buildInvoiceEmail (correction, TC-FR-15-01・02)', () => {
  const files = [
    { fileName: 'VS26-0731-01_CLS.pdf', url: null, isCorrection: true },
    { fileName: 'VS26-0731-02_CLS.pdf', url: null, isCorrection: false }
  ];

  it('uses the correction subject and the two replacement lines when any file is a correction', () => {
    const email = buildInvoiceEmail({ ...base, files });

    expect(email.subject).toBe('[DEV] 【訂正版】請求書送付・VivaStack（202607）');
    expect(email.body).toContain(
      '\n先にお送りした2026年7月分の請求書に訂正がございましたので、訂正版をお送りいたします。\nお手数ですが、差し替えをお願いいたします。\n下記URLよりダウンロードをお願いいたします。'
    );
    expect(email.body).not.toContain('2026年7月分の請求書をご案内いたします。');
  });

  it('marks only the corrected file with （訂正版） after its name', () => {
    const { body } = buildInvoiceEmail({ ...base, files });

    expect(body).toContain('・VS26-0731-01_CLS.pdf（訂正版）\n');
    expect(body).toContain('・VS26-0731-02_CLS.pdf\n');
    expect(body.match(/（訂正版）/g)).toHaveLength(1);
  });

  it('drops the [DEV] prefix in prod', () => {
    expect(buildInvoiceEmail({ ...base, appEnv: 'prod', files }).subject).toBe(
      '【訂正版】請求書送付・VivaStack（202607）'
    );
  });
});

/**
 * @module tests/domain/preview-formatter
 * メールプレビュー文面・Slack Block Kit 生成・送信警告併記・サニタイズ・案内文ビルダーをテストする。
 */
import { describe, expect, it } from 'vitest';
import {
  buildClarificationMessage,
  buildEmailPreview,
  buildPreviewMessage,
  buildSystemErrorMessage,
  escapeMrkdwn,
  type PreviewMessageInput,
  sanitizeDriveUrl
} from '../../src/domain/preview-formatter.ts';

const basePreviewInput: PreviewMessageInput = {
  requestId: 'Ev123',
  requestedBy: 'U0000001',
  appEnv: 'dev',
  customer: {
    customerId: 'CLS',
    companyName: '株式会社CLS',
    contactName: '',
    toEmails: ['a@example.com', 'b@example.com'],
    ccEmails: []
  },
  targetMonth: '2026-07',
  files: [
    {
      fileId: 'file-1',
      fileName: 'VS26-0731-01_CLS.pdf',
      webViewLink: 'https://drive.google.com/file/d/file-1/view',
      lastSentAtJst: null,
      lastSendStatus: null,
      shareStatus: null,
      shareExpiresAt: null
    }
  ],
  previewEstimatedExpiresAt: '2026-11-14',
  shareTtlDays: 30,
  mailSignature: undefined
};

describe('escapeMrkdwn & sanitizeDriveUrl', () => {
  it('escapes &, <, >, strips bidi/control chars except newline/tab, and validates Drive URLs strictly', () => {
    expect(escapeMrkdwn('A & <B>')).toBe('A &amp; &lt;B&gt;');
    expect(escapeMrkdwn('A\u0000\u0008\u000B\u001F\u007F\u202E\u200B\n\tB')).toBe('A\n\tB');
    expect(sanitizeDriveUrl('https://drive.google.com/file/d/abc/view')).toBe(
      'https://drive.google.com/file/d/abc/view'
    );
    expect(sanitizeDriveUrl('https://drive.google.com/file/d/abc/view?a=1&b=2')).toBe(
      'https://drive.google.com/file/d/abc/view?a=1&amp;b=2'
    );
    expect(sanitizeDriveUrl('https://docs.google.com/spreadsheets/d/abc')).toBe(
      'https://docs.google.com/spreadsheets/d/abc'
    );
    expect(sanitizeDriveUrl('https://evil.example.com/file')).toBeNull();
    expect(sanitizeDriveUrl('http://drive.google.com/file')).toBeNull();
    expect(sanitizeDriveUrl('https://drive.google.com:8443/file')).toBeNull();
    expect(sanitizeDriveUrl('https://drive.google.com/file|label')).toBeNull();
    expect(sanitizeDriveUrl('https://drive.google.com/file name')).toBeNull();
    expect(sanitizeDriveUrl('https://drive.google.com/file\u0000name')).toBeNull();
    expect(sanitizeDriveUrl('https://drive.google.com/file\u007Fname')).toBeNull();
    expect(sanitizeDriveUrl('not-a-url')).toBeNull();
    expect(sanitizeDriveUrl('')).toBeNull();
  });
});

describe('buildEmailPreview', () => {
  it('formats dev subject prefix, empty contact fallback, URL placeholder, and signature placeholder', () => {
    const email = buildEmailPreview(basePreviewInput);
    expect(email.subject).toBe('[DEV] 請求書送付・VivaStack（202607）');
    expect(email.body).toContain('株式会社CLS\nご担当者様');
    expect(email.body).toContain('2026年7月分の請求書をご案内いたします。');
    expect(email.body).toContain('・VS26-0731-01_CLS.pdf\n  （承認・公開後に発行）');
    expect(email.body).toContain('※有効期限：2026年11月14日まで（期限を過ぎた場合は再送をご依頼ください）');
    expect(email.body).toContain('（署名は送信時に環境設定から挿入）');
  });

  it('omits [DEV] prefix in prod and formats contact name + custom signature', () => {
    const email = buildEmailPreview({
      ...basePreviewInput,
      appEnv: 'prod',
      customer: { ...basePreviewInput.customer, contactName: '山田 太郎' },
      mailSignature: '株式会社VivaStack\n担当: 経理'
    });
    expect(email.subject).toBe('請求書送付・VivaStack（202607）');
    expect(email.body).toContain('株式会社CLS\n山田 太郎 様');
    expect(email.body).toContain('株式会社VivaStack\n担当: 経理');
  });
});

describe('buildPreviewMessage', () => {
  it('TC-FR-04-03, TC-FR-06-04: displays CC なし, estimated expiry note, non-PII fallback, and action buttons', () => {
    const msg = buildPreviewMessage(basePreviewInput);
    expect(msg.text).toBe('請求書送信の承認プレビューです');
    expect(msg.text).not.toContain('CLS');
    expect(msg.text).not.toContain('a@example.com');
    const serialized = JSON.stringify(msg.blocks);
    expect(serialized).toContain('CC: なし');
    expect(serialized).toContain('<@U0000001>');
    expect(serialized).toContain('本日承認した場合の目安');
    expect(serialized).toContain('approve_invoice');
    expect(serialized).toContain('reject_invoice');
    expect(serialized).toContain('承認して送信');
    expect(serialized).toContain('拒否');
  });

  it('TC-FR-06-02 & TC-FR-06-03: renders SENT, SEND_UNKNOWN, and REVOKE_FAILED warnings per file without mutual exclusion', () => {
    const msg = buildPreviewMessage({
      ...basePreviewInput,
      files: [
        {
          fileId: 'f1',
          fileName: 'VS26-0731-01_CLS.pdf',
          webViewLink: 'https://evil.example.com/bad',
          lastSentAtJst: '2026-10-01 12:00 JST',
          lastSendStatus: 'SENT',
          shareStatus: 'REVOKE_FAILED',
          shareExpiresAt: '2026-10-31'
        },
        {
          fileId: 'f2',
          fileName: 'VS26-0731-02_CLS.pdf',
          webViewLink: 'https://drive.google.com/file/d/f2/view',
          lastSentAtJst: null,
          lastSendStatus: 'SEND_UNKNOWN',
          shareStatus: 'REVOKE_FAILED',
          shareExpiresAt: null
        }
      ]
    });
    const serialized = JSON.stringify(msg.blocks);
    expect(serialized).not.toContain('evil.example.com');
    expect(serialized).toContain('2026-10-01 12:00 JST');
    expect(serialized).toContain('REVOKE_FAILED');
    expect(serialized).toContain('送信済み');
    expect(serialized).toContain('https://drive.google.com/file/d/f2/view');
  });

  it.each([
    ['LF', 'A社\nTo: ok@example.com'],
    ['CRLF', 'A社\r\nTo: ok@example.com'],
    ['U+2028', 'A社\u2028To: ok@example.com'],
    ['U+2029', 'A社\u2029To: ok@example.com'],
    ['tab', 'A社\tTo: ok@example.com']
  ])('R1-9: a %s in the company or contact name cannot forge a header line', (_name, hostile) => {
    const msg = buildPreviewMessage({
      ...basePreviewInput,
      customer: { ...basePreviewInput.customer, companyName: hostile, contactName: hostile }
    });

    const header = JSON.stringify(msg.blocks[0]);
    const text = (msg.blocks[0] as { text: { text: string } }).text.text;
    expect(text.split(/[\n\r\u2028\u2029]/).filter(line => line.startsWith('To:'))).toHaveLength(1);
    expect(text.split('\n').filter(line => line.startsWith('取引先:'))).toHaveLength(1);
    expect(header).toMatch(/A社 {1,2}To: ok@example\.com/);
    expect(header).not.toContain('\\t');
  });

  it.each([
    ['PUBLIC', '2026-11-30', '共有状態: PUBLIC / 期限: 2026-11-30'],
    ['PRIVATE', null, '共有状態: PRIVATE']
  ] as const)(
    'R1-10: SEND_UNKNOWN also shows the share status (%s) and expiry like SENT',
    (shareStatus, expires, shown) => {
      const msg = buildPreviewMessage({
        ...basePreviewInput,
        files: [
          {
            fileId: 'f1',
            fileName: 'VS26-0731-01_CLS.pdf',
            lastSentAtJst: null,
            lastSendStatus: 'SEND_UNKNOWN',
            shareStatus,
            shareExpiresAt: expires
          }
        ]
      });

      const serialized = JSON.stringify(msg.blocks);
      expect(serialized).toContain('送信結果不明（送信済みの可能性があります');
      expect(serialized).toContain(shown);
      if (expires === null) expect(serialized).not.toContain('期限:');
    }
  );

  it('escapes mrkdwn in customer fields, signature, and keeps blocks <= 50 and section text <= 3000', () => {
    const manyFiles = Array.from({ length: 80 }, (_, idx) => ({
      fileId: `f-${idx}`,
      fileName: `VS26-0731-${String(idx + 1).padStart(2, '0')}_CLS.pdf`,
      webViewLink: `https://drive.google.com/file/d/f-${idx}/view`,
      lastSentAtJst: null,
      lastSendStatus: null,
      shareStatus: null,
      shareExpiresAt: null
    }));
    const msg = buildPreviewMessage({
      ...basePreviewInput,
      customer: {
        ...basePreviewInput.customer,
        companyName: 'A&B <Corp>',
        contactName: '田中 <太郎>'
      },
      mailSignature: '署名 <sig@example.com>',
      files: manyFiles
    });
    expect(msg.blocks.length).toBeLessThanOrEqual(50);
    for (const block of msg.blocks) {
      if (block.type === 'section') {
        expect(block.text.text.length).toBeLessThanOrEqual(3000);
      }
    }
    const serialized = JSON.stringify(msg.blocks);
    expect(serialized).toContain('A&amp;B &lt;Corp&gt;');
    expect(serialized).toContain('署名 &lt;sig@example.com&gt;');
  });

  it('sanitizes code block breakout, inline code breakout, requestedBy, dates, and trims contactName', () => {
    const msg = buildPreviewMessage({
      ...basePreviewInput,
      requestedBy: 'invalid|user<@U999>',
      customer: {
        ...basePreviewInput.customer,
        customerId: 'CLS`bad\nline',
        contactName: '   '
      },
      previewEstimatedExpiresAt: '2026-11-14\u202E<bad>',
      files: [
        {
          fileId: 'file-1',
          fileName: 'VS26-0731-01_CLS.pdf',
          webViewLink: 'https://drive.google.com/file/d/file-1/view',
          lastSentAtJst: '2026-10-01\u0000<bad>',
          lastSendStatus: 'SENT',
          shareStatus: 'PRIVATE',
          shareExpiresAt: '2026-10-31&<exp>'
        }
      ],
      mailSignature: '```\n*injected*\n```'
    });
    const serialized = JSON.stringify(msg.blocks);
    expect(serialized).not.toContain('<@invalid');
    expect(serialized).toContain('申請者: invalid|user&lt;@U999&gt;');
    expect(serialized).not.toContain('（ 様）');
    expect(serialized).not.toContain('```\\n*injected*');
    expect(serialized).not.toContain('`CLS`bad');
    expect(serialized).toContain('2026-11-14&lt;bad&gt;');
    expect(serialized).toContain('2026-10-01&lt;bad&gt;');
    expect(serialized).toContain('2026-10-31&amp;&lt;exp&gt;');
  });

  it('wraps long To/CC email lists by element without slicing and fails closed when content exceeds Slack limits', () => {
    const manyEmails = Array.from({ length: 120 }, (_, i) => `billing-${String(i).padStart(3, '0')}@example.com`);
    const wrapped = buildPreviewMessage({
      ...basePreviewInput,
      customer: {
        ...basePreviewInput.customer,
        toEmails: manyEmails,
        ccEmails: manyEmails.slice(0, 60)
      }
    });
    const wrappedText = JSON.stringify(wrapped.blocks);
    expect(wrappedText).toContain('approve_invoice');
    expect(wrappedText).toContain('billing-119@example.com');

    const tooManyFiles = Array.from({ length: 2000 }, (_, idx) => ({
      fileId: `f-${idx}`,
      fileName: `VS26-0731-${String(idx + 1).padStart(4, '0')}_LONG_CUSTOMER_NAME_CODE.pdf`,
      webViewLink: `https://drive.google.com/file/d/f-${idx}/view`,
      lastSentAtJst: '2026-10-01 12:00 JST',
      lastSendStatus: 'SENT' as const,
      shareStatus: 'REVOKE_FAILED' as const,
      shareExpiresAt: '2026-10-31'
    }));
    const overflowByBlocks = buildPreviewMessage({
      ...basePreviewInput,
      files: tooManyFiles
    });
    const overflowBlocksJson = JSON.stringify(overflowByBlocks.blocks);
    expect(overflowBlocksJson).not.toContain('approve_invoice');
    expect(overflowBlocksJson).not.toContain('reject_invoice');
    expect(overflowBlocksJson).toContain('分割');

    const overflowByLine = buildPreviewMessage({
      ...basePreviewInput,
      mailSignature: 'x'.repeat(3005)
    });
    const overflowLineJson = JSON.stringify(overflowByLine.blocks);
    expect(overflowLineJson).not.toContain('approve_invoice');
    expect(overflowLineJson).toContain('分割');
  });
});

describe('buildClarificationMessage & buildSystemErrorMessage', () => {
  it('caps and escapes reflected invalid tokens with remaining count and never puts PII in fallback text', () => {
    const tokens = Array.from({ length: 15 }, (_, i) => `<bad-${i}-${'x'.repeat(100)}\`line\n>`);
    const msg = buildClarificationMessage({
      kind: 'invalid_filename',
      invalidTokens: tokens,
      expectedFormat: '{VS|VG}{YY}-{MMDD}-{採番}_{請求先コード}.pdf'
    });
    expect(msg.text).toBe('請求書送信依頼の確認事項があります');
    const serialized = JSON.stringify(msg.blocks);
    expect(serialized).toContain('&lt;bad-0-');
    expect(serialized).not.toContain('bad-10-');
    expect(serialized).not.toContain('x'.repeat(90));
    expect(serialized).toContain('…他 5 件');
  });

  it('supports prev_month_available, prev_month_unknown_only, missing_month, and system error', () => {
    const prev = buildClarificationMessage({
      kind: 'prev_month_available',
      prevTargetMonth: '2026-09',
      companyName: '株式会社CLS'
    });
    expect(JSON.stringify(prev.blocks)).toContain('2026年9月');

    const unknownOnly = buildClarificationMessage({
      kind: 'prev_month_unknown_only',
      prevTargetMonth: '2026-09',
      companyName: '株式会社CLS'
    });
    expect(JSON.stringify(unknownOnly.blocks)).toContain('送信済み');

    const sysErr = buildSystemErrorMessage();
    expect(sysErr.text).toBe('請求書送信の処理中にエラーが発生しました');

    const cases = [
      { kind: 'usage_guidance' },
      { kind: 'request_too_long', maxLength: 1000 },
      { kind: 'missing_customer' },
      { kind: 'missing_month', targetYear: 2026 },
      { kind: 'relative_year_unresolved' },
      { kind: 'relative_month_unresolved' },
      { kind: 'inconsistent_filenames' },
      { kind: 'conflict_with_filename', conflictReason: 'customer' },
      { kind: 'conflict_with_filename', conflictReason: 'year_or_month' },
      { kind: 'customer_not_found' },
      { kind: 'customer_ambiguous' },
      { kind: 'customer_duplicate_id', customerId: 'CLS' },
      { kind: 'customer_inactive', companyName: '株式会社CLS' },
      { kind: 'customer_invalid_emails', companyName: '株式会社CLS' },
      { kind: 'files_not_found', targetMonth: '2026-10' },
      { kind: 'missing_files', missingFilenames: ['VS26-0731-01_CLS.pdf'] },
      { kind: 'duplicate_conflict', conflictingFilenames: ['VS26-0731-01_CLS.pdf', 'VG26-0731-01_CLS.pdf'] }
    ] as const;
    for (const c of cases) {
      const msg = buildClarificationMessage(c);
      expect(msg.text).toBe('請求書送信依頼の確認事項があります');
      expect(msg.blocks.length).toBeGreaterThan(0);
    }
  });

  it('asks for an explicit year and month with an example, for relative year/month words', () => {
    for (const kind of ['relative_year_unresolved', 'relative_month_unresolved'] as const) {
      const text = JSON.stringify(buildClarificationMessage({ kind }).blocks);
      expect(text).toContain('2026年10月');
      expect(text).toContain('例');
    }
  });
});

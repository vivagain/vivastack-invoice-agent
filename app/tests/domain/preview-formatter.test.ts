/**
 * @module tests/domain/preview-formatter
 * メールプレビュー文面・Slack Block Kit 生成・送信警告併記・サニタイズ・案内文ビルダーをテストする。
 */
import { describe, expect, it } from 'vitest';
import {
  buildApprovedMessage,
  buildClarificationMessage,
  buildEmailPreview,
  buildFailedMessage,
  buildPreviewMessage,
  buildRejectedMessage,
  buildSendUnknownMessage,
  buildSentMessage,
  buildSystemErrorMessage,
  buildThreadNotice,
  escapeMrkdwn,
  type FilePreviewState,
  type PreviewMessageInput,
  sanitizeDriveUrl
} from '../../src/domain/preview-formatter.ts';

/** 未送信の 1 ファイル。`patch` で、最後の送信・共有の状態を上書きする。 */
const fileOf = (patch: Partial<FilePreviewState> = {}): FilePreviewState => ({
  fileId: 'file-1',
  fileName: 'VS26-0731-01_CLS.pdf',
  sendHistory: 'unsent',
  lastSentAtJst: null,
  lastSendStatus: null,
  lastFileId: null,
  lastShareStatus: null,
  lastShareExpiresAt: null,
  shareStatus: null,
  shareExpiresAt: null,
  otherRevokeFailed: false,
  ...patch
});

const APPROVE_CODE = 'A'.repeat(43);
const REJECT_CODE = 'R'.repeat(43);

const basePreviewInput: PreviewMessageInput = {
  requestId: 'Ev123',
  approveCode: APPROVE_CODE,
  rejectCode: REJECT_CODE,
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
  files: [fileOf({ webViewLink: 'https://drive.google.com/file/d/file-1/view' })],
  previewEstimatedExpiresAt: '2026-11-14',
  shareTtlDays: 30,
  mailSignature: '株式会社VivaStack\n担当: 経理'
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
  it('formats dev subject prefix, empty contact fallback, URL placeholder, and the configured signature', () => {
    const email = buildEmailPreview(basePreviewInput);
    expect(email.subject).toBe('[DEV] 請求書送付・VivaStack（202607）');
    expect(email.body).toContain('株式会社CLS\nご担当者様');
    expect(email.body).toContain('2026年7月分の請求書をご案内いたします。');
    expect(email.body).toContain('・VS26-0731-01_CLS.pdf\n  （承認・公開後に発行）');
    expect(email.body).toContain('※有効期限：2026年11月14日まで（期限を過ぎた場合は再送をご依頼ください）');
    expect(email.body.endsWith('株式会社VivaStack\n担当: 経理')).toBe(true);
    expect(email.body).not.toContain('環境設定から挿入');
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

  it('puts a separate code in the value of each button, as {requestId}.{code} (Q1 plan A)', () => {
    const msg = buildPreviewMessage(basePreviewInput);

    const actions = msg.blocks.find(block => block.type === 'actions');
    const buttons = actions?.type === 'actions' ? actions.elements : [];
    expect(buttons.map(b => [b.action_id, b.value])).toEqual([
      ['approve_invoice', `Ev123.${APPROVE_CODE}`],
      ['reject_invoice', `Ev123.${REJECT_CODE}`]
    ]);
  });

  it('TC-FR-06-02 & TC-FR-06-03: renders SENT, SEND_UNKNOWN, and REVOKE_FAILED warnings per file without mutual exclusion', () => {
    const msg = buildPreviewMessage({
      ...basePreviewInput,
      files: [
        fileOf({
          fileId: 'f1',
          webViewLink: 'https://evil.example.com/bad',
          sendHistory: 'content_changed',
          lastSentAtJst: '2026-10-01 12:00 JST',
          lastSendStatus: 'SENT',
          lastFileId: 'f1',
          lastShareStatus: 'REVOKE_FAILED',
          lastShareExpiresAt: '2026-10-31',
          shareStatus: 'REVOKE_FAILED',
          shareExpiresAt: '2026-10-31'
        }),
        fileOf({
          fileId: 'f2',
          fileName: 'VS26-0731-02_CLS.pdf',
          webViewLink: 'https://drive.google.com/file/d/f2/view',
          sendHistory: 'unknown_result',
          lastSendStatus: 'SEND_UNKNOWN',
          lastFileId: 'f2',
          lastShareStatus: 'REVOKE_FAILED',
          shareStatus: 'REVOKE_FAILED'
        })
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
          fileOf({
            fileId: 'f1',
            sendHistory: 'unknown_result',
            lastSendStatus: 'SEND_UNKNOWN',
            lastFileId: 'f1',
            lastShareStatus: shareStatus,
            lastShareExpiresAt: expires,
            shareStatus,
            shareExpiresAt: expires
          })
        ]
      });

      const serialized = JSON.stringify(msg.blocks);
      expect(serialized).toContain('送信結果不明（送信済みの可能性があります');
      expect(serialized).toContain(shown);
      if (expires === null) expect(serialized).not.toContain('期限:');
    }
  );

  it('escapes mrkdwn in customer fields, signature, and keeps blocks <= 50 and section text <= 3000', () => {
    const manyFiles = Array.from({ length: 80 }, (_, idx) =>
      fileOf({
        fileId: `f-${idx}`,
        fileName: `VS26-0731-${String(idx + 1).padStart(2, '0')}_CLS.pdf`,
        webViewLink: `https://drive.google.com/file/d/f-${idx}/view`
      })
    );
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
        fileOf({
          webViewLink: 'https://drive.google.com/file/d/file-1/view',
          sendHistory: 'content_changed',
          lastSentAtJst: '2026-10-01\u0000<bad>',
          lastSendStatus: 'SENT',
          lastFileId: 'file-1',
          lastShareStatus: 'PRIVATE',
          lastShareExpiresAt: '2026-10-31&<exp>',
          shareStatus: 'PRIVATE'
        })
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

    const tooManyFiles = Array.from({ length: 2000 }, (_, idx) =>
      fileOf({
        fileId: `f-${idx}`,
        fileName: `VS26-0731-${String(idx + 1).padStart(4, '0')}_LONG_CUSTOMER_NAME_CODE.pdf`,
        webViewLink: `https://drive.google.com/file/d/f-${idx}/view`,
        sendHistory: 'content_changed',
        lastSentAtJst: '2026-10-01 12:00 JST',
        lastSendStatus: 'SENT',
        lastFileId: `f-${idx}`,
        lastShareStatus: 'REVOKE_FAILED',
        lastShareExpiresAt: '2026-10-31',
        shareStatus: 'REVOKE_FAILED',
        shareExpiresAt: '2026-10-31'
      })
    );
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

describe('send history display (FR-06・FR-15)', () => {
  const sent = {
    lastSentAtJst: '2026-10-01 12:00 JST',
    lastSendStatus: 'SENT',
    lastFileId: 'old',
    lastShareStatus: 'PUBLIC',
    lastShareExpiresAt: '2026-10-31'
  } as const;
  const preview = (...files: FilePreviewState[]) => buildPreviewMessage({ ...basePreviewInput, files });
  const text = (msg: ReturnType<typeof buildPreviewMessage>): string => JSON.stringify(msg.blocks);
  /** 見出し・ファイル・メールのブロックを、行ごとの文字列にする。 */
  const lines = (msg: ReturnType<typeof buildPreviewMessage>): string[] =>
    msg.blocks.flatMap(block => (block.type === 'section' ? block.text.text.split('\n') : []));

  it('TC-FR-06-05: same_content says "同じ内容を送信済み" with the last send time and share state, keeps the buttons and the regular email', () => {
    const msg = preview(fileOf({ sendHistory: 'same_content', ...sent }));

    expect(lines(msg)).toContain(
      '  ⚠️ 同じ内容を送信済み（前回送信: 2026-10-01 12:00 JST / 共有状態: PUBLIC / 期限: 2026-10-31）'
    );
    expect(text(msg)).toContain('approve_invoice');
    expect(text(msg)).not.toContain('訂正版');
    expect(text(msg)).toContain('請求書送付・VivaStack（202607）');
  });

  it('TC-FR-15-01: a correction says "訂正版として送ります" without a warning mark, shows the previous file share state, and switches the email and the header', () => {
    const msg = preview(fileOf({ sendHistory: 'correction', ...sent }));

    const line = lines(msg).find(l => l.includes('訂正版として送ります'));
    expect(line).toBe(
      '  📝 訂正版として送ります（前回送信: 2026-10-01 12:00 JST / 前回のファイルの共有状態: PUBLIC / 期限: 2026-10-31）'
    );
    expect(line).not.toContain('⚠️');
    expect(lines(msg)).toContain('種別: 訂正版');
    expect(text(msg)).toContain('[DEV] 【訂正版】請求書送付・VivaStack（202607）');
    expect(text(msg)).toContain('・VS26-0731-01_CLS.pdf（訂正版）');
    expect(text(msg)).toContain('訂正版をお送りいたします');
    expect(text(msg)).toContain('approve_invoice');
  });

  it('TC-FR-15-02: with one correction and one unsent file, the email is the correction wording and （訂正版） is on one file only', () => {
    const msg = preview(
      fileOf({ sendHistory: 'correction', ...sent }),
      fileOf({ fileId: 'file-2', fileName: 'VS26-0731-02_CLS.pdf' })
    );

    const mail = text(msg);
    expect(mail).toContain('【訂正版】請求書送付');
    expect(mail.match(/・VS26-0731-0\d_CLS\.pdf（訂正版）/g)).toHaveLength(1);
    expect(mail).toContain('・VS26-0731-02_CLS.pdf\\n');
  });

  it('has no 種別 line and no correction wording when no file is a correction', () => {
    const msg = preview(
      fileOf({ sendHistory: 'same_content', ...sent }),
      fileOf({ fileId: 'f2', sendHistory: 'content_changed', ...sent })
    );

    expect(lines(msg)).not.toContain('種別: 訂正版');
    expect(text(msg)).not.toContain('【訂正版】');
  });

  it("content_changed keeps today's 送信済み wording", () => {
    const msg = preview(fileOf({ fileId: 'same-id', sendHistory: 'content_changed', ...sent, lastFileId: 'same-id' }));

    expect(lines(msg)).toContain(
      '  ⚠️ 送信済み（前回送信: 2026-10-01 12:00 JST / 共有状態: PUBLIC / 期限: 2026-10-31）'
    );
  });

  it('TC-FR-15-07: unknown_result warns about a possibly sent invoice and uses the regular wording', () => {
    const msg = preview(fileOf({ sendHistory: 'unknown_result', ...sent, lastSendStatus: 'SEND_UNKNOWN' }));

    expect(text(msg)).toContain('送信結果不明（送信済みの可能性があります');
    expect(text(msg)).not.toContain('訂正版');
  });

  it('A-12: shows both the own REVOKE_FAILED and the last-send file state when the last send was another file', () => {
    const msg = preview(fileOf({ sendHistory: 'correction', ...sent, shareStatus: 'REVOKE_FAILED' }));

    expect(lines(msg)).toContain('  🚨 前回の共有解除に失敗しています（REVOKE_FAILED）');
    expect(text(msg)).toContain('前回のファイルの共有状態: PUBLIC');
  });

  it.each([
    ['an unsent file', { sendHistory: 'unsent' }, true],
    ['a file whose last send was another file', { sendHistory: 'correction', ...sent }, true],
    [
      'a file that is itself the last send (the send line already shows it)',
      { sendHistory: 'same_content', ...sent, lastFileId: 'file-1' },
      false
    ]
  ] as const)('warns 共有状態: PUBLIC for the own PUBLIC state of %s: %s', (_name, patch, expected) => {
    const msg = preview(fileOf({ ...patch, shareStatus: 'PUBLIC' }));

    expect(lines(msg).includes('  ⚠️ 共有状態: PUBLIC')).toBe(expected);
  });

  it.each(['unsent', 'same_content', 'correction', 'content_changed', 'unknown_result'] as const)(
    'R1-1・R1-2: warns about a failed revoke of an earlier file of the invoice for a %s file',
    sendHistory => {
      const msg = preview(fileOf({ sendHistory, ...(sendHistory === 'unsent' ? {} : sent), otherRevokeFailed: true }));

      expect(lines(msg)).toContain('  🚨 この請求書の以前のファイルの共有解除に失敗しています（REVOKE_FAILED）');
    }
  );

  it('R1-1: says the earlier file apart from the own REVOKE_FAILED line, and does not warn without the flag', () => {
    const both = preview(
      fileOf({ sendHistory: 'correction', ...sent, shareStatus: 'REVOKE_FAILED', otherRevokeFailed: true })
    );
    expect(lines(both)).toContain('  🚨 前回の共有解除に失敗しています（REVOKE_FAILED）');
    expect(lines(both)).toContain('  🚨 この請求書の以前のファイルの共有解除に失敗しています（REVOKE_FAILED）');
    expect(lines(preview(fileOf())).some(l => l.includes('以前のファイル'))).toBe(false);
  });

  describe('R1-3: overwriting a sent PDF (the last send is the target itself and the hash differs)', () => {
    const overwritten = (patch: Partial<FilePreviewState> = {}) =>
      fileOf({ sendHistory: 'correction', ...sent, lastFileId: 'file-1', ...patch });

    it('warns that the sent file was overwritten and that the customer can see the new content while shared', () => {
      const msg = preview(overwritten());

      expect(lines(msg)).toContain(
        '  ⚠️ 送信済みのファイルに上書きされています（共有中のため、取引先の手元のリンクで、承認の前に訂正後の内容が見えます）'
      );
      expect(lines(msg).some(l => l.includes('訂正版として送ります'))).toBe(true);
      expect(text(msg)).toContain('approve_invoice');
    });

    it('says the link may still work when the revoke failed', () => {
      const msg = preview(overwritten({ lastShareStatus: 'REVOKE_FAILED', shareStatus: 'REVOKE_FAILED' }));

      expect(lines(msg)).toContain(
        '  ⚠️ 送信済みのファイルに上書きされています（共有の解除に失敗しているため、取引先の手元のリンクで、承認の前に訂正後の内容が見えます）'
      );
    });

    it.each(['PRIVATE', 'REVOKED', null] as const)(
      'does not say the content is visible when the share status is %s',
      lastShareStatus => {
        const warning = lines(preview(overwritten({ lastShareStatus }))).find(l => l.includes('上書きされています'));

        expect(warning).toBe('  ⚠️ 送信済みのファイルに上書きされています');
      }
    );

    it('does not warn for a normal correction (the last send was another file) or for same_content', () => {
      expect(lines(preview(fileOf({ sendHistory: 'correction', ...sent }))).some(l => l.includes('上書き'))).toBe(
        false
      );
      expect(
        lines(preview(fileOf({ sendHistory: 'same_content', ...sent, lastFileId: 'file-1' }))).some(l =>
          l.includes('上書き')
        )
      ).toBe(false);
    });
  });

  it('F10: new values pass through toSingleLine and escapeMrkdwn, so <!channel> and a newline cannot forge a line or mention', () => {
    const hostile = '2026-10-01\n<!channel>';
    const msg = preview(
      fileOf({
        fileName: 'VS26-0731-01_CLS.pdf\n<!here>',
        sendHistory: 'correction',
        ...sent,
        lastSentAtJst: hostile,
        lastShareExpiresAt: hostile,
        shareStatus: 'PUBLIC'
      }),
      fileOf({
        fileId: 'f2',
        sendHistory: 'same_content',
        ...sent,
        lastSentAtJst: hostile,
        lastShareExpiresAt: hostile
      })
    );

    const all = text(msg);
    expect(all).not.toContain('<!channel>');
    expect(all).not.toContain('<!here>');
    expect(all).toContain('前回送信: 2026-10-01 &lt;!channel&gt;');
    expect(all).toContain('期限: 2026-10-01 &lt;!channel&gt;');
    expect(lines(msg).filter(l => l.startsWith('<'))).toEqual([]);
    expect(lines(msg).filter(l => l.includes('訂正版として送ります'))).toHaveLength(1);
    expect(lines(msg).filter(l => l.includes('同じ内容を送信済み'))).toHaveLength(1);
  });

  it('shows the correction wording in buildEmailPreview too', () => {
    const email = buildEmailPreview({ ...basePreviewInput, files: [fileOf({ sendHistory: 'correction', ...sent })] });

    expect(email.subject).toBe('[DEV] 【訂正版】請求書送付・VivaStack（202607）');
    expect(email.body).toContain('・VS26-0731-01_CLS.pdf（訂正版）\n  （承認・公開後に発行）');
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
      { kind: 'duplicate_conflict', conflictingFilenames: ['VS26-0731-01_CLS.pdf', 'VG26-0731-01_CLS.pdf'] },
      { kind: 'checksum_unavailable', fileNames: ['VS26-0731-01_CLS.pdf'] }
    ] as const;
    for (const c of cases) {
      const msg = buildClarificationMessage(c);
      expect(msg.text).toBe('請求書送信依頼の確認事項があります');
      expect(msg.blocks.length).toBeGreaterThan(0);
    }
  });

  it('TC-FR-06-06: checksum_unavailable names the files, says they cannot be sent, escapes the names and has no buttons', () => {
    const msg = buildClarificationMessage({
      kind: 'checksum_unavailable',
      fileNames: ['VS26-0731-01_CLS.pdf', 'VS26-0731-02_<!channel>.pdf']
    });

    const serialized = JSON.stringify(msg.blocks);
    expect(serialized).toContain('VS26-0731-01_CLS.pdf');
    expect(serialized).toContain('&lt;!channel&gt;');
    expect(serialized).not.toContain('<!channel>');
    expect(serialized).toContain('送信できません');
    expect(serialized).not.toContain('approve_invoice');
  });

  it('asks for an explicit year and month with an example, for relative year/month words', () => {
    for (const kind of ['relative_year_unresolved', 'relative_month_unresolved'] as const) {
      const text = JSON.stringify(buildClarificationMessage({ kind }).blocks);
      expect(text).toContain('2026年10月');
      expect(text).toContain('例');
    }
  });
});

describe('buildRejectedMessage (the preview after a rejection)', () => {
  const input = {
    decidedBy: 'U0000001',
    companyName: 'Example CLS Co',
    targetMonth: '2026-10',
    fileNames: ['VS26-1031-01_CLS.pdf', 'VS26-1031-02_CLS.pdf']
  };
  const textOf = (message: ReturnType<typeof buildRejectedMessage>): string =>
    message.blocks.map(block => (block.type === 'section' ? block.text.text : '')).join('\n');

  it('says it was rejected, by whom, for which company, month and files, with no buttons', () => {
    const message = buildRejectedMessage(input);

    expect(message.text).toBe('請求書送信は拒否されました');
    expect(message.blocks.every(block => block.type === 'section')).toBe(true);
    const text = textOf(message);
    expect(text).toContain('拒否しました');
    expect(text).toContain('拒否した人: <@U0000001>');
    expect(text).toContain('取引先: Example CLS Co');
    expect(text).toContain('対象月: 2026年10月');
    expect(text).toContain('• VS26-1031-01_CLS.pdf');
    expect(text).toContain('• VS26-1031-02_CLS.pdf');
  });

  it('does not show the mail, the addresses or the codes', () => {
    const text = textOf(buildRejectedMessage(input));

    expect(text).not.toContain('件名');
    expect(text).not.toContain('@example.com');
    expect(JSON.stringify(buildRejectedMessage(input).blocks)).not.toContain('"actions"');
  });

  it('escapes the company name and the file names, and keeps each on one line', () => {
    const message = buildRejectedMessage({
      ...input,
      companyName: 'A <!channel> & B\nrejected-by: <@U9999999>',
      fileNames: ['x <!here>\n• forged.pdf']
    });

    const text = textOf(message);
    expect(text).not.toContain('<!channel>');
    expect(text).not.toContain('<!here>');
    expect(text).toContain('取引先: A &lt;!channel&gt; &amp; B rejected-by: &lt;@U9999999&gt;');
    expect(text).toContain('• x &lt;!here&gt; • forged.pdf');
    expect(text.split('\n').filter(line => line.startsWith('• '))).toHaveLength(1);
  });

  it('falls back to escaped text when the person is not a Slack user id', () => {
    expect(textOf(buildRejectedMessage({ ...input, decidedBy: '<!channel>' }))).toContain(
      '拒否した人: &lt;!channel&gt;'
    );
  });

  it('keeps within the 50 blocks and 3,000 characters of one block, and says how many files are left out', () => {
    const fileNames = Array.from(
      { length: 200 },
      (_, i) => `VS26-1031-${String(i).padStart(3, '0')}_${'C'.repeat(200)}.pdf`
    );

    const message = buildRejectedMessage({ ...input, fileNames });

    expect(message.blocks.length).toBeLessThanOrEqual(50);
    for (const block of message.blocks) {
      expect(block.type === 'section' && block.text.text.length <= 3000).toBe(true);
    }
    expect(textOf(message)).toContain('…他 170 件');
  });
});

describe('buildApprovedMessage (the preview after an approval)', () => {
  const input = {
    decidedBy: 'U0000001',
    companyName: 'Example CLS Co',
    targetMonth: '2026-10',
    fileNames: ['VS26-1031-01_CLS.pdf']
  };
  const textOf = (message: ReturnType<typeof buildApprovedMessage>): string =>
    message.blocks.map(block => (block.type === 'section' ? block.text.text : '')).join('\n');

  it('says it was approved and is being sent, by whom, with the company, month and files and no buttons', () => {
    const message = buildApprovedMessage(input);

    expect(message.text).toBe('請求書の送信を始めました');
    expect(JSON.stringify(message.blocks)).not.toContain('"actions"');
    const text = textOf(message);
    expect(text).toContain('承認されました。送信中です');
    expect(text).toContain('承認した人: <@U0000001>');
    expect(text).toContain('取引先: Example CLS Co');
    expect(text).toContain('対象月: 2026年10月');
    expect(text).toContain('• VS26-1031-01_CLS.pdf');
    expect(text).not.toContain('拒否');
  });

  it('escapes the company name and the person like the rejection does', () => {
    const text = textOf(buildApprovedMessage({ ...input, decidedBy: '<!channel>', companyName: 'A <!here>' }));

    expect(text).toContain('承認した人: &lt;!channel&gt;');
    expect(text).toContain('取引先: A &lt;!here&gt;');
  });
});

describe('buildSentMessage / buildFailedMessage / buildSendUnknownMessage', () => {
  const input = {
    decidedBy: 'U0000001',
    companyName: 'Example CLS Co',
    targetMonth: '2026-10',
    fileNames: ['VS26-1031-01_CLS.pdf']
  };
  const textOf = (message: ReturnType<typeof buildSentMessage>): string =>
    message.blocks.map(block => (block.type === 'section' ? block.text.text : '')).join('\n');

  it.each([
    ['sent', buildSentMessage, '送信完了', '承認した人: <@U0000001>'],
    ['failed', buildFailedMessage, '中止', '承認した人: <@U0000001>'],
    ['send_unknown', buildSendUnknownMessage, '送信結果不明', '承認した人: <@U0000001>']
  ] as const)('%s summary shows %s with company, month, files and no buttons', (_name, builder, heading, byLine) => {
    const message = builder(input);

    expect(JSON.stringify(message.blocks)).not.toContain('"actions"');
    const text = textOf(message);
    expect(text).toContain(heading);
    expect(text).toContain(byLine);
    expect(text).toContain('取引先: Example CLS Co');
    expect(text).toContain('対象月: 2026年10月');
    expect(text).toContain('• VS26-1031-01_CLS.pdf');
    expect(text).not.toContain('@example.com');
  });
});

describe('buildThreadNotice', () => {
  const textOf = (message: ReturnType<typeof buildThreadNotice>): string =>
    message.blocks.map(block => (block.type === 'section' ? block.text.text : '')).join('\n');

  it('puts the mentions first, once for each person, and uses the same text as the notification', () => {
    const message = buildThreadNotice(['U0000001', 'U0000002', 'U0000001'], 'の承認で送信を始めます');

    expect(textOf(message)).toBe('<@U0000001> <@U0000002> の承認で送信を始めます');
    expect(message.text).toBe('<@U0000001> <@U0000002> の承認で送信を始めます');
  });

  it('shows the text alone when nobody is mentioned, and never lets a value become a broadcast', () => {
    expect(textOf(buildThreadNotice([], '送信は中止されました'))).toBe('送信は中止されました');
    expect(textOf(buildThreadNotice(['<!channel>'], '知らせ'))).toBe('&lt;!channel&gt; 知らせ');
  });
});

import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import { hashApprovalCode } from '../../src/domain/approval-code.ts';
import type { RawCustomerRow } from '../../src/domain/customer-matcher.ts';
import type { DrivePdfFile } from '../../src/domain/drive-matcher.ts';
import type { ExtractedRequest } from '../../src/domain/invoice-request.ts';
import {
  ApprovalRequestSchema,
  type ApprovalStore,
  createApprovalStore,
  type FileState,
  LeaseLostError,
  type PrepareStore
} from '../../src/services/firestore.ts';
import { createPrepareService } from '../../src/services/prepare-service.ts';
import { SlackPostRejectedError } from '../../src/services/slack-poster.ts';
import { createFakeFirestore } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';

const NOW = new Date('2026-10-15T01:00:00.000Z');
const TASK = {
  eventId: 'EvPrev001',
  channelId: 'C0000001',
  threadTs: '1700000000.000100',
  messageTs: '1700000000.000200',
  requestedBy: 'U0000001',
  text: '10月の請求書をCLSに送ってください'
};
const ROWS: RawCustomerRow[] = [
  {
    customerId: 'CLS',
    companyName: 'Example CLS Co',
    aliases: '',
    contactName: 'Taro',
    toEmailsRaw: 'cls@example.com',
    ccEmailsRaw: '',
    isActive: 'TRUE'
  }
];
const SHA_F1 = '1'.repeat(64);
const SHA_F2 = '2'.repeat(64);
const SHA_OTHER = 'e'.repeat(64);
const F1: DrivePdfFile = {
  id: 'f1',
  name: 'VS26-1031-01_CLS.pdf',
  webViewLink: 'https://drive.google.com/file/d/f1/view',
  sha256: SHA_F1
};
const F2: DrivePdfFile = { id: 'f2', name: 'VS26-1031-02_CLS.pdf', sha256: SHA_F2 };
const PREV: DrivePdfFile = { id: 'p1', name: 'VS26-0930-01_CLS.pdf' };
const BY_MONTH: ExtractedRequest = {
  intent: 'send_invoice',
  customerQuery: 'CLS',
  targetYear: null,
  targetMonth: 10,
  reason: 'secret-reason'
};
const INFERRED_MONTH: ExtractedRequest = { ...BY_MONTH, targetMonth: null };

const STATE_KEYS: Record<string, string> = {
  f1: '26-1031-1_cls',
  f2: '26-1031-2_cls',
  p1: '26-0930-1_cls',
  p2: '26-0930-2_cls'
};
const SENT_AT = Timestamp.fromDate(new Date('2026-10-01T03:00:00.000Z'));

/**
 * `file_states` の文書。送信を試みた文書（`lastSendStatus` が `null` でない）には、契約どおり
 * `lastSentAt`・`lastSentSha256`・`lastRequestId` を補う。
 */
const fileState = (fileId: string, patch: Partial<FileState> = {}): FileState => {
  const attempted = (patch.lastSendStatus ?? null) !== null;
  return {
    fileId,
    fileName: 'x.pdf',
    invoiceKey: STATE_KEYS[fileId] ?? '26-0101-9_x',
    lastSentAt: attempted ? SENT_AT : null,
    lastSendStatus: null,
    lastSentSha256: attempted ? SHA_F1 : null,
    shareStatus: 'PRIVATE',
    shareExpiresAt: null,
    revokedAt: null,
    lastRequestId: attempted ? 'PrevReq1' : null,
    ...patch
  };
};

type Setup = {
  files?: DrivePdfFile[];
  /** PDF の中身から計算できたハッシュ値（ファイル ID → SHA-256）。既定は、どれも計算できない。 */
  contentHashes?: Record<string, string>;
  states?: FileState[];
  extracted?: ExtractedRequest;
  text?: string;
  mailSignature?: string;
  /** 実物の承認ストアに差し替える（既定はモック）。 */
  approvalStoreOverride?: ApprovalStore;
};

function setup(options: Setup = {}) {
  const calls: string[] = [];
  const { logger, lines } = createCapturingLogger();
  const record = (name: string) =>
    vi.fn(async () => {
      calls.push(name);
    });
  const prepareStore: PrepareStore = {
    claimPrepare: vi.fn(async () => ({ claimed: true as const, leaseToken: 'lease-1' })),
    markPostAttempted: record('markPostAttempted'),
    clearPostAttempted: record('clearPostAttempted'),
    releasePrepareForRetry: record('releasePrepareForRetry'),
    markPrepareDone: record('markPrepareDone'),
    markPostUnknown: record('markPostUnknown')
  };
  const approvalStore = {
    getFileStates: vi.fn(async (ids: readonly string[]) => {
      calls.push('getFileStates');
      return new Map((options.states ?? []).filter(s => ids.includes(s.fileId)).map(s => [s.fileId, s]));
    }),
    findFileStatesByInvoiceKeys: vi.fn(async (keys: readonly string[]) => {
      calls.push('findFileStatesByInvoiceKeys');
      return (options.states ?? []).filter(s => keys.includes(s.invoiceKey));
    }),
    beginApprovalPosting: vi.fn(async (_params: Parameters<ApprovalStore['beginApprovalPosting']>[0]) => {
      calls.push('begin');
    }),
    saveApprovalPreview: vi.fn(async (_params: Parameters<ApprovalStore['saveApprovalPreview']>[0]) => {
      calls.push('save');
    })
  } satisfies ApprovalStore;
  const driveFolderReader = {
    listPdfFiles: vi.fn(async () => {
      calls.push('listPdfFiles');
      return options.files ?? [F1];
    })
  };
  const driveContentHasher = {
    hashPdfContents: vi.fn(async (ids: readonly string[], _eventId: string) => {
      calls.push('hashPdfContents');
      return new Map(Object.entries(options.contentHashes ?? {}).filter(([id]) => ids.includes(id)));
    })
  };
  const slackPoster = {
    postThreadMessage: vi.fn(async (_params: { text: string; blocks: readonly unknown[] }) => {
      calls.push('post');
      return { ok: true as const, ts: '1700000001.000100' as string | undefined };
    })
  };
  const service = createPrepareService({
    prepareStore,
    approvalStore: options.approvalStoreOverride ?? approvalStore,
    driveFolderReader,
    driveContentHasher,
    geminiExtractor: { extract: vi.fn(async () => options.extracted ?? BY_MONTH) },
    customerSheetReader: { fetchCustomers: vi.fn(async () => ROWS) },
    slackPoster,
    invoiceFilePrefixes: ['VS', 'VG'],
    appEnv: 'dev',
    shareTtlDays: 30,
    mailSignature: options.mailSignature ?? 'Test Org',
    logger,
    clock: () => NOW
  });
  const run = (retryCount = 0) => service.handlePrepareTask({ ...TASK, text: options.text ?? TASK.text }, retryCount);
  const postedText = (index = 0): string => JSON.stringify(slackPoster.postThreadMessage.mock.calls[index]?.[0]);
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return {
    run,
    calls,
    prepareStore,
    approvalStore,
    driveFolderReader,
    driveContentHasher,
    slackPoster,
    postedText,
    logged,
    lines
  };
}

describe('preview path (happy path)', () => {
  test('lists Drive once, records POSTING before posting, then saves PENDING without a second postAttempted write', async () => {
    const s = setup({ files: [F2, F1, PREV] });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_sent' });
    expect(s.calls).toEqual(['listPdfFiles', 'getFileStates', 'findFileStatesByInvoiceKeys', 'begin', 'post', 'save']);
    expect(s.prepareStore.markPostAttempted).not.toHaveBeenCalled();
    expect(s.prepareStore.markPrepareDone).not.toHaveBeenCalled();
    const begin = vi.mocked(s.approvalStore.beginApprovalPosting).mock.calls[0]?.[0];
    expect(begin).toMatchObject({ eventId: 'EvPrev001', leaseToken: 'lease-1' });
    expect(begin?.request).toMatchObject({
      requestId: 'EvPrev001',
      eventId: 'EvPrev001',
      channelId: 'C0000001',
      threadTs: '1700000000.000100',
      requestedBy: 'U0000001',
      targetMonth: '2026-10',
      previewEstimatedExpiresAt: '2026-11-14',
      customer: { customerId: 'CLS', toEmails: ['cls@example.com'], ccEmails: [] }
    });
    expect(begin?.request.files.map(f => f.fileName)).toEqual(['VS26-1031-01_CLS.pdf', 'VS26-1031-02_CLS.pdf']);
    expect(begin?.request.files[1]).toMatchObject({ webViewLink: null, alreadySent: false, shareStatus: 'PRIVATE' });
    expect(vi.mocked(s.approvalStore.saveApprovalPreview).mock.calls[0]?.[0]).toEqual({
      eventId: 'EvPrev001',
      leaseToken: 'lease-1',
      requestId: 'EvPrev001',
      previewMessageTs: '1700000001.000100'
    });
    expect(s.postedText()).toContain('approve_invoice');
    expect(s.postedText()).toMatch(/"value":"EvPrev001\.[A-Za-z0-9_-]{43}"/);
  });

  describe('approval codes (Q1 plan A)', () => {
    const buttonCodes = (text: string) => ({
      approve: /"action_id":"approve_invoice".*?"value":"EvPrev001\.([A-Za-z0-9_-]{43})"/.exec(text)?.[1],
      reject: /"action_id":"reject_invoice".*?"value":"EvPrev001\.([A-Za-z0-9_-]{43})"/.exec(text)?.[1]
    });

    test('saves only the hashes of two different codes, which are the ones in the buttons', async () => {
      const s = setup();

      await s.run();

      const request = vi.mocked(s.approvalStore.beginApprovalPosting).mock.calls[0]?.[0].request;
      const { approve, reject } = buttonCodes(s.postedText());
      expect(approve).toBeDefined();
      expect(reject).toBeDefined();
      expect(approve).not.toBe(reject);
      expect(request?.approveCodeHash).toBe(hashApprovalCode(approve ?? ''));
      expect(request?.rejectCodeHash).toBe(hashApprovalCode(reject ?? ''));
      expect(request?.approveCodeHash).not.toBe(request?.rejectCodeHash);
      const saved = JSON.stringify(vi.mocked(s.approvalStore.beginApprovalPosting).mock.calls);
      expect(saved).not.toContain(approve);
      expect(saved).not.toContain(reject);
    });

    test('makes new codes for each preview, and keeps the codes out of the logs', async () => {
      const first = setup();
      const second = setup();

      await first.run();
      await second.run();

      const [a, b] = [buttonCodes(first.postedText()), buttonCodes(second.postedText())];
      expect(a.approve).not.toBe(b.approve);
      const logs = [...first.lines, ...second.lines].join('\n');
      for (const code of [a.approve, a.reject, b.approve, b.reject]) expect(logs).not.toContain(code);
    });
  });

  test('supports an explicit file name request and keeps only the requested file', async () => {
    const s = setup({ files: [F1, F2], text: 'VS26-1031-02_CLS.pdf を送って' });

    const result = await s.run();

    expect(result.status).toBe('preview_sent');
    const files = vi.mocked(s.approvalStore.beginApprovalPosting).mock.calls[0]?.[0].request.files;
    expect(files?.map(f => f.fileId)).toEqual(['f2']);
  });

  test('shows SENT, SEND_UNKNOWN and REVOKE_FAILED warnings per file and records alreadySent', async () => {
    const sentAt = Timestamp.fromDate(new Date('2026-10-01T03:00:00.000Z'));
    const s = setup({
      files: [F1, F2],
      states: [
        fileState('f1', {
          lastSendStatus: 'SENT',
          lastSentAt: sentAt,
          shareStatus: 'REVOKE_FAILED',
          shareExpiresAt: '2026-10-31'
        }),
        fileState('f2', { lastSendStatus: 'SEND_UNKNOWN' })
      ]
    });

    await s.run();

    const text = s.postedText();
    expect(text).toContain('同じ内容を送信済み（前回送信: 2026-10-01 12:00 JST');
    expect(text).toContain('REVOKE_FAILED');
    expect(text).toContain('送信結果不明');
    const files = vi.mocked(s.approvalStore.beginApprovalPosting).mock.calls[0]?.[0].request.files;
    expect(files?.map(f => [f.alreadySent, f.lastSendStatus])).toEqual([
      [true, 'SENT'],
      [true, 'SEND_UNKNOWN']
    ]);
    expect(files?.[0]?.lastSentAt).toBe(sentAt);
  });

  test('does not log customer data, file names, addresses or the model reason', async () => {
    const s = setup();

    await s.run();

    const blob = s.lines.join('');
    for (const secret of [
      'cls@example.com',
      'VS26-1031',
      'Example CLS',
      'secret-reason',
      'drive.google.com',
      SHA_F1,
      '26-1031-1_cls'
    ]) {
      expect(blob).not.toContain(secret);
    }
    expect(s.logged().find(l => l.message === 'prepare.preview_posted')).toMatchObject({
      outcome: 'preview_sent',
      file_count: 1,
      target_month: '2026-10'
    });
  });

  test('posts the "split your request" notice as a clarification, without creating an approval request, when the preview overflows', async () => {
    const s = setup({ mailSignature: 'x'.repeat(3100) });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(s.calls).toEqual([
      'listPdfFiles',
      'getFileStates',
      'findFileStatesByInvoiceKeys',
      'markPostAttempted',
      'post',
      'markPrepareDone'
    ]);
    expect(s.postedText()).not.toContain('approve_invoice');
  });
});

describe('send history on the preview path (FR-06・FR-15)', () => {
  const REPLACED: DrivePdfFile = { id: 'f1new', name: 'VS26-1031-01_CLS.pdf', sha256: SHA_F1 };
  const OLD_SENT = (patch: Partial<FileState> = {}) =>
    fileState('f1old', {
      invoiceKey: '26-1031-1_cls',
      lastSendStatus: 'SENT',
      lastSentSha256: SHA_F1,
      lastRequestId: 'PrevReq1',
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-10-31',
      ...patch
    });
  const draftFiles = (s: ReturnType<typeof setup>) =>
    vi.mocked(s.approvalStore.beginApprovalPosting).mock.calls[0]?.[0].request.files;

  test('reads file_states by id and by invoice key together, each once', async () => {
    const s = setup({ files: [F1, F2] });

    await s.run();

    expect(s.approvalStore.getFileStates).toHaveBeenCalledTimes(1);
    expect(s.approvalStore.getFileStates).toHaveBeenCalledWith(['f1', 'f2']);
    expect(s.approvalStore.findFileStatesByInvoiceKeys).toHaveBeenCalledTimes(1);
    expect(s.approvalStore.findFileStatesByInvoiceKeys).toHaveBeenCalledWith(['26-1031-1_cls', '26-1031-2_cls']);
    expect(draftFiles(s)?.map(f => [f.invoiceKey, f.sha256])).toEqual([
      ['26-1031-1_cls', SHA_F1],
      ['26-1031-2_cls', SHA_F2]
    ]);
  });

  test('TC-FR-06-05: a re-placed file (new id, same key, same hash) is "同じ内容を送信済み", approvable, with the regular email', async () => {
    const s = setup({ files: [REPLACED], states: [OLD_SENT()] });

    const result = await s.run();

    expect(result.status).toBe('preview_sent');
    expect(s.postedText()).toContain(
      '同じ内容を送信済み（前回送信: 2026-10-01 12:00 JST / 共有状態: PUBLIC / 期限: 2026-10-31）'
    );
    expect(s.postedText()).toContain('approve_invoice');
    expect(s.postedText()).not.toContain('訂正版');
    expect(draftFiles(s)?.[0]).toMatchObject({
      fileId: 'f1new',
      sendHistory: 'same_content',
      alreadySent: true,
      lastSendStatus: 'SENT',
      lastSentAt: SENT_AT,
      lastFileId: 'f1old',
      lastRequestId: 'PrevReq1',
      lastShareStatus: 'PUBLIC',
      lastShareExpiresAt: '2026-10-31',
      shareStatus: 'PRIVATE',
      shareExpiresAt: null
    });
  });

  test('TC-FR-15-01: the same key with a different hash is sent as a correction, with the correction email', async () => {
    const s = setup({ files: [{ ...REPLACED, sha256: SHA_OTHER }], states: [OLD_SENT()] });

    const result = await s.run();

    expect(result.status).toBe('preview_sent');
    expect(s.postedText()).toContain(
      '訂正版として送ります（前回送信: 2026-10-01 12:00 JST / 前回のファイルの共有状態: PUBLIC'
    );
    expect(s.postedText()).toContain('種別: 訂正版');
    expect(s.postedText()).toContain('【訂正版】請求書送付・VivaStack（202610）');
    expect(draftFiles(s)?.[0]).toMatchObject({ sendHistory: 'correction', lastFileId: 'f1old', sha256: SHA_OTHER });
  });

  test('TC-FR-15-02: one correction and one unsent file give the correction email with （訂正版） on one file', async () => {
    const s = setup({ files: [{ ...REPLACED, sha256: SHA_OTHER }, F2], states: [OLD_SENT()] });

    await s.run();

    expect(s.postedText()).toContain('【訂正版】');
    expect(s.postedText().match(/VS26-1031-0\d_CLS\.pdf（訂正版）/g)).toHaveLength(1);
    expect(draftFiles(s)?.map(f => f.sendHistory)).toEqual(['correction', 'unsent']);
  });

  test('TC-FR-15-06: after a correction was sent, the same corrected PDF is compared with the newest send', async () => {
    const older = OLD_SENT();
    const newer = fileState('f1v2', {
      invoiceKey: '26-1031-1_cls',
      lastSendStatus: 'SENT',
      lastSentAt: Timestamp.fromDate(new Date('2026-10-05T03:00:00.000Z')),
      lastSentSha256: SHA_OTHER,
      lastRequestId: 'PrevReq2',
      shareStatus: 'PUBLIC'
    });
    const s = setup({ files: [{ ...REPLACED, id: 'f1v3', sha256: SHA_OTHER }], states: [older, newer] });

    await s.run();

    expect(s.postedText()).toContain('同じ内容を送信済み（前回送信: 2026-10-05 12:00 JST');
    expect(s.postedText()).not.toContain('【訂正版】');
    expect(draftFiles(s)?.[0]).toMatchObject({
      sendHistory: 'same_content',
      lastFileId: 'f1v2',
      lastRequestId: 'PrevReq2'
    });
  });

  test('TC-FR-15-07: a last SEND_UNKNOWN is not a correction even when the hash differs', async () => {
    const s = setup({
      files: [{ ...REPLACED, sha256: SHA_OTHER }],
      states: [OLD_SENT({ lastSendStatus: 'SEND_UNKNOWN' })]
    });

    await s.run();

    expect(s.postedText()).toContain('送信結果不明');
    expect(s.postedText()).not.toContain('訂正版');
    expect(draftFiles(s)?.[0]).toMatchObject({
      sendHistory: 'unknown_result',
      alreadySent: true,
      lastSendStatus: 'SEND_UNKNOWN'
    });
  });

  test('A-12: the own REVOKE_FAILED state of the file is kept apart from the last-send file state, and both are shown', async () => {
    const s = setup({
      files: [{ ...F1, sha256: SHA_OTHER }],
      states: [fileState('f1', { shareStatus: 'REVOKE_FAILED', shareExpiresAt: '2026-09-30' }), OLD_SENT()]
    });

    await s.run();

    expect(s.postedText()).toContain('前回のファイルの共有状態: PUBLIC');
    expect(s.postedText()).toContain('前回の共有解除に失敗しています（REVOKE_FAILED）');
    expect(draftFiles(s)?.[0]).toMatchObject({
      sendHistory: 'correction',
      shareStatus: 'REVOKE_FAILED',
      shareExpiresAt: '2026-09-30',
      lastShareStatus: 'PUBLIC',
      lastShareExpiresAt: '2026-10-31'
    });
  });

  test('FR-08: hashes only the files that Drive has no hash for, and saves both kinds in the approval request', async () => {
    const noHash: DrivePdfFile = { id: 'f2', name: 'VS26-1031-02_CLS.pdf' };
    const s = setup({ files: [F1, noHash, PREV], contentHashes: { f2: SHA_F2 } });

    const result = await s.run();

    expect(result.status).toBe('preview_sent');
    expect(s.driveContentHasher.hashPdfContents.mock.calls).toEqual([[['f2'], TASK.eventId]]);
    expect(draftFiles(s)?.map(f => [f.fileId, f.sha256])).toEqual([
      ['f1', SHA_F1],
      ['f2', SHA_F2]
    ]);
    expect(s.postedText()).toContain('approve_invoice');
  });

  test('FR-15: a hash made from the content decides between the same content and a correction', async () => {
    const replaced: DrivePdfFile = { id: 'f1new', name: 'VS26-1031-01_CLS.pdf' };
    const sent = [fileState('f1', { lastSendStatus: 'SENT', lastSentSha256: SHA_F1, shareStatus: 'PUBLIC' })];
    const same = setup({ files: [replaced], states: sent, contentHashes: { f1new: SHA_F1 } });
    const other = setup({ files: [replaced], states: sent, contentHashes: { f1new: SHA_OTHER } });

    await same.run();
    await other.run();

    expect(draftFiles(same)?.[0]?.sendHistory).toBe('same_content');
    expect(draftFiles(other)?.[0]?.sendHistory).toBe('correction');
  });

  test('tries the task again without posting when reading a PDF fails for a moment', async () => {
    const s = setup({ files: [{ id: 'f2', name: 'VS26-1031-02_CLS.pdf' }] });
    s.driveContentHasher.hashPdfContents.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }));

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 503, status: 'retryable_error' });
    expect(s.slackPoster.postThreadMessage).not.toHaveBeenCalled();
  });

  test('TC-FR-06-06: a file whose hash can be had neither from Drive nor from its content stops the preview with a notice, with no buttons and no approval request', async () => {
    const noHash: DrivePdfFile = { id: 'f2', name: 'VS26-1031-02_CLS.pdf' };
    const s = setup({ files: [F1, noHash] });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(s.calls).toEqual(['listPdfFiles', 'hashPdfContents', 'markPostAttempted', 'post', 'markPrepareDone']);
    expect(s.postedText()).toContain('VS26-1031-02_CLS.pdf');
    expect(s.postedText()).toContain('送信できません');
    expect(s.postedText()).not.toContain('VS26-1031-01_CLS.pdf');
    expect(s.postedText()).not.toContain('approve_invoice');
    expect(s.approvalStore.beginApprovalPosting).not.toHaveBeenCalled();
  });

  test('D14: a previous-month file whose invoice key was already sent (another file id, different content) is not called unsent', async () => {
    const s = setup({
      files: [PREV],
      states: [
        fileState('p0', {
          invoiceKey: '26-0930-1_cls',
          lastSendStatus: 'SENT',
          lastSentSha256: SHA_OTHER,
          shareStatus: 'PUBLIC'
        })
      ],
      extracted: INFERRED_MONTH,
      text: '請求書をCLSに送ってください'
    });

    await s.run();

    expect(s.postedText()).toContain('見つかりませんでした');
    expect(s.postedText()).not.toContain('前月');
  });

  test('D14: a previous-month file whose invoice key has a SEND_UNKNOWN record gets the unknown guidance', async () => {
    const s = setup({
      files: [PREV],
      states: [fileState('p0', { invoiceKey: '26-0930-1_cls', lastSendStatus: 'SEND_UNKNOWN' })],
      extracted: INFERRED_MONTH,
      text: '請求書をCLSに送ってください'
    });

    await s.run();

    expect(s.postedText()).toContain('SEND_UNKNOWN');
    expect(s.postedText()).not.toContain('未送信の請求書があります');
  });

  test('a hostile stored share expiry cannot mention a channel or forge a line, and a stored file name is never shown', async () => {
    const s = setup({
      files: [REPLACED],
      states: [OLD_SENT({ fileName: 'evil<!channel>.pdf', shareExpiresAt: '2026-10-31\n<!channel>' })]
    });

    await s.run();

    expect(s.postedText()).not.toContain('<!channel>');
    expect(s.postedText()).not.toContain('evil');
    expect(s.postedText()).toContain('期限: 2026-10-31 &lt;!channel&gt;');
  });

  test('R1-1: a REVOKE_FAILED of an earlier file is shown even when it is not the last send, and recorded in the request', async () => {
    const sentAt = (iso: string) => Timestamp.fromDate(new Date(iso));
    const version = (id: string, iso: string, patch: Partial<FileState> = {}) =>
      OLD_SENT({ fileId: id, lastSentAt: sentAt(iso), shareStatus: 'REVOKED', ...patch });
    const s = setup({
      files: [{ ...REPLACED, sha256: SHA_OTHER }],
      states: [
        version('f1v1', '2026-10-01T03:00:00.000Z', { shareStatus: 'REVOKE_FAILED' }),
        version('f1v2', '2026-10-05T03:00:00.000Z'),
        version('f1v3', '2026-10-09T03:00:00.000Z')
      ]
    });

    await s.run();

    expect(s.postedText()).toContain('この請求書の以前のファイルの共有解除に失敗しています（REVOKE_FAILED）');
    expect(draftFiles(s)?.[0]).toMatchObject({
      sendHistory: 'correction',
      lastFileId: 'f1v3',
      otherRevokeFailed: true
    });
  });

  test('R1-1: otherRevokeFailed is false when no other file failed to revoke, and the own failure is not counted', async () => {
    const s = setup({
      files: [F1, F2],
      states: [fileState('f1', { shareStatus: 'REVOKE_FAILED', shareExpiresAt: '2026-09-30' }), OLD_SENT()]
    });

    await s.run();

    expect(draftFiles(s)?.map(f => f.otherRevokeFailed)).toEqual([false, false]);
    expect(s.postedText()).not.toContain('以前のファイル');
  });

  test('R1-3: overwriting a sent PDF (same id, different hash) warns that the customer can see the new content', async () => {
    const s = setup({
      files: [{ ...F1, sha256: SHA_OTHER }],
      states: [fileState('f1', { lastSendStatus: 'SENT', lastSentSha256: SHA_F1, shareStatus: 'PUBLIC' })]
    });

    await s.run();

    expect(s.postedText()).toContain('送信済みのファイルに上書きされています（共有中のため');
    expect(s.postedText()).toContain('approve_invoice');
    expect(draftFiles(s)?.[0]).toMatchObject({ sendHistory: 'correction', lastFileId: 'f1' });
  });
});

describe('file lookup clarifications', () => {
  test('answers files_not_found when the explicitly requested month has no PDF (no previous-month lookup)', async () => {
    const s = setup({ files: [PREV] });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(s.calls).toEqual(['listPdfFiles', 'markPostAttempted', 'post', 'markPrepareDone']);
    expect(s.postedText()).toContain('見つかりませんでした');
  });

  test('lists missing explicit file names and does not proceed', async () => {
    const s = setup({ files: [F1], text: 'VS26-1031-01_CLS.pdf と VS26-1031-02_CLS.pdf を送って' });

    const result = await s.run();

    expect(result.status).toBe('clarification_sent');
    expect(s.postedText()).toContain('VS26-1031-02_CLS.pdf');
    expect(s.approvalStore.beginApprovalPosting).not.toHaveBeenCalled();
  });

  test('TC-FR-05-11: asks the user to move superseded files when duplicate invoices collide', async () => {
    const s = setup({ files: [F1, { id: 'f9', name: 'VG26-1031-01_CLS.pdf' }] });

    const result = await s.run();

    expect(result.status).toBe('clarification_sent');
    expect(s.postedText()).toContain('複数見つかりました');
    expect(s.postedText()).toContain('「旧版」フォルダへ移して');
    // ファイル名を指定しても重複のままなので、指定を求めない
    expect(s.postedText()).not.toContain('直接指定');
    expect(s.approvalStore.beginApprovalPosting).not.toHaveBeenCalled();
  });

  test('TC-FR-05-11: asks to keep one file per invoice when several invoices are duplicated', async () => {
    const files = ['VS26-1031-01_CLS.pdf', 'VS26-1031-1_CLS.pdf', 'VS26-1031-02_CLS.pdf', 'VS26-1031-2_CLS.pdf'];
    const s = setup({ files: files.map((name, i) => ({ id: `dup${i}`, name })) });

    const result = await s.run();

    expect(result.status).toBe('clarification_sent');
    // 「1 件だけ残す」とだけ伝えると、別の請求書まで移してしまう
    expect(s.postedText()).toContain('同じ請求書ごとに 1 件だけを残し');
    for (const name of files) expect(s.postedText()).toContain(name);
  });
});

describe('previous-month guidance (month omitted, current month empty)', () => {
  const run = (states: FileState[], files = [PREV]) => {
    const s = setup({ files, states, extracted: INFERRED_MONTH, text: '請求書をCLSに送ってください' });
    return { s, result: s.run() };
  };

  test('guides to the previous month when an unsent file exists, reusing the single Drive listing', async () => {
    const { s, result } = run([]);

    expect(await result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(s.driveFolderReader.listPdfFiles).toHaveBeenCalledTimes(1);
    expect(s.postedText()).toContain('2026年9月');
    expect(s.postedText()).toContain('未送信');
    expect(s.approvalStore.beginApprovalPosting).not.toHaveBeenCalled();
  });

  test('treats a file_states document with a null lastSendStatus as unsent', async () => {
    const { s, result } = run([fileState('p1')]);
    await result;
    expect(s.postedText()).toContain('未送信の請求書があります');
  });

  test('uses the SEND_UNKNOWN guidance and never calls it unsent when only unknown files exist', async () => {
    const { s, result } = run([fileState('p1', { lastSendStatus: 'SEND_UNKNOWN' })]);

    await result;

    expect(s.postedText()).toContain('SEND_UNKNOWN');
    expect(s.postedText()).not.toContain('未送信の請求書があります');
  });

  test('prefers the unsent guidance when both unsent and SEND_UNKNOWN files exist', async () => {
    const second: DrivePdfFile = { id: 'p2', name: 'VS26-0930-02_CLS.pdf' };
    const { s, result } = run([fileState('p2', { lastSendStatus: 'SEND_UNKNOWN' })], [PREV, second]);

    await result;

    expect(s.postedText()).toContain('未送信の請求書があります');
  });

  test('answers files_not_found when every previous-month file was already sent', async () => {
    const { s, result } = run([fileState('p1', { lastSendStatus: 'SENT' })]);

    await result;

    expect(s.postedText()).toContain('見つかりませんでした');
    expect(s.postedText()).not.toContain('前月');
  });

  test('answers files_not_found when the previous month has no file either', async () => {
    const { s, result } = run([], []);

    expect(await result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(s.approvalStore.getFileStates).not.toHaveBeenCalled();
    expect(s.postedText()).toContain('見つかりませんでした');
  });
});

describe('double-post invariants on the preview path', () => {
  test('definite Slack rejection after begin: clears postAttempted, sends one error notice, never saves PENDING', async () => {
    const s = setup();
    s.slackPoster.postThreadMessage.mockRejectedValueOnce(new SlackPostRejectedError());

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(s.calls).toEqual([
      'listPdfFiles',
      'getFileStates',
      'findFileStatesByInvoiceKeys',
      'begin',
      'clearPostAttempted',
      'markPostAttempted',
      'post',
      'markPrepareDone'
    ]);
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(2);
    expect(s.postedText(1)).not.toContain('approve_invoice');
    expect(s.approvalStore.saveApprovalPreview).not.toHaveBeenCalled();
    expect(vi.mocked(s.prepareStore.markPrepareDone).mock.calls[0]?.[2]).toMatchObject({ state: 'TERMINAL_FAILED' });
  });

  test('rate-limited rejection after begin releases the lease for a retry (503) without saving', async () => {
    const s = setup();
    s.slackPoster.postThreadMessage.mockRejectedValueOnce(Object.assign(new Error('rl'), { status: 429 }));

    const result = await s.run(1);

    expect(result).toEqual({ httpStatus: 503, status: 'retryable_error' });
    expect(s.calls.slice(-3)).toEqual(['begin', 'clearPostAttempted', 'releasePrepareForRetry']);
    expect(s.approvalStore.saveApprovalPreview).not.toHaveBeenCalled();
  });

  test('ambiguous post result: keeps postAttempted, marks POST_UNKNOWN, posts nothing else and logs ERROR', async () => {
    const s = setup();
    s.slackPoster.postThreadMessage.mockRejectedValueOnce(new Error('socket hang up'));

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'post_unknown' });
    expect(s.calls.slice(3)).toEqual(['begin', 'markPostUnknown']);
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(s.prepareStore.clearPostAttempted).not.toHaveBeenCalled();
    expect(s.approvalStore.saveApprovalPreview).not.toHaveBeenCalled();
    expect(s.logged().some(l => l.message === 'prepare.post_unknown' && l.severity === 'ERROR')).toBe(true);
  });

  test('save failing once is retried in-process and the preview is reported as sent', async () => {
    const s = setup();
    s.approvalStore.saveApprovalPreview.mockRejectedValueOnce(new Error('firestore unavailable'));

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_sent' });
    expect(s.approvalStore.saveApprovalPreview).toHaveBeenCalledTimes(2);
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
  });

  test('save failing twice stops without an error notice: TERMINAL_FAILED with the preview ts, ERROR preview_unsaved', async () => {
    const s = setup();
    s.approvalStore.saveApprovalPreview.mockRejectedValue(new Error('firestore unavailable'));

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_unsaved' });
    expect(s.approvalStore.saveApprovalPreview).toHaveBeenCalledTimes(2);
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(s.prepareStore.releasePrepareForRetry).not.toHaveBeenCalled();
    expect(vi.mocked(s.prepareStore.markPrepareDone).mock.calls[0]).toEqual([
      'EvPrev001',
      'lease-1',
      { state: 'TERMINAL_FAILED', replyMessageTs: '1700000001.000100' }
    ]);
    const entry = s.logged().find(l => l.message === 'prepare.preview_unsaved');
    expect(entry).toMatchObject({ severity: 'ERROR', event_id: 'EvPrev001', request_id: 'EvPrev001' });
  });

  test('losing the lease while saving does not retry, notify or overwrite anything', async () => {
    const s = setup();
    s.approvalStore.saveApprovalPreview.mockRejectedValue(new LeaseLostError());
    vi.mocked(s.prepareStore.markPrepareDone).mockRejectedValueOnce(new LeaseLostError());

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_unsaved' });
    expect(s.approvalStore.saveApprovalPreview).toHaveBeenCalledTimes(1);
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(s.logged().some(l => l.message === 'prepare.lease_lost')).toBe(true);
  });

  test('a posted message without a ts cannot be saved: stops as preview_unsaved without retrying', async () => {
    const s = setup();
    s.slackPoster.postThreadMessage.mockResolvedValueOnce({ ok: true, ts: undefined });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_unsaved' });
    expect(s.approvalStore.saveApprovalPreview).not.toHaveBeenCalled();
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(s.prepareStore.markPrepareDone).mock.calls[0]?.[2]).toEqual({ state: 'TERMINAL_FAILED' });
    const entry = s.logged().find(l => l.message === 'prepare.preview_unsaved');
    expect(entry).toMatchObject({ severity: 'ERROR', problems: ['missing_message_ts'] });
    expect(entry).not.toHaveProperty('error');
  });

  test('a failed save is logged as preview_unsaved without the missing-ts marker', async () => {
    const s = setup();
    s.approvalStore.saveApprovalPreview.mockRejectedValue(new Error('firestore unavailable'));

    await s.run();

    const entry = s.logged().find(l => l.message === 'prepare.preview_unsaved');
    expect(entry).toHaveProperty('error');
    expect(entry).not.toHaveProperty('problems');
  });

  test('losing the lease at beginApprovalPosting posts nothing', async () => {
    const s = setup();
    s.approvalStore.beginApprovalPosting.mockRejectedValueOnce(new LeaseLostError());

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(s.slackPoster.postThreadMessage).not.toHaveBeenCalled();
  });

  test('a transient failure at beginApprovalPosting releases the lease for a retry without posting', async () => {
    const s = setup();
    s.approvalStore.beginApprovalPosting.mockRejectedValueOnce(new Error('Firestore operation timeout'));

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 503, status: 'retryable_error' });
    expect(s.slackPoster.postThreadMessage).not.toHaveBeenCalled();
    expect(s.prepareStore.releasePrepareForRetry).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['Drive page limit', () => Object.assign(new Error('x'), { name: 'DriveLimitError' })],
    ['Drive entry schema', () => Object.assign(new Error('x'), { name: 'DriveSchemaError' })],
    ['file_states schema', () => Object.assign(new Error('x'), { name: 'FileStateSchemaError' })]
  ])('%s failure is terminal: one error notice, no approval request', async (_name, makeError) => {
    const s = setup();
    s.driveFolderReader.listPdfFiles.mockRejectedValueOnce(makeError());
    s.approvalStore.getFileStates.mockRejectedValueOnce(makeError());

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(s.approvalStore.beginApprovalPosting).not.toHaveBeenCalled();
    expect(s.postedText()).not.toContain('approve_invoice');
  });

  test('a Drive 503 before posting is retryable (503 for Cloud Tasks) without posting', async () => {
    const s = setup();
    s.driveFolderReader.listPdfFiles.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 503 }));

    const result = await s.run(0);

    expect(result).toEqual({ httpStatus: 503, status: 'retryable_error' });
    expect(s.slackPoster.postThreadMessage).not.toHaveBeenCalled();
  });
});

describe('preview path with the real approval store (fake Firestore)', () => {
  const EVENT_ID = TASK.eventId;
  const runningEvent = {
    eventId: EVENT_ID,
    prepareState: 'RUNNING',
    prepareLeaseToken: 'lease-1',
    prepareLeaseUntil: Timestamp.fromDate(new Date('2026-10-15T01:04:00.000Z')),
    postAttempted: false
  };
  const withFakeStore = (wrap?: (store: ApprovalStore) => ApprovalStore) => {
    const fake = createFakeFirestore({ [`slack_events/${EVENT_ID}`]: runningEvent });
    const real = createApprovalStore(fake.db, () => NOW);
    return { fake, store: wrap ? wrap(real) : real };
  };

  test('R1-12: the draft built by the preview path is stored as a PENDING request that satisfies ApprovalRequestSchema', async () => {
    const { fake, store } = withFakeStore();
    const s = setup({ approvalStoreOverride: store });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_sent' });
    const stored = fake.docs.get(`approval_requests/${EVENT_ID}`);
    expect(ApprovalRequestSchema.safeParse(stored).success).toBe(true);
    expect(stored).toMatchObject({
      status: 'PENDING',
      previewMessageTs: '1700000001.000100',
      targetMonth: '2026-10',
      customer: { customerId: 'CLS' }
    });
    expect(fake.docs.get(`slack_events/${EVENT_ID}`)).toMatchObject({
      prepareState: 'DONE',
      postAttempted: true,
      replyMessageTs: '1700000001.000100'
    });
  });

  test('FR-06・FR-15: a re-placed file finds the old send through the real invoiceKey query and is stored as same_content', async () => {
    const fake = createFakeFirestore({
      [`slack_events/${EVENT_ID}`]: runningEvent,
      'file_states/f1old': {
        fileId: 'f1old',
        fileName: 'VS26-1031-01_CLS.pdf',
        invoiceKey: '26-1031-1_cls',
        lastSentAt: SENT_AT,
        lastSendStatus: 'SENT',
        lastSentSha256: SHA_F1,
        shareStatus: 'PUBLIC',
        shareExpiresAt: '2026-10-31',
        revokedAt: null,
        lastRequestId: 'PrevReq1'
      }
    });
    const s = setup({
      files: [{ id: 'f1new', name: 'VS26-1031-01_CLS.pdf', sha256: SHA_F1 }],
      approvalStoreOverride: createApprovalStore(fake.db, () => NOW)
    });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_sent' });
    expect(fake.queryCalls).toEqual([
      { collection: 'file_states', field: 'invoiceKey', op: 'in', values: ['26-1031-1_cls'] }
    ]);
    const stored = fake.docs.get(`approval_requests/${EVENT_ID}`);
    expect(ApprovalRequestSchema.safeParse(stored).success).toBe(true);
    expect(stored).toMatchObject({
      status: 'PENDING',
      files: [
        {
          fileId: 'f1new',
          sendHistory: 'same_content',
          lastFileId: 'f1old',
          shareStatus: 'PRIVATE',
          lastShareStatus: 'PUBLIC'
        }
      ]
    });
    expect(s.postedText()).toContain('同じ内容を送信済み');
  });

  test('R1-2: a first save that times out after committing is recognised on the retry and reported as preview_sent', async () => {
    let attempts = 0;
    const { fake, store } = withFakeStore(real => ({
      ...real,
      saveApprovalPreview: async params => {
        attempts += 1;
        await real.saveApprovalPreview(params);
        if (attempts === 1) throw new Error('Firestore operation timeout');
      }
    }));
    const s = setup({ approvalStoreOverride: store });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_sent' });
    expect(attempts).toBe(2);
    expect(s.slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(s.prepareStore.markPrepareDone).not.toHaveBeenCalled();
    expect(s.logged().some(l => l.message === 'prepare.preview_unsaved')).toBe(false);
    expect(fake.docs.get(`approval_requests/${EVENT_ID}`)).toMatchObject({ status: 'PENDING' });
  });
});

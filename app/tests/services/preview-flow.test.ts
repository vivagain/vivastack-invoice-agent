import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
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
const F1: DrivePdfFile = {
  id: 'f1',
  name: 'VS26-1031-01_CLS.pdf',
  webViewLink: 'https://drive.google.com/file/d/f1/view'
};
const F2: DrivePdfFile = { id: 'f2', name: 'VS26-1031-02_CLS.pdf' };
const PREV: DrivePdfFile = { id: 'p1', name: 'VS26-0930-01_CLS.pdf' };
const BY_MONTH: ExtractedRequest = {
  intent: 'send_invoice',
  customerQuery: 'CLS',
  targetYear: null,
  targetMonth: 10,
  reason: 'secret-reason'
};
const INFERRED_MONTH: ExtractedRequest = { ...BY_MONTH, targetMonth: null };

const fileState = (fileId: string, patch: Partial<FileState> = {}): FileState => ({
  fileId,
  fileName: 'x.pdf',
  lastSentAt: null,
  lastSendStatus: null,
  shareStatus: 'PRIVATE',
  shareExpiresAt: null,
  revokedAt: null,
  lastRequestId: null,
  ...patch
});

type Setup = {
  files?: DrivePdfFile[];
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
    geminiExtractor: { extract: vi.fn(async () => options.extracted ?? BY_MONTH) },
    customerSheetReader: { fetchCustomers: vi.fn(async () => ROWS) },
    slackPoster,
    invoiceFilePrefixes: ['VS', 'VG'],
    appEnv: 'dev',
    shareTtlDays: 30,
    mailSignature: options.mailSignature,
    logger,
    clock: () => NOW
  });
  const run = (retryCount = 0) => service.handlePrepareTask({ ...TASK, text: options.text ?? TASK.text }, retryCount);
  const postedText = (index = 0): string => JSON.stringify(slackPoster.postThreadMessage.mock.calls[index]?.[0]);
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return { run, calls, prepareStore, approvalStore, driveFolderReader, slackPoster, postedText, logged, lines };
}

describe('preview path (happy path)', () => {
  test('lists Drive once, records POSTING before posting, then saves PENDING without a second postAttempted write', async () => {
    const s = setup({ files: [F2, F1, PREV] });

    const result = await s.run();

    expect(result).toEqual({ httpStatus: 200, status: 'preview_sent' });
    expect(s.calls).toEqual(['listPdfFiles', 'getFileStates', 'begin', 'post', 'save']);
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
    expect(s.postedText()).toContain('"value":"EvPrev001"');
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
    expect(text).toContain('送信済み（前回送信: 2026-10-01');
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
    for (const secret of ['cls@example.com', 'VS26-1031', 'Example CLS', 'secret-reason', 'drive.google.com']) {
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
    expect(s.calls).toEqual(['listPdfFiles', 'getFileStates', 'markPostAttempted', 'post', 'markPrepareDone']);
    expect(s.postedText()).not.toContain('approve_invoice');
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
    expect(s.calls.slice(2)).toEqual(['begin', 'markPostUnknown']);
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

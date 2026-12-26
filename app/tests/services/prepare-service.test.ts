import {
  ErrorCode,
  WebAPIHTTPError,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebAPIRequestError
} from '@slack/web-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { RawCustomerRow } from '../../src/domain/customer-matcher.ts';
import type { ExtractedRequest } from '../../src/domain/invoice-request.ts';
import { LeaseLostError, type PrepareStore } from '../../src/services/firestore.ts';
import { GeminiOutputError } from '../../src/services/gemini.ts';
import { classifyPrepareError, createPrepareService } from '../../src/services/prepare-service.ts';
import { SheetsSchemaError } from '../../src/services/sheets.ts';
import { type SlackPoster, SlackPostRejectedError } from '../../src/services/slack-poster.ts';
import { createCapturingLogger } from '../helpers.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date('2026-10-15T01:00:00.000Z');

const BASE_TASK = {
  eventId: 'EvPrep001',
  channelId: 'C0000001',
  threadTs: '1700000000.000100',
  messageTs: '1700000000.000200',
  requestedBy: 'U0000001',
  text: '<@U9999> 10月の請求書をCLSに送ってください'
};

const ACTIVE_ROWS: RawCustomerRow[] = [
  {
    customerId: 'CLS',
    companyName: '株式会社CLS',
    aliases: 'シーエルエス',
    contactName: '山田 太郎',
    toEmailsRaw: 'cls@example.com',
    ccEmailsRaw: '',
    isActive: 'TRUE'
  },
  {
    customerId: 'ABC',
    companyName: 'ABC社',
    aliases: '',
    contactName: '佐藤',
    toEmailsRaw: 'abc@example.com',
    ccEmailsRaw: '',
    isActive: 'TRUE'
  }
];

function createDeps(overrides?: {
  claimPrepareResult?: Awaited<ReturnType<PrepareStore['claimPrepare']>>;
  extracted?: ExtractedRequest;
  customers?: RawCustomerRow[];
}) {
  const callOrder: string[] = [];
  const { logger, lines } = createCapturingLogger();

  const prepareStore: PrepareStore = {
    claimPrepare: vi.fn(async () => overrides?.claimPrepareResult ?? { claimed: true as const, leaseToken: 'lease-1' }),
    markPostAttempted: vi.fn(async () => {
      callOrder.push('markPostAttempted');
    }),
    clearPostAttempted: vi.fn(async () => {
      callOrder.push('clearPostAttempted');
    }),
    releasePrepareForRetry: vi.fn(async () => {
      callOrder.push('releasePrepareForRetry');
    }),
    markPrepareDone: vi.fn(async () => {
      callOrder.push('markPrepareDone');
    }),
    markPostUnknown: vi.fn(async () => {
      callOrder.push('markPostUnknown');
    })
  };

  const geminiExtractor = {
    extract: vi.fn(
      async (): Promise<ExtractedRequest> =>
        overrides?.extracted ?? {
          intent: 'send_invoice',
          customerQuery: 'CLS',
          targetYear: null,
          targetMonth: 10,
          reason: 'sensitive-reason-text'
        }
    )
  };

  const customerSheetReader = {
    fetchCustomers: vi.fn(async () => overrides?.customers ?? ACTIVE_ROWS)
  };

  const slackPoster: SlackPoster = {
    postThreadMessage: vi.fn(async () => {
      callOrder.push('postThreadMessage');
      return { ok: true as const, ts: '1700000001.000100' };
    })
  };

  const driveFolderReader = { listPdfFiles: vi.fn(async () => []) };
  const driveContentHasher = { hashPdfContents: vi.fn(async () => new Map<string, string>()) };
  const approvalStore = {
    getFileStates: vi.fn(async () => new Map()),
    findFileStatesByInvoiceKeys: vi.fn(async () => []),
    beginApprovalPosting: vi.fn(async () => {}),
    saveApprovalPreview: vi.fn(async () => {})
  };

  const service = createPrepareService({
    prepareStore,
    geminiExtractor,
    customerSheetReader,
    slackPoster,
    driveFolderReader,
    driveContentHasher,
    approvalStore,
    appEnv: 'dev',
    shareTtlDays: 30,
    mailSignature: 'Test Org',
    invoiceFilePrefixes: ['VS', 'VG'],
    logger,
    clock: () => NOW
  });

  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);

  return {
    service,
    prepareStore,
    geminiExtractor,
    customerSheetReader,
    slackPoster,
    driveFolderReader,
    approvalStore,
    callOrder,
    lines,
    logged
  };
}

describe('classifyPrepareError', () => {
  test('classifies terminal errors', () => {
    expect(classifyPrepareError(new SheetsSchemaError())).toEqual({ kind: 'terminal', component: 'sheets' });
    expect(classifyPrepareError(new GeminiOutputError())).toEqual({ kind: 'terminal', component: 'gemini' });
    expect(classifyPrepareError(new LeaseLostError())).toEqual({ kind: 'terminal', component: 'firestore' });
    expect(classifyPrepareError(Object.assign(new Error('limit'), { name: 'DriveLimitError' }))).toEqual({
      kind: 'terminal',
      component: 'drive'
    });
    expect(classifyPrepareError(Object.assign(new Error('bad'), { name: 'FileStateSchemaError' }))).toEqual({
      kind: 'terminal',
      component: 'firestore'
    });
    for (const status of [400, 401, 403, 404]) {
      expect(classifyPrepareError(Object.assign(new Error('http'), { status }))).toEqual({
        kind: 'terminal',
        component: 'prepare'
      });
      expect(classifyPrepareError(Object.assign(new Error('axios'), { response: { status } }))).toEqual({
        kind: 'terminal',
        component: 'prepare'
      });
    }
  });

  test('classifies definite_slack_reject errors during slack_post', () => {
    const platformErr = new WebAPIPlatformError({ ok: false, error: 'channel_not_found' });
    expect(classifyPrepareError(platformErr, { phase: 'slack_post' })).toEqual({
      kind: 'definite_slack_reject',
      retryable: false,
      component: 'slack'
    });

    expect(classifyPrepareError(new SlackPostRejectedError(), { phase: 'slack_post' })).toEqual({
      kind: 'definite_slack_reject',
      retryable: false,
      component: 'slack'
    });

    const rateErr = new WebAPIRateLimitedError(5);
    expect(classifyPrepareError(rateErr, { phase: 'slack_post' })).toEqual({
      kind: 'definite_slack_reject',
      retryable: true,
      component: 'slack'
    });

    const http403 = new WebAPIHTTPError(403, 'Forbidden', {});
    expect(classifyPrepareError(http403, { phase: 'slack_post' })).toEqual({
      kind: 'definite_slack_reject',
      retryable: false,
      component: 'slack'
    });

    const http429 = new WebAPIHTTPError(429, 'Too Many Requests', {});
    expect(classifyPrepareError(http429, { phase: 'slack_post' })).toEqual({
      kind: 'definite_slack_reject',
      retryable: true,
      component: 'slack'
    });
  });

  test('classifies ambiguous_post errors during slack_post', () => {
    const http503 = new WebAPIHTTPError(503, 'Service Unavailable', {});
    expect(classifyPrepareError(http503, { phase: 'slack_post' })).toEqual({
      kind: 'ambiguous_post',
      component: 'slack'
    });

    const reqErr = new WebAPIRequestError(new Error('ETIMEDOUT'));
    expect(reqErr.code).toBe(ErrorCode.RequestError);
    expect(classifyPrepareError(reqErr, { phase: 'slack_post' })).toEqual({
      kind: 'ambiguous_post',
      component: 'slack'
    });

    expect(classifyPrepareError(new Error('network timeout'), { phase: 'slack_post' })).toEqual({
      kind: 'ambiguous_post',
      component: 'slack'
    });
  });

  test('classifies retryable errors before post', () => {
    expect(classifyPrepareError(Object.assign(new Error('rate'), { status: 429 }))).toEqual({
      kind: 'retryable',
      component: 'prepare'
    });
    expect(classifyPrepareError(Object.assign(new Error('server'), { response: { status: 503 } }))).toEqual({
      kind: 'retryable',
      component: 'prepare'
    });
    expect(classifyPrepareError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).toEqual({
      kind: 'retryable',
      component: 'prepare'
    });
  });

  test('classifies HTTP 404 during slack_post as ambiguous_post while keeping 400/401/403 as definite_slack_reject', () => {
    expect(classifyPrepareError(new WebAPIHTTPError(404, 'Not Found', {}), { phase: 'slack_post' })).toEqual({
      kind: 'ambiguous_post',
      component: 'slack'
    });
    for (const status of [400, 401, 403]) {
      expect(classifyPrepareError(new WebAPIHTTPError(status, 'Rejected', {}), { phase: 'slack_post' })).toEqual({
        kind: 'definite_slack_reject',
        retryable: false,
        component: 'slack'
      });
    }
  });

  test('guards readHttpStatus against circular cause and deep cause chains (> MAX_CAUSE_DEPTH=3)', () => {
    const selfCircular: Record<string, unknown> = {};
    selfCircular.cause = selfCircular;
    expect(classifyPrepareError(selfCircular)).toEqual({ kind: 'retryable', component: 'prepare' });

    const cycleA: Record<string, unknown> = {};
    const cycleB: Record<string, unknown> = { cause: cycleA };
    cycleA.cause = cycleB;
    expect(classifyPrepareError(cycleA)).toEqual({ kind: 'retryable', component: 'prepare' });

    const depth3 = { cause: { cause: { cause: { status: 400 } } } };
    expect(classifyPrepareError(depth3)).toEqual({ kind: 'terminal', component: 'prepare' });

    const depth4 = { cause: { cause: { cause: { cause: { status: 400 } } } } };
    expect(classifyPrepareError(depth4)).toEqual({ kind: 'retryable', component: 'prepare' });
  });
});

describe('createPrepareService', () => {
  test('returns 200 without calling downstream services when already_handled', async () => {
    const { service, geminiExtractor, slackPoster, logged } = createDeps({
      claimPrepareResult: { claimed: false, reason: 'already_handled' }
    });

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'already_handled' });
    expect(geminiExtractor.extract).not.toHaveBeenCalled();
    expect(slackPoster.postThreadMessage).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'INFO',
        message: 'prepare.already_handled',
        event_id: BASE_TASK.eventId,
        outcome: 'already_handled'
      })
    ]);
  });

  test('logs ERROR and returns 200 when claimPrepare returns post_ambiguous', async () => {
    const { service, slackPoster, logged } = createDeps({
      claimPrepareResult: { claimed: false, reason: 'post_ambiguous' }
    });

    const result = await service.handlePrepareTask(BASE_TASK, 1);

    expect(result).toEqual({ httpStatus: 200, status: 'post_ambiguous' });
    expect(slackPoster.postThreadMessage).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'ERROR',
        message: 'prepare.post_ambiguous',
        event_id: BASE_TASK.eventId,
        outcome: 'post_ambiguous'
      })
    ]);
  });

  test('returns 503 when claimPrepare returns in_progress', async () => {
    const { service, slackPoster, logged } = createDeps({
      claimPrepareResult: { claimed: false, reason: 'in_progress' }
    });

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 503, status: 'in_progress' });
    expect(slackPoster.postThreadMessage).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'WARNING',
        message: 'prepare.in_progress',
        event_id: BASE_TASK.eventId,
        outcome: 'in_progress'
      })
    ]);
  });

  test('posts clarification immediately without calling Gemini when text exceeds 1000 chars', async () => {
    const { service, geminiExtractor, customerSheetReader, prepareStore, slackPoster, callOrder } = createDeps();

    const result = await service.handlePrepareTask({ ...BASE_TASK, text: 'あ'.repeat(1001) }, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(geminiExtractor.extract).not.toHaveBeenCalled();
    expect(customerSheetReader.fetchCustomers).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['markPostAttempted', 'postThreadMessage', 'markPrepareDone']);
    expect(slackPoster.postThreadMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: BASE_TASK.channelId,
        threadTs: BASE_TASK.threadTs
      })
    );
    expect(prepareStore.markPrepareDone).toHaveBeenCalledWith(BASE_TASK.eventId, 'lease-1', {
      state: 'DONE',
      replyMessageTs: '1700000001.000100'
    });
  });

  test('posts usage guidance without calling Sheets when intent is unknown', async () => {
    const { service, customerSheetReader, slackPoster, callOrder } = createDeps({
      extracted: { intent: 'unknown', customerQuery: null, targetYear: null, targetMonth: null, reason: 'question' }
    });

    const result = await service.handlePrepareTask({ ...BASE_TASK, text: '使い方を教えて' }, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'usage_guidance' });
    expect(customerSheetReader.fetchCustomers).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['markPostAttempted', 'postThreadMessage', 'markPrepareDone']);
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['去年の3月分の請求書をCLSに送って', 3],
    ['来月分の請求書をCLSに送って', null]
  ])(
    'asks for an explicit year and month and does not go to Drive when "%s" could not be resolved',
    async (text, month) => {
      const { service, customerSheetReader, driveFolderReader, slackPoster, callOrder } = createDeps({
        extracted: { intent: 'send_invoice', customerQuery: 'CLS', targetYear: null, targetMonth: month, reason: 'x' }
      });

      const result = await service.handlePrepareTask({ ...BASE_TASK, text }, 0);

      expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
      expect(customerSheetReader.fetchCustomers).not.toHaveBeenCalled();
      expect(driveFolderReader.listPdfFiles).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['markPostAttempted', 'postThreadMessage', 'markPrepareDone']);
      expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
      const posted = JSON.stringify(vi.mocked(slackPoster.postThreadMessage).mock.calls[0]);
      expect(posted).toContain('年と月');
      expect(posted).not.toContain(text);
    }
  );

  test('posts invalid_filename clarification without calling Sheets when token is malformed', async () => {
    const { service, geminiExtractor, customerSheetReader, slackPoster } = createDeps();

    const result = await service.handlePrepareTask({ ...BASE_TASK, text: 'AB26-0731-01_CLS.pdf を送って' }, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(geminiExtractor.extract).toHaveBeenCalledTimes(1);
    expect(customerSheetReader.fetchCustomers).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(slackPoster.postThreadMessage).mock.calls[0])).toContain('AB26-0731-01_CLS.pdf');
  });

  test('detects customer conflict on explicit_files path via checkCustomerConflict', async () => {
    const { service, slackPoster, callOrder } = createDeps({
      extracted: {
        intent: 'send_invoice',
        customerQuery: 'ABC社',
        targetYear: null,
        targetMonth: null,
        reason: 'conflict test'
      }
    });

    const result = await service.handlePrepareTask({ ...BASE_TASK, text: 'VS26-0731-01_CLS.pdf を ABC社 に送って' }, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(callOrder).toEqual(['markPostAttempted', 'postThreadMessage', 'markPrepareDone']);
    expect(JSON.stringify(vi.mocked(slackPoster.postThreadMessage).mock.calls[0])).toContain('食い違っています');
  });

  test('posts customer_not_found clarification when customer does not match', async () => {
    const { service, slackPoster } = createDeps({
      extracted: {
        intent: 'send_invoice',
        customerQuery: '未知商事',
        targetYear: null,
        targetMonth: 10,
        reason: 'unknown customer'
      }
    });

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(JSON.stringify(vi.mocked(slackPoster.postThreadMessage).mock.calls[0])).toContain(
      '顧客マスタに見つかりませんでした'
    );
  });

  test('hands a matched customer to the Drive preview path (files_not_found clarification when Drive is empty) without leaking PII/reason', async () => {
    const { service, slackPoster, driveFolderReader, callOrder, lines } = createDeps();

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'clarification_sent' });
    expect(driveFolderReader.listPdfFiles).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['markPostAttempted', 'postThreadMessage', 'markPrepareDone']);
    expect(JSON.stringify(vi.mocked(slackPoster.postThreadMessage).mock.calls[0])).not.toContain('準備中');
    const logBlob = lines.join('');
    expect(logBlob).not.toContain('sensitive-reason-text');
    expect(logBlob).not.toContain('cls@example.com');
    expect(logBlob).not.toContain('請求書をCLSに');
  });

  test('releases lease and returns 503 on retryable error before final retry', async () => {
    const { service, geminiExtractor, prepareStore, slackPoster, logged } = createDeps();
    geminiExtractor.extract.mockRejectedValueOnce(
      Object.assign(new Error('rate limit for cls@example.com'), { status: 429 })
    );

    const result = await service.handlePrepareTask(BASE_TASK, 2);

    expect(result).toEqual({ httpStatus: 503, status: 'retryable_error' });
    expect(prepareStore.releasePrepareForRetry).toHaveBeenCalledWith(BASE_TASK.eventId, 'lease-1');
    expect(slackPoster.postThreadMessage).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'WARNING',
        message: 'prepare.retryable_error',
        outcome: 'retryable_error',
        retry_count: 2
      })
    ]);
    expect(JSON.stringify(logged())).not.toContain('cls@example.com');
  });

  test('posts system error notice and marks TERMINAL_FAILED when retryable error exhausts retries (retryCount >= 4)', async () => {
    const { service, geminiExtractor, prepareStore, slackPoster, callOrder } = createDeps();
    geminiExtractor.extract.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));

    const result = await service.handlePrepareTask(BASE_TASK, 4);

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(callOrder).toEqual(['markPostAttempted', 'postThreadMessage', 'markPrepareDone']);
    expect(prepareStore.markPrepareDone).toHaveBeenCalledWith(BASE_TASK.eventId, 'lease-1', {
      state: 'TERMINAL_FAILED',
      replyMessageTs: '1700000001.000100'
    });
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
  });

  test('posts system error notice and marks TERMINAL_FAILED immediately on terminal error (SheetsSchemaError)', async () => {
    const { service, customerSheetReader, prepareStore, callOrder } = createDeps();
    customerSheetReader.fetchCustomers.mockRejectedValueOnce(new SheetsSchemaError());

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(callOrder).toEqual(['markPostAttempted', 'postThreadMessage', 'markPrepareDone']);
    expect(prepareStore.releasePrepareForRetry).not.toHaveBeenCalled();
    expect(prepareStore.markPrepareDone).toHaveBeenCalledWith(BASE_TASK.eventId, 'lease-1', {
      state: 'TERMINAL_FAILED',
      replyMessageTs: '1700000001.000100'
    });
  });

  test('handles ambiguous_post (timeout/5xx during chat.postMessage) by marking POST_UNKNOWN without clearing postAttempted', async () => {
    const { service, prepareStore, slackPoster, callOrder, logged } = createDeps();
    vi.mocked(slackPoster.postThreadMessage).mockRejectedValueOnce(new WebAPIRequestError(new Error('socket timeout')));

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'post_unknown' });
    expect(callOrder).toEqual(['markPostAttempted', 'markPostUnknown']);
    expect(prepareStore.clearPostAttempted).not.toHaveBeenCalled();
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'ERROR',
        message: 'prepare.post_unknown',
        event_id: BASE_TASK.eventId,
        outcome: 'post_unknown'
      })
    ]);
  });

  test('handles definite Slack 429 reject by clearing postAttempted, releasing lease, and returning 503', async () => {
    const { service, prepareStore, slackPoster, callOrder } = createDeps();
    vi.mocked(slackPoster.postThreadMessage).mockRejectedValueOnce(new WebAPIRateLimitedError(10));

    const result = await service.handlePrepareTask(BASE_TASK, 1);

    expect(result).toEqual({ httpStatus: 503, status: 'retryable_error' });
    expect(callOrder).toEqual(['markPostAttempted', 'clearPostAttempted', 'releasePrepareForRetry']);
    expect(prepareStore.markPostUnknown).not.toHaveBeenCalled();
  });

  test('handles error notice failure with try/catch, logs prepare.error_notice_failed, and stops at TERMINAL_FAILED 200', async () => {
    const { service, geminiExtractor, prepareStore, slackPoster, logged } = createDeps();
    geminiExtractor.extract.mockRejectedValueOnce(new GeminiOutputError());
    vi.mocked(slackPoster.postThreadMessage).mockRejectedValueOnce(
      new WebAPIHTTPError(500, 'Internal Server Error', {})
    );

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(prepareStore.markPrepareDone).toHaveBeenCalledWith(BASE_TASK.eventId, 'lease-1', {
      state: 'TERMINAL_FAILED'
    });
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'ERROR',
          message: 'prepare.error_notice_failed',
          event_id: BASE_TASK.eventId
        })
      ])
    );
  });

  test('stops without posting or overwriting Firestore when LeaseLostError occurs', async () => {
    const { service, prepareStore, slackPoster } = createDeps();
    vi.mocked(prepareStore.markPostAttempted).mockRejectedValueOnce(new LeaseLostError());

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(slackPoster.postThreadMessage).not.toHaveBeenCalled();
    expect(prepareStore.markPrepareDone).not.toHaveBeenCalled();
    expect(prepareStore.releasePrepareForRetry).not.toHaveBeenCalled();
  });

  test('handles definite_slack_reject (non-retryable) by clearing postAttempted, sending error notice, and marking TERMINAL_FAILED', async () => {
    const { service, prepareStore, slackPoster, callOrder } = createDeps();
    vi.mocked(slackPoster.postThreadMessage).mockRejectedValueOnce(
      new WebAPIPlatformError({ ok: false, error: 'channel_not_found' })
    );

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(callOrder).toEqual([
      'markPostAttempted',
      'clearPostAttempted',
      'markPostAttempted',
      'postThreadMessage',
      'markPrepareDone'
    ]);
    expect(prepareStore.markPrepareDone).toHaveBeenCalledWith(BASE_TASK.eventId, 'lease-1', {
      state: 'TERMINAL_FAILED',
      replyMessageTs: '1700000001.000100'
    });
  });

  test('stops at HTTP 200 with firestore ERROR log when markPrepareDone fails after postThreadMessage succeeds', async () => {
    const { service, prepareStore, slackPoster, logged } = createDeps();
    vi.mocked(prepareStore.markPrepareDone).mockRejectedValueOnce(new Error('firestore unavailable'));

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result.httpStatus).toBe(200);
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(prepareStore.releasePrepareForRetry).not.toHaveBeenCalled();
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'ERROR',
          component: 'firestore',
          event_id: BASE_TASK.eventId
        })
      ])
    );
  });

  test('stops at HTTP 200 post_unknown with firestore ERROR log when markPostUnknown fails', async () => {
    const { service, prepareStore, slackPoster, logged } = createDeps();
    vi.mocked(slackPoster.postThreadMessage).mockRejectedValueOnce(new WebAPIRequestError(new Error('timeout')));
    vi.mocked(prepareStore.markPostUnknown).mockRejectedValueOnce(new Error('firestore timeout'));

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'post_unknown' });
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(prepareStore.releasePrepareForRetry).not.toHaveBeenCalled();
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'ERROR',
          component: 'firestore',
          event_id: BASE_TASK.eventId
        })
      ])
    );
  });

  test('stops at HTTP 200 with firestore ERROR log without retry or error notice when clearPostAttempted fails', async () => {
    const { service, prepareStore, slackPoster, logged } = createDeps();
    vi.mocked(slackPoster.postThreadMessage).mockRejectedValueOnce(new WebAPIRateLimitedError(5));
    vi.mocked(prepareStore.clearPostAttempted).mockRejectedValueOnce(new Error('firestore error'));

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result.httpStatus).toBe(200);
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(prepareStore.releasePrepareForRetry).not.toHaveBeenCalled();
    expect(prepareStore.markPrepareDone).not.toHaveBeenCalled();
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'ERROR',
          component: 'firestore',
          event_id: BASE_TASK.eventId
        })
      ])
    );
  });

  test('logs firestore ERROR (not slack error_notice_failed) when markPrepareDone fails after sendErrorNotice succeeds', async () => {
    const { service, geminiExtractor, prepareStore, slackPoster, logged } = createDeps();
    geminiExtractor.extract.mockRejectedValueOnce(new GeminiOutputError());
    vi.mocked(prepareStore.markPrepareDone).mockRejectedValueOnce(new Error('firestore error'));

    const result = await service.handlePrepareTask(BASE_TASK, 0);

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(slackPoster.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(prepareStore.markPrepareDone).toHaveBeenCalledTimes(1);
    const logs = logged();
    expect(logs.some(entry => entry.message === 'prepare.error_notice_failed')).toBe(false);
    expect(logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'ERROR',
          component: 'firestore',
          event_id: BASE_TASK.eventId
        })
      ])
    );
  });

  test('returns 200 terminal_failed when releasePrepareForRetry throws LeaseLostError', async () => {
    const { service, geminiExtractor, prepareStore, logged } = createDeps();
    geminiExtractor.extract.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    vi.mocked(prepareStore.releasePrepareForRetry).mockRejectedValueOnce(new LeaseLostError());

    const result = await service.handlePrepareTask(BASE_TASK, 1);

    expect(result).toEqual({ httpStatus: 200, status: 'terminal_failed' });
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'WARNING',
          message: 'prepare.lease_lost',
          event_id: BASE_TASK.eventId
        })
      ])
    );
  });

  test('logs firestore error and still returns 503 retryable_error when releasePrepareForRetry throws general error', async () => {
    const { service, geminiExtractor, prepareStore, logged } = createDeps();
    geminiExtractor.extract.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    vi.mocked(prepareStore.releasePrepareForRetry).mockRejectedValueOnce(new Error('firestore timeout'));

    const result = await service.handlePrepareTask(BASE_TASK, 1);

    expect(result).toEqual({ httpStatus: 503, status: 'retryable_error' });
    expect(logged()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          severity: 'ERROR',
          component: 'firestore',
          event_id: BASE_TASK.eventId
        })
      ])
    );
  });
});

/**
 * @module tests/services/decision-approve-flow
 * 承認の確定を、実際の {@link createDecisionStore}（メモリ上の Firestore）と {@link createDecisionService} を組み合わせてテストする
 * （Phase 5 のスライス 5）。確定・ロック・投入・連打・同時押し・再試行を、保存された文書で確かめる。
 */
import { readFileSync } from 'node:fs';
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import type { DecisionTaskPayload } from '../../src/domain/slack-interaction.ts';
import { createDecisionService } from '../../src/services/decision-service.ts';
import { createDecisionStore } from '../../src/services/decision-store.ts';
import type { ApprovalRequest } from '../../src/services/firestore.ts';
import type { PostThreadMessageParams, UpdateMessageParams } from '../../src/services/slack-poster.ts';
import type { EnqueueResult, SendTaskPayload } from '../../src/services/tasks-rest.ts';
import {
  APPROVE_CODE,
  approvalFile,
  approvalRequest,
  CHANNEL_ID,
  EXPIRES_AT,
  PREVIEW_TS,
  REJECT_CODE,
  REQUEST_ID,
  sendState
} from '../approval-request-fixture.ts';
import { createFakeFirestore, type StoredDoc } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';

const PATH = `approval_requests/${REQUEST_ID}`;
const OTHER_ID = 'EvOther01';
const OTHER_PATH = `approval_requests/${OTHER_ID}`;
const APPROVER = 'U0000001';
const OTHER_APPROVER = 'U0000003';
const NOW = new Date(EXPIRES_AT.getTime() - 3_600_000);
const FILE_A = approvalFile('VS26-1031-01_CLS.pdf');
const FILE_B = approvalFile('VS26-1031-02_CLS.pdf');
/** 請求書のキーが別（ファイルも別）の請求書。 */
const FILE_C = { ...approvalFile('VS26-1031-03_CLS.pdf'), invoiceKey: '26-1031-3_cls' };
const LOCK_IDS = ['key_26-1031-1_cls', 'file_id-VS26-1031-01_CLS-pdf', 'file_id-VS26-1031-02_CLS-pdf'];

const approve = (patch: Partial<DecisionTaskPayload> = {}): DecisionTaskPayload => ({
  requestId: REQUEST_ID,
  code: APPROVE_CODE,
  action: 'approve',
  userId: APPROVER,
  channelId: CHANNEL_ID,
  messageTs: PREVIEW_TS,
  ...patch
});

const pending = (patch: Partial<ApprovalRequest> = {}) => approvalRequest({ files: [FILE_A, FILE_B], ...patch });

/** 別の依頼（`OTHER_ID`）。ファイルを指定できる。 */
const other = (patch: Partial<ApprovalRequest>): StoredDoc =>
  approvalRequest({ requestId: OTHER_ID, eventId: OTHER_ID, files: [FILE_A, FILE_B], ...patch });

const lockOf = (requestId: string): StoredDoc => ({ requestId, lockedAt: Timestamp.fromDate(NOW) });

function setup(
  docs: Record<string, StoredDoc> = { [PATH]: pending() },
  options: {
    fake?: Parameters<typeof createFakeFirestore>[1];
    enqueue?: (payload: SendTaskPayload) => Promise<EnqueueResult>;
    postThreadMessage?: (params: PostThreadMessageParams) => Promise<void>;
    updateMessage?: (params: UpdateMessageParams) => Promise<void>;
  } = {}
) {
  const fake = createFakeFirestore(docs, { serialTransactions: true, ...options.fake });
  const { logger, lines } = createCapturingLogger();
  // 実際の Cloud Tasks と同じく、同じ名前のタスクは 2 つ作れない
  const names = new Set<string>();
  const enqueueSendTask = vi.fn(async (payload: SendTaskPayload): Promise<EnqueueResult> => {
    const result = await options.enqueue?.(payload);
    if (result !== undefined) return result;
    if (names.has(payload.requestId)) return 'duplicate';
    names.add(payload.requestId);
    return 'created';
  });
  const postThreadMessage = vi.fn(async (params: PostThreadMessageParams) => {
    await options.postThreadMessage?.(params);
    return { ok: true, ts: '1700000009.000100' } as const;
  });
  const updateMessage = vi.fn(async (params: UpdateMessageParams) => {
    await options.updateMessage?.(params);
  });
  const postEphemeral = vi.fn(async () => {});
  const service = createDecisionService({
    decisionStore: createDecisionStore(fake.db, () => NOW),
    slackPoster: { postEphemeral, updateMessage, postThreadMessage },
    enqueueSendTask,
    recordRejection: async () => {},
    approvers: { kind: 'users', userIds: [APPROVER, OTHER_APPROVER] },
    logger,
    clock: () => NOW
  });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  const replies = () => postEphemeral.mock.calls.map(call => (call as unknown as [{ text: string }])[0].text);
  const lockIds = () =>
    [...fake.docs.keys()].filter(path => path.startsWith('invoice_locks/')).map(path => path.slice(14));
  return {
    ...fake,
    service,
    enqueueSendTask,
    postThreadMessage,
    updateMessage,
    postEphemeral,
    lines,
    logged,
    replies,
    lockIds
  };
}

describe('TC-FR-07-03: an approval makes the request PROCESSING, takes the locks and adds one send task', () => {
  test('writes PROCESSING, the approver, the send state and the locks of the invoice key and each file', async () => {
    const s = setup();

    const result = await s.service.handleDecision(approve());

    expect(result).toBe('approve_confirmed');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      approvedBy: APPROVER,
      send: sendState({ startedAt: Timestamp.fromDate(NOW), failureReason: null }),
      updatedAt: Timestamp.fromDate(NOW)
    });
    expect(s.lockIds().sort()).toEqual([...LOCK_IDS].sort());
    for (const id of LOCK_IDS) expect(s.docs.get(`invoice_locks/${id}`)).toEqual(lockOf(REQUEST_ID));
  });

  test('adds the send task of this request, tells the thread, and replaces the preview', async () => {
    const s = setup();

    await s.service.handleDecision(approve());

    expect(s.enqueueSendTask).toHaveBeenCalledExactlyOnceWith({ requestId: REQUEST_ID });
    expect(s.postThreadMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channelId: CHANNEL_ID,
        text: '<@U0000001> の承認で送信を始めます',
        threadTs: expect.any(String)
      })
    );
    expect(s.updateMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channelId: CHANNEL_ID, ts: PREVIEW_TS })
    );
    expect(s.replies()).toEqual([]);
  });

  test('replaces the preview and tells the thread before it adds the task, after the state is saved', async () => {
    const order: string[] = [];
    const s = setup(undefined, {
      enqueue: async () => {
        order.push(`enqueue:${String((await Promise.resolve(s.docs.get(PATH)))?.status)}`);
        return 'created';
      },
      postThreadMessage: async () => {
        order.push(`post:${String((await Promise.resolve(s.docs.get(PATH)))?.status)}`);
      },
      updateMessage: async () => {
        order.push(`update:${String((await Promise.resolve(s.docs.get(PATH)))?.status)}`);
      }
    });

    await s.service.handleDecision(approve());

    expect(order).toEqual(['update:PROCESSING', 'post:PROCESSING', 'enqueue:PROCESSING']);
  });

  test('takes one lock for an invoice key that two files share, and a lock for each file', async () => {
    const s = setup({ [PATH]: pending({ files: [FILE_A, FILE_B, FILE_C] }) });

    await s.service.handleDecision(approve());

    expect(s.lockIds().sort()).toEqual([...LOCK_IDS, 'key_26-1031-3_cls', 'file_id-VS26-1031-03_CLS-pdf'].sort());
  });

  test('does not touch Drive, Sheets or the history: it reads and writes only the request and the locks', async () => {
    const s = setup({ [PATH]: pending(), 'file_states/file-1': { fileId: 'file-1' } });
    const before = structuredClone(s.docs.get('file_states/file-1'));

    await s.service.handleDecision(approve());

    expect(s.docs.get('file_states/file-1')).toEqual(before);
    expect(s.getAllCalls).toEqual([]);
    expect(s.queryCalls).toEqual([]);
  });

  test.each([
    'src/services/decision-service.ts',
    'src/services/decision-store.ts',
    'src/services/decision-examination.ts',
    'src/services/send-service.ts',
    'src/services/send-runner.ts',
    'src/services/send-store.ts',
    'src/handlers/internal-send.ts'
  ])(
    '%s imports nothing of Drive, Gmail, Sheets or the Google libraries (only the types and errors of the contracts)',
    file => {
      const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
      // 照合と記録の部品は、型だけを import する（実体は `index.ts` が渡す。Google のライブラリは、サービスからは読まない）。Gmail と Drive 共有は、契約（`*-contract.ts`）だけ
      const imports = [...source.matchAll(/^import (type )?[^;]*?from '([^']+)'/gms)]
        .filter(match => !(match[1] !== undefined && /\/(drive-files|send-log)\.ts$/.test(match[2] ?? '')))
        .filter(match => !/\/(gmail|drive-share)-contract\.ts$/.test(match[2] ?? ''))
        .map(match => match[2] ?? '');

      expect(imports.length).toBeGreaterThan(0);
      for (const specifier of imports) {
        expect(specifier).not.toMatch(/drive|gmail|googleapis|sheets|send-log/i);
      }
    }
  );
});

describe('repeated and simultaneous approvals', () => {
  test('confirms once and adds one task when the same person presses five times at the same time', async () => {
    const s = setup();

    const results = await Promise.all(Array.from({ length: 5 }, () => s.service.handleDecision(approve())));

    expect(results).toEqual(Array.from({ length: 5 }, () => 'approve_confirmed'));
    expect(s.logged().filter(entry => entry.message === 'decision.approved')).toHaveLength(1);
    expect(s.enqueueSendTask.mock.results.map(r => r.type)).toEqual(Array.from({ length: 5 }, () => 'return'));
    // 名前が同じタスクは 1 つ。知らせは、押した回数まで出てよい（出ないよりよい）
    expect(s.postThreadMessage.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(s.postThreadMessage.mock.calls.length).toBeLessThanOrEqual(5);
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', approvedBy: APPROVER });
    expect(s.lockIds()).toHaveLength(LOCK_IDS.length);
  });

  test('confirms for one person and tells the other that it is being processed, when two approvers press together', async () => {
    const s = setup();

    const results = await Promise.all([
      s.service.handleDecision(approve()),
      s.service.handleDecision(approve({ userId: OTHER_APPROVER }))
    ]);

    expect(results).toEqual(['approve_confirmed', 'processing']);
    expect(s.docs.get(PATH)?.approvedBy).toBe(APPROVER);
    expect(s.replies()).toEqual(['送信の処理中です']);
    expect(s.enqueueSendTask).toHaveBeenCalledOnce();
  });

  test('tells the same person who presses again after the sending has started that it is being processed', async () => {
    const s = setup({ [PATH]: pending() });
    await s.service.handleDecision(approve());
    s.docs.set(PATH, { ...s.docs.get(PATH), send: sendState({ attempts: 1, leaseToken: 'x' }) });
    s.postThreadMessage.mockClear();

    const result = await s.service.handleDecision(approve());

    expect(result).toBe('processing');
    expect(s.replies()).toEqual(['送信の処理中です']);
    expect(s.enqueueSendTask).toHaveBeenCalledOnce();
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });

  test('says "sent" when the success is already saved and only the record remains', async () => {
    const s = setup({
      [PATH]: approvalRequest({
        status: 'PROCESSING',
        approvedBy: APPROVER,
        files: [FILE_A],
        send: sendState({ phase: 'SENT_SAVED', attempts: 1 })
      })
    });

    expect(await s.service.handleDecision(approve())).toBe('sent');
    expect(s.replies()).toEqual(['送信済みです']);
  });

  test('does not let the reject button of the same request through after the approval', async () => {
    const s = setup();
    await s.service.handleDecision(approve());

    const result = await s.service.handleDecision(approve({ action: 'reject', code: REJECT_CODE }));

    expect(result).toBe('processing');
    expect(s.docs.get(PATH)?.status).toBe('PROCESSING');
  });
});

describe('the same invoice in another request (D7)', () => {
  test('lets only one of two requests for the same files go on, and tells the other one that sending is in progress', async () => {
    const s = setup({ [PATH]: pending(), [OTHER_PATH]: other({}) });
    const otherPress = approve({ requestId: OTHER_ID });

    const results = await Promise.all([s.service.handleDecision(approve()), s.service.handleDecision(otherPress)]);

    expect(results.sort()).toEqual(['approve_confirmed', 'locked']);
    const processing = [PATH, OTHER_PATH].filter(path => s.docs.get(path)?.status === 'PROCESSING');
    expect(processing).toHaveLength(1);
    expect(s.enqueueSendTask).toHaveBeenCalledOnce();
    expect(s.replies()).toEqual(['同じ請求書を送信中か、前の送信が終わっていません']);
  });

  test('keeps the second request PENDING and writes nothing, so that it can be pressed again', async () => {
    const s = setup({
      [PATH]: pending(),
      [OTHER_PATH]: other({ status: 'PROCESSING', approvedBy: OTHER_APPROVER, send: sendState() }),
      ...Object.fromEntries(LOCK_IDS.map(id => [`invoice_locks/${id}`, lockOf(OTHER_ID)]))
    });
    const before = structuredClone([...s.docs.entries()]);

    expect(await s.service.handleDecision(approve())).toBe('locked');

    expect([...s.docs.entries()]).toEqual(before);
    expect(s.enqueueSendTask).not.toHaveBeenCalled();
    expect(s.updateMessage).not.toHaveBeenCalled();
    expect(s.replies()).toEqual(['同じ請求書を送信中か、前の送信が終わっていません']);
  });

  test('stops for the same file under another invoice key (the file was renamed), by the lock of the file', async () => {
    const renamed = { ...FILE_A, invoiceKey: '26-1031-9_cls' };
    const s = setup({
      [PATH]: pending({ files: [renamed] }),
      [OTHER_PATH]: other({ status: 'PROCESSING', approvedBy: OTHER_APPROVER, send: sendState(), files: [FILE_A] }),
      'invoice_locks/key_26-1031-1_cls': lockOf(OTHER_ID),
      [`invoice_locks/file_${FILE_A.fileId}`]: lockOf(OTHER_ID)
    });

    expect(await s.service.handleDecision(approve())).toBe('locked');
    expect(s.docs.get(PATH)?.status).toBe('PENDING');
  });

  test('stops for the same invoice key in another file (the file was put again), by the lock of the key', async () => {
    const again = { ...FILE_A, fileId: 'new-id' };
    const s = setup({
      [PATH]: pending({ files: [again] }),
      [OTHER_PATH]: other({ status: 'PROCESSING', approvedBy: OTHER_APPROVER, send: sendState(), files: [FILE_A] }),
      'invoice_locks/key_26-1031-1_cls': lockOf(OTHER_ID)
    });

    expect(await s.service.handleDecision(approve())).toBe('locked');
  });

  test('lets a request with other invoices go on at the same time', async () => {
    const s = setup({
      [PATH]: pending({ files: [FILE_C] }),
      [OTHER_PATH]: other({ status: 'PROCESSING', approvedBy: OTHER_APPROVER, send: sendState() }),
      ...Object.fromEntries(LOCK_IDS.map(id => [`invoice_locks/${id}`, lockOf(OTHER_ID)]))
    });

    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');
    expect(s.docs.get(`invoice_locks/key_26-1031-1_cls`)).toEqual(lockOf(OTHER_ID));
  });

  test.each(['SENT', 'REJECTED', 'FAILED', 'EXPIRED', 'SEND_UNKNOWN'] as const)(
    'takes over the lock of a request that is %s, and only the locks of this request change',
    async status => {
      const s = setup({
        [PATH]: pending(),
        [OTHER_PATH]: other({ status, approvedBy: OTHER_APPROVER }),
        ...Object.fromEntries(LOCK_IDS.map(id => [`invoice_locks/${id}`, lockOf(OTHER_ID)]))
      });

      expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');

      for (const id of LOCK_IDS) expect(s.docs.get(`invoice_locks/${id}`)).toEqual(lockOf(REQUEST_ID));
      expect(s.docs.get(OTHER_PATH)?.status).toBe(status);
    }
  );

  test.each([
    ['is still PENDING', other({}), 'in_progress'],
    ['is POSTING', other({ status: 'POSTING', previewMessageTs: null }), 'in_progress'],
    ['is PROCESSING', other({ status: 'PROCESSING', approvedBy: OTHER_APPROVER, send: sendState() }), 'in_progress'],
    ['does not exist', undefined, 'unknown_owner'],
    ['does not satisfy the contract', { requestId: OTHER_ID, status: 'FAILED' }, 'unknown_owner']
  ] as const)('does not take over the lock when its owner %s', async (_name, owner, reason) => {
    const s = setup({
      [PATH]: pending(),
      ...(owner === undefined ? {} : { [OTHER_PATH]: owner as StoredDoc }),
      ...Object.fromEntries(LOCK_IDS.map(id => [`invoice_locks/${id}`, lockOf(OTHER_ID)]))
    });

    expect(await s.service.handleDecision(approve())).toBe('locked');

    expect(s.docs.get(PATH)?.status).toBe('PENDING');
    for (const id of LOCK_IDS) expect(s.docs.get(`invoice_locks/${id}`)).toEqual(lockOf(OTHER_ID));
    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        message: 'decision.locked',
        // 持ち主の分からないロックは、人が片付けるまで断られ続けるので、警告が鳴る ERROR にする
        severity: reason === 'unknown_owner' ? 'ERROR' : 'WARNING',
        problems: [reason]
      })
    );
  });

  test.each([
    ['without an owner', {}],
    ['with an owner that is not a request id', { requestId: '../x' }],
    ['with an owner of another type', { requestId: 5 }]
  ])('does not take over a lock %s', async (_name, lock) => {
    const s = setup({ [PATH]: pending(), 'invoice_locks/key_26-1031-1_cls': lock });

    expect(await s.service.handleDecision(approve())).toBe('locked');
    expect(s.docs.get(PATH)?.status).toBe('PENDING');
    expect(s.docs.get('invoice_locks/key_26-1031-1_cls')).toEqual(lock);
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.locked', severity: 'ERROR', problems: ['unknown_owner'] })
    );
  });

  test('treats a lock that this request already holds as its own (the transaction ran before and the result was lost)', async () => {
    const s = setup({
      [PATH]: pending(),
      ...Object.fromEntries(LOCK_IDS.map(id => [`invoice_locks/${id}`, lockOf(REQUEST_ID)]))
    });

    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');
  });
});

describe('the transaction may be called twice by Firestore', () => {
  test('gives the same documents as a single call', async () => {
    const once = setup();
    const twice = setup(undefined, { fake: { replayTransactions: true } });

    await once.service.handleDecision(approve());
    await twice.service.handleDecision(approve());

    expect([...twice.docs.entries()].sort()).toEqual([...once.docs.entries()].sort());
    expect(twice.enqueueSendTask).toHaveBeenCalledOnce();
  });

  test('writes nothing when another request takes a lock between the two calls', async () => {
    const s = setup(
      {
        [PATH]: pending(),
        [OTHER_PATH]: other({ status: 'PROCESSING', approvedBy: OTHER_APPROVER, send: sendState() })
      },
      {
        fake: {
          replayTransactions: true,
          betweenReplays: docs => {
            docs.set('invoice_locks/key_26-1031-1_cls', lockOf(OTHER_ID));
          }
        }
      }
    );

    expect(await s.service.handleDecision(approve())).toBe('locked');

    expect(s.docs.get(PATH)?.status).toBe('PENDING');
    expect(s.lockIds()).toEqual(['key_26-1031-1_cls']);
  });

  test('writes nothing when the request is rejected between the two calls', async () => {
    const s = setup(undefined, {
      fake: {
        replayTransactions: true,
        betweenReplays: docs => {
          docs.set(PATH, { ...docs.get(PATH), status: 'REJECTED', approvedBy: OTHER_APPROVER });
        }
      }
    });

    expect(await s.service.handleDecision(approve())).toBe('rejected');
    expect(s.docs.get(PATH)?.status).toBe('REJECTED');
    expect(s.lockIds()).toEqual([]);
    expect(s.enqueueSendTask).not.toHaveBeenCalled();
  });
});

describe('a failure after the approval is saved (503 and the retry)', () => {
  test('answers retryable_error when the task cannot be added, and keeps PROCESSING', async () => {
    const s = setup(undefined, { enqueue: async () => Promise.reject(new Error('Cloud Tasks is down')) });

    expect(await s.service.handleDecision(approve())).toBe('retryable_error');

    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', approvedBy: APPROVER });
    // 表示と知らせは、投入より先に済んでいる
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.updateMessage).toHaveBeenCalledOnce();
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.enqueue_failed', severity: 'WARNING', outcome: 'enqueue_failed' })
    );
  });

  test('does not confirm again on the retry by the same person, but shows, tells and adds the task again', async () => {
    let calls = 0;
    const s = setup(undefined, {
      enqueue: async () => (++calls === 1 ? Promise.reject(new Error('Cloud Tasks is down')) : (undefined as never))
    });
    await s.service.handleDecision(approve());
    const afterFirst = structuredClone(s.docs.get(PATH));

    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');

    expect(s.docs.get(PATH)).toEqual(afterFirst);
    expect(s.enqueueSendTask).toHaveBeenCalledTimes(2);
    // 知らせは 2 回出てよい（出ないよりよい）
    expect(s.postThreadMessage).toHaveBeenCalledTimes(2);
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'decision.resume' }));
  });

  test('tells the thread even when the task is a duplicate (the first call may have timed out after the task was added)', async () => {
    const s = setup();
    await s.service.handleDecision(approve());
    s.postThreadMessage.mockClear();
    s.updateMessage.mockClear();

    // 同じ名前のタスクが、すでにある（前の投入が時間切れになっただけで、実際には作られていた）
    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');

    expect(s.enqueueSendTask).toHaveBeenLastCalledWith({ requestId: REQUEST_ID });
    await expect(s.enqueueSendTask.mock.results.at(-1)?.value).resolves.toBe('duplicate');
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.updateMessage).toHaveBeenCalledOnce();
  });

  test('adds the task and replaces the preview on the second try when the first replacement fails', async () => {
    let calls = 0;
    const s = setup(undefined, {
      updateMessage: async () => {
        if (++calls === 1) throw new Error('Slack is down');
      }
    });

    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');

    expect(s.enqueueSendTask).toHaveBeenCalledOnce();
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.logged().filter(entry => entry.message === 'decision.display_failed')).toEqual([]);
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.display_retry', severity: 'WARNING', component: 'slack' })
    );
  });

  test('still tells and adds the task when the replacement throws before it returns a promise', async () => {
    const s = setup();
    s.updateMessage.mockImplementationOnce(() => {
      throw new Error('could not build the message');
    });

    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');

    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.enqueueSendTask).toHaveBeenCalledOnce();
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
  });

  test('answers approve_confirmed with a warning when the preview cannot be replaced twice, after the task is added', async () => {
    const s = setup(undefined, { updateMessage: async () => Promise.reject(new Error('Slack is down')) });

    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');

    expect(s.enqueueSendTask).toHaveBeenCalledOnce();
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING' });
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.display_failed', severity: 'WARNING', component: 'slack' })
    );
  });

  test('does not replace the preview a second time when the task cannot be added', async () => {
    const s = setup(undefined, {
      enqueue: async () => Promise.reject(new Error('Cloud Tasks is down')),
      updateMessage: async () => Promise.reject(new Error('Slack is down'))
    });

    expect(await s.service.handleDecision(approve())).toBe('retryable_error');

    expect(s.updateMessage).toHaveBeenCalledOnce();
  });

  test('adds the task and does not retry when only the notice in the thread fails, and leaves an ERROR', async () => {
    const s = setup(undefined, { postThreadMessage: async () => Promise.reject(new Error('Slack is down')) });

    expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');

    expect(s.enqueueSendTask).toHaveBeenCalledOnce();
    expect(s.updateMessage).toHaveBeenCalledOnce();
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.notice_failed', severity: 'ERROR' })
    );
  });

  test('lets another person know that it is being processed, while the first person is still to retry', async () => {
    const s = setup(undefined, { enqueue: async () => Promise.reject(new Error('Cloud Tasks is down')) });
    await s.service.handleDecision(approve());

    expect(await s.service.handleDecision(approve({ userId: OTHER_APPROVER }))).toBe('processing');
  });

  test.each([
    ['SENT', { status: 'SENT' }],
    ['FAILED', { status: 'FAILED' }],
    ['SEND_UNKNOWN', { status: 'SEND_UNKNOWN' }],
    ['PROCESSING with SENT_SAVED', { status: 'PROCESSING', send: sendState({ phase: 'SENT_SAVED', attempts: 1 }) }]
  ] as const)(
    'does not overwrite the preview on the second try when the request has already reached %s',
    async (_name, patch) => {
      let calls = 0;
      const s = setup(undefined, {
        updateMessage: async () => {
          if (++calls === 1) throw new Error('Slack is down');
        }
      });
      s.enqueueSendTask.mockImplementationOnce(async () => {
        const cur = s.docs.get(PATH);
        if (cur) s.docs.set(PATH, { ...cur, ...patch });
        return 'created';
      });

      expect(await s.service.handleDecision(approve())).toBe('approve_confirmed');
      expect(s.updateMessage).toHaveBeenCalledOnce();
    }
  );
});

describe('logs (NFR-06)', () => {
  test('never write a code, the company, the files or the addresses', async () => {
    const s = setup(undefined, { enqueue: async () => Promise.reject(new Error(`down ${APPROVE_CODE}`)) });
    await s.service.handleDecision(approve());
    await s.service.handleDecision(approve());
    const blocked = setup({ [PATH]: pending(), 'invoice_locks/key_26-1031-1_cls': { requestId: '../x' } });
    await blocked.service.handleDecision(approve());

    const output = [...s.lines, ...blocked.lines].join('\n');
    for (const secret of [APPROVE_CODE, REJECT_CODE, 'Example CLS Co', 'VS26-1031-01_CLS.pdf', 'cls@example.com']) {
      expect(output).not.toContain(secret);
    }
  });
});

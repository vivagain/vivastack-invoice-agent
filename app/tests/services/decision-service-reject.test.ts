/**
 * @module tests/services/decision-service-reject
 * 拒否の確定（Phase 5 のスライス 3）：サービスの振る舞いをテストする。ストアは、判定を渡されて保存済みの文書を書き換える単純な代役にする
 * （実際のストアとの組み合わせは `decision-reject-flow.test.ts`）。
 */
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import type { ApproverPolicy } from '../../src/config/env.ts';
import { generateApprovalCode } from '../../src/domain/approval-code.ts';
import type { DecisionTaskPayload } from '../../src/domain/slack-interaction.ts';
import { createDecisionService } from '../../src/services/decision-service.ts';
import type { DecisionLookup, DecisionStore } from '../../src/services/decision-store.ts';
import type { ApprovalRequest } from '../../src/services/firestore.ts';
import type { PostEphemeralParams, UpdateMessageParams } from '../../src/services/slack-poster.ts';
import {
  APPROVE_CODE,
  approvalFile,
  approvalRequest,
  CHANNEL_ID,
  EXPIRES_AT,
  PREVIEW_TS,
  REJECT_CODE,
  REQUEST_ID,
  THREAD_TS
} from '../approval-request-fixture.ts';
import { createCapturingLogger } from '../helpers.ts';

const APPROVER = 'U0000001';
const OTHER_APPROVER = 'U0000003';
const OUTSIDER = 'U0000009';
const BEFORE_EXPIRY = new Date(EXPIRES_AT.getTime() - 60_000);
const FILE_NAMES = ['VS26-1031-01_CLS.pdf', 'VS26-1031-02_CLS.pdf'];

const reject = (patch: Partial<DecisionTaskPayload> = {}): DecisionTaskPayload => ({
  requestId: REQUEST_ID,
  code: REJECT_CODE,
  action: 'reject',
  userId: APPROVER,
  channelId: CHANNEL_ID,
  messageTs: PREVIEW_TS,
  ...patch
});

const pending = (patch: Partial<ApprovalRequest> = {}) =>
  approvalRequest({ files: FILE_NAMES.map(approvalFile), ...patch });

/** 拒否では呼ばれないもの。呼ばれたら失敗させる。 */
const unexpected = async (): Promise<never> => Promise.reject(new Error('must not be called in a rejection'));

function setup(
  initial: ApprovalRequest = pending(),
  options: {
    approvers?: ApproverPolicy;
    now?: Date | (() => Date);
    updateMessage?: (params: UpdateMessageParams) => Promise<void>;
    markNotified?: () => Promise<void>;
    /** 最初の読み取りの後、トランザクションの前に、ほかの操作が文書を書き換える。 */
    interfere?: (current: ApprovalRequest) => ApprovalRequest;
  } = {}
) {
  const { logger, lines } = createCapturingLogger();
  let current = initial;
  const events: string[] = [];
  const confirmed: string[] = [];
  const getApprovalRequest = vi.fn(async (): Promise<DecisionLookup> => ({ kind: 'found', request: current }));
  const confirmRejection = vi.fn<DecisionStore['confirmRejection']>(async ({ examine, userId }) => {
    if (options.interfere) current = options.interfere(current);
    const examination = examine({ kind: 'found', request: current });
    if (examination.kind === 'proceed') {
      current = { ...current, status: 'REJECTED', approvedBy: userId };
      confirmed.push(userId);
    }
    return examination;
  });
  const markNotified = vi.fn(async () => {
    events.push('markNotified');
    await options.markNotified?.();
    current = { ...current, notifiedAt: Timestamp.fromDate(BEFORE_EXPIRY) };
  });
  const markLogRecorded = vi.fn(async () => {
    events.push('markLogRecorded');
    current = { ...current, logRecordedAt: Timestamp.fromDate(BEFORE_EXPIRY) };
  });
  const recordRejection = vi.fn(async (_request: ApprovalRequest) => {
    events.push('record');
  });
  const updateMessage = vi.fn(async (params: UpdateMessageParams) => {
    events.push('updateMessage');
    await options.updateMessage?.(params);
  });
  const postEphemeral = vi.fn(async (_params: PostEphemeralParams) => {});
  const service = createDecisionService({
    decisionStore: { getApprovalRequest, confirmRejection, confirmApproval: unexpected, markNotified, markLogRecorded },
    slackPoster: { postEphemeral, updateMessage, postThreadMessage: unexpected },
    enqueueSendTask: unexpected,
    recordRejection,
    approvers: options.approvers ?? { kind: 'users', userIds: [APPROVER, OTHER_APPROVER] },
    logger,
    clock: () => (typeof options.now === 'function' ? options.now() : (options.now ?? BEFORE_EXPIRY))
  });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  const textOfUpdate = (): string => {
    const blocks = updateMessage.mock.calls[0]?.[0].blocks ?? [];
    return blocks.map(block => (block.type === 'section' ? block.text.text : '')).join('\n');
  };
  return {
    service,
    confirmRejection,
    markNotified,
    markLogRecorded,
    recordRejection,
    updateMessage,
    postEphemeral,
    events,
    confirmed,
    lines,
    logged,
    textOfUpdate,
    stored: () => current
  };
}

describe('a rejection by an approver (TC-FR-07-04: the status changes and nothing else is touched)', () => {
  test('confirms the rejection once, then replaces the preview, saves the notice, records it in the log and saves that, in this order', async () => {
    const s = setup();

    const result = await s.service.handleDecision(reject());

    expect(result).toBe('reject_confirmed');
    expect(s.confirmRejection).toHaveBeenCalledExactlyOnceWith({
      requestId: REQUEST_ID,
      userId: APPROVER,
      examine: expect.any(Function)
    });
    expect(s.confirmed).toEqual([APPROVER]);
    expect(s.events).toEqual(['updateMessage', 'markNotified', 'record', 'markLogRecorded']);
    expect(s.markNotified).toHaveBeenCalledExactlyOnceWith(REQUEST_ID);
    expect(s.stored()).toMatchObject({ status: 'REJECTED', approvedBy: APPROVER });
  });

  test('replaces the preview message of the request with a summary taken from the document, without buttons', async () => {
    const s = setup();

    await s.service.handleDecision(reject());

    const update = s.updateMessage.mock.calls[0]?.[0];
    expect(update).toMatchObject({ channelId: CHANNEL_ID, ts: PREVIEW_TS, text: '請求書送信は拒否されました' });
    expect(update?.blocks.some(block => block.type === 'actions')).toBe(false);
    const text = s.textOfUpdate();
    expect(text).toContain('拒否しました');
    expect(text).toContain(`拒否した人: <@${APPROVER}>`);
    expect(text).toContain('取引先: Example CLS Co');
    expect(text).toContain('対象月: 2026年10月');
    for (const name of FILE_NAMES) expect(text).toContain(name);
    expect(text).not.toContain('cls@example.com');
  });

  test('says the person who pressed, not the person who made the request', async () => {
    const s = setup(pending({ requestedBy: OUTSIDER }));

    await s.service.handleDecision(reject({ userId: OTHER_APPROVER }));

    expect(s.textOfUpdate()).toContain(`拒否した人: <@${OTHER_APPROVER}>`);
    expect(s.textOfUpdate()).not.toContain(OUTSIDER);
  });

  test('does not reply with an ephemeral message (the replaced preview is the answer)', async () => {
    const s = setup();

    await s.service.handleDecision(reject());

    expect(s.postEphemeral).not.toHaveBeenCalled();
  });

  test('logs the rejection as INFO with only the request id', async () => {
    const s = setup();

    await s.service.handleDecision(reject());

    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        severity: 'INFO',
        message: 'decision.rejected',
        request_id: REQUEST_ID,
        outcome: 'rejected',
        component: 'decision'
      })
    );
  });

  test('hands the store only the request id, the person who pressed and the judgement', async () => {
    const s = setup();

    await s.service.handleDecision(reject());

    // Drive・Gmail への依存は、`createDecisionService` の引数に存在しない（型で閉じている）。ここでは、ストアに渡す引数のキーだけを確かめる
    expect(Object.keys(s.confirmRejection.mock.calls[0]?.[0] ?? {}).sort()).toEqual(['examine', 'requestId', 'userId']);
  });
});

describe('a rejection that must not be confirmed', () => {
  test.each([
    ['a person who is not an approver', reject({ userId: OUTSIDER }), {}, 'not_approver'],
    ['a request after its 72 hours', reject(), { now: new Date(EXPIRES_AT.getTime() + 1) }, 'expired']
  ] as const)('does not confirm, replace or save for %s', async (_name, payload, options, outcome) => {
    const s = setup(pending(), options);

    expect(await s.service.handleDecision(payload)).toBe(outcome);
    expect(s.confirmRejection).not.toHaveBeenCalled();
    expect(s.updateMessage).not.toHaveBeenCalled();
    expect(s.markNotified).not.toHaveBeenCalled();
    expect(s.stored().status).toBe('PENDING');
  });

  test('does not confirm with a wrong code, and the document stays PENDING', async () => {
    const s = setup();

    expect(await s.service.handleDecision(reject({ code: generateApprovalCode() }))).toBe('invalid');
    expect(await s.service.handleDecision(reject({ code: APPROVE_CODE }))).toBe('invalid');
    expect(s.confirmRejection).not.toHaveBeenCalled();
    expect(s.updateMessage).not.toHaveBeenCalled();
  });
});

describe('another operation changes the status at the same time (the judgement in the transaction wins)', () => {
  test.each([
    ['sending started', { status: 'PROCESSING' }, '送信の処理中です', 'processing'],
    ['it was already sent', { status: 'SENT' }, '送信済みです', 'sent'],
    [
      'it was rejected by another approver',
      { status: 'REJECTED', approvedBy: OTHER_APPROVER },
      '拒否済みです',
      'rejected'
    ],
    ['it expired', { status: 'EXPIRED' }, '72 時間を過ぎたため失効しました', 'expired']
  ] as const)(
    'replies to the person, and writes nothing, when %s after the first read',
    async (_name, change, text, outcome) => {
      const s = setup(pending(), { interfere: current => ({ ...current, ...change }) });

      const result = await s.service.handleDecision(reject());

      expect(result).toBe(outcome);
      expect(s.postEphemeral).toHaveBeenCalledExactlyOnceWith({
        channelId: CHANNEL_ID,
        userId: APPROVER,
        threadTs: THREAD_TS,
        text
      });
      expect(s.confirmed).toEqual([]);
      expect(s.updateMessage).not.toHaveBeenCalled();
      expect(s.markNotified).not.toHaveBeenCalled();
      expect(s.stored()).toMatchObject(change);
    }
  );

  test('applies the 72 hours again in the transaction: the time may pass between the first read and the transaction', async () => {
    const times = [BEFORE_EXPIRY, new Date(EXPIRES_AT.getTime() + 1)];
    const s = setup(pending(), { now: () => times.shift() ?? EXPIRES_AT });

    const result = await s.service.handleDecision(reject());

    expect(result).toBe('expired');
    expect(s.confirmed).toEqual([]);
    expect(s.updateMessage).not.toHaveBeenCalled();
    expect(s.stored().status).toBe('PENDING');
  });
});

describe('the display is not replaced (503 and the task is retried)', () => {
  test('answers retryable_error when the update fails after the rejection was saved, and does not save the notice', async () => {
    const s = setup(pending(), { updateMessage: async () => Promise.reject(new Error('socket hang up')) });

    const result = await s.service.handleDecision(reject());

    expect(result).toBe('retryable_error');
    expect(s.stored()).toMatchObject({ status: 'REJECTED', approvedBy: APPROVER, notifiedAt: null });
    expect(s.markNotified).not.toHaveBeenCalled();
    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        severity: 'WARNING',
        message: 'decision.display_failed',
        outcome: 'retryable_error',
        component: 'slack'
      })
    );
  });

  test('replaces the display in the retry, without confirming again, and then saves the notice', async () => {
    let failing = true;
    const s = setup(pending(), {
      updateMessage: async () => {
        if (failing) throw new Error('timeout');
      }
    });
    await s.service.handleDecision(reject());
    failing = false;

    const retried = await s.service.handleDecision(reject());

    expect(retried).toBe('reject_confirmed');
    expect(s.confirmRejection).toHaveBeenCalledOnce();
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
    expect(s.markNotified).toHaveBeenCalledOnce();
    expect(s.stored().notifiedAt).not.toBeNull();
    expect(s.textOfUpdate()).toContain(`拒否した人: <@${APPROVER}>`);
  });

  test('answers retryable_error when only the notice is not saved, and the retry replaces the display again', async () => {
    let failing = true;
    const s = setup(pending(), {
      markNotified: async () => {
        if (failing) throw new Error('Firestore operation timeout');
      }
    });

    const first = await s.service.handleDecision(reject());
    failing = false;
    const retried = await s.service.handleDecision(reject());

    expect(first).toBe('retryable_error');
    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        severity: 'WARNING',
        message: 'decision.notify_unsaved',
        outcome: 'retryable_error',
        component: 'firestore'
      })
    );
    expect(retried).toBe('reject_confirmed');
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
    expect(s.confirmRejection).toHaveBeenCalledOnce();
    expect(s.stored().notifiedAt).not.toBeNull();
  });

  test('retries even when the approver list or the 72 hours no longer allow the person', async () => {
    const stuck = pending({ status: 'REJECTED', approvedBy: APPROVER, notifiedAt: null });
    const s = setup(stuck, {
      approvers: { kind: 'users', userIds: [OTHER_APPROVER] },
      now: new Date(EXPIRES_AT.getTime() + 3_600_000)
    });

    const result = await s.service.handleDecision(reject());

    expect(result).toBe('reject_confirmed');
    expect(s.updateMessage).toHaveBeenCalledOnce();
    expect(s.markNotified).toHaveBeenCalledOnce();
    expect(s.confirmRejection).not.toHaveBeenCalled();
  });

  test('checks the code before it replaces the display of a rejected request', async () => {
    const s = setup(pending({ status: 'REJECTED', approvedBy: APPROVER, notifiedAt: null }));

    expect(await s.service.handleDecision(reject({ code: generateApprovalCode() }))).toBe('invalid');
    expect(await s.service.handleDecision(reject({ code: null }))).toBe('invalid');
    expect(await s.service.handleDecision(reject({ messageTs: '1700000009.000100' }))).toBe('invalid');
    expect(s.updateMessage).not.toHaveBeenCalled();
  });
});

describe('a second press after the rejection ("already rejected")', () => {
  const REJECTED_TEXT = '拒否済みです';

  test.each([
    ['another person pressing reject, before the display is replaced', reject({ userId: OTHER_APPROVER }), null],
    [
      'another person pressing reject, after the display is replaced',
      reject({ userId: OTHER_APPROVER }),
      BEFORE_EXPIRY
    ],
    ['the same person pressing reject, after the display is replaced', reject(), BEFORE_EXPIRY],
    [
      'the same person pressing approve, before the display is replaced',
      reject({ action: 'approve', code: APPROVE_CODE }),
      null
    ],
    [
      'another person pressing approve, after the display is replaced',
      reject({ action: 'approve', code: APPROVE_CODE, userId: OTHER_APPROVER }),
      BEFORE_EXPIRY
    ]
  ] as const)('replies "already rejected" to %s, without replacing anything', async (_name, payload, notifiedAt) => {
    const s = setup(
      pending({
        status: 'REJECTED',
        approvedBy: APPROVER,
        notifiedAt: notifiedAt === null ? null : Timestamp.fromDate(notifiedAt),
        logRecordedAt: notifiedAt === null ? null : Timestamp.fromDate(notifiedAt)
      })
    );

    const result = await s.service.handleDecision(payload);

    expect(result).toBe('rejected');
    expect(s.postEphemeral).toHaveBeenCalledExactlyOnceWith({
      channelId: CHANNEL_ID,
      userId: payload.userId,
      threadTs: THREAD_TS,
      text: REJECTED_TEXT
    });
    expect(s.updateMessage).not.toHaveBeenCalled();
    expect(s.markNotified).not.toHaveBeenCalled();
    expect(s.confirmRejection).not.toHaveBeenCalled();
  });
});

describe('logs and secrets (NFR-06)', () => {
  test('never writes a code, a company name, a file name or an address to the logs, in any path', async () => {
    const boom = async () => Promise.reject(new Error(`failed for Example CLS Co ${REJECT_CODE} cls@example.com`));
    const runs = [
      setup(),
      setup(pending(), { updateMessage: boom }),
      setup(pending(), { markNotified: boom }),
      setup(pending({ status: 'REJECTED', approvedBy: APPROVER })),
      setup(pending(), { interfere: current => ({ ...current, status: 'PROCESSING' }) })
    ];

    for (const run of runs) await run.service.handleDecision(reject());

    const output = runs.flatMap(run => run.lines).join('\n');
    for (const secret of [APPROVE_CODE, REJECT_CODE, 'Example CLS Co', 'cls@example.com', ...FILE_NAMES]) {
      expect(output).not.toContain(secret);
    }
  });
});

describe('Firestore fails', () => {
  test('lets the error of the transaction out, so that the task is retried, without replacing the display', async () => {
    const s = setup();
    s.confirmRejection.mockRejectedValueOnce(new Error('Firestore operation timeout'));

    await expect(s.service.handleDecision(reject())).rejects.toThrow(/timeout/);
    expect(s.updateMessage).not.toHaveBeenCalled();
  });
});

/**
 * @module tests/services/decision-reject-flow
 * 拒否の確定を、実際の {@link createDecisionStore}（メモリ上の Firestore）と {@link createDecisionService} を組み合わせてテストする
 * （Phase 5 のスライス 3）。連打・同時押し・確定と同時の別の操作・再試行を、保存された文書で確かめる。
 */
import { readFileSync } from 'node:fs';
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import type { DecisionTaskPayload } from '../../src/domain/slack-interaction.ts';
import { createDecisionService } from '../../src/services/decision-service.ts';
import { createDecisionStore, type DecisionStore } from '../../src/services/decision-store.ts';
import type { PostEphemeralParams, UpdateMessageParams } from '../../src/services/slack-poster.ts';
import {
  APPROVE_CODE,
  approvalFile,
  approvalRequest,
  CHANNEL_ID,
  EXPIRES_AT,
  PREVIEW_TS,
  REJECT_CODE,
  REQUEST_ID
} from '../approval-request-fixture.ts';
import { createFakeFirestore, type StoredDoc } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';

const PATH = `approval_requests/${REQUEST_ID}`;
const APPROVER = 'U0000001';
const OTHER_APPROVER = 'U0000003';
const NOW = new Date(EXPIRES_AT.getTime() - 3_600_000);

const reject = (patch: Partial<DecisionTaskPayload> = {}): DecisionTaskPayload => ({
  requestId: REQUEST_ID,
  code: REJECT_CODE,
  action: 'reject',
  userId: APPROVER,
  channelId: CHANNEL_ID,
  messageTs: PREVIEW_TS,
  ...patch
});

/** 承認依頼のほかに、触れてはいけない文書（履歴・イベント）を置いた Firestore。 */
const initialDocs = (request: StoredDoc = approvalRequest()): Record<string, StoredDoc> => ({
  [PATH]: request,
  'file_states/file-1': { fileId: 'file-1', shareStatus: 'PRIVATE', lastSendStatus: null },
  'slack_events/EvPrev001': { prepareState: 'DONE', replyMessageTs: PREVIEW_TS }
});

/** 拒否では呼ばれないもの。呼ばれたら失敗させる。 */
const unexpectedApprovalCall = async (): Promise<never> =>
  Promise.reject(new Error('must not be called in a rejection'));

function setup(
  docs: Record<string, StoredDoc> = initialDocs(approvalRequest({ files: [approvalFile('VS26-1031-01_CLS.pdf')] })),
  options: {
    wrapStore?: (store: DecisionStore, db: ReturnType<typeof createFakeFirestore>) => DecisionStore;
    updateMessage?: (params: UpdateMessageParams) => Promise<void>;
  } = {}
) {
  const fake = createFakeFirestore(docs, { serialTransactions: true });
  const { logger, lines } = createCapturingLogger();
  const realStore = createDecisionStore(fake.db, () => NOW);
  const updateMessage = vi.fn(async (params: UpdateMessageParams) => {
    await options.updateMessage?.(params);
  });
  const postEphemeral = vi.fn(async (_params: PostEphemeralParams) => {});
  const service = createDecisionService({
    decisionStore: options.wrapStore?.(realStore, fake) ?? realStore,
    slackPoster: { postEphemeral, updateMessage, postThreadMessage: unexpectedApprovalCall },
    enqueueSendTask: unexpectedApprovalCall,
    approvers: { kind: 'users', userIds: [APPROVER, OTHER_APPROVER] },
    logger,
    clock: () => NOW
  });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  const replies = () => postEphemeral.mock.calls.map(([params]) => params.text);
  return { ...fake, service, updateMessage, postEphemeral, lines, logged, replies };
}

describe('TC-FR-07-04: a rejection changes the status and nothing else', () => {
  test('writes only the approval request; the history of the files and the events stay as they were', async () => {
    const s = setup();
    const others = (): [string, StoredDoc][] => [...s.docs.entries()].filter(([path]) => path !== PATH);
    const before = structuredClone(others());

    const result = await s.service.handleDecision(reject());

    expect(result).toBe('reject_confirmed');
    expect(others()).toEqual(before);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'REJECTED',
      approvedBy: APPROVER,
      notifiedAt: Timestamp.fromDate(NOW)
    });
    expect(s.getAllCalls).toEqual([]);
  });

  test.each([
    'src/services/decision-service.ts',
    'src/services/decision-store.ts',
    'src/services/decision-examination.ts'
  ])('%s does not import anything of Drive, Gmail or the sending', file => {
    const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import[^;]*?from '([^']+)'/gms)].map(match => match[1] ?? '');

    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) {
      expect(specifier).not.toMatch(/drive|gmail|googleapis|send|mime/i);
    }
  });

  test('replaces the preview with the summary and saves that it was done', async () => {
    const s = setup();

    await s.service.handleDecision(reject());

    expect(s.updateMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channelId: CHANNEL_ID, ts: PREVIEW_TS })
    );
    expect(s.replies()).toEqual([]);
  });
});

describe('repeated and simultaneous presses', () => {
  test('confirms once when the same person presses five times at the same time', async () => {
    const s = setup();

    const results = await Promise.all(Array.from({ length: 5 }, () => s.service.handleDecision(reject())));

    // 先に表示を替えて通知まで終えた後に着いた押下は、「拒否済みです」になる（どちらでもよい）
    expect(results).toContain('reject_confirmed');
    for (const result of results) expect(['reject_confirmed', 'rejected']).toContain(result);
    expect(s.logged().filter(entry => entry.message === 'decision.rejected')).toHaveLength(1);
    expect(s.docs.get(PATH)).toMatchObject({ status: 'REJECTED', approvedBy: APPROVER });
    expect(s.docs.get(PATH)?.notifiedAt).toEqual(Timestamp.fromDate(NOW));
  });

  test('confirms once when two approvers press at the same time; the other one is told "already rejected"', async () => {
    const s = setup();

    const results = await Promise.all([
      s.service.handleDecision(reject()),
      s.service.handleDecision(reject({ userId: OTHER_APPROVER }))
    ]);

    expect([...results].sort()).toEqual(['reject_confirmed', 'rejected']);
    expect(s.logged().filter(entry => entry.message === 'decision.rejected')).toHaveLength(1);
    const winner = s.docs.get(PATH)?.approvedBy;
    expect([APPROVER, OTHER_APPROVER]).toContain(winner);
    expect(s.replies()).toEqual(['拒否済みです']);
    expect(s.postEphemeral.mock.calls[0]?.[0].userId).not.toBe(winner);
    const blocks = s.updateMessage.mock.calls.flatMap(([params]) => params.blocks);
    expect(JSON.stringify(blocks)).toContain(`<@${winner}>`);
    expect(JSON.stringify(blocks)).not.toContain(`<@${winner === APPROVER ? OTHER_APPROVER : APPROVER}>`);
  });

  test('a press after everything is done only gets "already rejected"', async () => {
    const s = setup();
    await s.service.handleDecision(reject());
    s.updateMessage.mockClear();

    expect(await s.service.handleDecision(reject())).toBe('rejected');
    expect(await s.service.handleDecision(reject({ action: 'approve', code: APPROVE_CODE }))).toBe('rejected');
    expect(s.updateMessage).not.toHaveBeenCalled();
    expect(s.replies()).toEqual(['拒否済みです', '拒否済みです']);
  });
});

describe('another operation changes the document between the first read and the transaction', () => {
  const interfering =
    (change: StoredDoc) =>
    (store: DecisionStore, fake: ReturnType<typeof createFakeFirestore>): DecisionStore => ({
      ...store,
      confirmRejection: async params => {
        fake.docs.set(PATH, { ...(fake.docs.get(PATH) ?? {}), ...change });
        return store.confirmRejection(params);
      }
    });

  test.each<[string, { status: string; approvedBy?: string }, string]>([
    ['sending started', { status: 'PROCESSING', approvedBy: OTHER_APPROVER }, '送信の処理中です'],
    ['another approver rejected', { status: 'REJECTED', approvedBy: OTHER_APPROVER }, '拒否済みです'],
    ['it expired', { status: 'EXPIRED' }, '72 時間を過ぎたため失効しました']
  ])('the judgement in the transaction wins when %s', async (_name, change, text) => {
    const s = setup(undefined, { wrapStore: interfering(change) });

    const result = await s.service.handleDecision(reject());

    expect(result).not.toBe('reject_confirmed');
    expect(s.docs.get(PATH)).toMatchObject(change);
    expect(s.docs.get(PATH)?.approvedBy).toBe(change.approvedBy ?? null);
    expect(s.replies()).toEqual([text]);
    expect(s.updateMessage).not.toHaveBeenCalled();
    expect(s.logged().some(entry => entry.message === 'decision.rejected')).toBe(false);
  });

  test('a document that was sent in the meantime is not turned into a rejection', async () => {
    const s = setup(undefined, { wrapStore: interfering({ status: 'SENT' }) });

    const result = await s.service.handleDecision(reject());

    expect(result).not.toBe('reject_confirmed');
    expect(s.docs.get(PATH)?.status).toBe('SENT');
    expect(s.updateMessage).not.toHaveBeenCalled();
  });

  test('the approve code sent with the reject action does not turn a PENDING document into a rejection', async () => {
    const s = setup();
    const before = structuredClone(s.docs.get(PATH));

    const result = await s.service.handleDecision(reject({ code: APPROVE_CODE }));

    expect(result).toBe('invalid');
    expect(s.docs.get(PATH)).toEqual(before);
    expect(s.docs.get(PATH)?.status).toBe('PENDING');
    expect(s.updateMessage).not.toHaveBeenCalled();
  });
});

describe('the retry after a failure (503)', () => {
  test('the display fails after the rejection is saved; the retry replaces it and saves the notice', async () => {
    let failing = true;
    const s = setup(undefined, {
      updateMessage: async () => {
        if (failing) throw new Error('socket hang up');
      }
    });

    const first = await s.service.handleDecision(reject());
    const afterFirst = s.docs.get(PATH);
    failing = false;
    const retried = await s.service.handleDecision(reject());

    expect(first).toBe('retryable_error');
    expect(afterFirst).toMatchObject({ status: 'REJECTED', approvedBy: APPROVER, notifiedAt: null });
    expect(retried).toBe('reject_confirmed');
    expect(s.docs.get(PATH)?.notifiedAt).toEqual(Timestamp.fromDate(NOW));
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
    expect(s.logged().filter(entry => entry.message === 'decision.rejected')).toHaveLength(1);
  });

  test('only the notice fails to be saved; the retry replaces the display again and saves it', async () => {
    let failing = true;
    const s = setup(undefined, {
      wrapStore: store => ({
        ...store,
        markNotified: async requestId => {
          if (failing) throw new Error('Firestore operation timeout');
          await store.markNotified(requestId);
        }
      })
    });

    const first = await s.service.handleDecision(reject());
    failing = false;
    const retried = await s.service.handleDecision(reject());

    expect(first).toBe('retryable_error');
    expect(retried).toBe('reject_confirmed');
    expect(s.updateMessage).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)?.notifiedAt).toEqual(Timestamp.fromDate(NOW));
  });

  test('another person, or the approve button, is told "already rejected" while the display is not yet replaced', async () => {
    const s = setup(undefined, {
      updateMessage: async () => Promise.reject(new Error('timeout'))
    });
    await s.service.handleDecision(reject());

    const other = await s.service.handleDecision(reject({ userId: OTHER_APPROVER }));
    const approve = await s.service.handleDecision(reject({ action: 'approve', code: APPROVE_CODE }));

    expect([other, approve]).toEqual(['rejected', 'rejected']);
    expect(s.replies()).toEqual(['拒否済みです', '拒否済みです']);
    expect(s.docs.get(PATH)).toMatchObject({ approvedBy: APPROVER, notifiedAt: null });
  });
});

describe('a document made before the notice field (the existing PENDING of dev)', () => {
  test('can be rejected, and gets the field when the display is replaced', async () => {
    const { notifiedAt: _none, ...before } = approvalRequest({ files: [approvalFile('VS26-1031-01_CLS.pdf')] });
    const s = setup(initialDocs(before));

    const result = await s.service.handleDecision(reject());

    expect(result).toBe('reject_confirmed');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'REJECTED', approvedBy: APPROVER });
    expect(s.docs.get(PATH)?.notifiedAt).toEqual(Timestamp.fromDate(NOW));
  });

  test('a rejected one without the field can have its display replaced by a retry', async () => {
    const { notifiedAt: _none, ...rejected } = approvalRequest({ status: 'REJECTED', approvedBy: APPROVER });
    const s = setup(initialDocs(rejected));

    expect(await s.service.handleDecision(reject())).toBe('reject_confirmed');
    expect(s.docs.get(PATH)?.notifiedAt).toEqual(Timestamp.fromDate(NOW));
  });
});

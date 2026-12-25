import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import type { ApproverPolicy } from '../../src/config/env.ts';
import { generateApprovalCode } from '../../src/domain/approval-code.ts';
import type { DecisionTaskPayload } from '../../src/domain/slack-interaction.ts';
import { createDecisionService } from '../../src/services/decision-service.ts';
import type { DecisionLookup, DecisionStore } from '../../src/services/decision-store.ts';
import type { ApprovalRequest } from '../../src/services/firestore.ts';
import { type PostEphemeralParams, SlackPostRejectedError } from '../../src/services/slack-poster.ts';
import {
  APPROVE_CODE,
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
const OUTSIDER = 'U0000009';
const BEFORE_EXPIRY = new Date(EXPIRES_AT.getTime() - 60_000);

const press = (patch: Partial<DecisionTaskPayload> = {}): DecisionTaskPayload => ({
  requestId: REQUEST_ID,
  code: APPROVE_CODE,
  action: 'approve',
  userId: APPROVER,
  channelId: CHANNEL_ID,
  messageTs: PREVIEW_TS,
  ...patch
});

function setup(
  lookup: DecisionLookup | ((id: string) => Promise<DecisionLookup>) = { kind: 'found', request: approvalRequest() },
  options: {
    approvers?: ApproverPolicy;
    now?: Date;
    postEphemeral?: (params: PostEphemeralParams) => Promise<void>;
  } = {}
) {
  const { logger, lines } = createCapturingLogger();
  const getApprovalRequest = vi.fn(typeof lookup === 'function' ? lookup : async () => lookup);
  // この操作（承認・確定しない拒否）は、状態を書かない。呼ばれたら失敗させる
  const unexpected = async (): Promise<never> => Promise.reject(new Error('the status must not be written'));
  const decisionStore: DecisionStore = { getApprovalRequest, confirmRejection: unexpected, markNotified: unexpected };
  const postEphemeral = vi.fn(options.postEphemeral ?? (async (_params: PostEphemeralParams) => {}));
  const service = createDecisionService({
    decisionStore,
    slackPoster: { postEphemeral, updateMessage: unexpected },
    approvers: options.approvers ?? { kind: 'users', userIds: [APPROVER] },
    logger,
    clock: () => options.now ?? BEFORE_EXPIRY
  });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  const reply = () => postEphemeral.mock.calls[0]?.[0];
  return { service, getApprovalRequest, postEphemeral, reply, lines, logged };
}

const found = (patch: Partial<ApprovalRequest>): DecisionLookup => ({
  kind: 'found',
  request: approvalRequest(patch)
});

describe('everything passes (TC-FR-07-01)', () => {
  // 拒否の確定は decision-service-reject.test.ts。承認の確定はスライス 5
  test('tells only the person that an approve is not available yet, in the thread of the preview', async () => {
    const s = setup();

    const result = await s.service.handleDecision(press());

    expect(result).toBe('not_available');
    expect(s.postEphemeral).toHaveBeenCalledExactlyOnceWith({
      channelId: CHANNEL_ID,
      userId: APPROVER,
      threadTs: THREAD_TS,
      text: 'この操作はまだ使えません'
    });
  });

  test('reads the request exactly once, by its id', async () => {
    const s = setup();

    await s.service.handleDecision(press());

    expect(s.getApprovalRequest).toHaveBeenCalledExactlyOnceWith(REQUEST_ID);
  });

  test('allows everyone when the approvers are not limited', async () => {
    const s = setup(undefined, { approvers: { kind: 'anyone' } });

    expect(await s.service.handleDecision(press({ userId: OUTSIDER }))).toBe('not_available');
  });
});

describe('the preview is not valid (P-10, P-11)', () => {
  const INVALID = 'このプレビューは無効です。もう一度依頼してください';

  test.each<[string, DecisionLookup | undefined, Partial<DecisionTaskPayload>]>([
    ['a missing document', { kind: 'missing' }, {}],
    [
      'a document that does not satisfy the contract (includes one made before the codes)',
      { kind: 'invalid', problems: ['approveCodeHash'] },
      {}
    ],
    ['another channel', found({ channelId: 'C9999999' }), {}],
    ['another message ts', found({}), { messageTs: '1700000009.000100' }],
    ['a request still POSTING (no preview ts yet)', found({ status: 'POSTING', previewMessageTs: null }), {}],
    ['a POSTING request even with a matching code', found({ status: 'POSTING' }), {}],
    ['an old button without a code', found({}), { code: null }],
    ['the reject code on an approve', found({}), { code: REJECT_CODE }],
    ['the approve code on a reject', found({}), { action: 'reject' }],
    ['an unknown code', found({}), { code: generateApprovalCode() }]
  ])('replies "invalid" to %s, in the thread when the request is known', async (_name, lookup, patch) => {
    const s = setup(lookup);

    const result = await s.service.handleDecision(press(patch));

    expect(result).toBe('invalid');
    expect(s.reply()).toMatchObject({ userId: APPROVER, text: INVALID });
    // 別のチャンネルのスレッドの ts では返さない（その ts は、押されたチャンネルでは意味がない）
    const sameChannel = lookup?.kind === 'found' && lookup.request.channelId === CHANNEL_ID;
    expect(s.reply()?.threadTs).toBe(sameChannel ? THREAD_TS : undefined);
  });

  test('does not leak anything of the request to a person who does not know the code', async () => {
    const s = setup(found({ status: 'SENT' }));

    await s.service.handleDecision(press({ code: generateApprovalCode() }));

    expect(s.reply()?.text).toBe(INVALID);
  });
});

describe('the status of the request, after the code is checked', () => {
  test.each([
    ['PROCESSING', '送信の処理中です', 'processing'],
    ['SENT', '送信済みです', 'sent'],
    ['REJECTED', '拒否済みです', 'rejected'],
    ['FAILED', 'この依頼は中止されました。理由はスレッドを見てください', 'failed'],
    ['SEND_UNKNOWN', '送信の結果を確認中です。送信元の Gmail の「送信済み」を確かめてください', 'send_unknown'],
    ['EXPIRED', '72 時間を過ぎたため失効しました', 'expired']
  ] as const)('replies for %s, and does not say it must be requested again', async (status, text, outcome) => {
    const s = setup(found({ status }));

    const result = await s.service.handleDecision(press());

    expect(result).toBe(outcome);
    expect(s.reply()).toMatchObject({ text, threadTs: THREAD_TS });
    expect(s.reply()?.text).not.toContain('もう一度依頼');
  });

  test('TC-FR-11-01: replies "expired" to a PENDING request whose 72 hours have passed', async () => {
    const s = setup(undefined, { now: new Date(EXPIRES_AT.getTime() + 1) });

    const result = await s.service.handleDecision(press());

    expect(result).toBe('expired');
    expect(s.reply()?.text).toBe('72 時間を過ぎたため失効しました');
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'decision.expired' }));
  });

  test('treats the exact expiry time as expired', async () => {
    const s = setup(undefined, { now: EXPIRES_AT });

    expect(await s.service.handleDecision(press())).toBe('expired');
  });

  test('checks the approver before the expiry', async () => {
    const s = setup(undefined, { now: new Date(EXPIRES_AT.getTime() + 1) });

    expect(await s.service.handleDecision(press({ userId: OUTSIDER }))).toBe('not_approver');
  });
});

describe('the person is not an approver', () => {
  test.each([
    ['approve', press({ userId: OUTSIDER })],
    ['reject', press({ userId: OUTSIDER, action: 'reject', code: REJECT_CODE })]
  ])('replies that a %s needs an approver, and logs it', async (_name, payload) => {
    const s = setup();

    const result = await s.service.handleDecision(payload);

    expect(result).toBe('not_approver');
    expect(s.reply()).toMatchObject({ userId: OUTSIDER, text: '承認者ではないため、操作できません' });
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.not_approver', severity: 'WARNING' })
    );
  });

  test('does not let the person who made the request through, when they are not an approver', async () => {
    const s = setup(found({ requestedBy: OUTSIDER }));

    expect(await s.service.handleDecision(press({ userId: OUTSIDER }))).toBe('not_approver');
  });
});

describe('logs (NFR-06)', () => {
  test('logs a wrong code as an ERROR, and an old button as INFO', async () => {
    const wrong = setup();
    const old = setup();

    await wrong.service.handleDecision(press({ code: generateApprovalCode() }));
    await old.service.handleDecision(press({ code: null }));

    expect(wrong.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.code_mismatch', severity: 'ERROR', request_id: REQUEST_ID })
    );
    expect(old.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.legacy_button', severity: 'INFO', request_id: REQUEST_ID })
    );
    expect(old.logged().some(entry => entry.severity === 'ERROR')).toBe(false);
  });

  test('logs a request that does not match the message as invalid, with the reason', async () => {
    const s = setup(found({ channelId: 'C9999999' }));

    await s.service.handleDecision(press());

    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.invalid_request', problems: ['channel_mismatch'] })
    );
  });

  test('logs the fields of a document that does not satisfy the contract, without the values', async () => {
    const s = setup({ kind: 'invalid', problems: ['approveCodeHash', 'files.0.sha256'] });

    await s.service.handleDecision(press());

    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        severity: 'WARNING',
        message: 'decision.invalid_request',
        problems: ['invalid', 'approveCodeHash', 'files.0.sha256'],
        outcome: 'invalid_request'
      })
    );
  });

  test('logs a missing document as missing', async () => {
    const s = setup({ kind: 'missing' });

    await s.service.handleDecision(press());

    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.invalid_request', problems: ['missing'] })
    );
  });

  test('never writes a code, in any case, to the logs or the replies', async () => {
    const wrong = generateApprovalCode();
    const runs = [
      setup(),
      setup(found({ status: 'SENT' })),
      setup({ kind: 'invalid', problems: ['approveCodeHash'] }),
      setup(found({ channelId: 'C9999999' })),
      setup(undefined, { postEphemeral: async () => Promise.reject(new Error(`slack said ${APPROVE_CODE}`)) })
    ];

    await runs[0]?.service.handleDecision(press({ code: wrong }));
    for (const run of runs.slice(1)) await run.service.handleDecision(press());

    const output = runs.flatMap(run => [...run.lines, JSON.stringify(run.postEphemeral.mock.calls)]).join('\n');
    for (const code of [APPROVE_CODE, REJECT_CODE, wrong]) expect(output).not.toContain(code);
  });
});

describe('the reply does not arrive', () => {
  test.each([
    ['rejected by Slack', async () => Promise.reject(new SlackPostRejectedError())],
    ['failed in transit', async () => Promise.reject(new Error('socket hang up'))]
  ])('finishes with 200 and a warning when the reply is %s', async (_name, postEphemeral) => {
    const s = setup(undefined, { postEphemeral });

    const result = await s.service.handleDecision(press());

    expect(result).toBe('not_available');
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'decision.reply_failed', severity: 'WARNING', outcome: 'error' })
    );
  });
});

describe('Firestore fails', () => {
  test('lets the error out, so that Cloud Tasks retries, without replying', async () => {
    const s = setup(async () => Promise.reject(new Error('Firestore operation timeout')));

    await expect(s.service.handleDecision(press())).rejects.toThrow(/timeout/);
    expect(s.postEphemeral).not.toHaveBeenCalled();
  });
});

describe('the clock', () => {
  test('uses the current time when no clock is given', async () => {
    const { logger } = createCapturingLogger();
    const expired = approvalRequest({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    const postEphemeral = vi.fn(async (_params: PostEphemeralParams) => {});
    const service = createDecisionService({
      decisionStore: {
        getApprovalRequest: async () => ({ kind: 'found', request: expired }),
        confirmRejection: async () => Promise.reject(new Error('unexpected')),
        markNotified: async () => Promise.reject(new Error('unexpected'))
      },
      slackPoster: { postEphemeral, updateMessage: async () => Promise.reject(new Error('unexpected')) },
      approvers: { kind: 'anyone' },
      logger
    });

    expect(await service.handleDecision(press())).toBe('expired');
  });
});

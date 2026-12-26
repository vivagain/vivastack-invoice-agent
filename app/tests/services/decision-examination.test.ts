import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test } from 'vitest';
import type { DecisionTaskPayload } from '../../src/domain/slack-interaction.ts';
import {
  type ApprovalPayload,
  examineDecision,
  type RejectionPayload
} from '../../src/services/decision-examination.ts';
import {
  APPROVE_CODE,
  approvalRequest,
  CHANNEL_ID,
  EXPIRES_AT,
  PREVIEW_TS,
  REJECT_CODE,
  REQUEST_ID,
  sendState
} from '../approval-request-fixture.ts';

const APPROVER = 'U0000001';
const NOW = new Date(EXPIRES_AT.getTime() - 3_600_000);
const context = { approvers: { kind: 'users', userIds: [APPROVER] }, now: NOW } as const;
const base: Omit<DecisionTaskPayload, 'action' | 'code'> = {
  requestId: REQUEST_ID,
  userId: APPROVER,
  channelId: CHANNEL_ID,
  messageTs: PREVIEW_TS
};
const approve = (patch: Partial<ApprovalPayload> = {}): ApprovalPayload => ({
  ...base,
  action: 'approve',
  code: APPROVE_CODE,
  ...patch
});
const reject = (patch: Partial<RejectionPayload> = {}): RejectionPayload => ({
  ...base,
  action: 'reject',
  code: REJECT_CODE,
  ...patch
});
const found = (patch: Parameters<typeof approvalRequest>[0]) =>
  ({ kind: 'found', request: approvalRequest(patch) }) as const;

describe('examineDecision: the status of an approved request (PROCESSING)', () => {
  const processing = (send = sendState(), approvedBy: string | null = APPROVER) =>
    found({ status: 'PROCESSING', approvedBy, send });

  test('resumes the adding of the task when the same person presses approve before the sending starts', () => {
    expect(examineDecision(processing(), approve(), context)).toMatchObject({ kind: 'resume' });
  });

  test.each([
    ['another person', processing(), approve({ userId: 'U0000003' })],
    ['the reject button', processing(), reject()],
    ['a sending that has started', processing(sendState({ attempts: 1 })), approve()],
    ['a phase after the checking', processing(sendState({ phase: 'DRAFTED' })), approve()],
    ['a request that nobody approved', processing(sendState(), null), approve()],
    ['a request without the send state', processing(null as never), approve()]
  ])('only says that it is being processed for %s', (_name, lookup, payload) => {
    expect(examineDecision(lookup, payload as ApprovalPayload, context)).toMatchObject({
      kind: 'reply',
      reason: 'processing'
    });
  });

  test('says "sent" when the success is saved, whoever presses', () => {
    const lookup = processing(sendState({ phase: 'SENT_SAVED', attempts: 1 }));

    expect(examineDecision(lookup, approve(), context)).toMatchObject({ kind: 'reply', reason: 'sent' });
    expect(examineDecision(lookup, reject(), context)).toMatchObject({ kind: 'reply', reason: 'sent' });
  });

  test('still checks the code first, so that a stranger learns nothing', () => {
    expect(examineDecision(processing(), approve({ code: REJECT_CODE }), context)).toMatchObject({
      kind: 'reply',
      reason: 'invalid'
    });
  });

  test('resumes even when the person is no longer an approver or the 72 hours have passed (the approval is already saved)', () => {
    const late = {
      ...context,
      approvers: { kind: 'users', userIds: ['U0000009'] },
      now: new Date(EXPIRES_AT.getTime() + 1)
    } as const;

    expect(examineDecision(processing(), approve(), late)).toMatchObject({ kind: 'resume' });
  });
});

describe('examineDecision: types of the outcomes by the action', () => {
  test('proceeds with the action that was checked', () => {
    expect(examineDecision(found({}), approve(), context)).toMatchObject({ kind: 'proceed', action: 'approve' });
    expect(examineDecision(found({}), reject(), context)).toMatchObject({ kind: 'proceed', action: 'reject' });
  });

  test('never redisplays an approval, and never resumes a rejection', () => {
    const rejected = found({ status: 'REJECTED', approvedBy: APPROVER, notifiedAt: null });
    const resumable = found({ status: 'PROCESSING', approvedBy: APPROVER, send: sendState() });

    expect(examineDecision(rejected, approve(), context).kind).toBe('reply');
    expect(examineDecision(resumable, reject(), context).kind).toBe('reply');
    expect(examineDecision(rejected, reject(), context).kind).toBe('redisplay');
  });

  test('redisplays a rejection while either the notice or the record in the log is still missing, and not when both are done', () => {
    const done = Timestamp.fromDate(NOW);
    const base = { status: 'REJECTED', approvedBy: APPROVER } as const;

    const kinds = [
      { notifiedAt: null, logRecordedAt: null },
      { notifiedAt: done, logRecordedAt: null },
      { notifiedAt: null, logRecordedAt: done },
      { notifiedAt: done, logRecordedAt: done }
    ].map(patch => examineDecision(found({ ...base, ...patch }), reject(), context).kind);

    expect(kinds).toEqual(['redisplay', 'redisplay', 'redisplay', 'reply']);
  });

  test('leaves the status alone when nothing but the approver differs', () => {
    expect(
      examineDecision(found({ notifiedAt: Timestamp.fromDate(NOW) }), approve({ userId: 'U0000003' }), context)
    ).toMatchObject({
      reason: 'not_approver'
    });
  });
});

import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import {
  type ApprovalRequestDraft,
  ApprovalRequestSchema,
  createApprovalStore,
  createEventStore,
  createPrepareStore,
  FileStateSchemaError,
  LeaseLostError
} from '../../src/services/firestore.ts';
import { createFakeFirestore } from '../fake-firestore.ts';

describe('createEventStore (slack_events)', () => {
  const NOW = new Date('2026-12-24T01:00:00.000Z');

  test('claims a new slack event without storing text and sets a 30s lease', async () => {
    const { db, docs } = createFakeFirestore();
    const store = createEventStore(db, () => NOW);

    const result = await store.claimSlackEvent('Ev001', 'C0000001');

    expect(result).toEqual({ claimed: true, leaseToken: expect.any(String) });
    const saved = docs.get('slack_events/Ev001');
    expect(saved).toMatchObject({
      eventId: 'Ev001',
      channelId: 'C0000001',
      status: 'ENQUEUING',
      enqueueLeaseToken: result.claimed ? result.leaseToken : undefined
    });
    expect(saved?.text).toBeUndefined();
    expect(saved?.prepareState).toBeUndefined();
    expect(saved?.postAttempted).toBeUndefined();
    expect(saved?.replyMessageTs).toBeUndefined();
    expect((saved?.enqueueLeaseUntil as Timestamp | undefined)?.toDate()).toEqual(new Date('2026-12-24T01:00:30.000Z'));
  });

  test.each(['DONE', 'TERMINAL_FAILED', 'POST_UNKNOWN'] as const)(
    'returns already_handled when prepareState is %s',
    async prepareState => {
      const { db } = createFakeFirestore({
        'slack_events/Ev002': { eventId: 'Ev002', status: 'ENQUEUED', prepareState }
      });
      const store = createEventStore(db, () => NOW);

      const result = await store.claimSlackEvent('Ev002', 'C0000001');

      expect(result).toEqual({ claimed: false, reason: 'already_handled' });
    }
  );

  test('returns already_enqueued when status is ENQUEUED', async () => {
    const { db } = createFakeFirestore({
      'slack_events/Ev003': { eventId: 'Ev003', status: 'ENQUEUED' }
    });
    const store = createEventStore(db, () => NOW);

    const result = await store.claimSlackEvent('Ev003', 'C0000001');

    expect(result).toEqual({ claimed: false, reason: 'already_enqueued' });
  });

  test('returns enqueue_in_progress when status is ENQUEUING and lease is active', async () => {
    const { db } = createFakeFirestore({
      'slack_events/Ev004': {
        eventId: 'Ev004',
        status: 'ENQUEUING',
        enqueueLeaseToken: 'tok-1',
        enqueueLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:00:10.000Z'))
      }
    });
    const store = createEventStore(db, () => NOW);

    const result = await store.claimSlackEvent('Ev004', 'C0000001');

    expect(result).toEqual({ claimed: false, reason: 'enqueue_in_progress' });
  });

  test.each([
    [
      'expired ENQUEUING',
      {
        eventId: 'Ev005',
        status: 'ENQUEUING',
        enqueueLeaseToken: 'old-tok',
        enqueueLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:00:00.000Z')),
        prepareState: 'RUNNING',
        postAttempted: false,
        replyMessageTs: '1700.001'
      }
    ],
    [
      'FAILED',
      {
        eventId: 'Ev005',
        status: 'FAILED',
        enqueueLeaseToken: null,
        enqueueLeaseUntil: null,
        prepareState: 'RUNNING',
        postAttempted: false,
        replyMessageTs: '1700.002'
      }
    ]
  ])('re-claims %s event and preserves prepareState/postAttempted/replyMessageTs', async (_label, initial) => {
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev005': initial });
    const store = createEventStore(db, () => NOW);

    const result = await store.claimSlackEvent('Ev005', 'C0000001');

    expect(result).toEqual({ claimed: true, leaseToken: expect.any(String) });
    if (!result.claimed) throw new Error('expected claim');
    expect(result.leaseToken).not.toBe('old-tok');
    const saved = docs.get('slack_events/Ev005');
    expect(saved).toMatchObject({
      status: 'ENQUEUING',
      enqueueLeaseToken: result.leaseToken,
      prepareState: initial.prepareState,
      postAttempted: initial.postAttempted,
      replyMessageTs: initial.replyMessageTs
    });
  });

  test('markEventEnqueued updates only when status is ENQUEUING and leaseToken matches', async () => {
    const { db, docs } = createFakeFirestore({
      'slack_events/Ev006': {
        eventId: 'Ev006',
        status: 'ENQUEUING',
        enqueueLeaseToken: 'tok-valid',
        enqueueLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:00:30.000Z')),
        postAttempted: false
      }
    });
    const store = createEventStore(db, () => NOW);

    await expect(store.markEventEnqueued('Ev006', 'tok-wrong')).resolves.toBe(false);
    expect(docs.get('slack_events/Ev006')?.status).toBe('ENQUEUING');

    await expect(store.markEventEnqueued('Ev006', 'tok-valid')).resolves.toBe(true);
    expect(docs.get('slack_events/Ev006')).toMatchObject({
      status: 'ENQUEUED',
      enqueueLeaseToken: null,
      enqueueLeaseUntil: null,
      postAttempted: false
    });
    await expect(store.markEventEnqueued('Ev006', 'tok-valid')).resolves.toBe(false);
  });

  test('markEventFailed updates only when status is ENQUEUING and leaseToken matches', async () => {
    const { db, docs } = createFakeFirestore({
      'slack_events/Ev007': {
        eventId: 'Ev007',
        status: 'ENQUEUING',
        enqueueLeaseToken: 'tok-valid',
        enqueueLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:00:30.000Z'))
      }
    });
    const store = createEventStore(db, () => NOW);

    await expect(store.markEventFailed('Ev007', 'tok-stale')).resolves.toBe(false);
    expect(docs.get('slack_events/Ev007')?.status).toBe('ENQUEUING');

    await expect(store.markEventFailed('Ev007', 'tok-valid')).resolves.toBe(true);
    expect(docs.get('slack_events/Ev007')).toMatchObject({
      status: 'FAILED',
      enqueueLeaseToken: null,
      enqueueLeaseUntil: null
    });
    await expect(store.markEventFailed('Ev007', 'tok-valid')).resolves.toBe(false);
  });

  test.each(['', '__reserved__', 'bad/id', 'x'.repeat(129)])('rejects invalid eventId %j', async badId => {
    const { db } = createFakeFirestore();
    const store = createEventStore(db, () => NOW);

    await expect(store.claimSlackEvent(badId, 'C0000001')).rejects.toThrow();
    await expect(store.markEventEnqueued(badId, 'tok')).rejects.toThrow();
    await expect(store.markEventFailed(badId, 'tok')).rejects.toThrow();
  });

  test('close terminates the Firestore client', async () => {
    const { db, terminate } = createFakeFirestore();
    const store = createEventStore(db, () => NOW);

    await store.close();

    expect(terminate).toHaveBeenCalledTimes(1);
  });

  test('passes maxAttempts: 2 to db.runTransaction and clears timeout timer on completion', async () => {
    const { db, txOptionsHistory } = createFakeFirestore();
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const store = createEventStore(db, () => NOW);

    await store.claimSlackEvent('EvMaxAtt', 'C0000001');

    expect(txOptionsHistory).toEqual([{ maxAttempts: 2 }]);
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });

  test('rejects when Firestore transaction exceeds transactionTimeoutMs', async () => {
    const { db } = createFakeFirestore({}, { txDelayMs: 100 });
    const store = createEventStore(db, { clock: () => NOW, transactionTimeoutMs: 20 });

    await expect(store.claimSlackEvent('EvTimeout1', 'C0000001')).rejects.toThrow(/timeout/i);
    await expect(store.markEventEnqueued('EvTimeout2', 'tok')).rejects.toThrow(/timeout/i);
    await expect(store.markEventFailed('EvTimeout3', 'tok')).rejects.toThrow(/timeout/i);
  });

  test.each([
    ['postAttempted is true', { eventId: 'EvClosed', status: 'FAILED', postAttempted: true }],
    ['status is undefined', { eventId: 'EvClosed' }],
    ['status is unknown', { eventId: 'EvClosed', status: 'SOMETHING_ELSE' }]
  ])('fails closed with already_handled when %s', async (_label, doc) => {
    const { db } = createFakeFirestore({ 'slack_events/EvClosed': doc });
    const store = createEventStore(db, () => NOW);

    const result = await store.claimSlackEvent('EvClosed', 'C0000001');

    expect(result).toEqual({ claimed: false, reason: 'already_handled' });
  });
});

describe('createPrepareStore (prepare lease & POST_UNKNOWN)', () => {
  const NOW = new Date('2026-12-24T01:00:00.000Z');

  test('claims prepare lease for ENQUEUED event with 240s TTL without storing text', async () => {
    const { db, docs } = createFakeFirestore({
      'slack_events/EvP01': { eventId: 'EvP01', channelId: 'C0000001', status: 'ENQUEUED' }
    });
    const store = createPrepareStore(db, () => NOW);

    const result = await store.claimPrepare('EvP01');

    expect(result).toEqual({ claimed: true, leaseToken: expect.any(String) });
    if (!result.claimed) throw new Error('expected claimed');
    const saved = docs.get('slack_events/EvP01');
    expect(saved).toMatchObject({
      eventId: 'EvP01',
      status: 'ENQUEUED',
      prepareState: 'RUNNING',
      prepareLeaseToken: result.leaseToken
    });
    expect(saved?.text).toBeUndefined();
    expect((saved?.prepareLeaseUntil as Timestamp | undefined)?.toDate()).toEqual(new Date('2026-12-24T01:04:00.000Z'));
  });

  test('creates RUNNING lease when slack_events document does not exist yet', async () => {
    const { db, docs } = createFakeFirestore();
    const store = createPrepareStore(db, () => NOW);

    const result = await store.claimPrepare('EvPNew');

    expect(result).toEqual({ claimed: true, leaseToken: expect.any(String) });
    expect(docs.get('slack_events/EvPNew')?.prepareState).toBe('RUNNING');
  });

  test.each(['DONE', 'TERMINAL_FAILED', 'POST_UNKNOWN'] as const)(
    'returns already_handled when prepareState is %s',
    async prepareState => {
      const { db } = createFakeFirestore({
        'slack_events/EvP02': { eventId: 'EvP02', status: 'ENQUEUED', prepareState }
      });
      const store = createPrepareStore(db, () => NOW);

      await expect(store.claimPrepare('EvP02')).resolves.toEqual({ claimed: false, reason: 'already_handled' });
    }
  );

  test('transitions to POST_UNKNOWN and returns post_ambiguous when postAttempted is true', async () => {
    const { db, docs } = createFakeFirestore({
      'slack_events/EvP03': {
        eventId: 'EvP03',
        status: 'ENQUEUED',
        prepareState: 'RUNNING',
        prepareLeaseToken: 'old-tok',
        prepareLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T00:59:00.000Z')),
        postAttempted: true
      }
    });
    const store = createPrepareStore(db, () => NOW);

    const result = await store.claimPrepare('EvP03');

    expect(result).toEqual({ claimed: false, reason: 'post_ambiguous' });
    expect(docs.get('slack_events/EvP03')).toMatchObject({
      prepareState: 'POST_UNKNOWN',
      prepareLeaseToken: null,
      prepareLeaseUntil: null,
      postAttempted: true
    });
  });

  test('returns in_progress when prepareState is RUNNING and lease is active', async () => {
    const { db } = createFakeFirestore({
      'slack_events/EvP04': {
        eventId: 'EvP04',
        status: 'ENQUEUED',
        prepareState: 'RUNNING',
        prepareLeaseToken: 'tok-active',
        prepareLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:02:00.000Z'))
      }
    });
    const store = createPrepareStore(db, () => NOW);

    await expect(store.claimPrepare('EvP04')).resolves.toEqual({ claimed: false, reason: 'in_progress' });
  });

  test.each([
    [
      'expired RUNNING',
      {
        eventId: 'EvP05',
        status: 'ENQUEUED',
        prepareState: 'RUNNING',
        prepareLeaseToken: 'old-tok',
        prepareLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:00:00.000Z'))
      }
    ],
    [
      'RETRYABLE_FAILED',
      {
        eventId: 'EvP05',
        status: 'ENQUEUED',
        prepareState: 'RETRYABLE_FAILED',
        prepareLeaseToken: null,
        prepareLeaseUntil: null
      }
    ]
  ])('re-claims %s document with a fresh prepareLeaseToken', async (_label, doc) => {
    const { db, docs } = createFakeFirestore({ 'slack_events/EvP05': doc });
    const store = createPrepareStore(db, () => NOW);

    const result = await store.claimPrepare('EvP05');

    expect(result).toEqual({ claimed: true, leaseToken: expect.any(String) });
    if (!result.claimed) throw new Error('expected claimed');
    expect(result.leaseToken).not.toBe('old-tok');
    expect(docs.get('slack_events/EvP05')).toMatchObject({
      prepareState: 'RUNNING',
      prepareLeaseToken: result.leaseToken
    });
  });

  test('validates leaseToken and state on markPostAttempted, clearPostAttempted, releasePrepareForRetry, markPrepareDone, and markPostUnknown', async () => {
    const { db, docs } = createFakeFirestore({
      'slack_events/EvP06': { eventId: 'EvP06', status: 'ENQUEUED' }
    });
    const store = createPrepareStore(db, () => NOW);
    const claim = await store.claimPrepare('EvP06');
    if (!claim.claimed) throw new Error('expected claimed');
    const token = claim.leaseToken;

    await expect(store.markPostAttempted('EvP06', 'wrong-tok')).rejects.toBeInstanceOf(LeaseLostError);
    await store.markPostAttempted('EvP06', token);
    expect(docs.get('slack_events/EvP06')?.postAttempted).toBe(true);

    // postAttempted === true の再呼び出しは LeaseLostError
    await expect(store.markPostAttempted('EvP06', token)).rejects.toBeInstanceOf(LeaseLostError);

    await expect(store.clearPostAttempted('EvP06', 'wrong-tok')).rejects.toBeInstanceOf(LeaseLostError);
    await store.clearPostAttempted('EvP06', token);
    expect(docs.get('slack_events/EvP06')?.postAttempted).toBe(false);

    await expect(store.releasePrepareForRetry('EvP06', 'wrong-tok')).rejects.toBeInstanceOf(LeaseLostError);
    await store.releasePrepareForRetry('EvP06', token);
    expect(docs.get('slack_events/EvP06')).toMatchObject({
      prepareState: 'RETRYABLE_FAILED',
      prepareLeaseToken: null,
      prepareLeaseUntil: null
    });

    // RUNNING でない状態での更新はすべて LeaseLostError
    await expect(store.markPrepareDone('EvP06', token)).rejects.toBeInstanceOf(LeaseLostError);
    await expect(store.markPostUnknown('EvP06', token)).rejects.toBeInstanceOf(LeaseLostError);

    // 再取得して DONE へ
    const claim2 = await store.claimPrepare('EvP06');
    if (!claim2.claimed) throw new Error('expected second claim');
    await store.markPostAttempted('EvP06', claim2.leaseToken);
    await store.markPrepareDone('EvP06', claim2.leaseToken, { state: 'DONE', replyMessageTs: '1700.999' });
    expect(docs.get('slack_events/EvP06')).toMatchObject({
      prepareState: 'DONE',
      prepareLeaseToken: null,
      prepareLeaseUntil: null,
      replyMessageTs: '1700.999'
    });
  });

  test('markPostUnknown transitions RUNNING event to POST_UNKNOWN and rejects stale token', async () => {
    const { db, docs } = createFakeFirestore({
      'slack_events/EvP07': { eventId: 'EvP07', status: 'ENQUEUED' }
    });
    const store = createPrepareStore(db, () => NOW);
    const claim = await store.claimPrepare('EvP07');
    if (!claim.claimed) throw new Error('expected claimed');

    await store.markPostAttempted('EvP07', claim.leaseToken);
    await expect(store.markPostUnknown('EvP07', 'stale-tok')).rejects.toBeInstanceOf(LeaseLostError);
    await store.markPostUnknown('EvP07', claim.leaseToken);
    expect(docs.get('slack_events/EvP07')).toMatchObject({
      prepareState: 'POST_UNKNOWN',
      prepareLeaseToken: null,
      prepareLeaseUntil: null,
      postAttempted: true
    });
  });

  test('returns in_progress without mutating lease when RUNNING lease is active even if postAttempted is true', async () => {
    const { db, docs } = createFakeFirestore({
      'slack_events/EvP08': {
        eventId: 'EvP08',
        status: 'ENQUEUED',
        prepareState: 'RUNNING',
        prepareLeaseToken: 'active-tok',
        prepareLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:02:00.000Z')),
        postAttempted: true
      }
    });
    const store = createPrepareStore(db, () => NOW);

    const result = await store.claimPrepare('EvP08');

    expect(result).toEqual({ claimed: false, reason: 'in_progress' });
    expect(docs.get('slack_events/EvP08')).toMatchObject({
      prepareState: 'RUNNING',
      prepareLeaseToken: 'active-tok',
      postAttempted: true
    });
  });

  test.each([
    ['unknown prepareState', { eventId: 'EvP09', status: 'ENQUEUED', prepareState: 'CORRUPTED' }],
    ['non-string prepareState', { eventId: 'EvP09', status: 'ENQUEUED', prepareState: 123 }],
    ['non-boolean postAttempted', { eventId: 'EvP09', status: 'ENQUEUED', postAttempted: 'true' }],
    ['RUNNING missing prepareLeaseUntil', { eventId: 'EvP09', status: 'ENQUEUED', prepareState: 'RUNNING' }],
    [
      'RUNNING with invalid prepareLeaseUntil',
      { eventId: 'EvP09', status: 'ENQUEUED', prepareState: 'RUNNING', prepareLeaseUntil: 'invalid' }
    ]
  ])('fails closed with already_handled when %s', async (_label, doc) => {
    const { db } = createFakeFirestore({ 'slack_events/EvP09': doc });
    const store = createPrepareStore(db, () => NOW);

    await expect(store.claimPrepare('EvP09')).resolves.toEqual({ claimed: false, reason: 'already_handled' });
  });

  test('updateWithLease throws LeaseLostError when document does not exist', async () => {
    const { db } = createFakeFirestore();
    const store = createPrepareStore(db, () => NOW);

    await expect(store.markPostAttempted('EvMissing', 'tok')).rejects.toBeInstanceOf(LeaseLostError);
    await expect(store.markPrepareDone('EvMissing', 'tok')).rejects.toBeInstanceOf(LeaseLostError);
  });
});

describe('createApprovalStore (file_states / approval_requests)', () => {
  const NOW = new Date('2026-12-24T01:00:00.000Z');
  const RUNNING_EVENT = {
    eventId: 'Ev9',
    prepareState: 'RUNNING',
    prepareLeaseToken: 'L1',
    prepareLeaseUntil: Timestamp.fromDate(new Date('2026-12-24T01:04:00.000Z')),
    postAttempted: false
  };
  const DRAFT: ApprovalRequestDraft = {
    requestId: 'Ev9',
    eventId: 'Ev9',
    channelId: 'C0000001',
    threadTs: '1700000000.000100',
    requestedBy: 'U0000001',
    customer: {
      customerId: 'CLS',
      companyName: 'Example Co',
      contactName: 'Taro',
      toEmails: ['to@example.com'],
      ccEmails: []
    },
    targetMonth: '2026-10',
    files: [
      {
        fileId: 'f1',
        fileName: 'VS26-1031-01_CLS.pdf',
        webViewLink: 'https://drive.google.com/file/d/f1/view',
        invoiceKey: '26-1031-1_cls',
        sha256: 'c'.repeat(64),
        sendHistory: 'unsent',
        alreadySent: false,
        lastSentAt: null,
        lastSendStatus: null,
        lastFileId: null,
        lastRequestId: null,
        lastShareStatus: null,
        lastShareExpiresAt: null,
        shareStatus: 'PRIVATE',
        shareExpiresAt: null,
        otherRevokeFailed: false
      }
    ],
    previewEstimatedExpiresAt: '2027-01-23'
  };
  const validFileState = {
    fileId: 'f1',
    fileName: 'VS26-1031-01_CLS.pdf',
    lastSentAt: Timestamp.fromDate(new Date('2026-11-01T00:00:00.000Z')),
    lastSendStatus: 'SENT',
    shareStatus: 'REVOKE_FAILED',
    shareExpiresAt: '2026-12-01',
    revokedAt: null,
    lastRequestId: 'Prev1',
    invoiceKey: '26-1031-1_cls',
    lastSentSha256: 'a'.repeat(64)
  };

  test('getFileStates makes no Firestore call for an empty list', async () => {
    const { db, getAllCalls } = createFakeFirestore();

    const states = await createApprovalStore(db, () => NOW).getFileStates([]);

    expect(states.size).toBe(0);
    expect(getAllCalls).toEqual([]);
  });

  test('getFileStates reads unique ids in one batch and returns only existing documents', async () => {
    const { db, getAllCalls } = createFakeFirestore({ 'file_states/f1': validFileState });

    const states = await createApprovalStore(db, () => NOW).getFileStates(['f1', 'f2', 'f1']);

    expect(getAllCalls).toEqual([['file_states/f1', 'file_states/f2']]);
    expect([...states.keys()]).toEqual(['f1']);
    expect(states.get('f1')).toMatchObject({ lastSendStatus: 'SENT', shareStatus: 'REVOKE_FAILED' });
  });

  test.each([
    ['unknown lastSendStatus', { ...validFileState, lastSendStatus: 'MAYBE' }],
    ['unknown shareStatus', { ...validFileState, shareStatus: 'OPEN' }],
    ['non-Timestamp lastSentAt', { ...validFileState, lastSentAt: '2026-11-01' }],
    ['non-JST-date shareExpiresAt', { ...validFileState, shareExpiresAt: '2026/12/01' }],
    ['non-existent shareExpiresAt', { ...validFileState, shareExpiresAt: '2026-02-30' }],
    ['fileId differing from the document id', { ...validFileState, fileId: 'f2' }],
    ['missing shareStatus', { ...validFileState, shareStatus: undefined }],
    ['missing invoiceKey', { ...validFileState, invoiceKey: undefined }],
    ['invoiceKey with an uppercase code', { ...validFileState, invoiceKey: '26-1031-1_CLS' }],
    ['invoiceKey with a 16-digit sequence number', { ...validFileState, invoiceKey: '26-1031-1234567890123456_cls' }],
    ['missing lastSentSha256', { ...validFileState, lastSentSha256: undefined }],
    ['uppercase lastSentSha256', { ...validFileState, lastSentSha256: 'A'.repeat(64) }],
    ['short lastSentSha256', { ...validFileState, lastSentSha256: 'abc' }],
    ['a send status without lastSentAt', { ...validFileState, lastSentAt: null }],
    ['a send status without lastSentSha256', { ...validFileState, lastSentSha256: null }],
    ['a send status without lastRequestId', { ...validFileState, lastRequestId: null }]
  ])('getFileStates fails closed with FileStateSchemaError on %s', async (_name, doc) => {
    const { db } = createFakeFirestore({ 'file_states/f1': doc });

    await expect(createApprovalStore(db, () => NOW).getFileStates(['f1'])).rejects.toBeInstanceOf(FileStateSchemaError);
  });

  test('getFileStates accepts a never-sent document (all send fields null)', async () => {
    const never = {
      ...validFileState,
      lastSentAt: null,
      lastSendStatus: null,
      lastSentSha256: null,
      lastRequestId: null
    };
    const { db } = createFakeFirestore({ 'file_states/f1': never });

    const states = await createApprovalStore(db, () => NOW).getFileStates(['f1']);

    expect(states.get('f1')).toMatchObject({ lastSendStatus: null, lastSentSha256: null });
  });

  test('getFileStates rejects unsafe Drive file ids without reading Firestore', async () => {
    const { db, getAllCalls } = createFakeFirestore();

    await expect(createApprovalStore(db, () => NOW).getFileStates(['a/b'])).rejects.toBeInstanceOf(
      FileStateSchemaError
    );
    expect(getAllCalls).toEqual([]);
  });

  test('getFileStates times out instead of hanging', async () => {
    const { db } = createFakeFirestore();
    (db as unknown as { getAll: () => Promise<never> }).getAll = () => new Promise(() => {});

    await expect(
      createApprovalStore(db, { clock: () => NOW, transactionTimeoutMs: 10 }).getFileStates(['f1'])
    ).rejects.toThrow(/timeout/i);
  });

  describe('ApprovalRequestSchema files[] (own file vs. last send)', () => {
    const NOW_TS = Timestamp.fromDate(NOW);
    const stored = (filePatch: Record<string, unknown>) => ({
      ...DRAFT,
      status: 'PENDING',
      previewMessageTs: '1700000001.000100',
      approvedBy: null,
      createdAt: NOW_TS,
      expiresAt: NOW_TS,
      updatedAt: NOW_TS,
      files: [{ ...DRAFT.files[0], ...filePatch }]
    });

    test('accepts a correction whose last send was another file, keeping own and last share states apart', () => {
      const parsed = ApprovalRequestSchema.safeParse(
        stored({
          sendHistory: 'correction',
          alreadySent: true,
          lastSentAt: NOW_TS,
          lastSendStatus: 'SENT',
          lastFileId: 'old',
          lastRequestId: 'Prev1',
          lastShareStatus: 'PUBLIC',
          lastShareExpiresAt: '2026-12-01',
          shareStatus: 'REVOKE_FAILED',
          shareExpiresAt: null,
          otherRevokeFailed: true
        })
      );
      expect(parsed.success).toBe(true);
    });

    test.each([
      ['an unknown sendHistory', { sendHistory: 'resent' }],
      ['a missing sha256', { sha256: undefined }],
      ['a short sha256', { sha256: 'abc' }],
      ['a missing invoiceKey', { invoiceKey: undefined }],
      ['an unknown lastShareStatus', { lastShareStatus: 'OPEN' }],
      ['a missing otherRevokeFailed', { otherRevokeFailed: undefined }],
      ['a non-boolean otherRevokeFailed', { otherRevokeFailed: 'yes' }]
    ])('rejects %s', (_name, patch) => {
      expect(ApprovalRequestSchema.safeParse(stored(patch)).success).toBe(false);
    });
  });

  describe('findFileStatesByInvoiceKeys (D5)', () => {
    const keyDoc = (id: string, invoiceKey: string) => ({ ...validFileState, fileId: id, invoiceKey });

    test('makes no Firestore call for an empty list', async () => {
      const { db, queryCalls } = createFakeFirestore();

      const found = await createApprovalStore(db, () => NOW).findFileStatesByInvoiceKeys([]);

      expect(found).toEqual([]);
      expect(queryCalls).toEqual([]);
    });

    test('finds documents of any file id by one `in` query on invoiceKey, including a renamed copy of the same invoice', async () => {
      const { db, queryCalls } = createFakeFirestore({
        'file_states/old': keyDoc('old', '26-1031-1_cls'),
        'file_states/other': keyDoc('other', '26-1031-2_cls')
      });

      const found = await createApprovalStore(db, () => NOW).findFileStatesByInvoiceKeys([
        '26-1031-1_cls',
        '26-1031-1_cls'
      ]);

      expect(found.map(f => f.fileId)).toEqual(['old']);
      expect(queryCalls).toEqual([
        { collection: 'file_states', field: 'invoiceKey', op: 'in', values: ['26-1031-1_cls'] }
      ]);
    });

    test('splits 31 unique keys into two queries of 30 and 1 (Firestore allows 30 values per in)', async () => {
      const keys = Array.from({ length: 31 }, (_, i) => `26-1031-${i + 1}_cls`);
      const { db, queryCalls } = createFakeFirestore({
        'file_states/first': keyDoc('first', keys[0] as string),
        'file_states/last': keyDoc('last', keys[30] as string)
      });

      const found = await createApprovalStore(db, () => NOW).findFileStatesByInvoiceKeys(keys);

      expect(queryCalls.map(q => q.values.length)).toEqual([30, 1]);
      expect(found.map(f => f.fileId).sort()).toEqual(['first', 'last']);
    });

    test('fails closed with FileStateSchemaError when a found document breaks the contract or its id', async () => {
      const broken = createFakeFirestore({ 'file_states/a': { ...keyDoc('a', '26-1031-1_cls'), shareStatus: 'OPEN' } });
      const wrongId = createFakeFirestore({ 'file_states/a': keyDoc('b', '26-1031-1_cls') });

      await expect(
        createApprovalStore(broken.db, () => NOW).findFileStatesByInvoiceKeys(['26-1031-1_cls'])
      ).rejects.toBeInstanceOf(FileStateSchemaError);
      await expect(
        createApprovalStore(wrongId.db, () => NOW).findFileStatesByInvoiceKeys(['26-1031-1_cls'])
      ).rejects.toBeInstanceOf(FileStateSchemaError);
    });

    test('rejects a malformed key without querying Firestore', async () => {
      const { db, queryCalls } = createFakeFirestore();

      await expect(
        createApprovalStore(db, () => NOW).findFileStatesByInvoiceKeys(['26-1031-1_CLS'])
      ).rejects.toBeInstanceOf(FileStateSchemaError);
      expect(queryCalls).toEqual([]);
    });

    test('times out instead of hanging', async () => {
      const { db } = createFakeFirestore();
      (db as unknown as { collection: () => unknown }).collection = () => ({
        where: () => ({ get: () => new Promise(() => {}) })
      });

      await expect(
        createApprovalStore(db, { clock: () => NOW, transactionTimeoutMs: 10 }).findFileStatesByInvoiceKeys([
          '26-1031-1_cls'
        ])
      ).rejects.toThrow(/timeout/i);
    });
  });

  test('beginApprovalPosting creates a POSTING request and sets postAttempted atomically', async () => {
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev9': RUNNING_EVENT });

    await createApprovalStore(db, () => NOW).beginApprovalPosting({
      eventId: 'Ev9',
      leaseToken: 'L1',
      request: DRAFT
    });

    const request = docs.get('approval_requests/Ev9');
    expect(request).toMatchObject({
      requestId: 'Ev9',
      eventId: 'Ev9',
      status: 'POSTING',
      previewMessageTs: null,
      approvedBy: null,
      targetMonth: '2026-10',
      previewEstimatedExpiresAt: '2027-01-23'
    });
    expect((request?.createdAt as Timestamp | undefined)?.toDate()).toEqual(NOW);
    expect((request?.expiresAt as Timestamp | undefined)?.toDate()).toEqual(new Date('2026-12-27T01:00:00.000Z'));
    expect(docs.get('slack_events/Ev9')).toMatchObject({ postAttempted: true, prepareState: 'RUNNING' });
  });

  test.each([
    ['lease token mismatch', { ...RUNNING_EVENT, prepareLeaseToken: 'other' }],
    ['postAttempted already true', { ...RUNNING_EVENT, postAttempted: true }],
    ['not RUNNING', { ...RUNNING_EVENT, prepareState: 'POST_UNKNOWN' }]
  ])('beginApprovalPosting throws LeaseLostError and writes nothing on %s', async (_name, event) => {
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev9': event });

    await expect(
      createApprovalStore(db, () => NOW).beginApprovalPosting({ eventId: 'Ev9', leaseToken: 'L1', request: DRAFT })
    ).rejects.toBeInstanceOf(LeaseLostError);

    expect(docs.has('approval_requests/Ev9')).toBe(false);
    expect(docs.get('slack_events/Ev9')).toEqual(event);
  });

  test('beginApprovalPosting overwrites a leftover POSTING request when a retry follows a definite rejection', async () => {
    const leftover = { ...DRAFT, status: 'POSTING', previewMessageTs: null, threadTs: '1.1' };
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev9': RUNNING_EVENT, 'approval_requests/Ev9': leftover });

    await createApprovalStore(db, () => NOW).beginApprovalPosting({ eventId: 'Ev9', leaseToken: 'L1', request: DRAFT });

    expect(docs.get('approval_requests/Ev9')).toMatchObject({ status: 'POSTING', threadTs: '1700000000.000100' });
  });

  test('beginApprovalPosting never overwrites a request that already left POSTING', async () => {
    const pending = { ...DRAFT, status: 'PENDING', previewMessageTs: '1700000001.000100' };
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev9': RUNNING_EVENT, 'approval_requests/Ev9': pending });

    await expect(
      createApprovalStore(db, () => NOW).beginApprovalPosting({ eventId: 'Ev9', leaseToken: 'L1', request: DRAFT })
    ).rejects.toBeInstanceOf(LeaseLostError);

    expect(docs.get('approval_requests/Ev9')).toEqual(pending);
    expect(docs.get('slack_events/Ev9')).toEqual(RUNNING_EVENT);
  });

  test('beginApprovalPosting rejects a request whose ids differ from the Slack event id', async () => {
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev9': RUNNING_EVENT });

    await expect(
      createApprovalStore(db, () => NOW).beginApprovalPosting({
        eventId: 'Ev9',
        leaseToken: 'L1',
        request: { ...DRAFT, requestId: 'Other' }
      })
    ).rejects.toThrow(/must equal/);
    expect(docs.has('approval_requests/Other')).toBe(false);
  });

  test.each([
    ['targetMonth with month 13', { targetMonth: '2026-13' }],
    ['targetMonth with month 00', { targetMonth: '2026-00' }],
    ['non-existent previewEstimatedExpiresAt', { previewEstimatedExpiresAt: '2027-02-30' }]
  ])('beginApprovalPosting rejects %s and writes nothing', async (_name, patch) => {
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev9': RUNNING_EVENT });

    await expect(
      createApprovalStore(db, () => NOW).beginApprovalPosting({
        eventId: 'Ev9',
        leaseToken: 'L1',
        request: { ...DRAFT, ...patch }
      })
    ).rejects.toThrow();
    expect(docs.has('approval_requests/Ev9')).toBe(false);
    expect(docs.get('slack_events/Ev9')).toEqual(RUNNING_EVENT);
  });

  test('beginApprovalPosting rejects a request id that is not a safe document id', async () => {
    const { db } = createFakeFirestore({ 'slack_events/Ev9': RUNNING_EVENT });

    await expect(
      createApprovalStore(db, () => NOW).beginApprovalPosting({
        eventId: '__bad__',
        leaseToken: 'L1',
        request: { ...DRAFT, requestId: '__bad__', eventId: '__bad__' }
      })
    ).rejects.toThrow(/Invalid eventId/);
  });

  test('saveApprovalPreview moves the request to PENDING and the event to DONE in one transaction', async () => {
    const posting = { ...DRAFT, status: 'POSTING', previewMessageTs: null };
    const { db, docs } = createFakeFirestore({
      'slack_events/Ev9': { ...RUNNING_EVENT, postAttempted: true },
      'approval_requests/Ev9': posting
    });

    await createApprovalStore(db, () => NOW).saveApprovalPreview({
      eventId: 'Ev9',
      leaseToken: 'L1',
      requestId: 'Ev9',
      previewMessageTs: '1700000001.000100'
    });

    expect(docs.get('approval_requests/Ev9')).toMatchObject({
      status: 'PENDING',
      previewMessageTs: '1700000001.000100'
    });
    expect(docs.get('slack_events/Ev9')).toMatchObject({
      prepareState: 'DONE',
      prepareLeaseToken: null,
      prepareLeaseUntil: null,
      replyMessageTs: '1700000001.000100',
      postAttempted: true
    });
  });

  test.each([
    ['lease token mismatch', { ...RUNNING_EVENT, postAttempted: true, prepareLeaseToken: 'other' }, 'POSTING'],
    ['request not POSTING', { ...RUNNING_EVENT, postAttempted: true }, 'PENDING']
  ])('saveApprovalPreview throws LeaseLostError and changes nothing on %s', async (_name, event, status) => {
    const request = { ...DRAFT, status, previewMessageTs: null };
    const { db, docs } = createFakeFirestore({ 'slack_events/Ev9': event, 'approval_requests/Ev9': request });

    await expect(
      createApprovalStore(db, () => NOW).saveApprovalPreview({
        eventId: 'Ev9',
        leaseToken: 'L1',
        requestId: 'Ev9',
        previewMessageTs: '1700000001.000100'
      })
    ).rejects.toBeInstanceOf(LeaseLostError);

    expect(docs.get('approval_requests/Ev9')).toEqual(request);
    expect(docs.get('slack_events/Ev9')).toEqual(event);
  });

  test('saveApprovalPreview throws LeaseLostError when either document is missing', async () => {
    const { db } = createFakeFirestore({ 'slack_events/Ev9': { ...RUNNING_EVENT, postAttempted: true } });

    await expect(
      createApprovalStore(db, () => NOW).saveApprovalPreview({
        eventId: 'Ev9',
        leaseToken: 'L1',
        requestId: 'Ev9',
        previewMessageTs: '1700000001.000100'
      })
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  describe('saveApprovalPreview idempotency (a timed-out first attempt may still have committed)', () => {
    const TS = '1700000001.000100';
    const saved = () => ({
      'slack_events/Ev9': {
        ...RUNNING_EVENT,
        postAttempted: true,
        prepareState: 'DONE',
        prepareLeaseToken: null,
        prepareLeaseUntil: null,
        replyMessageTs: TS
      },
      'approval_requests/Ev9': { ...DRAFT, status: 'PENDING', previewMessageTs: TS }
    });
    const save = (db: Parameters<typeof createApprovalStore>[0], previewMessageTs = TS) =>
      createApprovalStore(db, () => NOW).saveApprovalPreview({
        eventId: 'Ev9',
        leaseToken: 'L1',
        requestId: 'Ev9',
        previewMessageTs
      });

    test('succeeds without writing when the same preview ts is already saved', async () => {
      const { db, docs } = createFakeFirestore(saved());
      const before = structuredClone([...docs.entries()]);

      await expect(save(db)).resolves.toBeUndefined();

      expect([...docs.entries()]).toEqual(before);
    });

    test.each([
      ['a different ts is requested', saved(), '1700000009.000900'],
      [
        'the event holds a different reply ts',
        { ...saved(), 'slack_events/Ev9': { ...saved()['slack_events/Ev9'], replyMessageTs: 'other' } },
        TS
      ],
      [
        'the request holds a different preview ts',
        { ...saved(), 'approval_requests/Ev9': { ...DRAFT, status: 'PENDING', previewMessageTs: 'other' } },
        TS
      ],
      [
        'the request is no longer PENDING',
        { ...saved(), 'approval_requests/Ev9': { ...DRAFT, status: 'PROCESSING', previewMessageTs: TS } },
        TS
      ],
      [
        'the event is not DONE',
        { ...saved(), 'slack_events/Ev9': { ...saved()['slack_events/Ev9'], prepareState: 'TERMINAL_FAILED' } },
        TS
      ]
    ])('still throws LeaseLostError when %s', async (_name, initial, ts) => {
      const { db, docs } = createFakeFirestore(initial);
      const before = structuredClone([...docs.entries()]);

      await expect(save(db, ts)).rejects.toBeInstanceOf(LeaseLostError);

      expect([...docs.entries()]).toEqual(before);
    });
  });
});

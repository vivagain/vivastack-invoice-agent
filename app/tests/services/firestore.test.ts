import { type Firestore, Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import { createEventStore, createPrepareStore, LeaseLostError } from '../../src/services/firestore.ts';

type StoredDoc = Record<string, unknown>;

function createFakeFirestore(initialDocs: Record<string, StoredDoc> = {}, options: { txDelayMs?: number } = {}) {
  const docs = new Map<string, StoredDoc>(Object.entries(initialDocs).map(([k, v]) => [k, { ...v }]));
  const terminate = vi.fn(async () => {});
  const txOptionsHistory: unknown[] = [];

  const makeDocRef = (path: string) => ({ path });

  const db = {
    collection: (name: string) => ({
      doc: (id: string) => makeDocRef(`${name}/${id}`)
    }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>, txOptions?: unknown): Promise<T> => {
      txOptionsHistory.push(txOptions);
      if (options.txDelayMs !== undefined) {
        await new Promise(resolve => setTimeout(resolve, options.txDelayMs));
      }
      const staged = new Map<string, StoredDoc>();
      const tx = {
        get: async (ref: { path: string }) => {
          const data = docs.get(ref.path);
          return {
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined)
          };
        },
        set: (ref: { path: string }, data: StoredDoc) => {
          staged.set(ref.path, { ...data });
        },
        update: (ref: { path: string }, patch: StoredDoc) => {
          const current = staged.get(ref.path) ?? docs.get(ref.path);
          if (!current) throw new Error(`NOT_FOUND: ${ref.path}`);
          staged.set(ref.path, { ...current, ...patch });
        }
      };
      const result = await fn(tx);
      for (const [key, value] of staged.entries()) {
        docs.set(key, value);
      }
      return result;
    },
    terminate
  };

  return {
    db: db as unknown as Firestore,
    docs,
    terminate,
    txOptionsHistory
  };
}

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

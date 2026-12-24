import { type Firestore, Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import { createEventStore } from '../../src/services/firestore.ts';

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

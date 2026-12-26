import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import type { ApprovalExamination, RejectionExamination } from '../../src/services/decision-examination.ts';
import { createDecisionStore, type DecisionLookup } from '../../src/services/decision-store.ts';
import { approvalRequest, REQUEST_ID } from '../approval-request-fixture.ts';
import { createFakeFirestore } from '../fake-firestore.ts';

const PATH = `approval_requests/${REQUEST_ID}`;
const { files: _files, ...withoutFiles } = approvalRequest();

/** 契約に合う `files` の 1 件。 */
const FILE = {
  fileId: 'file-1',
  fileName: 'a.pdf',
  webViewLink: null,
  invoiceKey: 'k',
  sha256: 'a'.repeat(64),
  sendHistory: 'NEVER_SENT',
  alreadySent: false,
  lastSentAt: null,
  lastSendStatus: null,
  lastFileId: null,
  lastRequestId: null,
  lastShareStatus: null,
  lastShareExpiresAt: null,
  shareStatus: 'NOT_SHARED',
  shareExpiresAt: null,
  otherRevokeFailed: false
};

describe('createDecisionStore.getApprovalRequest', () => {
  test('returns a stored request that satisfies the contract', async () => {
    const { db } = createFakeFirestore({ [PATH]: approvalRequest() });

    const found = await createDecisionStore(db).getApprovalRequest(REQUEST_ID);

    expect(found).toEqual({ kind: 'found', request: approvalRequest() });
  });

  test('reports a missing document', async () => {
    const { db } = createFakeFirestore();

    expect(await createDecisionStore(db).getApprovalRequest(REQUEST_ID)).toEqual({ kind: 'missing' });
  });

  test.each([
    ['approveCodeHash', { approveCodeHash: undefined }],
    ['rejectCodeHash', { rejectCodeHash: undefined }]
  ])(
    'does not throw on a PENDING request made before the codes (no %s); it is invalid, naming the field',
    async (name, patch) => {
      const { db } = createFakeFirestore({ [PATH]: { ...approvalRequest(), ...patch } });

      expect(await createDecisionStore(db).getApprovalRequest(REQUEST_ID)).toEqual({
        kind: 'invalid',
        problems: [name]
      });
    }
  );

  test.each([
    ['a document that does not satisfy the contract', { ...withoutFiles, status: 'UNKNOWN' }, ['status', 'files']],
    ['a document without the files', withoutFiles, ['files']]
  ])('does not throw on %s; it is invalid, naming the fields', async (_name, doc, problems) => {
    const { db } = createFakeFirestore({ [PATH]: doc });

    expect(await createDecisionStore(db).getApprovalRequest(REQUEST_ID)).toEqual({ kind: 'invalid', problems });
  });

  test('names the path of a field inside the list, once, and never the value', async () => {
    const broken = { ...approvalRequest(), files: [{ ...FILE, sha256: 'secret-value', fileId: 7 }] };
    const { db } = createFakeFirestore({ [PATH]: broken });

    const lookup = await createDecisionStore(db).getApprovalRequest(REQUEST_ID);

    expect(lookup).toMatchObject({
      kind: 'invalid',
      problems: expect.arrayContaining(['files.0.sha256', 'files.0.fileId'])
    });
    expect(JSON.stringify(lookup)).not.toContain('secret-value');
    expect(new Set(lookup.kind === 'invalid' ? lookup.problems : []).size).toBe(
      lookup.kind === 'invalid' ? lookup.problems.length : 0
    );
  });

  test('keeps the names to at most 20, so that a broken document cannot flood the log', async () => {
    const many = { ...approvalRequest(), files: Array.from({ length: 30 }, () => ({ ...FILE, sha256: 'x' })) };
    const { db } = createFakeFirestore({ [PATH]: many });

    const lookup = await createDecisionStore(db).getApprovalRequest(REQUEST_ID);

    expect(lookup.kind === 'invalid' ? lookup.problems : []).toHaveLength(20);
  });

  test('does not trust a document whose requestId differs from its id', async () => {
    const { db } = createFakeFirestore({ [PATH]: approvalRequest({ requestId: 'Other', eventId: 'Other' }) });

    expect(await createDecisionStore(db).getApprovalRequest(REQUEST_ID)).toEqual({
      kind: 'invalid',
      problems: ['requestId']
    });
  });

  test('throws on a request id that cannot be a document id, without reading', async () => {
    const { db } = createFakeFirestore();

    await expect(createDecisionStore(db).getApprovalRequest('__x__')).rejects.toThrow('Invalid eventId');
  });

  test('throws when Firestore does not answer in time, so that the task is retried', async () => {
    const { db } = createFakeFirestore();
    const slow = {
      collection: () => ({ doc: () => ({ get: () => new Promise(() => {}) }) })
    } as unknown as typeof db;

    await expect(
      createDecisionStore(slow, { transactionTimeoutMs: 10 }).getApprovalRequest(REQUEST_ID)
    ).rejects.toThrow(/timeout/i);
  });
});

const NOW = new Date('2026-10-15T02:00:00.000Z');
const USER = 'U0000001';
const OUTCOME_REPLY: RejectionExamination = {
  kind: 'reply',
  reason: 'rejected',
  log: { level: 'info', event: 'decision.already_handled', outcome: 'already_handled' }
};

/** 保存された文書が `PENDING` なら確定し、それ以外は返事にする、単純な判定。 */
const examinePending = (lookup: DecisionLookup): RejectionExamination =>
  lookup.kind === 'found' && lookup.request.status === 'PENDING'
    ? { kind: 'proceed', action: 'reject', request: lookup.request }
    : OUTCOME_REPLY;

describe('createDecisionStore.confirmRejection', () => {
  test('re-reads the document inside the transaction, asks for the judgement, and writes REJECTED with the person', async () => {
    const { db, docs } = createFakeFirestore({ [PATH]: approvalRequest() });
    const examine = vi.fn(examinePending);

    const result = await createDecisionStore(db, () => NOW).confirmRejection({
      requestId: REQUEST_ID,
      userId: USER,
      examine
    });

    expect(result).toEqual({ kind: 'proceed', action: 'reject', request: approvalRequest() });
    expect(examine).toHaveBeenCalledExactlyOnceWith({ kind: 'found', request: approvalRequest() });
    expect(docs.get(PATH)).toMatchObject({
      status: 'REJECTED',
      approvedBy: USER,
      notifiedAt: null,
      updatedAt: Timestamp.fromDate(NOW)
    });
  });

  test('judges a document made before notifiedAt, and does not add the field before the display is replaced', async () => {
    const { notifiedAt: _none, ...before } = approvalRequest();
    const { db, docs } = createFakeFirestore({ [PATH]: before });

    const result = await createDecisionStore(db, () => NOW).confirmRejection({
      requestId: REQUEST_ID,
      userId: USER,
      examine: examinePending
    });

    expect(result.kind).toBe('proceed');
    expect(docs.get(PATH)?.status).toBe('REJECTED');
    expect(docs.get(PATH)?.notifiedAt ?? null).toBeNull();
  });

  test.each([
    ['a reply', OUTCOME_REPLY],
    ['a redisplay', { kind: 'redisplay', request: approvalRequest() } as RejectionExamination]
  ])('writes nothing and returns the judgement when it is %s', async (_name, judgement) => {
    const stored = approvalRequest({ status: 'REJECTED', approvedBy: USER });
    const { db, docs } = createFakeFirestore({ [PATH]: stored });

    const result = await createDecisionStore(db, () => NOW).confirmRejection({
      requestId: REQUEST_ID,
      userId: USER,
      examine: () => judgement
    });

    expect(result).toBe(judgement);
    expect(docs.get(PATH)).toEqual(stored);
  });

  test('writes nothing and throws when the judgement lets an approval proceed (it is not a rejection)', async () => {
    const stored = approvalRequest();
    const { db, docs } = createFakeFirestore({ [PATH]: stored });

    await expect(
      createDecisionStore(db, () => NOW).confirmRejection({
        requestId: REQUEST_ID,
        userId: USER,
        examine: lookup =>
          (lookup.kind === 'found'
            ? { kind: 'proceed', action: 'approve', request: lookup.request }
            : OUTCOME_REPLY) as unknown as RejectionExamination
      })
    ).rejects.toThrow('not a rejection');
    expect(docs.get(PATH)).toEqual(stored);
    expect(docs.get(PATH)?.status).toBe('PENDING');
  });

  test('gives the same result and document when Firestore calls the transaction twice and drops the first writes', async () => {
    const once = createFakeFirestore({ [PATH]: approvalRequest() });
    const twice = createFakeFirestore({ [PATH]: approvalRequest() }, { replayTransactions: true });
    const examine = vi.fn(examinePending);

    const expected = await createDecisionStore(once.db, () => NOW).confirmRejection({
      requestId: REQUEST_ID,
      userId: USER,
      examine: examinePending
    });
    const result = await createDecisionStore(twice.db, () => NOW).confirmRejection({
      requestId: REQUEST_ID,
      userId: USER,
      examine
    });

    expect(examine).toHaveBeenCalledTimes(2);
    expect(result).toEqual(expected);
    expect(twice.docs.get(PATH)).toEqual(once.docs.get(PATH));
    expect(twice.docs.get(PATH)?.status).toBe('REJECTED');
  });

  test('writes nothing when the document changes to another status between the two calls', async () => {
    const changed = { ...approvalRequest(), status: 'SENT', approvedBy: 'U0000009' };
    const { db, docs } = createFakeFirestore(
      { [PATH]: approvalRequest() },
      { replayTransactions: true, betweenReplays: all => all.set(PATH, { ...changed }) }
    );

    const result = await createDecisionStore(db, () => NOW).confirmRejection({
      requestId: REQUEST_ID,
      userId: USER,
      examine: examinePending
    });

    expect(result).toBe(OUTCOME_REPLY);
    expect(docs.get(PATH)).toEqual(changed);
  });

  test('gives a missing or broken document to the judgement as it is', async () => {
    const missing = createFakeFirestore();
    const broken = createFakeFirestore({ [PATH]: { ...withoutFiles, status: 'PENDING' } });
    const seen: DecisionLookup[] = [];
    const examine = (lookup: DecisionLookup): RejectionExamination => {
      seen.push(lookup);
      return OUTCOME_REPLY;
    };

    await createDecisionStore(missing.db).confirmRejection({ requestId: REQUEST_ID, userId: USER, examine });
    await createDecisionStore(broken.db).confirmRejection({ requestId: REQUEST_ID, userId: USER, examine });

    expect(seen).toEqual([{ kind: 'missing' }, { kind: 'invalid', problems: ['files'] }]);
    expect(missing.docs.size).toBe(0);
  });

  test("confirms exactly once when two presses overlap: the second one sees the first one's result", async () => {
    const { db, docs } = createFakeFirestore({ [PATH]: approvalRequest() }, { serialTransactions: true });
    const store = createDecisionStore(db, () => NOW);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        store.confirmRejection({ requestId: REQUEST_ID, userId: USER, examine: examinePending })
      )
    );

    expect(results.filter(result => result.kind === 'proceed')).toHaveLength(1);
    expect(results.filter(result => result.kind === 'reply')).toHaveLength(4);
    expect(docs.get(PATH)?.status).toBe('REJECTED');
  });

  test('times out instead of hanging, so that the task is retried', async () => {
    const { db } = createFakeFirestore({ [PATH]: approvalRequest() }, { txDelayMs: 200 });

    await expect(
      createDecisionStore(db, { transactionTimeoutMs: 10 }).confirmRejection({
        requestId: REQUEST_ID,
        userId: USER,
        examine: examinePending
      })
    ).rejects.toThrow(/timeout/i);
  });

  test('throws on a request id that cannot be a document id', async () => {
    const { db } = createFakeFirestore();

    await expect(
      createDecisionStore(db).confirmRejection({ requestId: '__x__', userId: USER, examine: examinePending })
    ).rejects.toThrow('Invalid eventId');
  });
});

describe('createDecisionStore.markNotified', () => {
  const rejected = (patch: Record<string, unknown> = {}) => ({
    ...approvalRequest({ status: 'REJECTED', approvedBy: USER }),
    ...patch
  });

  test('saves the time of the notice on a rejected request that has none', async () => {
    const { db, docs } = createFakeFirestore({ [PATH]: rejected() });

    await createDecisionStore(db, () => NOW).markNotified(REQUEST_ID);

    expect(docs.get(PATH)).toMatchObject({ status: 'REJECTED', notifiedAt: Timestamp.fromDate(NOW) });
  });

  test('saves it also on a document made before the field', async () => {
    const { notifiedAt: _none, ...before } = rejected();
    const { db, docs } = createFakeFirestore({ [PATH]: before });

    await createDecisionStore(db, () => NOW).markNotified(REQUEST_ID);

    expect(docs.get(PATH)?.notifiedAt).toEqual(Timestamp.fromDate(NOW));
  });

  test('keeps the first time when it is saved again', async () => {
    const first = Timestamp.fromDate(new Date('2026-10-15T01:30:00.000Z'));
    const { db, docs } = createFakeFirestore({ [PATH]: rejected({ notifiedAt: first }) });

    await createDecisionStore(db, () => NOW).markNotified(REQUEST_ID);

    expect(docs.get(PATH)?.notifiedAt).toEqual(first);
  });

  test.each([
    ['a missing document', undefined],
    ['a request that is not rejected', approvalRequest()]
  ])('throws on %s, writing nothing', async (_name, doc) => {
    const { db, docs } = createFakeFirestore(doc ? { [PATH]: doc } : {});
    const before = new Map(docs);

    await expect(createDecisionStore(db, () => NOW).markNotified(REQUEST_ID)).rejects.toThrow(
      'approval request is not rejected'
    );
    expect(docs).toEqual(before);
  });
});

describe('createDecisionStore.markLogRecorded', () => {
  const rejected = (patch: Record<string, unknown> = {}) => ({
    ...approvalRequest({ status: 'REJECTED', approvedBy: USER }),
    ...patch
  });

  test('saves the time of the record, and keeps the notice as it was', async () => {
    const { db, docs } = createFakeFirestore({ [PATH]: rejected() });

    await createDecisionStore(db, () => NOW).markLogRecorded(REQUEST_ID);

    expect(docs.get(PATH)).toMatchObject({
      status: 'REJECTED',
      logRecordedAt: Timestamp.fromDate(NOW),
      notifiedAt: null
    });
  });

  test('keeps the first time when it is saved again', async () => {
    const first = Timestamp.fromDate(new Date('2026-10-15T01:30:00.000Z'));
    const { db, docs } = createFakeFirestore({ [PATH]: rejected({ logRecordedAt: first }) });

    await createDecisionStore(db, () => NOW).markLogRecorded(REQUEST_ID);

    expect(docs.get(PATH)?.logRecordedAt).toEqual(first);
  });

  test.each([
    ['a missing document', undefined],
    ['a request that is not rejected', approvalRequest()]
  ])('throws on %s, writing nothing', async (_name, doc) => {
    const { db, docs } = createFakeFirestore(doc ? { [PATH]: doc } : {});
    const before = new Map(docs);

    await expect(createDecisionStore(db, () => NOW).markLogRecorded(REQUEST_ID)).rejects.toThrow(
      'approval request is not rejected'
    );
    expect(docs).toEqual(before);
  });
});

describe('createDecisionStore.confirmApproval', () => {
  const REPLY: ApprovalExamination = {
    kind: 'reply',
    reason: 'processing',
    log: { level: 'info', event: 'decision.already_handled', outcome: 'already_handled' }
  };

  test.each([
    ['a reply', REPLY],
    ['a resume', { kind: 'resume', request: approvalRequest() } as ApprovalExamination]
  ])('writes nothing, and takes no lock, when the judgement is %s', async (_name, judgement) => {
    const { db, docs } = createFakeFirestore({ [PATH]: approvalRequest() });

    const result = await createDecisionStore(db, () => NOW).confirmApproval({
      requestId: REQUEST_ID,
      userId: USER,
      examine: () => judgement
    });

    expect(result).toBe(judgement);
    expect([...docs.keys()]).toEqual([PATH]);
    expect(docs.get(PATH)).toEqual(approvalRequest());
  });

  test('writes nothing and throws when the judgement lets a rejection proceed (it is not an approval)', async () => {
    const { db, docs } = createFakeFirestore({ [PATH]: approvalRequest() });

    await expect(
      createDecisionStore(db, () => NOW).confirmApproval({
        requestId: REQUEST_ID,
        userId: USER,
        examine: lookup =>
          (lookup.kind === 'found'
            ? { kind: 'proceed', action: 'reject', request: lookup.request }
            : REPLY) as unknown as ApprovalExamination
      })
    ).rejects.toThrow('not an approval');
    expect(docs.get(PATH)?.status).toBe('PENDING');
    expect([...docs.keys()]).toEqual([PATH]);
  });

  test('re-reads the document in the transaction, and approves a request and takes the locks of its file', async () => {
    const { db, docs } = createFakeFirestore({ [PATH]: approvalRequest() });
    const examine = vi.fn(
      (lookup: DecisionLookup): ApprovalExamination =>
        lookup.kind === 'found' ? { kind: 'proceed', action: 'approve', request: lookup.request } : REPLY
    );

    const result = await createDecisionStore(db, () => NOW).confirmApproval({
      requestId: REQUEST_ID,
      userId: USER,
      examine
    });

    expect(result.kind).toBe('proceed');
    expect(examine).toHaveBeenCalledExactlyOnceWith({ kind: 'found', request: approvalRequest() });
    expect(docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      approvedBy: USER,
      send: {
        phase: 'CHECKING',
        sendAttemptedAt: null,
        outcomeUnclear: false,
        gmailMessageId: null,
        sentAt: null
      }
    });
    expect([...docs.keys()].sort()).toEqual([
      PATH,
      'invoice_locks/file_id-VS26-1031-01_CLS-pdf',
      'invoice_locks/key_26-1031-1_cls'
    ]);
  });

  test('refuses a request id that cannot be a document id, and lets a timeout out', async () => {
    const { db } = createFakeFirestore();
    const slow = {
      collection: () => ({ doc: () => ({}) }),
      runTransaction: () => new Promise(() => {})
    } as unknown as typeof db;
    const params = { userId: USER, examine: () => REPLY };

    await expect(createDecisionStore(db).confirmApproval({ ...params, requestId: '__x__' })).rejects.toThrow(
      'Invalid eventId'
    );
    await expect(
      createDecisionStore(slow, { transactionTimeoutMs: 10 }).confirmApproval({ ...params, requestId: REQUEST_ID })
    ).rejects.toThrow(/timeout/i);
  });
});

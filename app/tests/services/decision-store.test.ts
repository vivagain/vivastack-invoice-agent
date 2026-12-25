import { describe, expect, test } from 'vitest';
import { createDecisionStore } from '../../src/services/decision-store.ts';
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

/**
 * @module tests/services/send-store
 * 送信の状態のストア（`createSendStore`）の、スライス 8 で足した操作を、メモリ上の Firestore でテストする：排他の持ち主と処理の期限を確かめて書く
 * `patchSend`、外に影響する操作の直前の確認 `hasLease`、`SEND_UNKNOWN` で終えること。書き換えるとき、ほかの項目を消さないことも確かめる。
 */
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import { FileStateSchemaError } from '../../src/services/firestore.ts';
import { createFileShareStore, createSendStore, type LeaseGuard } from '../../src/services/send-store.ts';
import { processingRequest, REQUEST_ID, sendState } from '../approval-request-fixture.ts';
import { createFakeFirestore, type StoredDoc } from '../fake-firestore.ts';
import { initialLocks, lockOf, NOW, PATH, STARTED } from './send-flow-setup.ts';

const TOKEN = 'lease-token-1';
const guard = (patch: Partial<LeaseGuard> = {}): LeaseGuard => ({
  requestId: REQUEST_ID,
  leaseToken: TOKEN,
  deadline: new Date(NOW.getTime() + 240_000),
  ...patch
});

function setup(doc: StoredDoc = leased()) {
  const fake = createFakeFirestore({ [PATH]: doc, ...initialLocks() });
  return { ...fake, store: createSendStore(fake.db, () => NOW) };
}

/** 排他を持っている `PROCESSING` の依頼。 */
function leased(sendPatch: Partial<NonNullable<ReturnType<typeof sendState>>> = {}): StoredDoc {
  return {
    ...processingRequest({
      send: sendState({
        attempts: 2,
        leaseToken: TOKEN,
        leaseUntil: Timestamp.fromMillis(NOW.getTime() + 330_000),
        ...sendPatch
      })
    })
  };
}

describe('patchSend', () => {
  test('writes the given items into send and keeps every other item', async () => {
    const s = setup(leased({ failureReason: 'send_not_ready', changedFileIds: ['f-1'] }));

    const result = await s.store.patchSend(guard(), { phase: 'DRAFTED', draftId: 'r-1', shareExpiresAt: '2026-11-14' });

    expect(result).toBe('saved');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      updatedAt: Timestamp.fromDate(NOW),
      send: {
        phase: 'DRAFTED',
        draftId: 'r-1',
        shareExpiresAt: '2026-11-14',
        attempts: 2,
        leaseToken: TOKEN,
        startedAt: Timestamp.fromDate(STARTED),
        failureReason: 'send_not_ready',
        changedFileIds: ['f-1']
      }
    });
  });

  test('stamps the time of the delete attempt and of the delete itself with the clock of the store', async () => {
    const s = setup();

    await s.store.patchSend(guard(), { draftDeleteAttempted: true });
    expect(s.docs.get(PATH)).toMatchObject({
      send: { draftDeleteAttemptedAt: Timestamp.fromDate(NOW), draftDeletedAt: null }
    });

    await s.store.patchSend(guard(), { draftDeleted: true });
    expect(s.docs.get(PATH)).toMatchObject({
      send: { draftDeleteAttemptedAt: Timestamp.fromDate(NOW), draftDeletedAt: Timestamp.fromDate(NOW) }
    });
  });

  test('saves the reason and the changed files when the rollback starts', async () => {
    const s = setup();

    await s.store.patchSend(guard(), {
      phase: 'ROLLING_BACK',
      failureReason: 'files_changed',
      changedFileIds: ['f-1']
    });

    expect(s.docs.get(PATH)).toMatchObject({
      send: { phase: 'ROLLING_BACK', failureReason: 'files_changed', changedFileIds: ['f-1'] }
    });
  });

  test.each([
    ['another run holds the lease', leased({ leaseToken: 'someone-else' }), guard()],
    ['the processing deadline has passed', leased(), guard({ deadline: new Date(NOW.getTime() - 1) })],
    ['the request is not PROCESSING any more', { ...leased(), status: 'FAILED' }, guard()]
  ])('writes nothing and says lease_lost when %s', async (_name, doc, who) => {
    const s = setup(doc);
    const before = structuredClone(s.docs.get(PATH));

    expect(await s.store.patchSend(who, { phase: 'DRAFTED', draftId: 'r-1' })).toBe('lease_lost');

    expect(s.docs.get(PATH)).toEqual(before);
  });

  test('says lease_lost for a request that does not exist or does not fit the contract', async () => {
    const missing = createFakeFirestore({});
    const broken = setup({ status: 'PROCESSING', send: { leaseToken: TOKEN } });

    expect(await createSendStore(missing.db, () => NOW).patchSend(guard(), { phase: 'DRAFTED' })).toBe('lease_lost');
    expect(await broken.store.patchSend(guard(), { phase: 'DRAFTED' })).toBe('lease_lost');
  });
});

describe('hasLease (the check just before something that reaches outside)', () => {
  test('is true while the lease is ours and at least the needed time is left', async () => {
    const s = setup();

    expect(await s.store.hasLease(guard(), 240_000)).toBe(true);
    expect(await s.store.hasLease(guard(), 240_001)).toBe(false);
  });

  test.each([
    ['another run holds the lease', leased({ leaseToken: 'someone-else' })],
    ['the request is not PROCESSING', { ...leased(), status: 'SENT' }]
  ])('is false when %s', async (_name, doc) => {
    expect(await setup(doc).store.hasLease(guard(), 0)).toBe(false);
  });

  test('writes nothing', async () => {
    const s = setup();
    const before = structuredClone(s.docs.get(PATH));

    await s.store.hasLease(guard(), 1000);

    expect(s.docs.get(PATH)).toEqual(before);
  });
});

describe('ending with SEND_UNKNOWN', () => {
  test('saves SEND_UNKNOWN with the reason, releases the lease and removes only the locks of this request', async () => {
    const s = setup();

    const result = await s.store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'draft_missing',
      status: 'SEND_UNKNOWN',
      deadline: guard().deadline
    });

    expect(result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SEND_UNKNOWN',
      send: { failureReason: 'draft_missing', leaseToken: null, leaseUntil: null }
    });
    expect([...s.docs.keys()].filter(path => path.startsWith('invoice_locks/'))).toEqual([]);
  });

  test('marks the notice and the record on a SEND_UNKNOWN request as well, and keeps the first time', async () => {
    const s = setup({ ...leased(), status: 'SEND_UNKNOWN' });

    await s.store.markNotified(REQUEST_ID);
    await s.store.markLogRecorded(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW)
    });
  });

  test('still refuses to mark a request that is neither FAILED nor SEND_UNKNOWN', async () => {
    const s = setup();

    await expect(s.store.markNotified(REQUEST_ID)).rejects.toThrow();
  });
});

describe('a request saved before these items existed', () => {
  test('is read with no share date, no draft, no delete time, no files and no revokeFailedFileIds', async () => {
    const {
      shareExpiresAt: _a,
      draftId: _b,
      draftCreateAttempts: _e,
      draftDeleteAttemptedAt: _c,
      draftDeletedAt: _d,
      files: _f,
      revokeFailedFileIds: _g,
      sendAttemptedAt: _h,
      outcomeUnclear: _i,
      gmailMessageId: _j,
      sentAt: _k,
      ...old
    } = sendState({
      attempts: 0
    });
    const s = setup({ ...processingRequest(), send: old });

    const claim = await s.store.claim(REQUEST_ID);

    expect(claim).toMatchObject({
      kind: 'claimed',
      send: {
        shareExpiresAt: null,
        draftId: null,
        draftCreateAttempts: 0,
        draftDeleteAttemptedAt: null,
        draftDeletedAt: null,
        files: null,
        revokeFailedFileIds: [],
        sendAttemptedAt: null,
        outcomeUnclear: false,
        gmailMessageId: null,
        sentAt: null
      }
    });
  });
});

describe('Slice 9: files (wasPublic) and REVOKE_FAILED updates in failAndUnlock', () => {
  test('patchSend saves files (wasPublic) and revokeFailedFileIds while keeping other fields', async () => {
    const s = setup();

    const result = await s.store.patchSend(guard(), {
      phase: 'PUBLISHING',
      files: [
        { fileId: 'id-VS26-1031-01_CLS-pdf', wasPublic: false },
        { fileId: 'id-VS26-1031-02_CLS-pdf', wasPublic: true }
      ]
    });

    expect(result).toBe('saved');
    expect(s.docs.get(PATH)).toMatchObject({
      send: {
        phase: 'PUBLISHING',
        files: [
          { fileId: 'id-VS26-1031-01_CLS-pdf', wasPublic: false },
          { fileId: 'id-VS26-1031-02_CLS-pdf', wasPublic: true }
        ]
      }
    });
  });

  test('failAndUnlock creates file_states with REVOKE_FAILED and null history for a never-sent file', async () => {
    const s = setup();

    const result = await s.store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'retries_exhausted',
      deadline: guard().deadline,
      revokeFailedFileIds: ['id-VS26-1031-01_CLS-pdf']
    });

    expect(result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { revokeFailedFileIds: ['id-VS26-1031-01_CLS-pdf'] }
    });
    expect(s.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toEqual({
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: null,
      lastSendStatus: null,
      lastSentSha256: null,
      shareStatus: 'REVOKE_FAILED',
      shareExpiresAt: null,
      revokedAt: null,
      lastRequestId: null
    });
  });

  test('failAndUnlock updates only shareStatus to REVOKE_FAILED when file_states already exists (keeps history)', async () => {
    const existing = {
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'REVOKED',
      shareExpiresAt: '2026-11-01',
      revokedAt: Timestamp.fromDate(STARTED),
      lastRequestId: 'EvOld01'
    };
    const fake = createFakeFirestore({
      [PATH]: leased(),
      ...initialLocks(),
      'file_states/id-VS26-1031-01_CLS-pdf': existing
    });
    const store = createSendStore(fake.db, () => NOW);

    await store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'send_not_ready',
      deadline: guard().deadline,
      revokeFailedFileIds: ['id-VS26-1031-01_CLS-pdf']
    });

    expect(fake.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toEqual({
      ...existing,
      shareStatus: 'REVOKE_FAILED'
    });
  });

  test('failAndUnlock updates an earlier REVOKE_FAILED to REVOKED when revokedFileIds includes it, and does not create docs for never-sent files', async () => {
    const existingRevokeFailed = {
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'REVOKE_FAILED',
      shareExpiresAt: '2026-11-01',
      revokedAt: null,
      lastRequestId: 'EvOld01'
    };
    const fake = createFakeFirestore({
      [PATH]: leased(),
      ...initialLocks(),
      'file_states/id-VS26-1031-01_CLS-pdf': existingRevokeFailed
    });
    const store = createSendStore(fake.db, () => NOW);

    await store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'send_not_ready',
      deadline: guard().deadline,
      revokedFileIds: ['id-VS26-1031-01_CLS-pdf', 'id-VS26-1031-02_CLS-pdf']
    });

    expect(fake.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toEqual({
      ...existingRevokeFailed,
      shareStatus: 'REVOKED',
      revokedAt: Timestamp.fromDate(NOW)
    });
    expect(fake.docs.has('file_states/id-VS26-1031-02_CLS-pdf')).toBe(false);
  });

  test('failAndUnlock deduplicates revokeFailedFileIds written to send and rejects invalid fileId in trackedFileIds', async () => {
    const dedup = setup();
    await dedup.store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'retries_exhausted',
      deadline: guard().deadline,
      revokeFailedFileIds: ['id-VS26-1031-01_CLS-pdf', 'id-VS26-1031-01_CLS-pdf']
    });
    expect(dedup.docs.get(PATH)).toMatchObject({
      send: { revokeFailedFileIds: ['id-VS26-1031-01_CLS-pdf'] }
    });

    const invalidFailed = setup();
    await expect(
      invalidFailed.store.failAndUnlock({
        requestId: REQUEST_ID,
        leaseToken: TOKEN,
        reason: 'retries_exhausted',
        deadline: guard().deadline,
        revokeFailedFileIds: ['../bad']
      })
    ).rejects.toThrow(FileStateSchemaError);
    expect(invalidFailed.docs.get(PATH)).toMatchObject({ status: 'PROCESSING' });

    const invalidRevoked = setup();
    await expect(
      invalidRevoked.store.failAndUnlock({
        requestId: REQUEST_ID,
        leaseToken: TOKEN,
        reason: 'send_not_ready',
        deadline: guard().deadline,
        revokedFileIds: ['../bad']
      })
    ).rejects.toThrow(FileStateSchemaError);
    expect(invalidRevoked.docs.get(PATH)).toMatchObject({ status: 'PROCESSING' });
  });
});

describe('Slice 10: SENDING, saveSent, markSent, and SEND_UNKNOWN file_states', () => {
  test('patchSend writes sendAttempted (with store clock) and outcomeUnclear', async () => {
    const s = setup();

    const saved = await s.store.patchSend(guard(), {
      phase: 'SENDING',
      sendAttempted: true,
      outcomeUnclear: true
    });

    expect(saved).toBe('saved');
    expect(s.docs.get(PATH)).toMatchObject({
      send: {
        phase: 'SENDING',
        sendAttemptedAt: Timestamp.fromDate(NOW),
        outcomeUnclear: true
      }
    });

    await s.store.patchSend(guard(), { outcomeUnclear: false });
    expect(s.docs.get(PATH)).toMatchObject({
      send: {
        sendAttemptedAt: Timestamp.fromDate(NOW),
        outcomeUnclear: false
      }
    });
  });

  test('saveSent updates approval_requests to SENT_SAVED, writes file_states for all files (keeping later shareExpiresAt), and removes own locks in one transaction', async () => {
    const existingDoc = {
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-01',
      revokedAt: null,
      lastRequestId: 'EvPrev000'
    };
    const fake = createFakeFirestore({
      [PATH]: leased({
        phase: 'SENDING',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        sendAttemptedAt: Timestamp.fromDate(STARTED),
        outcomeUnclear: true,
        files: [
          { fileId: 'id-VS26-1031-01_CLS-pdf', wasPublic: false },
          { fileId: 'id-VS26-1031-02_CLS-pdf', wasPublic: true }
        ]
      }),
      ...initialLocks(),
      'invoice_locks/file_other': lockOf('EvOther01'),
      'file_states/id-VS26-1031-02_CLS-pdf': existingDoc
    });
    const store = createSendStore(fake.db, () => NOW);

    const res = await store.saveSent({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      gmailMessageId: 'msg-123',
      deadline: guard().deadline
    });

    expect(res.kind).toBe('saved');
    expect(fake.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      updatedAt: Timestamp.fromDate(NOW),
      send: {
        phase: 'SENT_SAVED',
        gmailMessageId: 'msg-123',
        sentAt: Timestamp.fromDate(NOW),
        outcomeUnclear: false,
        leaseToken: TOKEN
      }
    });
    expect(fake.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toEqual({
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(NOW),
      lastSendStatus: 'SENT',
      lastSentSha256: 'a'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-11-14',
      revokedAt: null,
      lastRequestId: REQUEST_ID
    });
    expect(fake.docs.get('file_states/id-VS26-1031-02_CLS-pdf')).toEqual({
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(NOW),
      lastSendStatus: 'SENT',
      lastSentSha256: 'a'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-01',
      revokedAt: null,
      lastRequestId: REQUEST_ID
    });
    expect([...fake.docs.keys()].filter(path => path.startsWith('invoice_locks/'))).toEqual([
      'invoice_locks/file_other'
    ]);
  });

  test('saveSent is idempotent for same lease and gmailMessageId on SENT_SAVED, and rejects different lease, deadline, or different gmailMessageId', async () => {
    const s = setup(
      leased({
        phase: 'SENT_SAVED',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        gmailMessageId: 'msg-123',
        sentAt: Timestamp.fromDate(STARTED),
        outcomeUnclear: false
      })
    );

    expect(
      await s.store.saveSent({
        requestId: REQUEST_ID,
        leaseToken: TOKEN,
        gmailMessageId: 'msg-123',
        deadline: guard().deadline
      })
    ).toMatchObject({ kind: 'saved' });

    expect(
      await s.store.saveSent({
        requestId: REQUEST_ID,
        leaseToken: TOKEN,
        gmailMessageId: 'msg-OTHER',
        deadline: guard().deadline
      })
    ).toEqual({ kind: 'lease_lost' });

    expect(
      await s.store.saveSent({
        requestId: REQUEST_ID,
        leaseToken: 'other-lease',
        gmailMessageId: 'msg-123',
        deadline: guard().deadline
      })
    ).toEqual({ kind: 'lease_lost' });

    expect(
      await s.store.saveSent({
        requestId: REQUEST_ID,
        leaseToken: TOKEN,
        gmailMessageId: 'msg-123',
        deadline: new Date(NOW.getTime() - 1)
      })
    ).toEqual({ kind: 'lease_lost' });
  });

  test('markSent transitions SENT_SAVED to SENT and releases lease; markNotified/markLogRecorded work on SENT_SAVED and SENT', async () => {
    const s = setup(
      leased({
        phase: 'SENT_SAVED',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        gmailMessageId: 'msg-123',
        sentAt: Timestamp.fromDate(NOW)
      })
    );

    await s.store.markNotified(REQUEST_ID);
    await s.store.markLogRecorded(REQUEST_ID);
    expect(await s.store.markSent(REQUEST_ID, TOKEN)).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SENT',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      send: { phase: 'SENT_SAVED', leaseToken: null, leaseUntil: null }
    });
    expect(await s.store.markSent(REQUEST_ID, TOKEN)).toBe('sent');
  });

  test('failAndUnlock with SEND_UNKNOWN after PUBLISHING writes file_states for all files (PUBLIC, later shareExpiresAt when wasPublic=true) and unlocks', async () => {
    const existingDoc = {
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-05',
      revokedAt: null,
      lastRequestId: 'EvPrev000'
    };
    const attemptTime = Timestamp.fromMillis(NOW.getTime() - 5000);
    const fake = createFakeFirestore({
      [PATH]: leased({
        phase: 'SENDING',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        sendAttemptedAt: attemptTime,
        outcomeUnclear: true,
        files: [
          { fileId: 'id-VS26-1031-01_CLS-pdf', wasPublic: false },
          { fileId: 'id-VS26-1031-02_CLS-pdf', wasPublic: true }
        ]
      }),
      ...initialLocks(),
      'file_states/id-VS26-1031-02_CLS-pdf': existingDoc
    });
    const store = createSendStore(fake.db, () => NOW);

    const result = await store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'draft_missing',
      status: 'SEND_UNKNOWN',
      deadline: guard().deadline
    });

    expect(result).toBe('failed');
    expect(fake.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toEqual({
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: attemptTime,
      lastSendStatus: 'SEND_UNKNOWN',
      lastSentSha256: 'a'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-11-14',
      revokedAt: null,
      lastRequestId: REQUEST_ID
    });
    expect(fake.docs.get('file_states/id-VS26-1031-02_CLS-pdf')).toEqual({
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: attemptTime,
      lastSendStatus: 'SEND_UNKNOWN',
      lastSentSha256: 'a'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-05',
      revokedAt: null,
      lastRequestId: REQUEST_ID
    });
    expect([...fake.docs.keys()].filter(path => path.startsWith('invoice_locks/'))).toEqual([]);
  });

  test('failAndUnlock with SEND_UNKNOWN before PUBLISHING keeps existing shareStatus/shareExpiresAt (or PRIVATE/null) while writing SEND_UNKNOWN history', async () => {
    const existingDoc = {
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-05',
      revokedAt: null,
      lastRequestId: 'EvPrev000'
    };
    const fake = createFakeFirestore({
      [PATH]: leased({
        phase: 'ROLLING_BACK',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        files: null
      }),
      ...initialLocks(),
      'file_states/id-VS26-1031-02_CLS-pdf': existingDoc
    });
    const store = createSendStore(fake.db, () => NOW);

    const result = await store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'draft_missing',
      status: 'SEND_UNKNOWN',
      deadline: guard().deadline
    });

    expect(result).toBe('failed');
    expect(fake.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toEqual({
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(NOW),
      lastSendStatus: 'SEND_UNKNOWN',
      lastSentSha256: 'a'.repeat(64),
      shareStatus: 'PRIVATE',
      shareExpiresAt: null,
      revokedAt: null,
      lastRequestId: REQUEST_ID
    });
    expect(fake.docs.get('file_states/id-VS26-1031-02_CLS-pdf')).toEqual({
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(NOW),
      lastSendStatus: 'SEND_UNKNOWN',
      lastSentSha256: 'a'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-05',
      revokedAt: null,
      lastRequestId: REQUEST_ID
    });
    expect([...fake.docs.keys()].filter(path => path.startsWith('invoice_locks/'))).toEqual([]);
  });

  test('R1-3: saveSent ignores old shareExpiresAt on REVOKED file_states and inherits later expiry only from PUBLIC or REVOKE_FAILED', async () => {
    const revokedDoc = {
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'REVOKED',
      shareExpiresAt: '2026-12-25',
      revokedAt: Timestamp.fromDate(STARTED),
      lastRequestId: 'EvOld01'
    };
    const revokeFailedDoc = {
      ...revokedDoc,
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      shareStatus: 'REVOKE_FAILED',
      shareExpiresAt: '2026-12-20',
      revokedAt: null
    };
    const fake = createFakeFirestore({
      [PATH]: leased({
        phase: 'SENDING',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        files: [
          { fileId: 'id-VS26-1031-01_CLS-pdf', wasPublic: false },
          { fileId: 'id-VS26-1031-02_CLS-pdf', wasPublic: false }
        ]
      }),
      ...initialLocks(),
      'file_states/id-VS26-1031-01_CLS-pdf': revokedDoc,
      'file_states/id-VS26-1031-02_CLS-pdf': revokeFailedDoc
    });
    const store = createSendStore(fake.db, () => NOW);

    await store.saveSent({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      gmailMessageId: 'msg-123',
      deadline: guard().deadline
    });

    expect(fake.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toMatchObject({
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-11-14',
      revokedAt: null
    });
    expect(fake.docs.get('file_states/id-VS26-1031-02_CLS-pdf')).toMatchObject({
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-20',
      revokedAt: null
    });
  });

  test('R1-3: failAndUnlock(SEND_UNKNOWN) preserves REVOKE_FAILED later expiry even when wasPublic=false, and keeps existing share state when send.files omits a file', async () => {
    const revokeFailedDoc = {
      fileId: 'id-VS26-1031-01_CLS-pdf',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'REVOKE_FAILED',
      shareExpiresAt: '2026-12-20',
      revokedAt: null,
      lastRequestId: 'EvOld01'
    };
    const revokedDoc = {
      ...revokeFailedDoc,
      fileId: 'id-VS26-1031-02_CLS-pdf',
      fileName: 'VS26-1031-02_CLS.pdf',
      shareStatus: 'REVOKED',
      shareExpiresAt: '2026-12-25',
      revokedAt: Timestamp.fromDate(STARTED)
    };
    const fake = createFakeFirestore({
      [PATH]: leased({
        phase: 'SENDING',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        files: [{ fileId: 'id-VS26-1031-01_CLS-pdf', wasPublic: false }]
      }),
      ...initialLocks(),
      'file_states/id-VS26-1031-01_CLS-pdf': revokeFailedDoc,
      'file_states/id-VS26-1031-02_CLS-pdf': revokedDoc
    });
    const store = createSendStore(fake.db, () => NOW);

    await store.failAndUnlock({
      requestId: REQUEST_ID,
      leaseToken: TOKEN,
      reason: 'draft_missing',
      status: 'SEND_UNKNOWN',
      deadline: guard().deadline
    });

    expect(fake.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toMatchObject({
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-20',
      revokedAt: null
    });
    // send.files に含まれないファイル（不整合）は既存の共有状態を維持する
    expect(fake.docs.get('file_states/id-VS26-1031-02_CLS-pdf')).toMatchObject({
      lastSendStatus: 'SEND_UNKNOWN',
      shareStatus: 'REVOKED',
      shareExpiresAt: '2026-12-25',
      revokedAt: Timestamp.fromDate(STARTED)
    });
  });

  test('R1-9: patchSend preserves initial sendAttemptedAt when sendAttempted is passed again, and saveSent/failAndUnlock reject mismatched fileId', async () => {
    const s = setup(leased({ phase: 'SENDING', sendAttemptedAt: Timestamp.fromDate(STARTED) }));
    expect(await s.store.patchSend(guard(), { sendAttempted: true })).toBe('saved');
    expect(s.docs.get(PATH)).toMatchObject({
      send: { sendAttemptedAt: Timestamp.fromDate(STARTED) }
    });

    const badDoc = {
      fileId: 'wrong-file-id',
      fileName: 'VS26-1031-01_CLS.pdf',
      invoiceKey: '26-1031-1_cls',
      lastSentAt: Timestamp.fromDate(STARTED),
      lastSendStatus: 'SENT',
      lastSentSha256: 'c'.repeat(64),
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-12-01',
      revokedAt: null,
      lastRequestId: 'EvOld01'
    };
    const badFake = createFakeFirestore({
      [PATH]: leased({ phase: 'SENDING', draftId: 'draft-1', shareExpiresAt: '2026-11-14' }),
      ...initialLocks(),
      'file_states/id-VS26-1031-01_CLS-pdf': badDoc
    });
    const badStore = createSendStore(badFake.db, () => NOW);
    await expect(
      badStore.saveSent({
        requestId: REQUEST_ID,
        leaseToken: TOKEN,
        gmailMessageId: 'msg-1',
        deadline: guard().deadline
      })
    ).rejects.toThrow(FileStateSchemaError);
    await expect(
      badStore.failAndUnlock({
        requestId: REQUEST_ID,
        leaseToken: TOKEN,
        reason: 'draft_missing',
        status: 'SEND_UNKNOWN',
        deadline: guard().deadline
      })
    ).rejects.toThrow(FileStateSchemaError);
  });
});

describe('createFileShareStore / updateFileShareStatus (Task 17 / Phase 6)', () => {
  const existingPublic = (patch: StoredDoc = {}): StoredDoc => ({
    fileId: 'old-file-1',
    fileName: 'VS26-1031-01_CLS.pdf',
    invoiceKey: '26-1031-1_cls',
    lastSentAt: Timestamp.fromDate(STARTED),
    lastSendStatus: 'SENT',
    lastSentSha256: 'b'.repeat(64),
    shareStatus: 'PUBLIC',
    shareExpiresAt: '2026-11-14',
    revokedAt: null,
    lastRequestId: 'EvOld01',
    ...patch
  });

  test('marks PUBLIC and REVOKE_FAILED as REVOKED with revokedAt while preserving send history', async () => {
    const fake = createFakeFirestore({
      'file_states/old-file-1': existingPublic(),
      'file_states/old-file-2': existingPublic({ fileId: 'old-file-2', shareStatus: 'REVOKE_FAILED' })
    });
    const shareStore = createFileShareStore(fake.db, () => NOW);
    const sendStore = createSendStore(fake.db, () => NOW);

    expect(
      await shareStore.updateFileShareStatus({ fileId: 'old-file-1', shareStatus: 'REVOKED', revokedAt: NOW })
    ).toBe('updated');
    expect(
      await sendStore.updateFileShareStatus({ fileId: 'old-file-2', shareStatus: 'REVOKED', revokedAt: NOW })
    ).toBe('updated');

    expect(fake.docs.get('file_states/old-file-1')).toEqual(
      existingPublic({ shareStatus: 'REVOKED', revokedAt: Timestamp.fromDate(NOW) })
    );
    expect(fake.docs.get('file_states/old-file-2')).toEqual(
      existingPublic({ fileId: 'old-file-2', shareStatus: 'REVOKED', revokedAt: Timestamp.fromDate(NOW) })
    );
  });

  test('marks PUBLIC as REVOKE_FAILED while preserving send history and revokedAt', async () => {
    const fake = createFakeFirestore({
      'file_states/old-file-1': existingPublic()
    });
    const shareStore = createFileShareStore(fake.db, () => NOW);

    expect(await shareStore.updateFileShareStatus({ fileId: 'old-file-1', shareStatus: 'REVOKE_FAILED' })).toBe(
      'updated'
    );
    expect(fake.docs.get('file_states/old-file-1')).toEqual(existingPublic({ shareStatus: 'REVOKE_FAILED' }));
  });

  test('is idempotent when already REVOKED and does not downgrade REVOKED to REVOKE_FAILED', async () => {
    const earlier = Timestamp.fromDate(STARTED);
    const fake = createFakeFirestore({
      'file_states/old-file-1': existingPublic({ shareStatus: 'REVOKED', revokedAt: earlier })
    });
    const shareStore = createFileShareStore(fake.db, () => NOW);

    expect(
      await shareStore.updateFileShareStatus({ fileId: 'old-file-1', shareStatus: 'REVOKED', revokedAt: NOW })
    ).toBe('already_revoked');
    expect(await shareStore.updateFileShareStatus({ fileId: 'old-file-1', shareStatus: 'REVOKE_FAILED' })).toBe(
      'already_revoked'
    );
    expect(fake.docs.get('file_states/old-file-1')).toMatchObject({
      shareStatus: 'REVOKED',
      revokedAt: earlier
    });
  });

  test('returns missing when document does not exist, and throws FileStateSchemaError on invalid ID or mismatched/corrupt doc', async () => {
    const fake = createFakeFirestore({
      'file_states/old-file-1': existingPublic({ fileId: 'different-id' }),
      'file_states/bad-schema': { fileId: 'bad-schema', invoiceKey: 'invalid-key' }
    });
    const shareStore = createFileShareStore(fake.db, () => NOW);

    expect(
      await shareStore.updateFileShareStatus({ fileId: 'not-found-1', shareStatus: 'REVOKED', revokedAt: NOW })
    ).toBe('missing');
    await expect(
      shareStore.updateFileShareStatus({ fileId: '../bad', shareStatus: 'REVOKED', revokedAt: NOW })
    ).rejects.toThrow(FileStateSchemaError);
    await expect(
      shareStore.updateFileShareStatus({ fileId: 'old-file-1', shareStatus: 'REVOKED', revokedAt: NOW })
    ).rejects.toThrow(FileStateSchemaError);
    await expect(
      shareStore.updateFileShareStatus({ fileId: 'bad-schema', shareStatus: 'REVOKE_FAILED' })
    ).rejects.toThrow(FileStateSchemaError);
  });

  test('skips update and returns not_public for PRIVATE, and avoids tx.set when REVOKE_FAILED -> REVOKE_FAILED', async () => {
    const fake = createFakeFirestore({
      'file_states/priv-1': existingPublic({ fileId: 'priv-1', shareStatus: 'PRIVATE' }),
      'file_states/failed-1': existingPublic({ fileId: 'failed-1', shareStatus: 'REVOKE_FAILED' })
    });
    const setSpy = vi.fn();
    const originalCollection = fake.db.collection.bind(fake.db);
    const wrappedDb = {
      ...fake.db,
      runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        fake.db.runTransaction(async tx => {
          const wrappedTx = new Proxy(tx as object, {
            get(target, prop) {
              if (prop === 'set') {
                return (...args: unknown[]) => {
                  setSpy(...args);
                  return (target as { set: (...a: unknown[]) => unknown }).set(...args);
                };
              }
              return Reflect.get(target, prop);
            }
          });
          return fn(wrappedTx as never);
        }),
      collection: originalCollection
    } as typeof fake.db;
    const shareStore = createFileShareStore(wrappedDb, () => NOW);

    expect(await shareStore.updateFileShareStatus({ fileId: 'priv-1', shareStatus: 'REVOKED', revokedAt: NOW })).toBe(
      'not_public'
    );
    expect(fake.docs.get('file_states/priv-1')).toMatchObject({ shareStatus: 'PRIVATE', revokedAt: null });

    expect(await shareStore.updateFileShareStatus({ fileId: 'failed-1', shareStatus: 'REVOKE_FAILED' })).toBe(
      'already_revoke_failed'
    );
    expect(setSpy).not.toHaveBeenCalled();
  });

  test('returns stale without writing when expected lastRequestId or lastSentAtMillis does not match', async () => {
    const fake = createFakeFirestore({
      'file_states/old-file-1': existingPublic({ lastRequestId: 'EvNew01', lastSentAt: Timestamp.fromDate(NOW) })
    });
    const shareStore = createFileShareStore(fake.db, () => NOW);

    expect(
      await shareStore.updateFileShareStatus({
        fileId: 'old-file-1',
        shareStatus: 'REVOKED',
        revokedAt: NOW,
        expected: { lastRequestId: 'EvOld01', lastSentAtMillis: STARTED.getTime() }
      })
    ).toBe('stale');
    expect(fake.docs.get('file_states/old-file-1')).toMatchObject({
      shareStatus: 'PUBLIC',
      lastRequestId: 'EvNew01'
    });

    expect(
      await shareStore.updateFileShareStatus({
        fileId: 'old-file-1',
        shareStatus: 'REVOKED',
        revokedAt: NOW,
        expected: { lastRequestId: 'EvNew01', lastSentAtMillis: STARTED.getTime() }
      })
    ).toBe('stale');

    expect(
      await shareStore.updateFileShareStatus({
        fileId: 'old-file-1',
        shareStatus: 'REVOKED',
        revokedAt: NOW,
        expected: { lastRequestId: 'EvNew01', lastSentAtMillis: NOW.getTime() }
      })
    ).toBe('updated');
  });

  test('canRevokeFile verifies file_states existence/shareStatus/expected and invoice_locks in one transaction', async () => {
    const expected = { lastRequestId: 'EvOld01', lastSentAtMillis: STARTED.getTime() };
    const target = { fileId: 'old-file-1', invoiceKey: '26-1031-1_cls', expected };
    const req = (requestId: string, status: string): StoredDoc => ({
      ...processingRequest({ requestId, eventId: requestId }),
      status
    });
    const fake = createFakeFirestore({
      'file_states/old-file-1': existingPublic(),
      'file_states/old-revoke-failed': existingPublic({ fileId: 'old-revoke-failed', shareStatus: 'REVOKE_FAILED' }),
      'file_states/old-revoked': existingPublic({ fileId: 'old-revoked', shareStatus: 'REVOKED' }),
      'file_states/old-private': existingPublic({ fileId: 'old-private', shareStatus: 'PRIVATE' }),
      'file_states/old-bad-id': existingPublic({ fileId: 'other-id' }),
      'approval_requests/EvActive': req('EvActive', 'PROCESSING'),
      'approval_requests/EvPending': req('EvPending', 'PENDING'),
      'approval_requests/EvSent': req('EvSent', 'SENT'),
      'approval_requests/EvUnknown': req('EvUnknown', 'SEND_UNKNOWN'),
      'invoice_locks/key_26-1031-1_cls': { requestId: 'EvActive', lockedAt: Timestamp.fromDate(NOW) }
    });
    const shareStore = createFileShareStore(fake.db, () => NOW);
    const sendStore = createSendStore(fake.db, () => NOW);

    // 進行中ロックは false、excludeRequestId 一致時は true
    expect(await shareStore.canRevokeFile(target)).toBe(false);
    expect(await shareStore.canRevokeFile({ ...target, excludeRequestId: 'EvActive' })).toBe(true);

    // 送信済み・完了ステータスの依頼のロックは許可する（REVOKE_FAILED も対象）
    fake.docs.set('invoice_locks/key_26-1031-1_cls', { requestId: 'EvSent', lockedAt: Timestamp.fromDate(NOW) });
    expect(await shareStore.canRevokeFile(target)).toBe(true);
    expect(await sendStore.canRevokeFile({ fileId: 'old-revoke-failed', invoiceKey: '26-1031-1_cls', expected })).toBe(
      true
    );
    fake.docs.set('invoice_locks/key_26-1031-1_cls', { requestId: 'EvUnknown', lockedAt: Timestamp.fromDate(NOW) });
    expect(await shareStore.canRevokeFile(target)).toBe(true);

    // file_<fileId> ロックが PENDING 依頼に保持されていれば false
    fake.docs.delete('invoice_locks/key_26-1031-1_cls');
    fake.docs.set('invoice_locks/file_old-file-1', { requestId: 'EvPending', lockedAt: Timestamp.fromDate(NOW) });
    expect(await shareStore.canRevokeFile(target)).toBe(false);

    // 持ち主が読めない / 破損ロックは安全側で false
    fake.docs.set('invoice_locks/file_old-file-1', { requestId: 'EvMissing', lockedAt: Timestamp.fromDate(NOW) });
    expect(await shareStore.canRevokeFile(target)).toBe(false);
    fake.docs.set('invoice_locks/file_old-file-1', { lockedAt: Timestamp.fromDate(NOW) });
    expect(await shareStore.canRevokeFile(target)).toBe(false);

    // ロックなしでも file_states 不在・非公開・REVOKED・expected 不一致は false
    fake.docs.delete('invoice_locks/file_old-file-1');
    expect(await shareStore.canRevokeFile({ ...target, fileId: 'missing-file-1' })).toBe(false);
    expect(await shareStore.canRevokeFile({ ...target, fileId: 'old-revoked' })).toBe(false);
    expect(await shareStore.canRevokeFile({ ...target, fileId: 'old-private' })).toBe(false);
    expect(await shareStore.canRevokeFile({ ...target, expected: { ...expected, lastRequestId: 'EvOther' } })).toBe(
      false
    );
    expect(
      await shareStore.canRevokeFile({ ...target, expected: { ...expected, lastSentAtMillis: NOW.getTime() } })
    ).toBe(false);

    // すべて満たせば true
    expect(await shareStore.canRevokeFile(target)).toBe(true);

    // 不正 ID / invoiceKey / スキーマ違反文書は FileStateSchemaError
    await expect(shareStore.canRevokeFile({ fileId: '../bad', invoiceKey: '26-1031-1_cls', expected })).rejects.toThrow(
      FileStateSchemaError
    );
    await expect(shareStore.canRevokeFile({ fileId: 'old-file-1', invoiceKey: '../bad', expected })).rejects.toThrow(
      FileStateSchemaError
    );
    await expect(
      shareStore.canRevokeFile({ fileId: 'old-bad-id', invoiceKey: '26-1031-1_cls', expected })
    ).rejects.toThrow(FileStateSchemaError);
  });
});

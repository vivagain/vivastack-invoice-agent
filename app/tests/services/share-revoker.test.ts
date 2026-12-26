/**
 * @module tests/services/share-revoker
 * 再利用可能な共有解除モジュール（{@link createShareRevoker}、Phase 5 スライス 11 と Phase 6 日次バッチで共有）の単体テスト。
 * Drive 解除 + `file_states` 更新 + `send_logs` 一括更新、部分失敗、重複除外、`send_logs` 更新失敗時の継続、NFR-06 を確かめる。
 */
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import { DriveShareError } from '../../src/services/drive-share-contract.ts';
import type { FileState } from '../../src/services/firestore.ts';
import type { SendLogShareUpdate } from '../../src/services/send-log.ts';
import { createFileShareStore } from '../../src/services/send-store.ts';
import { createShareRevoker } from '../../src/services/share-revoker.ts';
import { createFakeFirestore, type StoredDoc } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';

const STARTED = new Date('2026-10-10T02:00:00.000Z');
const NOW = new Date('2026-10-15T02:01:00.000Z');

const fileState = (fileId: string, patch: Partial<FileState> = {}): FileState => ({
  fileId,
  fileName: `VS26-1031-${fileId}_CLS.pdf`,
  invoiceKey: '26-1031-1_cls',
  lastSentAt: Timestamp.fromDate(STARTED),
  lastSendStatus: 'SENT',
  lastSentSha256: 'b'.repeat(64),
  shareStatus: 'PUBLIC',
  shareExpiresAt: '2026-11-10',
  revokedAt: null,
  lastRequestId: 'EvOld01',
  ...patch
});

function setup(
  initialDocs: Record<string, StoredDoc>,
  overrides: {
    unpublish?: (fileId: string) => Promise<void>;
    updateShareStatuses?: (updates: readonly SendLogShareUpdate[]) => Promise<void>;
  } = {}
) {
  const fake = createFakeFirestore(initialDocs);
  const { logger, lines } = createCapturingLogger();
  const unpublish = vi.fn(async (fileId: string) => {
    await overrides.unpublish?.(fileId);
  });
  const updateShareStatuses = vi.fn(async (updates: readonly SendLogShareUpdate[]) => {
    await overrides.updateShareStatuses?.(updates);
  });
  const revoker = createShareRevoker({
    driveShare: { unpublish },
    fileShareStore: createFileShareStore(fake.db, () => NOW),
    sendLog: { updateShareStatuses },
    logger,
    clock: () => NOW
  });
  return { ...fake, revoker, unpublish, updateShareStatuses, lines };
}

describe('createShareRevoker', () => {
  test('returns immediately without calling Drive, Firestore, or Sheets when targets is empty', async () => {
    const s = setup({});

    const result = await s.revoker.revokeFiles([]);

    expect(result).toEqual({
      revokedFiles: [],
      failedFiles: [],
      skippedFiles: [],
      staleAfterUnpublishFiles: [],
      deferredFiles: [],
      logUpdated: true,
      logUpdateFailedCount: 0
    });
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.updateShareStatuses).not.toHaveBeenCalled();
  });

  test('revokes deduplicated targets serially, updates file_states to REVOKED, and calls send_logs once', async () => {
    const f1 = fileState('old-1');
    const f2 = fileState('old-2', { shareStatus: 'REVOKE_FAILED' });
    const s = setup({
      'file_states/old-1': f1,
      'file_states/old-2': f2
    });

    const result = await s.revoker.revokeFiles([f1, f1, f2]);

    expect(s.unpublish).toHaveBeenCalledTimes(2);
    expect(s.unpublish.mock.calls.map(c => c[0])).toEqual(['old-1', 'old-2']);
    expect(result.revokedFiles).toEqual([f1, f2]);
    expect(result.failedFiles).toEqual([]);
    expect(result.logUpdated).toBe(true);
    expect(s.docs.get('file_states/old-1')).toMatchObject({
      shareStatus: 'REVOKED',
      revokedAt: Timestamp.fromDate(NOW),
      lastSendStatus: 'SENT',
      lastRequestId: 'EvOld01'
    });
    expect(s.docs.get('file_states/old-2')).toMatchObject({
      shareStatus: 'REVOKED',
      revokedAt: Timestamp.fromDate(NOW)
    });
    expect(s.updateShareStatuses).toHaveBeenCalledExactlyOnceWith([
      { fileId: 'old-1', shareStatus: 'REVOKED', revokedAt: '2026-10-15T11:01:00+09:00' },
      { fileId: 'old-2', shareStatus: 'REVOKED', revokedAt: '2026-10-15T11:01:00+09:00' }
    ]);
  });

  test('handles partial failure: marks failed file REVOKE_FAILED in file_states and send_logs while revoking succeeding files', async () => {
    const f1 = fileState('old-1');
    const f2 = fileState('old-2');
    const s = setup(
      {
        'file_states/old-1': f1,
        'file_states/old-2': f2
      },
      {
        unpublish: async id => {
          if (id === 'old-2') throw new DriveShareError('forbidden', 403);
        }
      }
    );

    const result = await s.revoker.revokeFiles([f1, f2]);

    expect(result.revokedFiles).toEqual([f1]);
    expect(result.failedFiles).toEqual([f2]);
    expect(result.logUpdated).toBe(true);
    expect(s.docs.get('file_states/old-1')).toMatchObject({
      shareStatus: 'REVOKED',
      revokedAt: Timestamp.fromDate(NOW)
    });
    expect(s.docs.get('file_states/old-2')).toMatchObject({
      shareStatus: 'REVOKE_FAILED',
      revokedAt: null,
      lastSendStatus: 'SENT',
      lastRequestId: 'EvOld01'
    });
    expect(s.updateShareStatuses).toHaveBeenCalledExactlyOnceWith([
      { fileId: 'old-1', shareStatus: 'REVOKED', revokedAt: '2026-10-15T11:01:00+09:00' },
      { fileId: 'old-2', shareStatus: 'REVOKE_FAILED' }
    ]);
  });

  test('does not throw when send_logs updateShareStatuses fails, and logs sanitized warning without file IDs or names', async () => {
    const f1 = fileState('old-secret-id');
    const s = setup(
      { 'file_states/old-secret-id': f1 },
      {
        updateShareStatuses: async () => {
          throw new Error('Sheets unavailable for old-secret-id');
        }
      }
    );

    const result = await s.revoker.revokeFiles([f1], { requestId: 'EvReq01' });

    expect(result).toEqual({
      revokedFiles: [f1],
      failedFiles: [],
      skippedFiles: [],
      staleAfterUnpublishFiles: [],
      deferredFiles: [],
      logUpdated: false,
      logUpdateFailedCount: 1
    });
    expect(s.docs.get('file_states/old-secret-id')).toMatchObject({ shareStatus: 'REVOKED' });
    const logs = s.lines.join('\n');
    expect(logs).toContain('send.log_failed');
    expect(logs).not.toContain('old-secret-id');
    expect(logs).not.toContain(f1.fileName);
  });

  test('records file in failedFiles if file_states update fails after unpublish succeeds', async () => {
    const f1 = fileState('old-1');
    const { logger, lines } = createCapturingLogger();
    const revoker = createShareRevoker({
      driveShare: { unpublish: vi.fn(async () => {}) },
      fileShareStore: {
        canRevokeFile: async () => true,
        updateFileShareStatus: async () => {
          throw new Error('Firestore down');
        }
      },
      sendLog: { updateShareStatuses: vi.fn(async () => {}) },
      logger,
      clock: () => NOW
    });

    const result = await revoker.revokeFiles([f1], { requestId: 'EvReq01' });

    expect(result.revokedFiles).toEqual([]);
    expect(result.failedFiles).toEqual([f1]);
    expect(lines.join('\n')).not.toContain('old-1');
    expect(lines.join('\n')).not.toContain(f1.fileName);
  });

  test('R2-1: skips REVOKE_FAILED update when already_revoked concurrently, omits logUpdate on storeError in handleUnpublishFailure, and logs DriveShareError kind', async () => {
    const f1 = fileState('old-1');
    const f2 = fileState('old-2');
    const f3 = fileState('old-3');
    const { logger, lines } = createCapturingLogger();
    const updateShareStatuses = vi.fn(async () => {});
    const revoker = createShareRevoker({
      driveShare: {
        unpublish: async id => {
          if (id === 'old-1') throw new DriveShareError('failed', 503);
          if (id === 'old-3') throw new DriveShareError('forbidden', 403);
        }
      },
      fileShareStore: {
        canRevokeFile: async () => true,
        updateFileShareStatus: async params => {
          if (params.fileId === 'old-1') return 'already_revoked';
          if (params.fileId === 'old-2') return 'missing';
          throw new Error('Firestore down');
        }
      },
      sendLog: { updateShareStatuses },
      logger,
      clock: () => NOW
    });

    const result = await revoker.revokeFiles([f1, f2, f3], { requestId: 'EvReq01' });

    expect(result.revokedFiles).toEqual([]);
    expect(result.failedFiles).toEqual([f2, f3]);
    expect(result.logUpdated).toBe(true);
    expect(result.logUpdateFailedCount).toBe(0);
    // R2-1: unpublish 失敗後の storeError でも unverified のまま send_logs を更新しない
    expect(updateShareStatuses).not.toHaveBeenCalled();
    const parsedLogs = lines.map(l => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLogs).toContainEqual(
      expect.objectContaining({
        severity: 'WARNING',
        message: 'send.attempt_failed',
        request_id: 'EvReq01',
        outcome: 'retryable_error',
        component: 'drive',
        problems: ['forbidden']
      })
    );
    // old-1 (already_revoked concurrently) does not emit drive attempt_failed
    expect(parsedLogs.filter(l => l.component === 'drive')).toHaveLength(1);
  });

  test('R1-1: skips unpublish when canRevokeFile returns false, and records staleAfterUnpublishFiles when stale occurs after unpublish', async () => {
    const fLocked = fileState('old-locked');
    const fStaleAfterUnpublish = fileState('old-stale-race');
    const fPrivate = fileState('old-private', { shareStatus: 'PRIVATE' });
    const fOk = fileState('old-ok');
    const { logger, lines } = createCapturingLogger();
    const unpublish = vi.fn(async (_fileId: string) => {});
    const updateShareStatuses = vi.fn(async () => {});
    const updateFileShareStatus = vi.fn(async (params: { fileId: string }) => {
      if (params.fileId === 'old-stale-race') return 'stale' as const;
      if (params.fileId === 'old-private') return 'not_public' as const;
      return 'updated' as const;
    });
    const revoker = createShareRevoker({
      driveShare: { unpublish },
      fileShareStore: {
        canRevokeFile: async params => params.fileId !== 'old-locked',
        updateFileShareStatus
      },
      sendLog: { updateShareStatuses },
      logger,
      clock: () => NOW
    });

    const result = await revoker.revokeFiles([fLocked, fStaleAfterUnpublish, fPrivate, fOk], {
      requestId: 'EvReq01',
      excludeLockRequestId: 'EvLock01'
    });

    expect(unpublish.mock.calls.map(c => c[0])).toEqual(['old-stale-race', 'old-private', 'old-ok']);
    expect(updateFileShareStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        fileId: 'old-ok',
        expected: { lastRequestId: 'EvOld01', lastSentAtMillis: STARTED.getTime() }
      })
    );
    expect(result.revokedFiles).toEqual([fOk]);
    expect(result.skippedFiles).toEqual([fLocked, fPrivate]);
    expect(result.staleAfterUnpublishFiles).toEqual([fStaleAfterUnpublish]);
    expect(result.failedFiles).toEqual([]);
    expect(result.deferredFiles).toEqual([]);
    expect(updateShareStatuses).toHaveBeenCalledExactlyOnceWith([
      { fileId: 'old-ok', shareStatus: 'REVOKED', revokedAt: '2026-10-15T11:01:00+09:00' }
    ]);
    expect(lines.some(l => l.includes('WARNING'))).toBe(true);
  });

  test('R1-1 / R2-4: canRevokeFile blocks unpublish when file_states expected mismatches, and requestId alone does not exclude active lock', async () => {
    const fChanged = fileState('old-changed');
    const fLocked = fileState('old-locked');
    const s = setup({
      'file_states/old-changed': fileState('old-changed', {
        lastRequestId: 'EvNewer',
        lastSentAt: Timestamp.fromDate(NOW)
      }),
      'file_states/old-locked': fLocked,
      'approval_requests/EvActive': {
        requestId: 'EvActive',
        eventId: 'EvActive',
        status: 'PROCESSING'
      },
      'invoice_locks/file_old-locked': { requestId: 'EvActive', lockedAt: Timestamp.fromDate(NOW) }
    });

    // requestId に EvActive を渡しても excludeLockRequestId がなければロック除外されない（R2-4）
    const resWithoutExclude = await s.revoker.revokeFiles([fChanged, fLocked], { requestId: 'EvActive' });
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(resWithoutExclude.skippedFiles).toEqual([fChanged, fLocked]);
    expect(resWithoutExclude.staleAfterUnpublishFiles).toEqual([]);

    // excludeLockRequestId を明示すれば自依頼ロックのみ除外され、fLocked は解除される（fChanged は expected 不一致のままスキップ）
    const resWithExclude = await s.revoker.revokeFiles([fChanged, fLocked], {
      requestId: 'EvLogOnly',
      excludeLockRequestId: 'EvActive'
    });
    expect(s.unpublish).toHaveBeenCalledExactlyOnceWith('old-locked');
    expect(resWithExclude.skippedFiles).toEqual([fChanged]);
    expect(resWithExclude.revokedFiles).toEqual([fLocked]);
  });

  test('R2-3: logUpdateFailedCount reports only the number of logUpdates actually attempted when send_logs fails', async () => {
    const fOk = fileState('old-ok');
    const fStoreErr = fileState('old-store-err');
    const { logger } = createCapturingLogger();
    const revoker = createShareRevoker({
      driveShare: {
        unpublish: async id => {
          if (id === 'old-store-err') throw new DriveShareError('failed', 503);
        }
      },
      fileShareStore: {
        canRevokeFile: async () => true,
        updateFileShareStatus: async params => {
          if (params.fileId === 'old-store-err') throw new Error('Firestore down');
          return 'updated';
        }
      },
      sendLog: {
        updateShareStatuses: async () => {
          throw new Error('Sheets down');
        }
      },
      logger,
      clock: () => NOW
    });

    const result = await revoker.revokeFiles([fOk, fStoreErr], { requestId: 'EvReq01' });

    expect(result.revokedFiles).toEqual([fOk]);
    expect(result.failedFiles).toEqual([fStoreErr]);
    expect(result.logUpdated).toBe(false);
    expect(result.logUpdateFailedCount).toBe(1);
  });

  test('stops processing and returns deferredFiles when canContinue returns false or throws, still updating send_logs for processed files', async () => {
    const f1 = fileState('old-1');
    const f2 = fileState('old-2');
    const f3 = fileState('old-3');
    const s = setup({
      'file_states/old-1': f1,
      'file_states/old-2': f2,
      'file_states/old-3': f3
    });
    let checks = 0;

    const result = await s.revoker.revokeFiles([f1, f2, f3], {
      requestId: 'EvReq01',
      canContinue: async () => ++checks === 1
    });

    expect(s.unpublish.mock.calls.map(c => c[0])).toEqual(['old-1']);
    expect(result.revokedFiles).toEqual([f1]);
    expect(result.deferredFiles).toEqual([f2, f3]);
    expect(s.updateShareStatuses).toHaveBeenCalledExactlyOnceWith([
      { fileId: 'old-1', shareStatus: 'REVOKED', revokedAt: '2026-10-15T11:01:00+09:00' }
    ]);

    const sThrow = setup({ 'file_states/old-1': f1, 'file_states/old-2': f2 });
    const resThrow = await sThrow.revoker.revokeFiles([f1, f2], {
      requestId: 'EvReq01',
      canContinue: async () => {
        throw new Error('lease check timeout');
      }
    });
    expect(sThrow.unpublish).not.toHaveBeenCalled();
    expect(resThrow.deferredFiles).toEqual([f1, f2]);
  });
});

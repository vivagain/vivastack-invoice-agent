/**
 * @module tests/services/send-correction-revoke
 * Phase 5 スライス 11（Task 17: 訂正版送信後の旧ファイル共有解除）の統合テスト。
 * 実際の {@link createSendStore}・{@link createApprovalStore}・{@link createSendLogWriter}・{@link createSendService}
 * を使い、TC-FR-15-03〜05、同一 ID 除外、複数ファイル混在、冪等性（`SENT_SAVED` 再試行）、NFR-06 を確かめる。
 */
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import type { DriveFileMismatch } from '../../src/services/drive-files.ts';
import { DriveShareError } from '../../src/services/drive-share-contract.ts';
import { createApprovalStore } from '../../src/services/firestore.ts';
import { GmailError } from '../../src/services/gmail-contract.ts';
import { createSendLogWriter, SEND_LOG_HEADERS, type SendLogSheetsClient } from '../../src/services/send-log.ts';
import {
  oldRevokeDeferredNoticeTextOf,
  oldRevokeFailedNoticeTextOf,
  oldRevokeStaleNoticeTextOf
} from '../../src/services/send-messages.ts';
import { createSendService } from '../../src/services/send-service.ts';
import { createSendStore, type SendStore } from '../../src/services/send-store.ts';
import type { PostThreadMessageParams } from '../../src/services/slack-poster.ts';
import { approvalFile, processingRequest, REQUEST_ID, sendState } from '../approval-request-fixture.ts';
import { createFakeFirestore, type StoredDoc } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';
import { ALLOWED, initialLocks, NOW, PATH, STARTED } from './send-flow-setup.ts';

const OLD_1 = 'id-old-VS26-1031-01_CLS-pdf';
const OLD_2 = 'id-old-VS26-1031-01_CLS-v2-pdf';
const OTHER_INVOICE_FILE = 'id-old-VS26-1031-02_CLS-pdf';
const NEW_1 = 'id-new-VS26-1031-01_CLS-pdf';
const NEW_UNSENT = 'id-new-VS26-1031-03_CLS-pdf';

const KEY_1 = '26-1031-1_cls';
const KEY_2 = '26-1031-2_cls';
const KEY_3 = '26-1031-3_cls';

const COLUMN = (name: (typeof SEND_LOG_HEADERS)[number]) => SEND_LOG_HEADERS.indexOf(name);
const indexOfLetters = (letters: string): number =>
  [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;

function parseCellRange(range: string): { rowIndex: number; colIndex: number } {
  const match = /^([A-Z]+)(\d+)$/.exec(range.slice('send_logs!'.length));
  if (!match?.[1] || !match[2]) throw new Error(`unexpected range: ${range}`);
  return { rowIndex: Number(match[2]) - 1, colIndex: indexOfLetters(match[1]) };
}

function makeLogRow(patch: Partial<Record<(typeof SEND_LOG_HEADERS)[number], string>>): string[] {
  const row = new Array<string>(SEND_LOG_HEADERS.length).fill('');
  for (const [k, v] of Object.entries(patch)) {
    row[COLUMN(k as (typeof SEND_LOG_HEADERS)[number])] = v;
  }
  return row;
}

const fileStateDoc = (fileId: string, invoiceKey: string, patch: StoredDoc = {}): StoredDoc => ({
  fileId,
  fileName: `${fileId}.pdf`,
  invoiceKey,
  lastSentAt: Timestamp.fromDate(STARTED),
  lastSendStatus: 'SENT',
  lastSentSha256: 'b'.repeat(64),
  shareStatus: 'PUBLIC',
  shareExpiresAt: '2026-11-14',
  revokedAt: null,
  lastRequestId: 'EvOld01',
  ...patch
});

const correctionFile = (fileId: string, fileName: string, invoiceKey = KEY_1) => ({
  ...approvalFile(fileName),
  fileId,
  invoiceKey,
  webViewLink: `https://drive.google.com/file/d/${fileId}/view`,
  sendHistory: 'correction' as const,
  alreadySent: true,
  lastSentAt: Timestamp.fromDate(STARTED),
  lastSendStatus: 'SENT' as const,
  lastSentSha256: 'b'.repeat(64),
  lastFileId: OLD_1,
  lastRequestId: 'EvOld01',
  lastShareStatus: 'PUBLIC' as const,
  lastShareExpiresAt: '2026-11-14'
});

function setupWithRealSheets(
  request: ReturnType<typeof processingRequest>,
  options: {
    extraDocs?: Record<string, StoredDoc>;
    initialLogRows?: string[][];
    unpublish?: (fileId: string) => Promise<void>;
    listAnyone?: (fileId: string) => Promise<{ id: string; role: string }[]>;
    sendDraft?: (draftId: string) => Promise<string>;
    checkFiles?: () => Promise<readonly DriveFileMismatch[]>;
    failBatchUpdate?: boolean;
  } = {}
) {
  const rows: string[][] = [[...SEND_LOG_HEADERS], ...(options.initialLogRows ?? [])];
  const batchUpdates: { valueInputOption: string; data: { range: string; values: string[][] }[] }[] = [];
  const sheetsClient: SendLogSheetsClient = {
    spreadsheets: {
      values: {
        get: async () => ({ data: { values: [rows[0] ?? []] } }),
        batchGet: async ({ ranges }) => ({
          data: {
            valueRanges: ranges.map(range => {
              const index = indexOfLetters(range.slice('send_logs!'.length).split(':')[0] ?? '');
              return { values: rows.map(row => (row[index] === undefined ? [] : [row[index]])) };
            })
          }
        }),
        append: async ({ requestBody }) => {
          rows.push(...requestBody.values.map(r => [...r]));
          return {};
        },
        batchUpdate: async ({ requestBody }) => {
          if (options.failBatchUpdate) throw new Error('Sheets batchUpdate down');
          batchUpdates.push({ valueInputOption: requestBody.valueInputOption, data: requestBody.data });
          for (const item of requestBody.data) {
            const { rowIndex, colIndex } = parseCellRange(item.range);
            const row = rows[rowIndex];
            if (row !== undefined) {
              while (row.length <= colIndex) row.push('');
              row[colIndex] = item.values[0]?.[0] ?? '';
            }
          }
          return {};
        }
      }
    }
  };
  const fake = createFakeFirestore({
    [PATH]: request,
    ...initialLocks(),
    ...options.extraDocs
  });
  const { logger, lines } = createCapturingLogger();
  const writer = createSendLogWriter({ spreadsheetId: 'sheet-1', logger, sheetsClient });
  const unpublish = vi.fn(async (fileId: string) => {
    await options.unpublish?.(fileId);
  });
  const postThreadMessage = vi.fn(async (_params: PostThreadMessageParams) => ({
    ok: true as const,
    ts: '1700000009.000100'
  }));
  const updateMessage = vi.fn(async () => {});
  const service = createSendService({
    sendStore: createSendStore(fake.db, () => NOW),
    approvalStore: createApprovalStore(fake.db, () => NOW),
    driveFileChecker: { checkFiles: vi.fn(async () => (options.checkFiles ? options.checkFiles() : [])) },
    driveShare: {
      listAnyone: vi.fn(async id => (options.listAnyone ? options.listAnyone(id) : [])),
      publish: vi.fn(async () => {}),
      unpublish
    },
    sendLog: writer,
    slackPoster: { postThreadMessage, updateMessage },
    gmail: {
      getSenderAddress: vi.fn(async () => 'sender@example.com'),
      createDraft: vi.fn(async () => 'draft-1'),
      getDraft: vi.fn(async () => 'draft-1'),
      sendDraft: vi.fn(async id => (options.sendDraft ? options.sendDraft(id) : 'msg-1')),
      deleteDraft: vi.fn(async () => {})
    },
    appEnv: 'dev',
    shareTtlDays: 30,
    mailSignature: 'Sig',
    approvers: { kind: 'users', userIds: ['U0000001'] },
    recipients: ALLOWED,
    logger,
    clock: () => NOW
  });
  return { ...fake, service, rows, batchUpdates, unpublish, postThreadMessage, lines };
}

describe('Task 17: revoking old files after correction send succeeds', () => {
  test('TC-FR-15-03: revokes old PUBLIC/REVOKE_FAILED files of the same invoiceKey, keeps unrelated file PUBLIC, and updates send_logs in RAW batchUpdate', async () => {
    const req = processingRequest({
      files: [
        correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1),
        {
          ...approvalFile('VS26-1031-03_CLS.pdf'),
          fileId: NEW_UNSENT,
          invoiceKey: KEY_3,
          webViewLink: `https://drive.google.com/file/d/${NEW_UNSENT}/view`
        }
      ]
    });
    const s = setupWithRealSheets(req, {
      extraDocs: {
        [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, {
          fileName: 'VS26-1031-01_CLS.pdf',
          shareStatus: 'PUBLIC'
        }),
        [`file_states/${OLD_2}`]: fileStateDoc(OLD_2, KEY_1, {
          fileName: 'VS26-1031-01_CLS_old.pdf',
          shareStatus: 'REVOKE_FAILED'
        }),
        'file_states/already-revoked': fileStateDoc('already-revoked', KEY_1, {
          shareStatus: 'REVOKED',
          revokedAt: Timestamp.fromDate(STARTED)
        }),
        [`file_states/${OTHER_INVOICE_FILE}`]: fileStateDoc(OTHER_INVOICE_FILE, KEY_2, {
          fileName: 'VS26-1031-02_CLS.pdf',
          shareStatus: 'PUBLIC'
        })
      },
      initialLogRows: [
        makeLogRow({
          request_id: 'EvOld01',
          drive_file_id: OLD_1,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        }),
        makeLogRow({
          request_id: 'EvOld01',
          drive_file_id: OTHER_INVOICE_FILE,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        }),
        makeLogRow({
          request_id: 'EvOld02',
          drive_file_id: OLD_2,
          send_status: 'APPROVED_SENT',
          share_status: 'REVOKE_FAILED'
        })
      ]
    });

    const outcome = await s.service.handleSend(REQUEST_ID);

    expect(outcome).toBe('sent');
    expect(s.unpublish).toHaveBeenCalledTimes(2);
    expect(s.unpublish.mock.calls.map(c => c[0])).toEqual([OLD_1, OLD_2]);
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    expect(s.docs.get(`file_states/${OLD_1}`)).toMatchObject({
      shareStatus: 'REVOKED',
      revokedAt: Timestamp.fromDate(NOW),
      lastSendStatus: 'SENT',
      lastRequestId: 'EvOld01'
    });
    expect(s.docs.get(`file_states/${OLD_2}`)).toMatchObject({
      shareStatus: 'REVOKED',
      revokedAt: Timestamp.fromDate(NOW)
    });
    // 今送ったファイルと前回一緒に送った別キーのファイルは PUBLIC のまま
    expect(s.docs.get(`file_states/${NEW_1}`)).toMatchObject({ shareStatus: 'PUBLIC', revokedAt: null });
    expect(s.docs.get(`file_states/${NEW_UNSENT}`)).toMatchObject({ shareStatus: 'PUBLIC', revokedAt: null });
    expect(s.docs.get(`file_states/${OTHER_INVOICE_FILE}`)).toMatchObject({ shareStatus: 'PUBLIC', revokedAt: null });

    // send_logs: 旧ファイル行のみ REVOKED + revoked_at、別ファイルと新ファイルは PUBLIC のまま
    expect(s.batchUpdates).toHaveLength(1);
    expect(s.batchUpdates[0]?.valueInputOption).toBe('RAW');
    expect(s.rows[1]?.[COLUMN('share_status')]).toBe('REVOKED');
    expect(s.rows[1]?.[COLUMN('revoked_at')]).toBe('2026-10-15T11:01:00+09:00');
    expect(s.rows[2]?.[COLUMN('share_status')]).toBe('PUBLIC');
    expect(s.rows[2]?.[COLUMN('revoked_at')]).toBe('');
    expect(s.rows[3]?.[COLUMN('share_status')]).toBe('REVOKED');
    expect(s.rows[3]?.[COLUMN('revoked_at')]).toBe('2026-10-15T11:01:00+09:00');
    const newRow = s.rows.find(r => r[COLUMN('drive_file_id')] === NEW_1);
    expect(newRow?.[COLUMN('share_status')]).toBe('PUBLIC');
  });

  test('Task 17 GOTCHA: same-file overwrite correction NEVER revokes the current file ID', async () => {
    const req = processingRequest({
      files: [
        {
          ...correctionFile(OLD_1, 'VS26-1031-01_CLS.pdf', KEY_1),
          lastFileId: OLD_1,
          shareStatus: 'PUBLIC',
          shareExpiresAt: '2026-11-10'
        }
      ]
    });
    const s = setupWithRealSheets(req, {
      extraDocs: {
        [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, { shareStatus: 'PUBLIC' })
      },
      listAnyone: async () => [{ id: 'anyone-1', role: 'reader' }]
    });

    const outcome = await s.service.handleSend(REQUEST_ID);

    expect(outcome).toBe('sent');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(`file_states/${OLD_1}`)).toMatchObject({
      shareStatus: 'PUBLIC',
      revokedAt: null,
      lastRequestId: REQUEST_ID
    });
    expect(s.batchUpdates).toEqual([]);
  });

  test('TC-FR-15-04: keeps old file share PUBLIC when correction fails before sending or ends SEND_UNKNOWN', async () => {
    // 1. 送信前失敗 (files_changed)
    const failedReq = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const failed = setupWithRealSheets(failedReq, {
      extraDocs: { [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1) },
      initialLogRows: [
        makeLogRow({
          request_id: 'EvOld01',
          drive_file_id: OLD_1,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        })
      ],
      checkFiles: async () => [{ fileId: NEW_1, problem: 'unreadable' }]
    });
    expect(await failed.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(failed.unpublish).not.toHaveBeenCalled();
    expect(failed.docs.get(`file_states/${OLD_1}`)).toMatchObject({ shareStatus: 'PUBLIC' });
    expect(failed.rows[1]?.[COLUMN('share_status')]).toBe('PUBLIC');

    // 2. 送信結果不明 (SEND_UNKNOWN)
    const unknown = setupWithRealSheets(failedReq, {
      extraDocs: { [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1) },
      initialLogRows: [
        makeLogRow({
          request_id: 'EvOld01',
          drive_file_id: OLD_1,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        })
      ],
      sendDraft: async () => {
        throw new GmailError('not_found', 404);
      }
    });
    expect(await unknown.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(unknown.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN' });
    expect(unknown.unpublish).not.toHaveBeenCalled();
    expect(unknown.docs.get(`file_states/${OLD_1}`)).toMatchObject({ shareStatus: 'PUBLIC' });
    expect(unknown.rows[1]?.[COLUMN('share_status')]).toBe('PUBLIC');
  });

  test('TC-FR-15-05: partial failure marks REVOKE_FAILED in file_states & send_logs, posts thread warning, logs ERROR without leaks, and STILL transitions to SENT', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const s = setupWithRealSheets(req, {
      extraDocs: {
        [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' }),
        [`file_states/${OLD_2}`]: fileStateDoc(OLD_2, KEY_1, { fileName: 'VS26-1031-01_CLS_v2.pdf' })
      },
      initialLogRows: [
        makeLogRow({
          request_id: 'EvOld01',
          drive_file_id: OLD_1,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        }),
        makeLogRow({
          request_id: 'EvOld02',
          drive_file_id: OLD_2,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        })
      ],
      unpublish: async id => {
        if (id === OLD_2) throw new DriveShareError('forbidden', 403);
      }
    });

    const outcome = await s.service.handleSend(REQUEST_ID);

    expect(outcome).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT', send: { leaseToken: null, leaseUntil: null } });
    expect(s.docs.get(`file_states/${OLD_1}`)).toMatchObject({
      shareStatus: 'REVOKED',
      revokedAt: Timestamp.fromDate(NOW)
    });
    expect(s.docs.get(`file_states/${OLD_2}`)).toMatchObject({
      shareStatus: 'REVOKE_FAILED',
      revokedAt: null,
      lastSendStatus: 'SENT',
      lastRequestId: 'EvOld01'
    });
    expect(s.rows[1]?.[COLUMN('share_status')]).toBe('REVOKED');
    expect(s.rows[2]?.[COLUMN('share_status')]).toBe('REVOKE_FAILED');

    // スレッド警告には失敗した旧ファイル名のみが含まれ、成功した旧ファイル名や ID は含まれない
    expect(s.postThreadMessage).toHaveBeenCalledTimes(2);
    const warningText = s.postThreadMessage.mock.calls[1]?.[0].text ?? '';
    expect(warningText).toContain('REVOKE_FAILED');
    expect(warningText).toContain('VS26-1031-01_CLS_v2.pdf');
    expect(warningText).not.toContain('VS26-1031-01_CLS_v1.pdf');
    expect(warningText).not.toContain(OLD_2);

    // ERROR ログ（NFR-06 準拠：ファイル ID・ファイル名・URL・メールアドレスなし）
    const logs = s.lines.map(l => JSON.parse(l) as Record<string, unknown>);
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        message: 'send.old_revoke_failed',
        request_id: REQUEST_ID,
        file_count: 1,
        component: 'send',
        outcome: 'error'
      })
    );
    const rawLogs = s.lines.join('\n');
    for (const secret of [OLD_1, OLD_2, NEW_1, 'VS26-1031-01_CLS_v2.pdf', 'cls@example.com', 'drive.google.com']) {
      expect(rawLogs).not.toContain(secret);
    }
  });

  test('TC-FR-15-05: still transitions to SENT even when send_logs batchUpdate fails or findFileStatesByInvoiceKeys fails', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });

    // 1. send_logs batchUpdate failure
    const sheetsDown = setupWithRealSheets(req, {
      extraDocs: { [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1) },
      initialLogRows: [
        makeLogRow({
          request_id: 'EvOld01',
          drive_file_id: OLD_1,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        })
      ],
      failBatchUpdate: true
    });
    expect(await sheetsDown.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(sheetsDown.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    expect(sheetsDown.docs.get(`file_states/${OLD_1}`)).toMatchObject({ shareStatus: 'REVOKED' });

    // 2. findFileStatesByInvoiceKeys failure
    const fake = createFakeFirestore({
      [PATH]: req,
      ...initialLocks(),
      [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1)
    });
    const { logger } = createCapturingLogger();
    const postThreadMessage = vi.fn(async (_params: PostThreadMessageParams) => ({
      ok: true as const,
      ts: '1700000009.000100'
    }));
    const approvalStore = createApprovalStore(fake.db, () => NOW);
    let findCalls = 0;
    const service = createSendService({
      sendStore: createSendStore(fake.db, () => NOW),
      approvalStore: {
        getFileStates: approvalStore.getFileStates,
        findFileStatesByInvoiceKeys: async keys => {
          if (++findCalls >= 2) throw new Error('Firestore query timeout');
          return approvalStore.findFileStatesByInvoiceKeys(keys);
        }
      },
      driveFileChecker: { checkFiles: vi.fn(async () => []) },
      driveShare: {
        listAnyone: vi.fn(async () => []),
        publish: vi.fn(async () => {}),
        unpublish: vi.fn(async () => {})
      },
      sendLog: { record: vi.fn(async () => {}), updateShareStatuses: vi.fn(async () => {}) },
      slackPoster: { postThreadMessage, updateMessage: vi.fn(async () => {}) },
      gmail: {
        getSenderAddress: vi.fn(async () => 'sender@example.com'),
        createDraft: vi.fn(async () => 'draft-1'),
        getDraft: vi.fn(async () => 'draft-1'),
        sendDraft: vi.fn(async () => 'msg-1'),
        deleteDraft: vi.fn(async () => {})
      },
      appEnv: 'dev',
      shareTtlDays: 30,
      mailSignature: 'Sig',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: ALLOWED,
      logger,
      clock: () => NOW
    });
    expect(await service.handleSend(REQUEST_ID)).toBe('sent');
    expect(fake.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    expect(postThreadMessage).toHaveBeenCalledTimes(2);
    expect(postThreadMessage.mock.calls[1]?.[0].text).toContain('旧ファイルの共有状態の確認に失敗');
  });

  test('idempotency on SENT_SAVED retry: does not re-unpublish already REVOKED old files', async () => {
    const req = processingRequest({
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)],
      send: sendState({
        phase: 'SENT_SAVED',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        gmailMessageId: 'msg-1',
        sentAt: Timestamp.fromDate(NOW),
        files: [{ fileId: NEW_1, wasPublic: false }]
      })
    });
    const s = setupWithRealSheets(req, {
      extraDocs: {
        [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, {
          shareStatus: 'REVOKED',
          revokedAt: Timestamp.fromDate(STARTED)
        })
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
  });

  test('does not revoke old files when request has no correction files (same_content)', async () => {
    const req = processingRequest({
      files: [
        {
          ...correctionFile(NEW_1, 'VS26-1031-01_CLS.pdf', KEY_1),
          sha256: 'b'.repeat(64),
          sendHistory: 'same_content'
        }
      ]
    });
    const s = setupWithRealSheets(req, {
      extraDocs: { [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1) }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(`file_states/${OLD_1}`)).toMatchObject({ shareStatus: 'PUBLIC' });
  });

  test('R1-1: does not revoke newer file_states or files locked by an active subsequent request, and warns without revoking when sentAt is null', async () => {
    const LATER = new Date(NOW.getTime() + 5000);
    const req = processingRequest({
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)],
      send: sendState({
        phase: 'SENT_SAVED',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        gmailMessageId: 'msg-1',
        sentAt: Timestamp.fromDate(NOW),
        files: [{ fileId: NEW_1, wasPublic: false }]
      })
    });
    const s = setupWithRealSheets(req, {
      extraDocs: {
        // より新しい送信済みファイル（lastSentAt > sentAt）
        'file_states/newer-file': fileStateDoc('newer-file', KEY_1, {
          lastSentAt: Timestamp.fromDate(LATER),
          lastRequestId: 'EvNewer'
        }),
        // 旧ファイルだが後続の PROCESSING 依頼がロックを保持している
        [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1),
        'approval_requests/EvNext': processingRequest({ requestId: 'EvNext', eventId: 'EvNext', status: 'PROCESSING' }),
        [`invoice_locks/file_${OLD_1}`]: { requestId: 'EvNext', lockedAt: Timestamp.fromDate(NOW) }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get('file_states/newer-file')).toMatchObject({ shareStatus: 'PUBLIC' });
    expect(s.docs.get(`file_states/${OLD_1}`)).toMatchObject({ shareStatus: 'PUBLIC' });

    // sentAt === null の SENT_SAVED 復旧時は解除せず ERROR ログ + 手動確認警告
    const nullSentAtReq = processingRequest({
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)],
      send: sendState({
        phase: 'SENT_SAVED',
        draftId: 'draft-1',
        shareExpiresAt: '2026-11-14',
        gmailMessageId: 'msg-1',
        sentAt: null,
        files: [{ fileId: NEW_1, wasPublic: false }]
      })
    });
    const sNull = setupWithRealSheets(nullSentAtReq, {
      extraDocs: { [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1) }
    });
    expect(await sNull.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(sNull.unpublish).not.toHaveBeenCalled();
    expect(sNull.postThreadMessage).toHaveBeenCalledTimes(1);
    expect(sNull.postThreadMessage.mock.calls[0]?.[0].text).toContain('Drive で旧ファイルの共有設定を手動で確認・解除');
    expect(sNull.lines.map(l => JSON.parse(l) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ severity: 'ERROR', message: 'send.old_revoke_failed', request_id: REQUEST_ID })
    );
  });

  test('R1-3: logs ERROR send.old_revoke_log_failed and posts thread warning when send_logs updateShareStatuses fails', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const s = setupWithRealSheets(req, {
      extraDocs: { [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1) },
      initialLogRows: [
        makeLogRow({
          request_id: 'EvOld01',
          drive_file_id: OLD_1,
          send_status: 'APPROVED_SENT',
          share_status: 'PUBLIC'
        })
      ],
      failBatchUpdate: true
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.postThreadMessage).toHaveBeenCalledTimes(2);
    expect(s.postThreadMessage.mock.calls[1]?.[0].text).toContain('send_logs');
    const logs = s.lines.map(l => JSON.parse(l) as Record<string, unknown>);
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        message: 'send.old_revoke_log_failed',
        request_id: REQUEST_ID,
        file_count: 1,
        component: 'sheets',
        outcome: 'error'
      })
    );
    expect(s.lines.join('\n')).not.toContain(OLD_1);
  });

  test('R1-4: stops revoking remaining old files when lease/deadline reserve (55s) is exhausted, warns for deferred files, and transitions to SENT', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const fake = createFakeFirestore({
      [PATH]: req,
      ...initialLocks(),
      [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' }),
      [`file_states/${OLD_2}`]: fileStateDoc(OLD_2, KEY_1, { fileName: 'VS26-1031-01_CLS_v2.pdf' })
    });
    const { logger, lines } = createCapturingLogger();
    const postThreadMessage = vi.fn(async (_params: PostThreadMessageParams) => ({
      ok: true as const,
      ts: '1700000009.000100'
    }));
    const updateShareStatuses = vi.fn(async () => {});
    let currentTime = NOW.getTime();
    const clock = () => new Date(currentTime);
    const unpublish = vi.fn(async () => {
      // 1 件目の解除中に処理期限の残り時間が 55 秒未満になる
      currentTime = NOW.getTime() + 200_000;
    });
    const service = createSendService({
      sendStore: createSendStore(fake.db, clock),
      approvalStore: createApprovalStore(fake.db, clock),
      driveFileChecker: { checkFiles: vi.fn(async () => []) },
      driveShare: { listAnyone: vi.fn(async () => []), publish: vi.fn(async () => {}), unpublish },
      sendLog: { record: vi.fn(async () => {}), updateShareStatuses },
      slackPoster: { postThreadMessage, updateMessage: vi.fn(async () => {}) },
      gmail: {
        getSenderAddress: vi.fn(async () => 'sender@example.com'),
        createDraft: vi.fn(async () => 'draft-1'),
        getDraft: vi.fn(async () => 'draft-1'),
        sendDraft: vi.fn(async () => 'msg-1'),
        deleteDraft: vi.fn(async () => {})
      },
      appEnv: 'dev',
      shareTtlDays: 30,
      mailSignature: 'Sig',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: ALLOWED,
      logger,
      clock
    });

    const outcome = await service.handleSend(REQUEST_ID);

    expect(outcome).toBe('sent');
    expect(fake.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    expect(unpublish).toHaveBeenCalledTimes(1);
    expect(unpublish).toHaveBeenCalledWith(OLD_1);
    expect(fake.docs.get(`file_states/${OLD_1}`)).toMatchObject({ shareStatus: 'REVOKED' });
    expect(fake.docs.get(`file_states/${OLD_2}`)).toMatchObject({ shareStatus: 'PUBLIC' });
    expect(updateShareStatuses).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ fileId: OLD_1, shareStatus: 'REVOKED' })
    ]);
    expect(postThreadMessage).toHaveBeenCalledTimes(2);
    expect(postThreadMessage.mock.calls[1]?.[0].text).toContain('VS26-1031-01_CLS_v2.pdf');
    expect(postThreadMessage.mock.calls[1]?.[0].text).toContain('未処理');
    expect(postThreadMessage.mock.calls[1]?.[0].text).not.toContain('REVOKE_FAILED');
    expect(lines.map(l => JSON.parse(l) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ severity: 'ERROR', message: 'send.old_revoke_failed', file_count: 1 })
    );
  });

  test('R1-8 / R2-2: notice formatters cap file list at 30 and summarize overflow', () => {
    const files = Array.from({ length: 32 }, (_, i) => ({ fileName: `file-${i + 1}.pdf` }));
    for (const format of [oldRevokeFailedNoticeTextOf, oldRevokeDeferredNoticeTextOf, oldRevokeStaleNoticeTextOf]) {
      const text = format(files);
      expect(text).toContain('file-1.pdf');
      expect(text).toContain('file-30.pdf');
      expect(text).not.toContain('file-31.pdf');
      expect(text).toContain('…他 2 件');
    }
  });

  test('R2-2: posts separate thread warnings when both failedFiles and deferredFiles occur', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const fake = createFakeFirestore({
      [PATH]: req,
      ...initialLocks(),
      [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' }),
      [`file_states/${OLD_2}`]: fileStateDoc(OLD_2, KEY_1, { fileName: 'VS26-1031-01_CLS_v2.pdf' })
    });
    const { logger, lines } = createCapturingLogger();
    const postThreadMessage = vi.fn(async (_params: PostThreadMessageParams) => ({
      ok: true as const,
      ts: '1700000009.000100'
    }));
    let currentTime = NOW.getTime();
    const clock = () => new Date(currentTime);
    const service = createSendService({
      sendStore: createSendStore(fake.db, clock),
      approvalStore: createApprovalStore(fake.db, clock),
      driveFileChecker: { checkFiles: vi.fn(async () => []) },
      driveShare: {
        listAnyone: vi.fn(async () => []),
        publish: vi.fn(async () => {}),
        unpublish: vi.fn(async () => {
          currentTime = NOW.getTime() + 200_000;
          throw new DriveShareError('forbidden', 403);
        })
      },
      sendLog: { record: vi.fn(async () => {}), updateShareStatuses: vi.fn(async () => {}) },
      slackPoster: { postThreadMessage, updateMessage: vi.fn(async () => {}) },
      gmail: {
        getSenderAddress: vi.fn(async () => 'sender@example.com'),
        createDraft: vi.fn(async () => 'draft-1'),
        getDraft: vi.fn(async () => 'draft-1'),
        sendDraft: vi.fn(async () => 'msg-1'),
        deleteDraft: vi.fn(async () => {})
      },
      appEnv: 'dev',
      shareTtlDays: 30,
      mailSignature: 'Sig',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: ALLOWED,
      logger,
      clock
    });

    expect(await service.handleSend(REQUEST_ID)).toBe('sent');
    expect(postThreadMessage).toHaveBeenCalledTimes(3);
    expect(postThreadMessage.mock.calls[1]?.[0].text).toContain('REVOKE_FAILED');
    expect(postThreadMessage.mock.calls[1]?.[0].text).toContain('VS26-1031-01_CLS_v1.pdf');
    expect(postThreadMessage.mock.calls[1]?.[0].text).not.toContain('VS26-1031-01_CLS_v2.pdf');
    expect(postThreadMessage.mock.calls[2]?.[0].text).toContain('未処理');
    expect(postThreadMessage.mock.calls[2]?.[0].text).toContain('VS26-1031-01_CLS_v2.pdf');
    expect(postThreadMessage.mock.calls[2]?.[0].text).not.toContain('VS26-1031-01_CLS_v1.pdf');
    expect(lines.map(l => JSON.parse(l) as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ severity: 'ERROR', message: 'send.old_revoke_failed', file_count: 2 })
    );
  });

  test('R1-1: emits ERROR send.old_revoke_stale and Drive check notice when file_states becomes stale during unpublish', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const fake = createFakeFirestore({
      [PATH]: req,
      ...initialLocks(),
      [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' })
    });
    const { logger, lines } = createCapturingLogger();
    const postThreadMessage = vi.fn(async (_params: PostThreadMessageParams) => ({
      ok: true as const,
      ts: '1700000009.000100'
    }));
    const unpublish = vi.fn(async (fileId: string) => {
      // unpublish 実行中に後続の送信が完了して file_states が上書きされた競合を模擬
      fake.docs.set(`file_states/${fileId}`, {
        ...fileStateDoc(fileId, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' }),
        lastRequestId: 'EvSubsequent',
        lastSentAt: Timestamp.fromDate(new Date(NOW.getTime() + 1000))
      });
    });
    const service = createSendService({
      sendStore: createSendStore(fake.db, () => NOW),
      approvalStore: createApprovalStore(fake.db, () => NOW),
      driveFileChecker: { checkFiles: vi.fn(async () => []) },
      driveShare: { listAnyone: vi.fn(async () => []), publish: vi.fn(async () => {}), unpublish },
      sendLog: { record: vi.fn(async () => {}), updateShareStatuses: vi.fn(async () => {}) },
      slackPoster: { postThreadMessage, updateMessage: vi.fn(async () => {}) },
      gmail: {
        getSenderAddress: vi.fn(async () => 'sender@example.com'),
        createDraft: vi.fn(async () => 'draft-1'),
        getDraft: vi.fn(async () => 'draft-1'),
        sendDraft: vi.fn(async () => 'msg-1'),
        deleteDraft: vi.fn(async () => {})
      },
      appEnv: 'dev',
      shareTtlDays: 30,
      mailSignature: 'Sig',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: ALLOWED,
      logger,
      clock: () => NOW
    });

    expect(await service.handleSend(REQUEST_ID)).toBe('sent');
    expect(postThreadMessage).toHaveBeenCalledTimes(2);
    expect(postThreadMessage.mock.calls[1]?.[0].text).toContain('VS26-1031-01_CLS_v1.pdf');
    expect(postThreadMessage.mock.calls[1]?.[0].text).toContain('Drive');
    const logs = lines.map(l => JSON.parse(l) as Record<string, unknown>);
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        message: 'send.old_revoke_stale',
        request_id: REQUEST_ID,
        file_count: 1,
        component: 'send',
        outcome: 'error'
      })
    );
    expect(lines.join('\n')).not.toContain(OLD_1);
    expect(lines.join('\n')).not.toContain('VS26-1031-01_CLS_v1.pdf');
  });

  test('R2-3: send.old_revoke_log_failed file_count excludes failedFiles whose file_states update failed', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const fake = createFakeFirestore({
      [PATH]: req,
      ...initialLocks(),
      [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' }),
      [`file_states/${OLD_2}`]: fileStateDoc(OLD_2, KEY_1, { fileName: 'VS26-1031-01_CLS_v2.pdf' })
    });
    const { logger, lines } = createCapturingLogger();
    const realStore = createSendStore(fake.db, () => NOW);
    const wrappedStore: SendStore = {
      ...realStore,
      updateFileShareStatus: async params => {
        if (params.fileId === OLD_2) throw new Error('Firestore transient error');
        return realStore.updateFileShareStatus(params);
      }
    };
    const service = createSendService({
      sendStore: wrappedStore,
      approvalStore: createApprovalStore(fake.db, () => NOW),
      driveFileChecker: { checkFiles: vi.fn(async () => []) },
      driveShare: {
        listAnyone: vi.fn(async () => []),
        publish: vi.fn(async () => {}),
        unpublish: vi.fn(async id => {
          if (id === OLD_2) throw new DriveShareError('forbidden', 403);
        })
      },
      sendLog: {
        record: vi.fn(async () => {}),
        updateShareStatuses: vi.fn(async () => {
          throw new Error('Sheets error');
        })
      },
      slackPoster: {
        postThreadMessage: vi.fn(async () => ({ ok: true as const, ts: '1700000009.000100' })),
        updateMessage: vi.fn(async () => {})
      },
      gmail: {
        getSenderAddress: vi.fn(async () => 'sender@example.com'),
        createDraft: vi.fn(async () => 'draft-1'),
        getDraft: vi.fn(async () => 'draft-1'),
        sendDraft: vi.fn(async () => 'msg-1'),
        deleteDraft: vi.fn(async () => {})
      },
      appEnv: 'dev',
      shareTtlDays: 30,
      mailSignature: 'Sig',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: ALLOWED,
      logger,
      clock: () => NOW
    });

    expect(await service.handleSend(REQUEST_ID)).toBe('sent');
    const logs = lines.map(l => JSON.parse(l) as Record<string, unknown>);
    expect(logs).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        message: 'send.old_revoke_log_failed',
        request_id: REQUEST_ID,
        file_count: 1
      })
    );
  });

  test('R1-1: skips unpublish without stale warning when file_states is overwritten after findFileStatesByInvoiceKeys and before canRevokeFile', async () => {
    const req = processingRequest({
      files: [correctionFile(NEW_1, 'VS26-1031-01_CLS_rev.pdf', KEY_1)]
    });
    const fake = createFakeFirestore({
      [PATH]: req,
      ...initialLocks(),
      [`file_states/${OLD_1}`]: fileStateDoc(OLD_1, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' })
    });
    const { logger, lines } = createCapturingLogger();
    const realApprovalStore = createApprovalStore(fake.db, () => NOW);
    const wrappedApprovalStore = {
      ...realApprovalStore,
      findFileStatesByInvoiceKeys: async (keys: readonly string[]) => {
        const found = await realApprovalStore.findFileStatesByInvoiceKeys(keys);
        // 検索直後（canRevokeFile 実行前）に別送信が file_states を上書きしロックを解放した競合を模擬
        fake.docs.set(`file_states/${OLD_1}`, {
          ...fileStateDoc(OLD_1, KEY_1, { fileName: 'VS26-1031-01_CLS_v1.pdf' }),
          lastRequestId: 'EvSubsequent',
          lastSentAt: Timestamp.fromDate(new Date(NOW.getTime() + 1000))
        });
        return found;
      }
    };
    const unpublish = vi.fn(async () => {});
    const postThreadMessage = vi.fn(async (_params: PostThreadMessageParams) => ({
      ok: true as const,
      ts: '1700000009.000100'
    }));
    const service = createSendService({
      sendStore: createSendStore(fake.db, () => NOW),
      approvalStore: wrappedApprovalStore,
      driveFileChecker: { checkFiles: vi.fn(async () => []) },
      driveShare: { listAnyone: vi.fn(async () => []), publish: vi.fn(async () => {}), unpublish },
      sendLog: { record: vi.fn(async () => {}), updateShareStatuses: vi.fn(async () => {}) },
      slackPoster: { postThreadMessage, updateMessage: vi.fn(async () => {}) },
      gmail: {
        getSenderAddress: vi.fn(async () => 'sender@example.com'),
        createDraft: vi.fn(async () => 'draft-1'),
        getDraft: vi.fn(async () => 'draft-1'),
        sendDraft: vi.fn(async () => 'msg-1'),
        deleteDraft: vi.fn(async () => {})
      },
      appEnv: 'dev',
      shareTtlDays: 30,
      mailSignature: 'Sig',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: ALLOWED,
      logger,
      clock: () => NOW
    });

    expect(await service.handleSend(REQUEST_ID)).toBe('sent');
    expect(unpublish).not.toHaveBeenCalled();
    expect(postThreadMessage).toHaveBeenCalledTimes(1); // 完了通知のみ（警告なし）
    expect(lines.some(l => l.includes('send.old_revoke_stale'))).toBe(false);
  });
});

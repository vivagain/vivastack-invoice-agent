/**
 * @module tests/services/send-share
 * 送信のタスクの、Drive の公開（`PUBLISHING`）・2 回目の照合・「戻す順番」の共有解除（Phase 5 のスライス 9）を、
 * 実際の {@link createSendStore}（メモリ上の Firestore）と {@link createSendService} でテストする。
 * `wasPublic` 表の各行（継承した `anyone` を含む）、TC-FR-08-01・03・04・08、403 と 7 回目の `REVOKE_FAILED`、
 * `PUBLISHING` からの再試行、時間の配分（偽タイマー）、NFR-06 を確かめる。
 */
import { Timestamp } from '@google-cloud/firestore';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DriveShareError } from '../../src/services/drive-share-contract.ts';
import { GmailError } from '../../src/services/gmail-contract.ts';
import { createSendLogWriter, SEND_LOG_HEADERS, type SendLogSheetsClient } from '../../src/services/send-log.ts';
import { approvalFile, processingRequest, REQUEST_ID, sendState } from '../approval-request-fixture.ts';
import type { StoredDoc } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';
import { NOW, PATH, STARTED, setup } from './send-flow-setup.ts';

const F1 = 'id-VS26-1031-01_CLS-pdf';
const F2 = 'id-VS26-1031-02_CLS-pdf';
const AFTER_LEASE = new Date(NOW.getTime() + 331_000);
const SENT_AT = (ms: number) => Timestamp.fromMillis(NOW.getTime() + ms);

const fileStateDoc = (fileId: string, patch: StoredDoc = {}): StoredDoc => ({
  fileId,
  fileName: fileId === F1 ? 'VS26-1031-01_CLS.pdf' : 'VS26-1031-02_CLS.pdf',
  invoiceKey: '26-1031-1_cls',
  lastSentAt: Timestamp.fromDate(STARTED),
  lastSendStatus: 'SENT',
  lastSentSha256: 'c'.repeat(64),
  shareStatus: 'PUBLIC',
  shareExpiresAt: '2026-11-14',
  revokedAt: null,
  lastRequestId: 'EvOther01',
  ...patch
});

const publishing = (
  sendPatch: Parameters<typeof sendState>[0] = {},
  patch: Parameters<typeof processingRequest>[0] = {}
) =>
  processingRequest({
    send: sendState({
      phase: 'PUBLISHING',
      draftId: 'draft-1',
      draftCreateAttempts: 1,
      shareExpiresAt: '2026-11-14',
      files: [
        { fileId: F1, wasPublic: false },
        { fileId: F2, wasPublic: false }
      ],
      ...sendPatch
    }),
    ...patch
  });

const rollingBack = (sendPatch: Parameters<typeof sendState>[0] = {}) =>
  publishing({ phase: 'ROLLING_BACK', failureReason: 'send_not_ready', ...sendPatch });

const sendOf = (s: ReturnType<typeof setup>): Record<string, unknown> =>
  (s.docs.get(PATH)?.send ?? {}) as Record<string, unknown>;

describe('the first run: publishes, checks Drive a second time, and on rejection rolls back', () => {
  test('saves wasPublic before publishing, publishes serially, runs 2nd check, and on rejection deletes draft, unpublishes, and ends FAILED', async () => {
    const order: string[] = [];
    const s = setup(undefined, {
      driveShare: {
        listAnyone: async id => {
          order.push(`list:${id}`);
          return [];
        },
        publish: async id => {
          order.push(`publish:${id}`);
        },
        unpublish: async id => {
          order.push(`unpublish:${id}`);
        }
      },
      checkFiles: async () => {
        order.push('checkFiles');
        return [];
      },
      gmail: {
        createDraft: async () => {
          order.push('createDraft');
          return 'draft-1';
        },
        sendDraft: async () => {
          order.push('sendDraft');
          throw new GmailError('failed', 403);
        },
        deleteDraft: async () => {
          order.push('deleteDraft');
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(order).toEqual([
      'checkFiles',
      'createDraft',
      `list:${F1}`,
      `list:${F2}`,
      `publish:${F1}`,
      `publish:${F2}`,
      'checkFiles',
      'sendDraft',
      'deleteDraft',
      `unpublish:${F1}`,
      `unpublish:${F2}`
    ]);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: {
        phase: 'ROLLING_BACK',
        failureReason: 'gmail_rejected',
        files: [
          { fileId: F1, wasPublic: false },
          { fileId: F2, wasPublic: false }
        ],
        revokeFailedFileIds: []
      }
    });
    expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      status: 'FAILED',
      note: 'gmail_rejected'
    });
  });
});

describe('the wasPublic table (evaluated once before the first publish)', () => {
  const rejectSend = { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) };

  test('no anyone in Drive -> wasPublic: false (even if file_states has PUBLIC) -> unpublished on rollback', async () => {
    const files = processingRequest().files.map(f => ({ ...f, lastRequestId: 'EvOther01' }));
    const s = setup(processingRequest({ files }), {
      extraDocs: { [`file_states/${F1}`]: fileStateDoc(F1, { shareStatus: 'PUBLIC' }) },
      driveShare: { listAnyone: async () => [] },
      gmail: rejectSend
    });

    await s.service.handleSend(REQUEST_ID);

    expect(sendOf(s).files).toEqual([
      { fileId: F1, wasPublic: false },
      { fileId: F2, wasPublic: false }
    ]);
    expect(s.unpublish).toHaveBeenCalledWith(F1);
    expect(s.unpublish).toHaveBeenCalledWith(F2);
  });

  test('TC-FR-08-03: anyone in Drive + file_states PUBLIC -> wasPublic: true -> kept public on rollback, recorded as PUBLIC', async () => {
    const files = [
      {
        ...approvalFile('VS26-1031-01_CLS.pdf'),
        webViewLink: 'https://drive.google.com/file/d/a/view',
        lastRequestId: 'EvOther01',
        shareStatus: 'PUBLIC' as const,
        shareExpiresAt: '2026-11-14'
      },
      {
        ...approvalFile('VS26-1031-02_CLS.pdf'),
        webViewLink: 'https://drive.google.com/file/d/b/view',
        lastRequestId: 'EvOther01'
      }
    ];
    const s = setup(processingRequest({ files }), {
      extraDocs: { [`file_states/${F1}`]: fileStateDoc(F1, { shareStatus: 'PUBLIC' }) },
      driveShare: {
        listAnyone: async id => (id === F1 ? [{ id: 'anyoneWithLink', role: 'reader' }] : [])
      },
      gmail: rejectSend
    });

    await s.service.handleSend(REQUEST_ID);

    expect(sendOf(s).files).toEqual([
      { fileId: F1, wasPublic: true },
      { fileId: F2, wasPublic: false }
    ]);
    expect(s.unpublish).toHaveBeenCalledExactlyOnceWith(F2);
    expect(s.unpublish).not.toHaveBeenCalledWith(F1);
    expect(s.logged().some(entry => entry.message === 'send.unexpected_public_share')).toBe(false);
  });

  test.each(['REVOKE_FAILED', 'REVOKED'] as const)(
    'anyone in Drive + file_states %s -> wasPublic: false -> unpublished together on rollback',
    async priorStatus => {
      const files = [
        {
          ...approvalFile('VS26-1031-01_CLS.pdf'),
          webViewLink: 'https://drive.google.com/file/d/a/view',
          lastRequestId: 'EvOther01',
          shareStatus: priorStatus,
          shareExpiresAt: '2026-11-14'
        },
        {
          ...approvalFile('VS26-1031-02_CLS.pdf'),
          webViewLink: 'https://drive.google.com/file/d/b/view',
          lastRequestId: 'EvOther01'
        }
      ];
      const s = setup(processingRequest({ files }), {
        extraDocs: { [`file_states/${F1}`]: fileStateDoc(F1, { shareStatus: priorStatus }) },
        driveShare: {
          listAnyone: async id => (id === F1 ? [{ id: 'anyoneWithLink', role: 'reader' }] : [])
        },
        gmail: rejectSend
      });

      await s.service.handleSend(REQUEST_ID);

      expect(sendOf(s).files).toEqual([
        { fileId: F1, wasPublic: false },
        { fileId: F2, wasPublic: false }
      ]);
      expect(s.unpublish).toHaveBeenCalledWith(F1);
      if (priorStatus === 'REVOKE_FAILED') {
        expect(s.docs.get(`file_states/${F1}`)).toMatchObject({
          shareStatus: 'REVOKED',
          revokedAt: Timestamp.fromDate(NOW),
          lastSendStatus: 'SENT',
          lastRequestId: 'EvOther01'
        });
      }
    }
  );

  test.each(['missing', 'PRIVATE'] as const)(
    'anyone in Drive (including inherited) + file_states %s -> wasPublic: true -> kept, thread notice + WARNING log',
    async state => {
      const extraDocs: Record<string, StoredDoc> =
        state === 'PRIVATE'
          ? {
              [`file_states/${F1}`]: fileStateDoc(F1, {
                lastSendStatus: null,
                lastSentAt: null,
                lastSentSha256: null,
                lastRequestId: null,
                shareStatus: 'PRIVATE',
                shareExpiresAt: null
              })
            }
          : {};
      const files = processingRequest().files.map((f, i) => (i === 0 ? { ...f, lastRequestId: null } : f));
      const s = setup(processingRequest({ files }), {
        extraDocs,
        driveShare: {
          listAnyone: async id => (id === F1 ? [{ id: 'anyoneInherited', role: 'reader' }] : [])
        },
        gmail: rejectSend
      });

      await s.service.handleSend(REQUEST_ID);

      expect(sendOf(s).files).toEqual([
        { fileId: F1, wasPublic: true },
        { fileId: F2, wasPublic: false }
      ]);
      expect(s.unpublish).toHaveBeenCalledExactlyOnceWith(F2);
      expect(s.unpublish).not.toHaveBeenCalledWith(F1);
      expect(s.logged()).toContainEqual(
        expect.objectContaining({ message: 'send.unexpected_public_share', severity: 'WARNING', file_count: 1 })
      );
      const messages = s.postThreadMessage.mock.calls.map(c => c[0].text);
      expect(messages.some(t => t.includes('リンクを知っている全員') && t.includes('VS26-1031-01_CLS.pdf'))).toBe(true);
    }
  );
});

describe('resuming from PUBLISHING and retry behavior', () => {
  test('uses saved wasPublic on retry without calling listAnyone again, publishes, checks Drive, and rolls back on rejection', async () => {
    const s = setup(
      publishing({
        attempts: 1,
        files: [
          { fileId: F1, wasPublic: false },
          { fileId: F2, wasPublic: true }
        ]
      }),
      { gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) } }
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.listAnyone).not.toHaveBeenCalled();
    expect(s.publish).toHaveBeenCalledTimes(2);
    expect(s.checkFiles).toHaveBeenCalledTimes(2);
    expect(s.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-1');
    expect(s.unpublish).toHaveBeenCalledExactlyOnceWith(F1);
    expect(s.unpublish).not.toHaveBeenCalledWith(F2);
  });

  test('TC-FR-08-01: when publish fails partway through N files on run 4, all newly published files are unpublished and no mail is sent', async () => {
    const s = setup(publishing({ attempts: 3 }), {
      driveShare: {
        publish: async id => {
          if (id === F2) throw new DriveShareError('failed', 503);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.publish).toHaveBeenCalledWith(F1);
    expect(s.publish).toHaveBeenCalledWith(F2);
    expect(s.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-1');
    expect(s.unpublish).toHaveBeenCalledWith(F1);
    expect(s.unpublish).toHaveBeenCalledWith(F2);
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
  });

  test('PUBLISHING runs 1 to 3: transient publish failure retries and keeps saved files and phase', async () => {
    const s = setup(publishing({ attempts: 1 }), {
      driveShare: {
        publish: async () => Promise.reject(new DriveShareError('failed', 503))
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.deleteDraft).not.toHaveBeenCalled();
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      send: { phase: 'PUBLISHING', leaseToken: null }
    });
  });

  test('stale request (> 45 min) in PUBLISHING is abandoned with ERROR and keeps locks, draft, and shares untouched', async () => {
    const s = setup(publishing({ attempts: 1 }), { now: new Date(STARTED.getTime() + 45 * 60_000) });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');

    expect(s.publish).not.toHaveBeenCalled();
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.deleteDraft).not.toHaveBeenCalled();
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.stale_abandoned', severity: 'ERROR' }));
  });
});

describe('TC-FR-08-08: 2nd reconciliation after publishing', () => {
  test('when 2nd check finds a mismatch, unpublishes all wasPublic=false files, deletes draft, notifies with file name, and writes no file_states', async () => {
    let checkCall = 0;
    const s = setup(undefined, {
      checkFiles: async () => {
        checkCall += 1;
        return checkCall === 2 ? [{ fileId: F2, problem: 'content_changed' }] : [];
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-1');
    expect(s.unpublish).toHaveBeenCalledWith(F1);
    expect(s.unpublish).toHaveBeenCalledWith(F2);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'files_changed', changedFileIds: [F2] }
    });
    expect(s.noticeText()).toContain('VS26-1031-02_CLS.pdf');
    expect(s.noticeText()).toContain('<@U0000002> <@U0000001>');
    expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), { status: 'FAILED', note: 'files_changed' });
    expect([...s.docs.keys()].some(path => path.startsWith('file_states/'))).toBe(false);
  });
});

describe('TC-FR-08-04: unpublish failures during ROLLING_BACK', () => {
  test('transient error on unpublish retries until run 6, then at run 7 marks failed files REVOKE_FAILED (preserving history) with critical alert and ERROR', async () => {
    const existing = fileStateDoc(F1, { shareStatus: 'REVOKED', revokedAt: Timestamp.fromDate(STARTED) });
    const first = setup(rollingBack({ attempts: 5 }), {
      extraDocs: { [`file_states/${F1}`]: existing },
      driveShare: {
        unpublish: async id => {
          if (id === F1) throw new DriveShareError('failed', 503);
        }
      }
    });

    expect(await first.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(first.unpublish).toHaveBeenCalledWith(F2);
    expect(first.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      send: { phase: 'ROLLING_BACK', leaseToken: null }
    });

    const seventh = setup(first.docs.get(PATH) as StoredDoc, {
      now: AFTER_LEASE,
      extraDocs: { [`file_states/${F1}`]: existing },
      driveShare: {
        unpublish: async id => {
          if (id === F1) throw new DriveShareError('failed', 503);
        }
      }
    });

    expect(await seventh.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(seventh.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'retries_exhausted', revokeFailedFileIds: [F1] }
    });
    expect(seventh.docs.get(`file_states/${F1}`)).toEqual({
      ...existing,
      shareStatus: 'REVOKE_FAILED'
    });
    expect(seventh.docs.has(`file_states/${F2}`)).toBe(false);
    expect(seventh.lockIds()).toEqual([]);
    expect(seventh.noticeText()).toContain('🚨');
    expect(seventh.noticeText()).toContain('REVOKE_FAILED');
    expect(seventh.noticeText()).toContain('VS26-1031-01_CLS.pdf');
    expect(seventh.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.revoke_failed', severity: 'ERROR', file_count: 1 })
    );
  });

  test('403 forbidden (e.g. inherited permission or lost share permission) immediately marks REVOKE_FAILED, still unpublishes other files, and notifies', async () => {
    const s = setup(rollingBack({ attempts: 1 }), {
      driveShare: {
        unpublish: async id => {
          if (id === F1) throw new DriveShareError('forbidden', 403);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.unpublish).toHaveBeenCalledWith(F2);
    expect(s.docs.get(`file_states/${F1}`)).toMatchObject({
      fileId: F1,
      shareStatus: 'REVOKE_FAILED',
      lastSendStatus: null,
      lastSentAt: null
    });
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { revokeFailedFileIds: [F1] } });
    expect(s.noticeText()).toContain('🚨');
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.revoke_failed', severity: 'ERROR' }));
  });

  test('keeps critical REVOKE_FAILED warning when settle retries notice', async () => {
    let failPost = true;
    const s = setup(rollingBack({ attempts: 1 }), {
      driveShare: {
        unpublish: async id => {
          if (id === F1) throw new DriveShareError('forbidden', 403);
        }
      },
      post: async () => {
        if (failPost) throw new Error('Slack down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    failPost = false;
    const retry = setup(s.docs.get(PATH) as StoredDoc, { now: AFTER_LEASE });
    expect(await retry.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(retry.noticeText()).toContain('🚨');
    expect(retry.noticeText()).toContain('VS26-1031-01_CLS.pdf');
    expect(retry.record).not.toHaveBeenCalled();
  });

  test('does not unpublish when deleteDraft finds 404 without prior attempt (SEND_UNKNOWN)', async () => {
    const s = setup(rollingBack({ attempts: 1 }), {
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('not_found', 404)) }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
    expect(s.unpublish).not.toHaveBeenCalled();
  });

  test('still unpublishes all wasPublic=false files when deleteDraft fails with auth_expired (401)', async () => {
    const s = setup(rollingBack({ attempts: 1 }), {
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('auth_expired', 401)) }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.unpublish).toHaveBeenCalledWith(F1);
    expect(s.unpublish).toHaveBeenCalledWith(F2);
    expect(s.noticeText()).toContain('下書き');
  });
});

describe('timing budget and lease checks for publish and unpublish', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('does not call publish when less than 55 seconds remain before the 240s deadline', async () => {
    let clockNow = NOW;
    const s = setup(publishing({ attempts: 1 }), {
      now: () => clockNow,
      checkFiles: async () => {
        clockNow = new Date(NOW.getTime() + 186_000);
        return [];
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.publish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { phase: 'PUBLISHING', leaseToken: null } });
  });

  test('does not call unpublish when less than 55 seconds remain before the 240s deadline', async () => {
    const s = setup(rollingBack({ attempts: 1, draftDeletedAt: SENT_AT(-1000) }), {
      wrap: store => ({ ...store, hasLease: async () => false })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.unpublish).not.toHaveBeenCalled();
  });

  test('fake timers: PUBLISHING 4th run with 165s check + 15s publish timeout saves ROLLING_BACK cleanly before 240s', async () => {
    vi.useFakeTimers({ now: NOW });
    const s = setup(publishing({ attempts: 3 }), {
      now: () => new Date(),
      checkFiles: () => new Promise(resolve => setTimeout(() => resolve([]), 164_999)),
      driveShare: {
        publish: () =>
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new DriveShareError('failed')), 15_000))
      }
    });
    let endedAt = 0;
    const result = s.service.handleSend(REQUEST_ID).then(outcome => {
      endedAt = Date.now();
      return outcome;
    });

    await vi.advanceTimersByTimeAsync(240_000);

    expect(await result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
    expect(endedAt - NOW.getTime()).toBeLessThan(240_000);
  });

  test('fake timers: ROLLING_BACK 7th run with 15s deleteDraft + 45s unpublish timeout finishes REVOKE_FAILED before 240s', async () => {
    vi.useFakeTimers({ now: NOW });
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const s = setup(
      rollingBack({
        attempts: 6,
        files: [{ fileId: F1, wasPublic: false }]
      }),
      {
        now: () => new Date(),
        gmail: {
          deleteDraft: async () => {
            await sleep(15_000);
          }
        },
        driveShare: {
          unpublish: async () => {
            await sleep(45_000);
            throw new DriveShareError('failed');
          }
        }
      }
    );
    let endedAt = 0;
    const result = s.service.handleSend(REQUEST_ID).then(outcome => {
      endedAt = Date.now();
      return outcome;
    });

    await vi.advanceTimersByTimeAsync(240_000);

    expect(await result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'retries_exhausted', revokeFailedFileIds: [F1] }
    });
    expect(endedAt - NOW.getTime()).toBeLessThan(240_000);
  });
});

describe('NFR-06: logs never leak sensitive values during publish/unpublish', () => {
  test('contains no file IDs, file names, URLs, emails, company names, or tokens in logs', async () => {
    const s = setup(undefined, {
      driveShare: {
        listAnyone: async id => (id === F1 ? [{ id: 'anyone-1', role: 'reader' }] : []),
        unpublish: async () => Promise.reject(new DriveShareError('forbidden', 403))
      }
    });

    await s.service.handleSend(REQUEST_ID);

    const output = s.lines.join('\n');
    for (const secret of [
      F1,
      F2,
      'VS26-1031-01_CLS.pdf',
      'Example CLS Co',
      'cls@example.com',
      'drive.google.com',
      'draft-1'
    ]) {
      expect(output).not.toContain(secret);
    }
  });
});

function setupWithRealSendLog(
  request: Parameters<typeof setup>[0],
  options: Omit<NonNullable<Parameters<typeof setup>[1]>, 'record'> = {}
) {
  const rows: string[][] = [[...SEND_LOG_HEADERS]];
  const indexOf = (letters: string) => [...letters].reduce((total, ch) => total * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const sheetsClient: SendLogSheetsClient = {
    spreadsheets: {
      values: {
        get: async ({ range }) => ({ data: { values: range === 'send_logs!1:1' ? [rows[0] ?? []] : [] } }),
        batchGet: async ({ ranges }) => ({
          data: {
            valueRanges: ranges.map(range => {
              const col = indexOf(range.slice('send_logs!'.length).split(':')[0] ?? '');
              return { values: rows.map(r => (r[col] === undefined ? [] : [r[col]])) };
            })
          }
        }),
        append: async ({ requestBody }) => {
          rows.push(...requestBody.values.map(r => [...r]));
          return {};
        },
        batchUpdate: async () => ({})
      }
    }
  };
  const { logger } = createCapturingLogger();
  const writer = createSendLogWriter({ spreadsheetId: 'sheet-1', logger, sheetsClient });
  const s = setup(request, { ...options, record: (req, entry) => writer.record(req, entry) });
  const logRow = (fileId: string) => {
    const idCol = SEND_LOG_HEADERS.indexOf('drive_file_id');
    const row = rows.slice(1).find(r => r[idCol] === fileId);
    return {
      sendStatus: row?.[SEND_LOG_HEADERS.indexOf('send_status')],
      shareStatus: row?.[SEND_LOG_HEADERS.indexOf('share_status')],
      shareExpiresAt: row?.[SEND_LOG_HEADERS.indexOf('share_expires_at')],
      note: row?.[SEND_LOG_HEADERS.indexOf('note')]
    };
  };
  return { ...s, rows, logRow };
}

describe('integration with real send-log writer (R1-1)', () => {
  test('CHECKING -> publish -> 403 unpublish failure records REVOKE_FAILED and PRIVATE in send_logs within the same run', async () => {
    const s = setupWithRealSendLog(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) },
      driveShare: {
        listAnyone: async () => [],
        unpublish: async id => {
          if (id === F1) throw new DriveShareError('forbidden', 403);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.logRow(F1)).toMatchObject({ sendStatus: 'FAILED', shareStatus: 'REVOKE_FAILED', note: 'gmail_rejected' });
    expect(s.logRow(F2)).toMatchObject({ sendStatus: 'FAILED', shareStatus: 'PRIVATE', note: 'gmail_rejected' });
  });

  test('CHECKING -> unexpected anyone -> rollback records PUBLIC in send_logs within the same run', async () => {
    const s = setupWithRealSendLog(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) },
      driveShare: {
        listAnyone: async id => (id === F1 ? [{ id: 'anyoneInherited', role: 'reader' }] : [])
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.logRow(F1)).toMatchObject({ sendStatus: 'FAILED', shareStatus: 'PUBLIC', note: 'gmail_rejected' });
    expect(s.logRow(F2)).toMatchObject({ sendStatus: 'FAILED', shareStatus: 'PRIVATE', note: 'gmail_rejected' });
  });

  test('ROLLING_BACK 7th run transient failure records REVOKE_FAILED in send_logs', async () => {
    const s = setupWithRealSendLog(rollingBack({ attempts: 6 }), {
      driveShare: {
        unpublish: async id => {
          if (id === F1) throw new DriveShareError('failed', 503);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.logRow(F1)).toMatchObject({
      sendStatus: 'FAILED',
      shareStatus: 'REVOKE_FAILED',
      note: 'retries_exhausted'
    });
    expect(s.logRow(F2)).toMatchObject({ sendStatus: 'FAILED', shareStatus: 'PRIVATE', note: 'retries_exhausted' });
  });
});

describe('ROLLING_BACK 7th run single-pass behavior (R1-2)', () => {
  test('calls deleteDraft and unpublish only once per file when multiple files fail transiently on run 7', async () => {
    const s = setup(rollingBack({ attempts: 6 }), {
      driveShare: {
        unpublish: async () => Promise.reject(new DriveShareError('failed', 503))
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.deleteDraft).toHaveBeenCalledTimes(1);
    expect(s.unpublish).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'retries_exhausted', revokeFailedFileIds: [F1, F2] }
    });
  });

  test('when deleteDraft fails transiently on run 7, runs unpublish once (no 2nd pass 404->SEND_UNKNOWN) and fails with retries_exhausted', async () => {
    let deleteCount = 0;
    const s = setup(rollingBack({ attempts: 6 }), {
      gmail: {
        deleteDraft: async () => {
          deleteCount += 1;
          if (deleteCount === 1) throw new GmailError('failed', 503);
          throw new GmailError('not_found', 404);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.deleteDraft).toHaveBeenCalledTimes(1);
    expect(s.unpublish).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'retries_exhausted', revokeFailedFileIds: [] }
    });
  });

  test('preserves original failureReason on run 7 when deleteDraft and all unpublish calls succeed', async () => {
    const s = setup(rollingBack({ attempts: 6, failureReason: 'files_changed', changedFileIds: [F1] }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.deleteDraft).toHaveBeenCalledTimes(1);
    expect(s.unpublish).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'files_changed', changedFileIds: [F1], revokeFailedFileIds: [] }
    });
  });
});

describe('SEND_UNKNOWN after PUBLISHING keeps shares and informs Slack/send_logs (R1-3)', () => {
  test('adds share-kept guidance to Slack notice on draft_missing after PUBLISHING and records PUBLIC in send_logs', async () => {
    const s = setupWithRealSendLog(rollingBack({ attempts: 1 }), {
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('not_found', 404)) }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.noticeText()).toContain('Drive の共有は維持しています。未送信であれば手動で共有を解除してください。');
    expect(s.logRow(F1)).toMatchObject({
      sendStatus: 'SEND_UNKNOWN',
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-11-14'
    });
    expect(s.logRow(F2)).toMatchObject({
      sendStatus: 'SEND_UNKNOWN',
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-11-14'
    });
  });

  test('keeps share-kept guidance when settle retries notice, and omits it when SEND_UNKNOWN happens before PUBLISHING', async () => {
    const sAfter = setup(
      processingRequest({
        status: 'SEND_UNKNOWN',
        notifiedAt: null,
        logRecordedAt: Timestamp.fromDate(NOW),
        send: sendState({
          phase: 'ROLLING_BACK',
          failureReason: 'draft_missing',
          files: [{ fileId: F1, wasPublic: false }]
        })
      })
    );
    expect(await sAfter.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(sAfter.noticeText()).toContain('Drive の共有は維持しています。未送信であれば手動で共有を解除してください。');

    const sBefore = setup(
      processingRequest({
        status: 'SEND_UNKNOWN',
        notifiedAt: null,
        logRecordedAt: Timestamp.fromDate(NOW),
        send: sendState({ phase: 'ROLLING_BACK', failureReason: 'draft_missing', files: null })
      })
    );
    expect(await sBefore.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(sBefore.noticeText()).not.toContain('Drive の共有は維持しています');
  });
});

describe('unexpectedPublic warning and notice ordering (R1-5)', () => {
  test('logs send.unexpected_public_share and posts thread notice BEFORE saving files/PUBLISHING', async () => {
    const order: string[] = [];
    const s = setup(undefined, {
      driveShare: {
        listAnyone: async id => (id === F1 ? [{ id: 'anyoneInherited', role: 'reader' }] : [])
      },
      post: async params => {
        if (params.text.includes('リンクを知っている全員')) order.push('post_unexpected');
      },
      wrap: store => ({
        ...store,
        patchSend: async (guard, patch) => {
          if (patch.files !== undefined) {
            order.push('save_publishing');
            throw new Error('simulated crash on save');
          }
          return store.patchSend(guard, patch);
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(order).toEqual(['post_unexpected', 'save_publishing']);
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.unexpected_public_share', severity: 'WARNING' })
    );
  });
});

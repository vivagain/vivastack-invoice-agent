/**
 * @module tests/services/send-send
 * 送信の実行・結果不明・成功の記録・再開・戻す順番の 3 分類・プレビュー表示更新（Phase 5 スライス 10 / Task 16）をテストする。
 */
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test, vi } from 'vitest';
import { createDecisionStore } from '../../src/services/decision-store.ts';
import { createApprovalStore } from '../../src/services/firestore.ts';
import { GmailError } from '../../src/services/gmail.ts';
import { createSendLogWriter, SEND_LOG_HEADERS, type SendLogSheetsClient } from '../../src/services/send-log.ts';
import { createSendService } from '../../src/services/send-service.ts';
import { createSendStore } from '../../src/services/send-store.ts';
import { approvalRequest, processingRequest, REQUEST_ID, sendState } from '../approval-request-fixture.ts';
import { createFakeFirestore } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';
import { initialLocks, NOW, PATH, STARTED, setup } from './send-flow-setup.ts';

const F1 = 'id-VS26-1031-01_CLS-pdf';
const F2 = 'id-VS26-1031-02_CLS-pdf';

const sending = (
  sendPatch: Parameters<typeof sendState>[0] = {},
  patch: Parameters<typeof processingRequest>[0] = {}
) =>
  processingRequest({
    send: sendState({
      phase: 'SENDING',
      draftId: 'draft-1',
      shareExpiresAt: '2026-11-14',
      files: [
        { fileId: F1, wasPublic: false },
        { fileId: F2, wasPublic: true }
      ],
      ...sendPatch
    }),
    ...patch
  });

const sentSaved = (
  sendPatch: Parameters<typeof sendState>[0] = {},
  patch: Parameters<typeof processingRequest>[0] = {}
) =>
  sending(
    {
      phase: 'SENT_SAVED',
      gmailMessageId: 'msg-1',
      sentAt: Timestamp.fromDate(NOW),
      outcomeUnclear: false,
      ...sendPatch
    },
    patch
  );

describe('full send flow (SENDING -> SENT_SAVED -> notice/log -> SENT)', () => {
  test('TC-FR-08 / TC-FR-12-01: sends once, saves SENT_SAVED + file_states + unlocks, updates preview, notifies, records APPROVED_SENT, and transitions to SENT', async () => {
    const order: string[] = [];
    const s = setup(undefined, {
      checkFiles: async () => {
        order.push('checkFiles');
        return [];
      },
      gmail: {
        createDraft: async () => {
          order.push('createDraft');
          return 'draft-1';
        },
        sendDraft: async id => {
          order.push(`sendDraft:${id}`);
          return 'msg-200';
        }
      },
      driveShare: {
        listAnyone: async id => {
          order.push(`list:${id}`);
          return [];
        },
        publish: async id => {
          order.push(`publish:${id}`);
        }
      },
      updateMessage: async () => {
        order.push('updateMessage');
      },
      post: async () => {
        order.push('postThreadMessage');
      },
      record: async (_req, entry) => {
        order.push(`record:${entry.status}`);
      }
    });

    const result = await s.service.handleSend(REQUEST_ID);

    expect(result).toBe('sent');
    expect(order).toEqual([
      'checkFiles',
      'createDraft',
      `list:${F1}`,
      `list:${F2}`,
      `publish:${F1}`,
      `publish:${F2}`,
      'checkFiles',
      'sendDraft:draft-1',
      'updateMessage',
      'postThreadMessage',
      'record:APPROVED_SENT'
    ]);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SENT',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      send: {
        phase: 'SENT_SAVED',
        gmailMessageId: 'msg-200',
        sentAt: Timestamp.fromDate(NOW),
        outcomeUnclear: false,
        leaseToken: null,
        leaseUntil: null
      }
    });
    expect(s.docs.get(`file_states/${F1}`)).toMatchObject({
      lastSendStatus: 'SENT',
      lastSentAt: Timestamp.fromDate(NOW),
      lastSentSha256: 'a'.repeat(64),
      lastRequestId: REQUEST_ID,
      shareStatus: 'PUBLIC',
      shareExpiresAt: '2026-11-14'
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.updateMessage.mock.calls[0]?.[0].text).toContain('送信しました');
    expect(JSON.stringify(s.updateMessage.mock.calls[0]?.[0].blocks)).not.toContain('"actions"');
    expect(s.noticeText()).toContain('<@U0000001>');
    expect(s.noticeText()).toContain('送信しました');
    expect(s.record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        send: expect.objectContaining({ gmailMessageId: 'msg-200', sentAt: Timestamp.fromDate(NOW) })
      }),
      { status: 'APPROVED_SENT' }
    );
  });

  test('TC-FR-10-05: keeps the shareExpiresAt calculated before draft creation even when send/save crosses midnight JST', async () => {
    const startedAt = new Date('2026-10-15T14:55:00.000Z'); // 2026-10-15 23:55:00 JST
    const beforeMidnight = new Date('2026-10-15T14:59:50.000Z'); // 2026-10-15 23:59:50 JST
    const afterMidnight = new Date('2026-10-15T15:00:05.000Z'); // 2026-10-16 00:00:05 JST
    let tick = 0;
    const s = setup(processingRequest({ send: sendState({ startedAt: Timestamp.fromDate(startedAt) }) }), {
      now: () => (tick++ < 3 ? beforeMidnight : afterMidnight)
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');

    expect(s.docs.get(PATH)).toMatchObject({ send: { shareExpiresAt: '2026-11-14' } });
    expect(s.docs.get(`file_states/${F1}`)).toMatchObject({ shareExpiresAt: '2026-11-14' });
  });

  test('R2-3 (slice 8): warns once in log and adds unconfirmed draft note when draftCreateAttempts > 1 on success, without duplicate log on retry', async () => {
    const s = setup(
      sending({
        phase: 'PUBLISHING',
        draftCreateAttempts: 2,
        draftId: 'draft-1',
        files: [{ fileId: F1, wasPublic: false }]
      }),
      { post: async () => Promise.reject(new Error('Slack temporary down')) }
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.logged().filter(e => e.message === 'send.draft_unconfirmed')).toHaveLength(1);

    // 2 回目（SENT_SAVED で通知だけリトライ）では通知文には残すが、WARNING ログは繰り返さない
    s.postThreadMessage.mockImplementation(async () => ({ ok: true, ts: '1700000009.000100' }));
    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.noticeText()).toContain('下書きが残っている可能性があります');
    expect(s.logged().filter(e => e.message === 'send.draft_unconfirmed')).toHaveLength(1);
  });
});

describe('before sending: lease/time check and sendAttemptedAt/outcomeUnclear saving', () => {
  test('does not call sendDraft when saving SENDING / sendAttemptedAt / outcomeUnclear fails', async () => {
    const s = setup(sending({ phase: 'PUBLISHING', outcomeUnclear: false }), {
      wrap: store => ({
        ...store,
        patchSend: async (guard, patch) => {
          if (patch.phase === 'SENDING') throw new Error('Firestore down');
          return store.patchSend(guard, patch);
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.sendDraft).not.toHaveBeenCalled();
    expect(s.lockIds()).toHaveLength(3);
  });

  test('does not call sendDraft when remaining time is less than OUTWARD_RESERVE_MS', async () => {
    let now = NOW;
    const s = setup(sending({ phase: 'SENDING', outcomeUnclear: false }), {
      now: () => now,
      checkFiles: async () => {
        now = new Date(NOW.getTime() + 186_000); // 残り 54 秒 < 55 秒
        return [];
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.sendDraft).not.toHaveBeenCalled();
  });
});

describe('handling sendDraft responses (200 / 400 / 401 / 403 / 404 / 429 / 408 / 5xx / timeout)', () => {
  test('200 + saveSent fails once -> retries saveSent in the same run and succeeds', async () => {
    let saveCalls = 0;
    const s = setup(undefined, {
      wrap: store => ({
        ...store,
        saveSent: async params => {
          if (++saveCalls === 1) throw new Error('Firestore timeout');
          return store.saveSent(params);
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.sendDraft).toHaveBeenCalledOnce();
    expect(saveCalls).toBe(2);
  });

  test('200 + saveSent fails twice -> returns 503 without rollback; next run sees drafts.get 404 -> SEND_UNKNOWN', async () => {
    let saveCalls = 0;
    const s = setup(undefined, {
      gmail: {
        getDraft: async () => {
          throw new GmailError('not_found', 404);
        }
      },
      wrap: store => ({
        ...store,
        saveSent: async () => {
          saveCalls += 1;
          throw new Error('Firestore timeout');
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(saveCalls).toBe(2);
    expect(s.deleteDraft).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      send: { phase: 'SENDING', outcomeUnclear: true, leaseToken: null }
    });

    // 次の回：SENDING + outcomeUnclear: true -> 先に drafts.get が 404 -> SEND_UNKNOWN（再送信しない）
    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.sendDraft).toHaveBeenCalledOnce();
    expect(s.getDraft).toHaveBeenCalledOnce();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
    expect(s.docs.get(`file_states/${F1}`)).toMatchObject({ lastSendStatus: 'SEND_UNKNOWN', shareStatus: 'PUBLIC' });
    expect(s.lockIds()).toEqual([]);
  });

  test.each([400, 403] as const)(
    'definitive rejection (%s) restores outcomeUnclear to prior value (false) and rolls back with gmail_rejected',
    async status => {
      const s = setup(undefined, {
        gmail: {
          sendDraft: async () => {
            throw new GmailError('failed', status);
          }
        }
      });

      expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
      expect(s.deleteDraft).toHaveBeenCalledOnce();
      expect(s.unpublish).toHaveBeenCalledTimes(2);
      expect(s.docs.get(PATH)).toMatchObject({
        status: 'FAILED',
        send: { outcomeUnclear: false, failureReason: 'gmail_rejected' }
      });
      expect(s.updateMessage.mock.calls[0]?.[0].text).toContain('中止');
      expect(s.lockIds()).toEqual([]);
    }
  );

  test('TC-FR-08-06 / Task 16: 1st try 401 restores outcomeUnclear=false and rolls back; unpublishes even if deleteDraft is 401', async () => {
    const s = setup(undefined, {
      gmail: {
        sendDraft: async () => {
          throw new GmailError('auth_expired', 401);
        },
        deleteDraft: async () => {
          throw new GmailError('auth_expired', 401);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.unpublish).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { outcomeUnclear: false, failureReason: 'gmail_auth_expired', draftDeletedAt: null }
    });
    expect(s.noticeText()).toContain('削除してください');
    expect(s.lockIds()).toEqual([]);
  });

  test('429 restores outcomeUnclear to prior value (false) and returns 503 for retry; run 4 rolls back', async () => {
    const s = setup(sending({ phase: 'SENDING', outcomeUnclear: false }), {
      gmail: {
        sendDraft: async () => {
          throw new GmailError('failed', 429);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({ send: { phase: 'SENDING', outcomeUnclear: false } });
    expect(s.deleteDraft).not.toHaveBeenCalled();

    // attempts = 3 からの 4 回目で 429 -> 上限でロールバック（deleteDraft 成功で FAILED）
    const cur = s.docs.get(PATH) as Record<string, unknown>;
    s.docs.set(PATH, { ...cur, send: { ...(cur.send as object), attempts: 3 } });
    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.deleteDraft).toHaveBeenCalledOnce();
    expect(s.unpublish).toHaveBeenCalledExactlyOnceWith(F1);
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
  });

  test('404 on sendDraft goes to SEND_UNKNOWN with file_states updated and preview updated', async () => {
    const s = setup(undefined, {
      gmail: {
        sendDraft: async () => {
          throw new GmailError('not_found', 404);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
    expect(s.docs.get(`file_states/${F1}`)).toMatchObject({ lastSendStatus: 'SEND_UNKNOWN', shareStatus: 'PUBLIC' });
    expect(s.docs.get(`file_states/${F2}`)).toMatchObject({ lastSendStatus: 'SEND_UNKNOWN', shareStatus: 'PUBLIC' });
    expect(JSON.stringify(s.updateMessage.mock.calls[0]?.[0].blocks)).toContain('送信結果不明');
    expect(s.noticeText()).toContain('次のプレビューに警告が出ます');
  });

  test.each([408, 500, undefined] as const)(
    'unclear failure (%s) keeps outcomeUnclear=true and returns 503',
    async status => {
      const s = setup(undefined, {
        gmail: {
          sendDraft: async () => {
            throw new GmailError('failed', status);
          }
        }
      });

      expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
      expect(s.docs.get(PATH)).toMatchObject({
        status: 'PROCESSING',
        send: { phase: 'SENDING', outcomeUnclear: true, leaseToken: null }
      });
    }
  );
});

describe('resuming SENDING and the 3 rollback classifications', () => {
  test('SENDING + outcomeUnclear=false skips getDraft, runs 2nd check, and sends', async () => {
    const s = setup(sending({ phase: 'SENDING', outcomeUnclear: false, attempts: 1 }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.getDraft).not.toHaveBeenCalled();
    expect(s.checkFiles).toHaveBeenCalledOnce();
    expect(s.sendDraft).toHaveBeenCalledOnce();
  });

  test('TC-FR-09-02: SENDING + outcomeUnclear=true checks getDraft BEFORE Drive check, resends if draft exists', async () => {
    const order: string[] = [];
    const s = setup(
      sending({ phase: 'SENDING', outcomeUnclear: true, sendAttemptedAt: Timestamp.fromDate(STARTED), attempts: 1 }),
      {
        gmail: {
          getDraft: async id => {
            order.push(`getDraft:${id}`);
            return id;
          },
          sendDraft: async id => {
            order.push(`sendDraft:${id}`);
            return 'msg-retry';
          }
        },
        checkFiles: async () => {
          order.push('checkFiles');
          return [];
        }
      }
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(order).toEqual(['getDraft:draft-1', 'checkFiles', 'sendDraft:draft-1']);
  });

  test('timeout on 1st try -> 2nd try getDraft ok -> 403 rejection keeps outcomeUnclear=true; if deleteDraft returns 404 (even with prior attempt), ends SEND_UNKNOWN', async () => {
    const s = setup(
      sending({
        phase: 'SENDING',
        outcomeUnclear: true,
        sendAttemptedAt: Timestamp.fromDate(STARTED),
        draftDeleteAttemptedAt: Timestamp.fromDate(STARTED),
        attempts: 1
      }),
      {
        gmail: {
          sendDraft: async () => {
            throw new GmailError('failed', 403);
          },
          deleteDraft: async () => {
            throw new GmailError('not_found', 404);
          }
        }
      }
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SEND_UNKNOWN',
      send: { outcomeUnclear: true, failureReason: 'draft_missing' }
    });
    expect(s.docs.get(`file_states/${F1}`)).toMatchObject({ lastSendStatus: 'SEND_UNKNOWN', shareStatus: 'PUBLIC' });
  });

  test('Task 16 VALIDATE: timeout -> next run 401 -> 4th run ROLLING_BACK 401 -> 7th run SEND_UNKNOWN with share kept', async () => {
    const s = setup(undefined, {
      gmail: {
        sendDraft: async () => {
          throw new GmailError('failed', undefined); // timeout
        },
        getDraft: async () => {
          throw new GmailError('auth_expired', 401);
        },
        deleteDraft: async () => {
          throw new GmailError('auth_expired', 401);
        }
      }
    });

    // 1回目: sendDraft timeout -> outcomeUnclear=true, 503
    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    // 2〜3回目: getDraft 401 -> 503
    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    // 4回目: getDraft 401 -> 上限 -> ROLLING_BACK に入るが deleteDraft 401 かつ outcomeUnclear=true なので 503 再試行
    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({ send: { phase: 'ROLLING_BACK', outcomeUnclear: true } });
    // 5〜6回目: deleteDraft 401 -> 503
    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    // 7回目: 上限で SEND_UNKNOWN（共有は戻さない）
    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'send_unconfirmed' } });
    expect(s.docs.get(`file_states/${F1}`)).toMatchObject({ lastSendStatus: 'SEND_UNKNOWN', shareStatus: 'PUBLIC' });
    expect(s.noticeText()).not.toContain('送られていない下書き');
    expect(s.noticeText()).toContain('「送信済み」と「下書き」');
    expect(s.lockIds()).toEqual([]);
  });

  test('definitive rejection only (outcomeUnclear=false): 404 with prior deleteAttemptedAt -> unpublishes and ends FAILED', async () => {
    const s = setup(
      sending({
        phase: 'ROLLING_BACK',
        outcomeUnclear: false,
        failureReason: 'gmail_rejected',
        draftDeleteAttemptedAt: Timestamp.fromDate(STARTED),
        attempts: 1
      }),
      {
        gmail: {
          deleteDraft: async () => {
            throw new GmailError('not_found', 404);
          }
        }
      }
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.unpublish).toHaveBeenCalledOnce(); // F1 only (wasPublic: false)
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'gmail_rejected' } });
  });
});

describe('SENT_SAVED recovery, TC-FR-09-01, TC-FR-09-05, 45m, and 7th attempt exhaustion', () => {
  test('TC-FR-09-01: when Sheets recording fails after saveSent, retry does not resend or unpublish, only records log and sets SENT; lock is already freed', async () => {
    let failLog = true;
    const s = setup(undefined, {
      record: async () => {
        if (failLog) throw new Error('Sheets down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.sendDraft).toHaveBeenCalledOnce();
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.lockIds()).toEqual([]); // ロックはすでに外れている
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: null,
      send: { phase: 'SENT_SAVED', leaseToken: null }
    });

    // 再試行：通知・送信は繰り返さず、記録だけ補って SENT にする
    failLog = false;
    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.sendDraft).toHaveBeenCalledOnce();
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.record).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SENT',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      send: { phase: 'SENT_SAVED', leaseToken: null }
    });
  });

  test('TC-FR-09-05: SENT_SAVED over 45 minutes still finishes notice/record and transitions to SENT', async () => {
    const late = new Date(STARTED.getTime() + 60 * 60_000);
    const s = setup(sentSaved({ attempts: 1 }), { now: late });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    expect(s.record).toHaveBeenCalledOnce();
  });

  test('SENT_SAVED at 7th attempt when record/notice still fails: keeps PROCESSING (SENT_SAVED), posts notice, logs ERROR with retryCount 7, returns 200 (abandoned)', async () => {
    const s = setup(sentSaved({ attempts: 6 }, { notifiedAt: Timestamp.fromDate(NOW) }), {
      record: async () => {
        throw new Error('Sheets still down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      send: { phase: 'SENT_SAVED', leaseToken: null }
    });
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.sent_record_exhausted', severity: 'ERROR', retry_count: 7 })
    );
    expect(s.noticeText()).toContain('送信は完了');
  });

  test('R1-8: SENT_SAVED at 7th attempt when markSent fails logs ERROR with retryCount 7, returns abandoned, and does not post record-failed notice', async () => {
    const s = setup(sentSaved({ attempts: 6 }), {
      wrap: store => ({
        ...store,
        markSent: async () => {
          throw new Error('Firestore down');
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.sent_record_exhausted', severity: 'ERROR', retry_count: 7 })
    );
    expect(s.noticeText()).not.toContain('記録または表示の更新に失敗');
  });

  test('R1-8: SENT_SAVED at 7th attempt logs warn send.notice_failed when fallback notice fails', async () => {
    const s = setup(sentSaved({ attempts: 6 }, { notifiedAt: Timestamp.fromDate(NOW) }), {
      record: async () => {
        throw new Error('Sheets down');
      },
      post: async () => {
        throw new Error('Slack down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.notice_failed', severity: 'WARNING' }));
  });

  test('SENDING over 45 minutes is abandoned without calling getDraft or sendDraft', async () => {
    const late = new Date(STARTED.getTime() + 45 * 60_000);
    const s = setup(sending({ attempts: 1, outcomeUnclear: true }), { now: late });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');
    expect(s.getDraft).not.toHaveBeenCalled();
    expect(s.sendDraft).not.toHaveBeenCalled();
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.stale_abandoned', severity: 'ERROR' }));
  });

  test('integration with real SendLogWriter verifies APPROVED_SENT header mapping and RAW values', async () => {
    const rows: string[][] = [[...SEND_LOG_HEADERS]];
    const fakeSheets: SendLogSheetsClient = {
      spreadsheets: {
        values: {
          get: async () => ({ data: { values: [rows[0] ?? []] } }),
          batchGet: async () => ({ data: { valueRanges: [{ values: [] }, { values: [] }] } }),
          append: async ({ requestBody }) => {
            rows.push(...requestBody.values);
            return {};
          },
          batchUpdate: async () => ({})
        }
      }
    };
    const fake = createFakeFirestore({ [PATH]: processingRequest(), ...initialLocks() });
    const { logger } = createCapturingLogger();
    const writer = createSendLogWriter({ spreadsheetId: 'sheet-1', logger, sheetsClient: fakeSheets });
    const service = createSendService({
      sendStore: createSendStore(fake.db, () => NOW),
      approvalStore: createApprovalStore(fake.db, () => NOW),
      driveFileChecker: { checkFiles: vi.fn(async () => []) },
      driveShare: {
        listAnyone: vi.fn(async () => []),
        publish: vi.fn(async () => {}),
        unpublish: vi.fn(async () => {})
      },
      sendLog: writer,
      slackPoster: {
        postThreadMessage: vi.fn(async () => ({ ok: true as const, ts: '1700000009.000100' })),
        updateMessage: vi.fn(async () => {})
      },
      gmail: {
        getSenderAddress: vi.fn(async () => 'sender@example.com'),
        createDraft: vi.fn(async () => 'draft-1'),
        getDraft: vi.fn(async () => 'draft-1'),
        sendDraft: vi.fn(async () => 'msg-real-1'),
        deleteDraft: vi.fn(async () => {})
      },
      appEnv: 'dev',
      shareTtlDays: 30,
      mailSignature: 'Sig',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: { kind: 'allowlist', emails: ['cls@example.com'] },
      logger,
      clock: () => NOW
    });

    expect(await service.handleSend(REQUEST_ID)).toBe('sent');
    expect(rows).toHaveLength(3);
    expect(rows[1]?.[SEND_LOG_HEADERS.indexOf('send_status')]).toBe('APPROVED_SENT');
    expect(rows[1]?.[SEND_LOG_HEADERS.indexOf('gmail_message_id')]).toBe('msg-real-1');
    expect(rows[1]?.[SEND_LOG_HEADERS.indexOf('sent_at')]).toBe('2026-10-15T11:01:00+09:00');
  });

  test('SENDING (outcomeUnclear=true) run 4 when getDraft fails transiently, deletes draft and rolls back to FAILED', async () => {
    const s = setup(sending({ attempts: 3, outcomeUnclear: true, sendAttemptedAt: Timestamp.fromDate(STARTED) }), {
      gmail: {
        getDraft: async () => {
          throw new GmailError('failed', 500);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.deleteDraft).toHaveBeenCalledOnce();
    expect(s.unpublish).toHaveBeenCalledOnce();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
  });

  test('Task 16 VALIDATE: even while SENT_SAVED fails to record logs, locks are free so the next approval of the same invoice proceeds', async () => {
    const s = setup(undefined, {
      record: async () => {
        throw new Error('Sheets down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { phase: 'SENT_SAVED' } });
    expect(s.lockIds()).toEqual([]);

    // 同じ請求書の次の承認が、記録失敗中（SENT_SAVED）でもロック競合せず承認確定できる
    const nextId = 'EvNext002';
    s.docs.set(
      `approval_requests/${nextId}`,
      approvalRequest({ requestId: nextId, eventId: nextId, files: processingRequest().files })
    );
    const decisionStore = createDecisionStore(s.db, () => NOW);
    const confirmed = await decisionStore.confirmApproval({
      requestId: nextId,
      userId: 'U0000001',
      examine: lookup => {
        if (lookup.kind !== 'found') throw new Error('expected found');
        return { kind: 'proceed', action: 'approve', request: lookup.request };
      }
    });
    expect(confirmed.kind).toBe('proceed');
  });

  test('markSent failure retries cleanly on next run without resending or re-notifying', async () => {
    let markCalls = 0;
    const s = setup(undefined, {
      wrap: store => ({
        ...store,
        markSent: async (id, token) => {
          if (++markCalls === 1) throw new Error('Firestore down');
          return store.markSent(id, token);
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { phase: 'SENT_SAVED' } });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.sendDraft).toHaveBeenCalledOnce();
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
  });

  test('NFR-06: logs during send, rejection, and unclear recovery contain no emails, names, IDs, or draft/message IDs', async () => {
    const ok = setup();
    await ok.service.handleSend(REQUEST_ID);
    const rej = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) }
    });
    await rej.service.handleSend(REQUEST_ID);
    const unk = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('not_found', 404)) }
    });
    await unk.service.handleSend(REQUEST_ID);

    const logs = [...ok.lines, ...rej.lines, ...unk.lines].join('\n');
    for (const secret of [
      'Example CLS Co',
      'VS26-1031-01_CLS.pdf',
      'cls@example.com',
      'sender@example.com',
      'draft-1',
      'msg-1',
      F1
    ]) {
      expect(logs).not.toContain(secret);
    }
  });

  test.each([false, true] as const)(
    'R1-1: SENDING resume (outcomeUnclear=%s) checks approvers, recipient allowlist, and history_changed before sending',
    async outcomeUnclear => {
      // approver_removed
      const removed = setup(sending({ outcomeUnclear, attempts: 1 }), {
        approvers: { kind: 'users', userIds: ['U_OTHER'] }
      });
      expect(await removed.service.handleSend(REQUEST_ID)).toBe('failed');
      expect(removed.sendDraft).not.toHaveBeenCalled();
      expect(removed.deleteDraft).toHaveBeenCalledOnce();
      expect(removed.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'approver_removed' } });
      if (outcomeUnclear) expect(removed.getDraft).toHaveBeenCalledOnce();

      // recipient_not_allowed
      const badRecipient = setup(sending({ outcomeUnclear, attempts: 1 }), {
        recipients: { kind: 'allowlist', emails: ['other@example.com'] }
      });
      expect(await badRecipient.service.handleSend(REQUEST_ID)).toBe('failed');
      expect(badRecipient.sendDraft).not.toHaveBeenCalled();
      expect(badRecipient.deleteDraft).toHaveBeenCalledOnce();
      expect(badRecipient.docs.get(PATH)).toMatchObject({
        status: 'FAILED',
        send: { failureReason: 'recipient_not_allowed' }
      });

      // history_changed
      const historyChanged = setup(sending({ outcomeUnclear, attempts: 1 }), {
        extraDocs: {
          [`file_states/${F1}`]: {
            fileId: F1,
            fileName: 'VS26-1031-01_CLS.pdf',
            invoiceKey: '26-1031-1_cls',
            lastSentAt: Timestamp.fromDate(NOW),
            lastSendStatus: 'SENT',
            lastSentSha256: 'b'.repeat(64),
            shareStatus: 'PUBLIC',
            shareExpiresAt: '2026-11-14',
            revokedAt: null,
            lastRequestId: 'EvOther99'
          }
        }
      });
      expect(await historyChanged.service.handleSend(REQUEST_ID)).toBe('failed');
      expect(historyChanged.sendDraft).not.toHaveBeenCalled();
      expect(historyChanged.deleteDraft).toHaveBeenCalledOnce();
      expect(historyChanged.docs.get(PATH)).toMatchObject({
        status: 'FAILED',
        send: { failureReason: 'history_changed' }
      });
    }
  );

  test('R1-1: SENDING (outcomeUnclear=true) checks getDraft BEFORE approver/history checks so 404 still yields SEND_UNKNOWN', async () => {
    const s = setup(sending({ outcomeUnclear: true, attempts: 1 }), {
      approvers: { kind: 'users', userIds: ['U_OTHER'] },
      gmail: {
        getDraft: async () => {
          throw new GmailError('not_found', 404);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.getDraft).toHaveBeenCalledOnce();
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
  });

  test.each(['sendDraft', 'getDraft'] as const)(
    'R1-2: when failAndUnlock fails right after draft_missing is saved via %s 404 in SENDING, next resume (<45m and >=45m) converges to SEND_UNKNOWN without getDraft',
    async failingCall => {
      for (const resumeOffsetMs of [60_000, 50 * 60_000]) {
        let failUnlock = true;
        let currentNow = NOW;
        const s = setup(sending({ outcomeUnclear: failingCall === 'getDraft', attempts: 0 }), {
          now: () => currentNow,
          gmail: {
            [failingCall]: async () => {
              throw new GmailError('not_found', 404);
            }
          },
          wrap: store => ({
            ...store,
            failAndUnlock: async params => {
              if (failUnlock) throw new Error('Firestore transient error');
              return store.failAndUnlock(params);
            }
          })
        });

        expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
        expect(s.docs.get(PATH)).toMatchObject({
          status: 'PROCESSING',
          send: { phase: 'SENDING', failureReason: 'draft_missing' }
        });

        failUnlock = false;
        s.getDraft.mockClear();
        currentNow = new Date(STARTED.getTime() + resumeOffsetMs);
        expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
        expect(s.getDraft).not.toHaveBeenCalled();
        expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
      }
    }
  );

  test('R1-9: rollback with outcomeUnclear=true and draftId=null ends in SEND_UNKNOWN without unpublishing', async () => {
    const s = setup(
      sending({
        phase: 'ROLLING_BACK',
        draftId: null,
        outcomeUnclear: true,
        failureReason: 'retries_exhausted',
        attempts: 1
      })
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.unpublish).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
  });
});

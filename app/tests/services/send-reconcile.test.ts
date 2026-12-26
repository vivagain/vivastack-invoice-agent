/**
 * @module tests/services/send-reconcile
 * 送信前の照合と、`send_logs` への記録の呼び出し（Phase 5 のスライス 6）。送信の履歴の読み直し（TC-FR-08-10）・Drive の照合（TC-FR-08-07・09）・
 * 中止の知らせ・照合を通っても送らず `FAILED`（準備中）で終わること・記録と知らせの一方の失敗がもう一方を止めないことを、保存された文書で確かめる。
 */
import { Timestamp } from '@google-cloud/firestore';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GmailError } from '../../src/services/gmail.ts';
import { approvalFile, processingRequest, REQUEST_ID, sendState } from '../approval-request-fixture.ts';
import type { StoredDoc } from '../fake-firestore.ts';
import { NOW, PATH, setup } from './send-flow-setup.ts';

const SENT_AT = new Date('2026-10-15T01:30:00.000Z');
/** 別の依頼が、同じ請求書（キー `26-1031-1_cls`）を送ったことを表す `file_states`。 */
const sentHistory = (patch: StoredDoc = {}): StoredDoc => ({
  fileId: 'file-old',
  fileName: 'VS26-1031-01_CLS.pdf',
  invoiceKey: '26-1031-1_cls',
  lastSentAt: Timestamp.fromDate(SENT_AT),
  lastSendStatus: 'SENT',
  lastSentSha256: 'c'.repeat(64),
  shareStatus: 'PUBLIC',
  shareExpiresAt: '2026-11-14',
  revokedAt: null,
  lastRequestId: 'EvOther01',
  ...patch
});

describe('the history is read again before Drive (TC-FR-08-10)', () => {
  test('passes when nothing was sent since the preview, and then checks Drive with the values saved at the preview', async () => {
    const s = setup();

    const result = await s.service.handleSend(REQUEST_ID);

    expect(result).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    const expectedTargets = [
      { fileId: 'id-VS26-1031-01_CLS-pdf', fileName: 'VS26-1031-01_CLS.pdf', sha256: 'a'.repeat(64) },
      { fileId: 'id-VS26-1031-02_CLS-pdf', fileName: 'VS26-1031-02_CLS.pdf', sha256: 'a'.repeat(64) }
    ];
    expect(s.checkFiles).toHaveBeenCalledTimes(2);
    expect(s.checkFiles).toHaveBeenNthCalledWith(1, expectedTargets, REQUEST_ID);
    expect(s.checkFiles).toHaveBeenNthCalledWith(2, expectedTargets, REQUEST_ID);
  });

  test.each([
    ['SENT', { lastSendStatus: 'SENT' }],
    ['SEND_UNKNOWN', { lastSendStatus: 'SEND_UNKNOWN' }]
  ])(
    'stops when another request has %s this invoice since the preview, found by the invoice key',
    async (_name, patch) => {
      const s = setup(undefined, { extraDocs: { 'file_states/file-old': sentHistory(patch) } });

      const result = await s.service.handleSend(REQUEST_ID);

      expect(result).toBe('failed');
      expect(s.docs.get(PATH)).toMatchObject({
        status: 'FAILED',
        notifiedAt: Timestamp.fromDate(NOW),
        send: { failureReason: 'history_changed', leaseToken: null }
      });
      expect(s.lockIds()).toEqual([]);
      expect(s.checkFiles).not.toHaveBeenCalled();
      expect(s.noticeText()).toBe(
        '<@U0000002> <@U0000001> 同じ請求書が、別の依頼で送信済みか、送信の結果が不明になっていたため、送信を中止しました。何も送られていません。もう一度依頼してください（次のプレビューに警告が出ます）。'
      );
      expect(s.logged()).toContainEqual(
        expect.objectContaining({ message: 'send.history_changed', severity: 'WARNING', outcome: 'terminal_failed' })
      );
    }
  );

  test('stops when the history of the same file (a different invoice key) changed', async () => {
    const s = setup(undefined, {
      extraDocs: {
        'file_states/id-VS26-1031-02_CLS-pdf': sentHistory({
          fileId: 'id-VS26-1031-02_CLS-pdf',
          invoiceKey: '26-0999-9_other'
        })
      }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ send: { failureReason: 'history_changed' } });
  });

  test('stops when a newer send than the one at the preview exists', async () => {
    const files = [
      { ...approvalFile('VS26-1031-01_CLS.pdf'), lastRequestId: 'EvOlder01' },
      { ...approvalFile('VS26-1031-02_CLS.pdf'), lastRequestId: 'EvOlder01' }
    ];
    const s = setup(processingRequest({ files }), { extraDocs: { 'file_states/file-old': sentHistory() } });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ send: { failureReason: 'history_changed' } });
  });

  test('passes when the last send is still the one the preview saw', async () => {
    const files = [
      {
        ...approvalFile('VS26-1031-01_CLS.pdf'),
        webViewLink: 'https://drive.google.com/file/d/a/view',
        lastRequestId: 'EvOther01'
      },
      {
        ...approvalFile('VS26-1031-02_CLS.pdf'),
        webViewLink: 'https://drive.google.com/file/d/b/view',
        lastRequestId: 'EvOther01'
      }
    ];
    const s = setup(processingRequest({ files }), { extraDocs: { 'file_states/file-old': sentHistory() } });

    const result = await s.service.handleSend(REQUEST_ID);

    expect(result).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    expect(s.checkFiles).toHaveBeenCalledTimes(2);
  });

  test('lets a history that does not fit the contract out for a retry, and releases the lease', async () => {
    const s = setup(undefined, {
      extraDocs: { 'file_states/file-old': { fileId: 'file-old', invoiceKey: '26-1031-1_cls' } }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { leaseToken: null, attempts: 1 } });
    expect(s.checkFiles).not.toHaveBeenCalled();
  });

  test('is not read when an earlier rule (the address, the approver, 45 minutes) already stops the request', async () => {
    const stranger = setup(
      processingRequest({ customer: { ...processingRequest().customer, toEmails: ['stranger@example.com'] } })
    );
    const removed = setup(undefined, { approvers: { kind: 'users', userIds: ['U0000009'] } });

    await stranger.service.handleSend(REQUEST_ID);
    await removed.service.handleSend(REQUEST_ID);

    for (const s of [stranger, removed]) {
      expect(s.getAllCalls).toEqual([]);
      expect(s.queryCalls).toEqual([]);
      expect(s.checkFiles).not.toHaveBeenCalled();
    }
  });
});

describe('the files in Drive are checked again (TC-FR-08-07・09)', () => {
  const changed =
    (...fileIds: string[]) =>
    async () =>
      fileIds.map(fileId => ({ fileId, problem: 'content_changed' as const }));

  test('stops, names only the changed files in the thread, and keeps nothing as sent (TC-FR-08-11)', async () => {
    const s = setup(undefined, {
      extraDocs: { 'file_states/untouched': { fileId: 'untouched' } },
      checkFiles: changed('id-VS26-1031-02_CLS-pdf')
    });

    const result = await s.service.handleSend(REQUEST_ID);

    expect(result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'files_changed', changedFileIds: ['id-VS26-1031-02_CLS-pdf'], leaseToken: null }
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.noticeText()).toBe(
      '<@U0000002> <@U0000001> PDF が変わっていたか、確かめられなかったため、送信を中止しました。何も送られていません。次のファイルを確かめて、もう一度依頼してください。\n• VS26-1031-02_CLS.pdf'
    );
    expect(s.docs.get('file_states/untouched')).toEqual({ fileId: 'untouched' });
    expect([...s.docs.keys()].filter(path => path.startsWith('file_states/'))).toEqual(['file_states/untouched']);
    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        message: 'send.files_changed',
        severity: 'WARNING',
        outcome: 'terminal_failed',
        problems: ['content_changed']
      })
    );
  });

  test('escapes the names of the changed files for Slack', async () => {
    const files = [{ ...approvalFile('A<b>&c.pdf'), fileId: 'file-esc' }];
    const s = setup(processingRequest({ files }), { checkFiles: changed('file-esc') });

    await s.service.handleSend(REQUEST_ID);

    expect(s.noticeText()).toContain('• A&lt;b&gt;&amp;c.pdf');
  });

  test('keeps the names for a retry of the notice (the changed files are saved with the failure)', async () => {
    let failPost = true;
    const s = setup(undefined, {
      checkFiles: changed('id-VS26-1031-01_CLS-pdf'),
      post: async () => {
        if (failPost) throw new Error('Slack is down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    failPost = false;
    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.postThreadMessage.mock.calls[1]?.[0].text).toContain('• VS26-1031-01_CLS.pdf');
    expect(s.docs.get(PATH)).toMatchObject({ notifiedAt: Timestamp.fromDate(NOW) });
  });

  test('retries, and does not fail the request, when Drive could not be checked', async () => {
    const s = setup(undefined, {
      checkFiles: async () => {
        throw new Error('Drive is down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { leaseToken: null, attempts: 1 } });
    expect(s.lockIds()).toHaveLength(3);
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });

  test('ends with retries_exhausted (ERROR) when Drive cannot be checked on run 4', async () => {
    const s = setup(processingRequest({ send: sendState({ attempts: 3 }) }), {
      checkFiles: async () => {
        throw new Error('Drive is down');
      }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
  });

  describe('a check that never ends (the time limit of the whole check)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** 照合が終わらないまま、全体の上限（165 秒）を過ぎるまで時間を進める。上限の直前までは、結果が出ないことも確かめる。 */
    async function runUntilLimit(s: ReturnType<typeof setup>) {
      vi.useFakeTimers({ now: NOW });
      const settled = vi.fn();
      const result = s.service.handleSend(REQUEST_ID);
      void result.then(settled);
      await vi.advanceTimersByTimeAsync(164_999);
      expect(s.checkFiles).toHaveBeenCalledOnce();
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      return result;
    }
    /** 終わらない照合。時計も偽のタイマーと一緒に進める（処理の期限の 240 秒に間に合うことを確かめるため）。 */
    const neverEnding = { checkFiles: () => new Promise<never>(() => {}), now: () => new Date() };

    test('gives up and takes the usual retry path on runs 1 to 3: the lease is released and nothing is told', async () => {
      const s = setup(undefined, neverEnding);

      expect(await runUntilLimit(s)).toBe('retryable_error');

      expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { leaseToken: null, attempts: 1 } });
      expect(s.lockIds()).toHaveLength(3);
      expect(s.postThreadMessage).not.toHaveBeenCalled();
      expect(s.record).not.toHaveBeenCalled();
      expect(s.logged()).toContainEqual(
        expect.objectContaining({
          message: 'send.attempt_failed',
          outcome: 'retryable_error'
        })
      );
    });

    test('ends with retries_exhausted on run 4: FAILED, unlocked, and both the notice and the record are made', async () => {
      const s = setup(processingRequest({ send: sendState({ attempts: 3 }) }), neverEnding);

      expect(await runUntilLimit(s)).toBe('failed');

      expect(s.docs.get(PATH)).toMatchObject({
        status: 'FAILED',
        send: { failureReason: 'retries_exhausted', leaseToken: null },
        notifiedAt: Timestamp.fromMillis(NOW.getTime() + 165_000)
      });
      expect(s.lockIds()).toEqual([]);
      expect(s.postThreadMessage).toHaveBeenCalledOnce();
      expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        status: 'FAILED',
        note: 'retries_exhausted'
      });
    });
  });

  test('has neither the company, the files, the addresses nor the owners of the files in any of the logs', async () => {
    const s = setup(undefined, {
      extraDocs: { 'file_states/file-old': sentHistory() },
      checkFiles: changed('id-VS26-1031-01_CLS-pdf')
    });
    const t = setup(undefined, { checkFiles: changed('id-VS26-1031-01_CLS-pdf') });

    await s.service.handleSend(REQUEST_ID);
    await t.service.handleSend(REQUEST_ID);

    const output = [...s.lines, ...t.lines].join('\n');
    for (const secret of ['Example CLS Co', 'VS26-1031-01_CLS.pdf', 'cls@example.com', 'id-VS26-1031-01', 'Taro']) {
      expect(output).not.toContain(secret);
    }
  });
});

describe('the record in send_logs and the notice are independent of each other (FAILED stays whatever happens)', () => {
  const failedDoc = (patch: StoredDoc = {}): StoredDoc => ({
    ...processingRequest({ status: 'FAILED', send: sendState({ failureReason: 'send_not_ready', attempts: 1 }) }),
    ...patch
  });

  test('records one failure with the fixed reason, and saves logRecordedAt', async () => {
    const s = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.record).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ requestId: REQUEST_ID, approvedBy: 'U0000001' }),
      { status: 'FAILED', note: 'gmail_rejected' }
    );
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW)
    });
  });

  test('records the reason of an address that is not allowed, and of a stop by the check of Drive', async () => {
    const stranger = setup(
      processingRequest({ customer: { ...processingRequest().customer, toEmails: ['stranger@example.com'] } })
    );
    const drive = setup(undefined, {
      checkFiles: async () => [{ fileId: 'id-VS26-1031-01_CLS-pdf', problem: 'trashed' }]
    });

    await stranger.service.handleSend(REQUEST_ID);
    await drive.service.handleSend(REQUEST_ID);

    expect(stranger.record.mock.calls[0]?.[1]).toEqual({ status: 'FAILED', note: 'recipient_not_allowed' });
    expect(drive.record.mock.calls[0]?.[1]).toEqual({ status: 'FAILED', note: 'files_changed' });
  });

  test('keeps FAILED, the notice and notifiedAt when the record fails, and a retry only records', async () => {
    let failRecord = true;
    const s = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) },
      record: async () => {
        if (failRecord) throw new Error('Sheets is down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: null
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.log_failed', severity: 'WARNING' }));

    failRecord = false;
    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.postThreadMessage).toHaveBeenCalledOnce();
    expect(s.record).toHaveBeenCalledTimes(2);
    expect(s.docs.get(PATH)).toMatchObject({ logRecordedAt: Timestamp.fromDate(NOW) });
  });

  test('records even when the notice fails, and a retry only posts the notice', async () => {
    let failPost = true;
    const s = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) },
      post: async () => {
        if (failPost) throw new Error('Slack is down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      notifiedAt: null,
      logRecordedAt: Timestamp.fromDate(NOW)
    });

    failPost = false;
    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.record).toHaveBeenCalledOnce();
    expect(s.postThreadMessage).toHaveBeenCalledTimes(2);
  });

  test('retries both when both fail, and does nothing once both are done', async () => {
    const s = setup(failedDoc({ notifiedAt: null, logRecordedAt: null }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(s.record).toHaveBeenCalledOnce();
    expect(s.postThreadMessage).toHaveBeenCalledOnce();

    expect(await s.service.handleSend(REQUEST_ID)).toBe('ignored');
    expect(s.record).toHaveBeenCalledOnce();
  });

  test('records a FAILED request that was told already but has no logRecordedAt (it ended before the record existed)', async () => {
    const s = setup(failedDoc({ notifiedAt: Timestamp.fromDate(NOW) }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.postThreadMessage).not.toHaveBeenCalled();
    expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), { status: 'FAILED', note: 'send_not_ready' });
  });

  test('refuses to save logRecordedAt on a request that has not failed', async () => {
    const s = setup();

    await expect(s.realStore.markLogRecorded(REQUEST_ID)).rejects.toThrow('has not ended');
  });

  test('keeps the first logRecordedAt when it is saved again', async () => {
    const first = Timestamp.fromDate(new Date(NOW.getTime() - 5000));
    const s = setup(failedDoc({ logRecordedAt: first, notifiedAt: first }));

    await s.realStore.markLogRecorded(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ logRecordedAt: first });
  });

  test('has no company, file name or address in the logs when the record fails', async () => {
    const s = setup(undefined, {
      record: async () => {
        throw new Error('Sheets said cls@example.com Example CLS Co');
      }
    });

    await s.service.handleSend(REQUEST_ID);

    const output = s.lines.join('\n');
    for (const secret of ['Example CLS Co', 'cls@example.com', 'VS26-1031-01_CLS.pdf'])
      expect(output).not.toContain(secret);
  });
});

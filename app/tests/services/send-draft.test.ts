/**
 * @module tests/services/send-draft
 * 送信のタスクの、Gmail の下書き（Phase 5 のスライス 8）を、実際の {@link createSendStore}（メモリ上の Firestore）と {@link createSendService} を組み合わせてテストする。
 * 期限の保存・下書きの作成（メールの中身）・「戻す順番」のうち下書きを消すところ・結果不明（`SEND_UNKNOWN`）・認証切れ・各段階で落ちた後の再試行・
 * 段階ごとの上限・外に影響する操作の直前の確認・時間の配分を、保存された文書とログで確かめる。Gmail・Drive・Slack・`send_logs` は代役にする。
 */
import { readFileSync } from 'node:fs';
import { Timestamp } from '@google-cloud/firestore';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GmailError } from '../../src/services/gmail.ts';
import { processingRequest, REQUEST_ID, sendState } from '../approval-request-fixture.ts';
import type { StoredDoc } from '../fake-firestore.ts';
import { decodeRawMessage, initialLocks, LOCK_IDS, NOW, PATH, STARTED, setup } from './send-flow-setup.ts';

const SENT_AT = (ms: number) => Timestamp.fromMillis(NOW.getTime() + ms);

/** 下書きを作った後（`DRAFTED`）の依頼。`send` の項目は上書きできる。 */
const drafted = (
  sendPatch: Parameters<typeof sendState>[0] = {},
  patch: Parameters<typeof processingRequest>[0] = {}
) =>
  processingRequest({
    send: sendState({ phase: 'DRAFTED', draftId: 'draft-1', shareExpiresAt: '2026-11-14', ...sendPatch }),
    ...patch
  });

const rollingBack = (sendPatch: Parameters<typeof sendState>[0] = {}) =>
  drafted({ phase: 'ROLLING_BACK', failureReason: 'send_not_ready', ...sendPatch });

const sendOf = (s: ReturnType<typeof setup>): Record<string, unknown> =>
  (s.docs.get(PATH)?.send ?? {}) as Record<string, unknown>;

describe('the first run: a draft is made from the saved values, and (until slice 10) deleted again', () => {
  test('saves the share date, makes one draft, saves its ID, deletes it, and ends with send_not_ready', async () => {
    const s = setup();

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.getSenderAddress).toHaveBeenCalledOnce();
    expect(s.createDraft).toHaveBeenCalledOnce();
    expect(s.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-1');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: {
        phase: 'ROLLING_BACK',
        shareExpiresAt: '2026-11-14',
        draftId: 'draft-1',
        draftDeleteAttemptedAt: Timestamp.fromDate(NOW),
        draftDeletedAt: Timestamp.fromDate(NOW),
        failureReason: 'send_not_ready',
        leaseToken: null
      }
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.noticeText()).toContain('準備中');
    expect(s.noticeText()).not.toContain('残っています');
  });

  test('writes the mail only from the saved values: the company, the contact, the month, the names and the links of the files, the signature and the date', async () => {
    const s = setup();

    await s.service.handleSend(REQUEST_ID);

    const { headers, body } = decodeRawMessage(s.createDraft.mock.calls[0]?.[0] ?? '');
    expect(headers.get('From')).toBe('株式会社VivaStack <sender@example.com>');
    expect(headers.get('To')).toBe('cls@example.com');
    expect(headers.has('Cc')).toBe(false);
    expect(headers.get('Subject')).toBe('[DEV] 請求書送付・VivaStack（202610）');
    expect(body).toContain('Example CLS Co\nTaro 様\n');
    expect(body).toContain('2026年10月分の請求書をご案内いたします。');
    expect(body).toContain(
      '・VS26-1031-01_CLS.pdf\n  https://drive.google.com/file/d/id-VS26-1031-01_CLS-pdf/view\n・VS26-1031-02_CLS.pdf\n  https://drive.google.com/file/d/id-VS26-1031-02_CLS-pdf/view'
    );
    expect(body).toContain('※有効期限：2026年11月14日まで');
    expect(body.endsWith('Test Org\nSupport')).toBe(true);
    expect(body).not.toContain('承認・公開後に発行');
  });

  test('writes the link of a file as a plain URL (an & in it is not the escaped form that Slack needs)', async () => {
    const request = processingRequest();
    const files = request.files.map((file, index) =>
      index === 0
        ? { ...file, webViewLink: 'https://drive.google.com/file/d/abc/view?usp=sharing&resourcekey=k' }
        : file
    );
    const s = setup(processingRequest({ files }));

    await s.service.handleSend(REQUEST_ID);

    const { body } = decodeRawMessage(s.createDraft.mock.calls[0]?.[0] ?? '');
    expect(body).toContain('  https://drive.google.com/file/d/abc/view?usp=sharing&resourcekey=k\n');
    expect(body).not.toContain('&amp;');
  });

  test('says 訂正版 in the mail for a file that is a correction, and drops [DEV] in prod', async () => {
    const request = processingRequest();
    const files = request.files.map((file, index) =>
      index === 0 ? { ...file, sendHistory: 'correction' as const } : file
    );
    const s = setup(processingRequest({ files }), { appEnv: 'prod' });

    await s.service.handleSend(REQUEST_ID);

    const { headers, body } = decodeRawMessage(s.createDraft.mock.calls[0]?.[0] ?? '');
    expect(headers.get('Subject')).toBe('【訂正版】請求書送付・VivaStack（202610）');
    expect(body).toContain('・VS26-1031-01_CLS.pdf（訂正版）\n');
  });

  test('puts a line break in the company or contact name as a space, in one line of the mail', async () => {
    const customer = { ...processingRequest().customer, companyName: 'Example\r\nCLS', contactName: 'Taro\nYamada' };
    const s = setup(processingRequest({ customer }));

    await s.service.handleSend(REQUEST_ID);

    const { body } = decodeRawMessage(s.createDraft.mock.calls[0]?.[0] ?? '');
    expect(body.startsWith('Example  CLS\nTaro Yamada 様\n')).toBe(true);
  });

  test('has no code that sends a draft yet (slice 10)', () => {
    const serviceSource = readFileSync(new URL('../../src/services/send-service.ts', import.meta.url), 'utf8');
    const runnerSource = readFileSync(new URL('../../src/services/send-runner.ts', import.meta.url), 'utf8');

    expect(serviceSource).not.toMatch(/sendDraft|drafts\.send/);
    expect(runnerSource).not.toMatch(/sendDraft|drafts\.send/);
  });

  test('calls Gmail three times in all: the sender, one draft, and the delete of it', async () => {
    const s = setup();

    await s.service.handleSend(REQUEST_ID);

    expect(s.getSenderAddress).toHaveBeenCalledOnce();
    expect(s.createDraft).toHaveBeenCalledOnce();
    expect(s.deleteDraft).toHaveBeenCalledOnce();
  });
});

describe('the To and Cc of the mail are exactly the addresses that the allowlist checked', () => {
  const customer = (toEmails: string[], ccEmails: string[]) => ({
    ...processingRequest().customer,
    toEmails,
    ccEmails
  });

  test('writes To and Cc from the same normalized values: lower case, no repeat, and an address in both is only in To', async () => {
    const s = setup(
      processingRequest({
        customer: customer(['CLS@Example.com', 'cls@example.com'], ['cc@example.com', 'CLS@example.com'])
      })
    );

    await s.service.handleSend(REQUEST_ID);

    const { headers } = decodeRawMessage(s.createDraft.mock.calls[0]?.[0] ?? '');
    expect(headers.get('To')).toBe('cls@example.com');
    expect(headers.get('Cc')).toBe('cc@example.com');
  });

  test('every address in the headers is on the allowlist (the list of the test has two addresses)', async () => {
    const s = setup(processingRequest({ customer: customer(['cls@example.com'], ['cc@example.com']) }));

    await s.service.handleSend(REQUEST_ID);

    const { headers } = decodeRawMessage(s.createDraft.mock.calls[0]?.[0] ?? '');
    const written = [headers.get('To'), headers.get('Cc')].flatMap(value => (value ?? '').split(', '));
    expect(written.every(address => ['cls@example.com', 'cc@example.com'].includes(address))).toBe(true);
    expect(written).toHaveLength(2);
  });

  test.each([
    ['no To (a CC alone is not a recipient)', customer([], ['cc@example.com'])],
    ['an address with a display name', customer(['Name <cls@example.com>'], [])],
    ['an address with a line break', customer(['cls@example.com\r\nBcc: cc@example.com'], [])]
  ])('stops with recipient_not_allowed, before Drive and Gmail, for %s', async (_name, who) => {
    const s = setup(processingRequest({ customer: who }), { recipients: { kind: 'unrestricted' } });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'recipient_not_allowed' } });
    expect(s.checkFiles).not.toHaveBeenCalled();
    expect(s.getSenderAddress).not.toHaveBeenCalled();
    expect(s.createDraft).not.toHaveBeenCalled();
  });
});

describe('a mail that is not complete is never made (no draft, and nothing is saved for it)', () => {
  test.each([
    ['no link', null],
    ['a link that is not a Drive link', 'https://evil.example.com/file/d/x/view'],
    ['a link that is not https', 'http://drive.google.com/file/d/x/view']
  ])('stops with email_incomplete for a file with %s, without calling Gmail', async (_name, link) => {
    const request = processingRequest();
    const files = request.files.map((file, index) => (index === 1 ? { ...file, webViewLink: link } : file));
    const s = setup(processingRequest({ files }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'email_incomplete', shareExpiresAt: null, draftId: null }
    });
    expect(s.getSenderAddress).not.toHaveBeenCalled();
    expect(s.createDraft).not.toHaveBeenCalled();
    expect(s.noticeText()).toContain('リンク');
    expect(s.lockIds()).toEqual([]);
  });
});

describe('the share date is calculated once', () => {
  test('is today in JST plus the days of the setting, also near midnight in Japan', async () => {
    const late = new Date('2026-10-15T16:30:00.000Z'); // JST 2026-10-16 01:30
    const s = setup(processingRequest({ send: sendState({ startedAt: Timestamp.fromDate(late) }) }), {
      now: late,
      shareTtlDays: 7
    });

    await s.service.handleSend(REQUEST_ID);

    expect(sendOf(s).shareExpiresAt).toBe('2026-10-23');
    expect(decodeRawMessage(s.createDraft.mock.calls[0]?.[0] ?? '').body).toContain('2026年10月23日まで');
  });

  test('uses the saved date in a retry after midnight in Japan, and does not calculate again', async () => {
    const before = new Date('2026-10-15T14:55:00.000Z'); // JST 2026-10-15 23:55
    const after = new Date('2026-10-15T15:06:00.000Z'); // JST 2026-10-16 00:06
    const started = processingRequest({ send: sendState({ startedAt: Timestamp.fromDate(before) }) });
    const first = setup(started, {
      now: before,
      gmail: { createDraft: async () => Promise.reject(new GmailError('failed', 503)) }
    });

    expect(await first.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(sendOf(first).shareExpiresAt).toBe('2026-11-14');

    const retry = setup(first.docs.get(PATH) as StoredDoc, { now: after });
    await retry.service.handleSend(REQUEST_ID);

    expect(decodeRawMessage(retry.createDraft.mock.calls[0]?.[0] ?? '').body).toContain('2026年11月14日まで');
    expect(sendOf(retry).shareExpiresAt).toBe('2026-11-14');
  });
});

describe('Gmail authorization that has expired (TC-FR-08-06)', () => {
  test.each([
    ['at the sender address', { getSenderAddress: async () => Promise.reject(new GmailError('auth_expired', 400)) }],
    ['at the draft', { createDraft: async () => Promise.reject(new GmailError('auth_expired', 401)) }]
  ])(
    'ends with gmail_auth_expired %s, with nothing made, an ERROR, and a notice that asks to authorize again',
    async (_name, gmail) => {
      const s = setup(undefined, { gmail });

      expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

      expect(s.docs.get(PATH)).toMatchObject({
        status: 'FAILED',
        send: { failureReason: 'gmail_auth_expired', draftId: null }
      });
      expect(s.lockIds()).toEqual([]);
      expect(s.noticeText()).toContain('認可');
      expect(s.noticeText()).toContain('もう一度依頼');
      expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        status: 'FAILED',
        note: 'gmail_auth_expired'
      });
      expect(s.logged()).toContainEqual(
        expect.objectContaining({ message: 'send.gmail_auth_expired', severity: 'ERROR' })
      );
      expect(s.deleteDraft).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['a timeout', new GmailError('failed')],
    ['a server error', new GmailError('failed', 503)],
    ['a refusal that is not about the authorization', new GmailError('failed', 403)],
    ['a draft that is not found', new GmailError('not_found', 404)]
  ])('does not treat %s as an expired authorization: it retries', async (_name, error) => {
    const s = setup(undefined, { gmail: { createDraft: async () => Promise.reject(error) } });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      send: { phase: 'CHECKING', leaseToken: null, draftId: null }
    });
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });
});

describe('a failure at each step, and the retry', () => {
  test('ends with retries_exhausted (ERROR) on run 4 when the draft cannot be made, with no draft to delete', async () => {
    const s = setup(processingRequest({ send: sendState({ attempts: 3 }) }), {
      gmail: { createDraft: async () => Promise.reject(new GmailError('failed', 503)) }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.retries_exhausted', severity: 'ERROR' })
    );
    expect(s.deleteDraft).not.toHaveBeenCalled();
  });

  test('makes a second draft when the ID could not be saved, and deletes only the one that was saved (D9)', async () => {
    let created = 0;
    const s = setup(undefined, {
      gmail: { createDraft: async () => `draft-${++created}` },
      wrap: store => ({
        ...store,
        patchSend: async (guard, patch) => {
          if (patch.draftId === 'draft-1') throw new Error('Firestore is down');
          return store.patchSend(guard, patch);
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(sendOf(s)).toMatchObject({ phase: 'CHECKING', draftId: null, leaseToken: null });

    const retry = setup(s.docs.get(PATH) as StoredDoc, {
      now: new Date(NOW.getTime() + 331_000),
      gmail: { createDraft: async () => 'draft-2' }
    });
    await retry.service.handleSend(REQUEST_ID);

    expect(retry.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-2');
    expect(retry.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { draftId: 'draft-2' } });
  });

  test('keeps the lease and the locks, and tells nobody, while a step fails and runs remain', async () => {
    const s = setup(undefined, { gmail: { createDraft: async () => Promise.reject(new GmailError('failed')) } });

    await s.service.handleSend(REQUEST_ID);

    expect(s.lockIds()).toHaveLength(LOCK_IDS.length);
    expect(s.record).not.toHaveBeenCalled();
  });
});

describe('resuming from DRAFTED: the checks are made again, then the draft is rolled back', () => {
  test('checks the history and Drive again, deletes the draft that was saved and makes no new one', async () => {
    const s = setup(drafted({ attempts: 1 }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.checkFiles).toHaveBeenCalledTimes(2);
    expect(s.createDraft).not.toHaveBeenCalled();
    expect(s.getSenderAddress).not.toHaveBeenCalled();
    expect(s.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-1');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'send_not_ready', phase: 'ROLLING_BACK' }
    });
  });

  test('rolls back with the reason of a check that fails (changed files), and keeps the names for the notice', async () => {
    const s = setup(drafted({ attempts: 1 }), {
      checkFiles: async () => [{ fileId: 'id-VS26-1031-01_CLS-pdf', problem: 'content_changed' }]
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.deleteDraft).toHaveBeenCalledOnce();
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'files_changed', changedFileIds: ['id-VS26-1031-01_CLS-pdf'] }
    });
    expect(s.noticeText()).toContain('VS26-1031-01_CLS.pdf');
  });

  test.each([
    ['approver_removed', { approvers: { kind: 'users', userIds: ['U0000003'] } } as const],
    ['recipient_not_allowed', { recipients: { kind: 'allowlist', emails: ['other@example.com'] } } as const]
  ])('rolls back with %s when the setting has changed since the draft was made', async (reason, options) => {
    const s = setup(drafted({ attempts: 1 }), options);

    await s.service.handleSend(REQUEST_ID);

    expect(s.deleteDraft).toHaveBeenCalledOnce();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: reason } });
  });
});

describe('deleting the draft (the rollback; TC-FR-08-05)', () => {
  test('saves the time of the attempt before it calls Gmail, and the time of the deletion after it', async () => {
    const seen: unknown[] = [];
    const s = setup(rollingBack({ attempts: 1 }), {
      gmail: { deleteDraft: async () => void seen.push(structuredClone(sendOf(s))) }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(seen).toEqual([
      expect.objectContaining({ draftDeleteAttemptedAt: Timestamp.fromDate(NOW), draftDeletedAt: null })
    ]);
    expect(sendOf(s)).toMatchObject({ draftDeletedAt: Timestamp.fromDate(NOW) });
  });

  test('retries when the call times out, and the next run finds 404 and goes on (the attempt was saved before)', async () => {
    const first = setup(rollingBack({ attempts: 1 }), {
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('failed')) }
    });

    expect(await first.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(first.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      send: {
        phase: 'ROLLING_BACK',
        leaseToken: null,
        draftDeleteAttemptedAt: Timestamp.fromDate(NOW),
        draftDeletedAt: null
      }
    });
    expect(first.postThreadMessage).not.toHaveBeenCalled();

    const next = setup(first.docs.get(PATH) as StoredDoc, {
      now: new Date(NOW.getTime() + 331_000),
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('not_found', 404)) }
    });
    expect(await next.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(next.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'send_not_ready', draftDeletedAt: Timestamp.fromMillis(NOW.getTime() + 331_000) }
    });
    expect(next.docs.get(PATH)?.status).not.toBe('SEND_UNKNOWN');
  });

  test('goes on after a crash right after the deletion (the deletion time was not saved): the next run finds 404', async () => {
    const first = setup(rollingBack({ attempts: 1 }), {
      wrap: store => ({
        ...store,
        patchSend: async (guard, patch) => {
          if (patch.draftDeleted) throw new Error('crash');
          return store.patchSend(guard, patch);
        }
      })
    });
    expect(await first.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(first.deleteDraft).toHaveBeenCalledOnce();

    const next = setup(first.docs.get(PATH) as StoredDoc, {
      now: new Date(NOW.getTime() + 331_000),
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('not_found', 404)) }
    });
    await next.service.handleSend(REQUEST_ID);

    expect(next.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { draftDeletedAt: expect.any(Timestamp) } });
  });

  test('ends with SEND_UNKNOWN when the draft is not found and there was no attempt before (a person may have sent it)', async () => {
    const seen: unknown[] = [];
    const s = setup(rollingBack({ attempts: 1 }), {
      gmail: {
        deleteDraft: async () => {
          seen.push(structuredClone(sendOf(s)));
          throw new GmailError('not_found', 404);
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    // この回の保存した記録を「前の記録」と見ない：削除の直前には、この回の記録が保存されている
    expect(seen).toEqual([expect.objectContaining({ draftDeleteAttemptedAt: Timestamp.fromDate(NOW) })]);
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SEND_UNKNOWN',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      send: { failureReason: 'draft_missing', draftDeletedAt: null, leaseToken: null }
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.noticeText()).toContain('送信済み');
    expect(s.noticeText()).not.toContain('何も送られていません');
    expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      status: 'SEND_UNKNOWN',
      note: 'draft_missing'
    });
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.draft_missing', severity: 'ERROR' }));
    expect([...s.docs.keys()].some(path => path.startsWith('file_states/'))).toBe(false);
  });

  test('ends with SEND_UNKNOWN also when the draft was made and deleted in this very run and Gmail says 404 for the first delete', async () => {
    const s = setup(undefined, {
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('not_found', 404)) }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SEND_UNKNOWN',
      send: { draftId: 'draft-1', failureReason: 'draft_missing' }
    });
  });

  test('tells again, and records again, for a SEND_UNKNOWN request whose notice or record is missing', async () => {
    const unknown = (patch: StoredDoc) => ({
      ...rollingBack({ attempts: 2, failureReason: 'draft_missing', draftDeleteAttemptedAt: SENT_AT(0) }),
      status: 'SEND_UNKNOWN',
      ...patch
    });
    const s = setup(unknown({ notifiedAt: Timestamp.fromDate(NOW) }));
    const t = setup(unknown({ logRecordedAt: Timestamp.fromDate(NOW) }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');
    expect(await t.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.postThreadMessage).not.toHaveBeenCalled();
    expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      status: 'SEND_UNKNOWN',
      note: 'draft_missing'
    });
    expect(t.postThreadMessage).toHaveBeenCalledOnce();
    expect(t.record).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)?.status).toBe('SEND_UNKNOWN');
  });

  test('rolls back although the authorization has expired, and asks a person to delete the draft that is left', async () => {
    const s = setup(rollingBack({ attempts: 1 }), {
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('auth_expired', 401)) }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'send_not_ready', draftDeletedAt: null }
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.noticeText()).toContain('下書き');
    expect(s.noticeText()).toContain('削除してください');
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.draft_left', severity: 'ERROR' }));
  });

  test('keeps asking for the draft to be deleted when the notice has to be made again later', async () => {
    const s = setup(
      {
        ...rollingBack({ attempts: 2, failureReason: 'send_not_ready' }),
        status: 'FAILED',
        notifiedAt: null,
        logRecordedAt: SENT_AT(0)
      },
      {}
    );

    await s.service.handleSend(REQUEST_ID);

    expect(s.noticeText()).toContain('削除してください');
  });

  test('does not call Gmail to delete a draft that was deleted already, and does not delete when there is no draft', async () => {
    const done = setup(
      rollingBack({ attempts: 1, draftDeleteAttemptedAt: SENT_AT(-5000), draftDeletedAt: SENT_AT(-4000) })
    );
    const none = setup(rollingBack({ attempts: 1, draftId: null }));

    await done.service.handleSend(REQUEST_ID);
    await none.service.handleSend(REQUEST_ID);

    expect(done.deleteDraft).not.toHaveBeenCalled();
    expect(none.deleteDraft).not.toHaveBeenCalled();
    expect(done.docs.get(PATH)).toMatchObject({ status: 'FAILED' });
    expect(none.docs.get(PATH)).toMatchObject({ status: 'FAILED' });
  });

  test('takes the reason of the rollback from what was saved when it started (the notice says so)', async () => {
    const s = setup(
      rollingBack({ attempts: 1, failureReason: 'files_changed', changedFileIds: ['id-VS26-1031-02_CLS-pdf'] })
    );

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'files_changed' } });
    expect(s.noticeText()).toContain('VS26-1031-02_CLS.pdf');
  });
});

describe('the limit of runs depends on the step', () => {
  const transient = { deleteDraft: async () => Promise.reject(new GmailError('failed', 503)) };

  test('DRAFTED, run 4, a transient failure of the check: goes into the rollback and ends with retries_exhausted', async () => {
    const s = setup(drafted({ attempts: 3 }), {
      checkFiles: async () => {
        throw new Error('Drive is down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-1');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.retries_exhausted', severity: 'ERROR' })
    );
  });

  test('DRAFTED, runs 1 to 3: a transient failure of the check only retries (the draft is kept)', async () => {
    const s = setup(drafted({ attempts: 2 }), {
      checkFiles: async () => {
        throw new Error('Drive is down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.deleteDraft).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { phase: 'DRAFTED', leaseToken: null } });
  });

  test('ROLLING_BACK goes on after run 4: it retries until run 7', async () => {
    const s = setup(rollingBack({ attempts: 3, draftDeleteAttemptedAt: SENT_AT(-1000) }), { gmail: transient });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { phase: 'ROLLING_BACK', attempts: 4 } });
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });

  test('ROLLING_BACK, run 7: ends with FAILED (retries_exhausted, ERROR) and asks a person to delete the draft', async () => {
    const s = setup(rollingBack({ attempts: 6, draftDeleteAttemptedAt: SENT_AT(-1000) }), { gmail: transient });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'retries_exhausted', draftDeletedAt: null }
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.noticeText()).toContain('削除してください');
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.retries_exhausted', severity: 'ERROR' })
    );
  });

  test.each(['SENDING', 'SENT_SAVED'] as const)(
    '%s is still not run: ERROR, abandoned, lease released',
    async phase => {
      const s = setup(processingRequest({ send: sendState({ phase, attempts: 1, draftId: 'draft-1' }) }));

      expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');

      expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { phase, leaseToken: null } });
      expect(s.logged()).toContainEqual(
        expect.objectContaining({ message: 'send.unsupported_phase', severity: 'ERROR' })
      );
      expect(s.createDraft).not.toHaveBeenCalled();
      expect(s.deleteDraft).not.toHaveBeenCalled();
    }
  );
});

describe('a request that is more than 45 minutes old', () => {
  const late = new Date(STARTED.getTime() + 45 * 60_000);

  test.each([
    ['DRAFTED', drafted({ attempts: 1 })],
    ['ROLLING_BACK', rollingBack({ attempts: 1 })]
  ])(
    'with a draft (%s): does nothing, leaves an ERROR, answers 200 and keeps the draft and the locks',
    async (_name, request) => {
      const s = setup(request, { now: late });

      expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');

      expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { leaseToken: null } });
      expect(s.deleteDraft).not.toHaveBeenCalled();
      expect(s.checkFiles).not.toHaveBeenCalled();
      expect(s.lockIds()).toHaveLength(LOCK_IDS.length);
      expect(s.postThreadMessage).not.toHaveBeenCalled();
      expect(s.logged()).toContainEqual(
        expect.objectContaining({ message: 'send.stale_abandoned', severity: 'ERROR' })
      );
    }
  );

  test('without a draft: ends with stale_request, as before', async () => {
    const s = setup(undefined, { now: late });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'stale_request' } });
    expect(s.createDraft).not.toHaveBeenCalled();
  });
});

describe('the check just before something that reaches outside (the lease and the 240 seconds)', () => {
  test('does not make a draft when less than 55 seconds are left after the check: 503, with the lease released', async () => {
    let clockNow = NOW;
    const s = setup(undefined, {
      now: () => clockNow,
      checkFiles: async () => {
        clockNow = new Date(NOW.getTime() + 186_000);
        return [];
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.getSenderAddress).not.toHaveBeenCalled();
    expect(s.createDraft).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { leaseToken: null } });
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.lease_lost' }));
  });

  test('makes the draft when 56 seconds are left', async () => {
    let clockNow = NOW;
    const s = setup(undefined, {
      now: () => clockNow,
      checkFiles: async () => {
        clockNow = new Date(NOW.getTime() + 184_000);
        return [];
      }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.createDraft).toHaveBeenCalledOnce();
  });

  test('does not delete the draft when the check says the lease is no longer held, and saves no attempt', async () => {
    const s = setup(rollingBack({ attempts: 1 }), {
      wrap: store => ({ ...store, hasLease: async () => false })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.deleteDraft).not.toHaveBeenCalled();
    expect(sendOf(s).draftDeleteAttemptedAt).toBeNull();
  });

  test('does not release the lease of another run that took it in the meantime, and makes no draft', async () => {
    const s = setup(undefined, {
      wrap: store => ({
        ...store,
        hasLease: async (guard, minRemainingMs) => {
          const doc = s.docs.get(PATH) as { send: Record<string, unknown> };
          s.docs.set(PATH, { ...doc, send: { ...doc.send, leaseToken: 'another-run' } });
          return store.hasLease(guard, minRemainingMs);
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.createDraft).not.toHaveBeenCalled();
    expect(sendOf(s).leaseToken).toBe('another-run');
  });
});

describe('the time of the 4th run: ending ends before the 240 seconds', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const fourth = () => processingRequest({ send: sendState({ attempts: 3 }) });
  const timesOutAfter = (ms: number) => () =>
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new GmailError('failed')), ms));

  test('a check that ends just before its limit (165 s), then a sender call that times out (15 s): FAILED is saved at about 180 s', async () => {
    vi.useFakeTimers({ now: NOW });
    const s = setup(fourth(), {
      now: () => new Date(),
      checkFiles: () => new Promise(resolve => setTimeout(() => resolve([]), 164_999)),
      gmail: { getSenderAddress: timesOutAfter(15_000) }
    });
    const result = s.service.handleSend(REQUEST_ID);

    await vi.advanceTimersByTimeAsync(164_999 + 15_000);

    expect(await result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
    expect(Date.now() - NOW.getTime()).toBeLessThan(240_000);
    expect(s.postThreadMessage).toHaveBeenCalledOnce();
  });

  test('then a draft call that times out too: still before 240 s, with FAILED saved, unlocked, told and recorded', async () => {
    vi.useFakeTimers({ now: NOW });
    const s = setup(fourth(), {
      now: () => new Date(),
      checkFiles: () => new Promise(resolve => setTimeout(() => resolve([]), 164_999)),
      gmail: { createDraft: timesOutAfter(15_000) }
    });
    const result = s.service.handleSend(REQUEST_ID);

    await vi.advanceTimersByTimeAsync(164_999 + 15_000);

    expect(await result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
    expect(s.lockIds()).toEqual([]);
    expect(Date.now() - NOW.getTime()).toBeLessThan(240_000 - 30_000);
    expect(s.record).toHaveBeenCalledOnce();
  });

  test('a rollback after a long check: the delete that times out at about 180 s ends with a 503 that releases the lease', async () => {
    vi.useFakeTimers({ now: NOW });
    const s = setup(drafted({ attempts: 1 }), {
      now: () => new Date(),
      checkFiles: () =>
        new Promise(resolve =>
          setTimeout(() => resolve([{ fileId: 'id-VS26-1031-01_CLS-pdf', problem: 'content_changed' }]), 164_999)
        ),
      gmail: { deleteDraft: timesOutAfter(15_000) }
    });
    const result = s.service.handleSend(REQUEST_ID);

    await vi.advanceTimersByTimeAsync(164_999 + 15_000);

    expect(await result).toBe('retryable_error');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { phase: 'ROLLING_BACK', leaseToken: null } });
  });
});

describe('what is written to the logs (NFR-06)', () => {
  test('has no address, company, contact, file name, link, signature, draft ID or token in any log, for each way of ending', async () => {
    const secretError = Object.assign(new GmailError('failed', 503), {
      message: 'secret-person@example.com Bearer ya29.token'
    });
    const runs = [
      setup(),
      setup(undefined, { gmail: { createDraft: async () => Promise.reject(secretError) } }),
      setup(undefined, { gmail: { createDraft: async () => Promise.reject(new GmailError('auth_expired', 401)) } }),
      setup(rollingBack({ attempts: 1 }), {
        gmail: { deleteDraft: async () => Promise.reject(new GmailError('not_found', 404)) }
      }),
      setup(rollingBack({ attempts: 1 }), {
        gmail: { deleteDraft: async () => Promise.reject(new GmailError('auth_expired', 401)) }
      })
    ];

    for (const run of runs) await run.service.handleSend(REQUEST_ID);

    const output = runs.flatMap(run => run.lines).join('\n');
    for (const secret of [
      'Example CLS Co',
      'Taro',
      'cls@example.com',
      'cc@example.com',
      'sender@example.com',
      'secret-person',
      'ya29',
      'VS26-1031-01_CLS.pdf',
      'drive.google.com',
      'id-VS26-1031-01',
      'Test Org',
      'draft-1'
    ]) {
      expect(output).not.toContain(secret);
    }
  });

  test('does not put the addresses or the body in the notice either (the notice names only the changed files)', async () => {
    const s = setup(undefined, {
      gmail: { createDraft: async () => Promise.reject(new GmailError('auth_expired', 401)) }
    });

    await s.service.handleSend(REQUEST_ID);

    for (const secret of ['cls@example.com', 'Example CLS Co', 'Test Org', 'draft-1']) {
      expect(s.noticeText()).not.toContain(secret);
    }
  });
});

describe('the locks', () => {
  test('are kept while the draft exists and is not deleted, and removed only when the request ends', async () => {
    const s = setup(rollingBack({ attempts: 1 }), {
      gmail: { deleteDraft: async () => Promise.reject(new GmailError('failed')) }
    });
    await s.service.handleSend(REQUEST_ID);
    expect(s.lockIds()).toHaveLength(LOCK_IDS.length);

    const next = setup(s.docs.get(PATH) as StoredDoc, {
      now: new Date(NOW.getTime() + 331_000),
      extraDocs: initialLocks()
    });
    await next.service.handleSend(REQUEST_ID);

    expect(next.lockIds()).toEqual([]);
  });
});

/**
 * @module tests/services/send-draft-recovery
 * 送信のタスクの、下書きまわりの「結果が分からない」ときの扱い（Phase 5 のスライス 8 のレビュー 1 回目の修正）を、実際の {@link createSendStore}
 * （メモリ上の Firestore）と {@link createSendService} でテストする。(1) 下書きが見つからない（`draft_missing`）ことを、終わりの保存より先に残し、
 * 保存が失敗しても次の回・7 回目が `SEND_UNKNOWN` で終えること。(2) ID の分からない下書きが残っているかもしれないことを、回数で数えて知らせること。
 * (3) Gmail の失敗の種類がログに出ること。
 */
import { Timestamp } from '@google-cloud/firestore';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GmailError } from '../../src/services/gmail.ts';
import { processingRequest, REQUEST_ID, sendState } from '../approval-request-fixture.ts';
import type { StoredDoc } from '../fake-firestore.ts';
import { NOW, PATH, STARTED, setup, type Wrap } from './send-flow-setup.ts';

const AFTER_LEASE = new Date(NOW.getTime() + 331_000);
const SENT_AT = (ms: number) => Timestamp.fromMillis(NOW.getTime() + ms);
const UNCONFIRMED = '残っている可能性があります';

/** 下書きを消している途中（`ROLLING_BACK`）の依頼。`send` の項目は上書きできる。 */
const rollingBack = (sendPatch: Parameters<typeof sendState>[0] = {}) =>
  processingRequest({
    send: sendState({
      phase: 'ROLLING_BACK',
      draftId: 'draft-1',
      shareExpiresAt: '2026-11-14',
      failureReason: 'send_not_ready',
      draftCreateAttempts: 1,
      ...sendPatch
    })
  });

const sendOf = (s: ReturnType<typeof setup>): Record<string, unknown> =>
  (s.docs.get(PATH)?.send ?? {}) as Record<string, unknown>;

const notFound = { deleteDraft: async () => Promise.reject(new GmailError('not_found', 404)) };

/** `failAndUnlock` が最初の 1 回だけ、例外にするか `lease_lost` を返す（2 回目から本物）。 */
const failOnce =
  (mode: 'throw' | 'lease_lost'): Wrap =>
  store => {
    let calls = 0;
    return {
      ...store,
      failAndUnlock: async params => {
        if (calls++ > 0) return store.failAndUnlock(params);
        if (mode === 'throw') throw new Error('Firestore is down');
        return 'lease_lost';
      }
    };
  };

describe('the draft is not found: draft_missing is saved before the end (R1-1)', () => {
  test.each(['throw', 'lease_lost'] as const)(
    'when saving the end fails (%s), the next run ends with SEND_UNKNOWN and does not call Gmail to delete again',
    async mode => {
      const first = setup(rollingBack({ attempts: 1 }), { gmail: notFound, wrap: failOnce(mode) });

      expect(await first.service.handleSend(REQUEST_ID)).toBe('retryable_error');
      expect(first.docs.get(PATH)).toMatchObject({
        status: 'PROCESSING',
        send: { failureReason: 'draft_missing', changedFileIds: [], leaseToken: null }
      });

      const next = setup(first.docs.get(PATH) as StoredDoc, { now: AFTER_LEASE });
      expect(await next.service.handleSend(REQUEST_ID)).toBe('failed');

      expect(next.deleteDraft).not.toHaveBeenCalled();
      expect(next.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
      expect(next.noticeText()).toContain('送信済み');
      expect(next.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        status: 'SEND_UNKNOWN',
        note: 'draft_missing'
      });
      expect(next.lockIds()).toEqual([]);
    }
  );

  test('run 7 that starts with draft_missing saved: still SEND_UNKNOWN (not retries_exhausted) when saving the end fails once', async () => {
    const s = setup(rollingBack({ attempts: 6, failureReason: 'draft_missing', draftDeleteAttemptedAt: SENT_AT(0) }), {
      wrap: failOnce('throw')
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.deleteDraft).not.toHaveBeenCalled();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
  });

  test('run 7 that finds 404 in this run and fails to save the end: SEND_UNKNOWN with draft_missing, not FAILED with retries_exhausted', async () => {
    const s = setup(rollingBack({ attempts: 6 }), { gmail: notFound, wrap: failOnce('throw') });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.deleteDraft).toHaveBeenCalledOnce();
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN', send: { failureReason: 'draft_missing' } });
    expect(s.record).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      status: 'SEND_UNKNOWN',
      note: 'draft_missing'
    });
  });

  test('a request older than 45 minutes with draft_missing saved still ends with SEND_UNKNOWN (there is no draft to keep)', async () => {
    const s = setup(rollingBack({ attempts: 2, failureReason: 'draft_missing', draftDeleteAttemptedAt: SENT_AT(0) }), {
      now: new Date(STARTED.getTime() + 45 * 60_000)
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({ status: 'SEND_UNKNOWN' });
    expect(s.lockIds()).toEqual([]);
  });

  test('clears the names of the changed files when it becomes draft_missing, so that the notice made again has none (R1-7)', async () => {
    const s = setup(
      rollingBack({ attempts: 1, failureReason: 'files_changed', changedFileIds: ['id-VS26-1031-02_CLS-pdf'] }),
      { gmail: notFound }
    );

    await s.service.handleSend(REQUEST_ID);

    expect(sendOf(s)).toMatchObject({ failureReason: 'draft_missing', changedFileIds: [] });
    expect(s.noticeText()).not.toContain('VS26-1031-02_CLS.pdf');
    const again = setup({ ...(s.docs.get(PATH) as StoredDoc), notifiedAt: null });
    await again.service.handleSend(REQUEST_ID);
    expect(again.noticeText()).not.toContain('VS26-1031-02_CLS.pdf');
    expect(again.noticeText()).toBe(s.noticeText());
  });

  test('says that the next preview will warn (file_states is updated with SEND_UNKNOWN; slice 10 / R1-3)', async () => {
    const s = setup(rollingBack({ attempts: 1 }), { gmail: notFound });

    await s.service.handleSend(REQUEST_ID);

    expect(s.noticeText()).toContain('送信済み');
    expect(s.noticeText()).toContain('次のプレビューに警告が出ます');
  });
});

describe('a draft that may be left with an unknown ID (R1-2)', () => {
  test('counts the try after the sender is read and before the draft is made, and says nothing for a draft that was saved', async () => {
    const seen: unknown[] = [];
    const s = setup(undefined, {
      gmail: {
        getSenderAddress: async () => {
          seen.push(['sender', sendOf(s).draftCreateAttempts]);
          return 'sender@example.com';
        },
        createDraft: async () => {
          seen.push(['create', sendOf(s).draftCreateAttempts]);
          return 'draft-1';
        }
      }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(seen).toEqual([
      ['sender', 0],
      ['create', 1]
    ]);
    expect(sendOf(s).draftCreateAttempts).toBe(1);
    expect(s.noticeText()).not.toContain(UNCONFIRMED);
    expect(s.logged().some(line => line.message === 'send.draft_unconfirmed')).toBe(false);
  });

  test('run 4 with the draft call that never gets an answer: FAILED, and the notice and one WARNING say that a draft may be left', async () => {
    const s = setup(processingRequest({ send: sendState({ attempts: 3, draftCreateAttempts: 3 }) }), {
      gmail: { createDraft: async () => Promise.reject(new GmailError('failed')) }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'retries_exhausted', draftCreateAttempts: 4, draftId: null }
    });
    expect(s.noticeText()).toContain(UNCONFIRMED);
    expect(s.noticeText()).toContain('削除してください');
    expect(s.logged().filter(line => line.message === 'send.draft_unconfirmed')).toEqual([
      expect.objectContaining({ severity: 'WARNING', request_id: REQUEST_ID })
    ]);
  });

  test('a draft that was made after an ID could not be saved: the saved one is deleted, and the notice still says one may be left', async () => {
    let created = 0;
    const first = setup(undefined, {
      gmail: { createDraft: async () => `draft-${++created}` },
      wrap: store => ({
        ...store,
        patchSend: async (guard, patch) => {
          if (patch.draftId === 'draft-1') throw new Error('Firestore is down');
          return store.patchSend(guard, patch);
        }
      })
    });
    expect(await first.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(sendOf(first)).toMatchObject({ draftCreateAttempts: 1, draftId: null });

    const retry = setup(first.docs.get(PATH) as StoredDoc, {
      now: AFTER_LEASE,
      gmail: {
        createDraft: async () => 'draft-2',
        sendDraft: async () => Promise.reject(new GmailError('failed', 403))
      }
    });
    await retry.service.handleSend(REQUEST_ID);

    expect(retry.deleteDraft).toHaveBeenCalledExactlyOnceWith('draft-2');
    expect(retry.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { draftCreateAttempts: 2 } });
    expect(retry.noticeText()).toContain(UNCONFIRMED);
    expect(retry.logged().filter(line => line.message === 'send.draft_unconfirmed')).toHaveLength(1);

    // 知らせのやり直し（settle）も同じ文になる。ログは 1 件のまま（やり直しでは出さない）
    const again = setup({ ...(retry.docs.get(PATH) as StoredDoc), notifiedAt: null });
    await again.service.handleSend(REQUEST_ID);
    expect(again.noticeText()).toBe(retry.noticeText());
    expect(again.logged().some(line => line.message === 'send.draft_unconfirmed')).toBe(false);
  });

  test('works for SEND_UNKNOWN too: the notice has both the draft_missing text and the sentence', async () => {
    const s = setup(rollingBack({ attempts: 1, draftCreateAttempts: 2 }), { gmail: notFound });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)?.status).toBe('SEND_UNKNOWN');
    expect(s.noticeText()).toContain('送信済み');
    expect(s.noticeText()).toContain(UNCONFIRMED);
    expect(s.logged().filter(line => line.message === 'send.draft_unconfirmed')).toHaveLength(1);
    const again = setup({ ...(s.docs.get(PATH) as StoredDoc), notifiedAt: null });
    await again.service.handleSend(REQUEST_ID);
    expect(again.noticeText()).toBe(s.noticeText());
  });

  test('does not count a try when Gmail answers that the authorization has expired (no draft was made)', async () => {
    const s = setup(undefined, {
      gmail: { createDraft: async () => Promise.reject(new GmailError('auth_expired', 401)) }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { failureReason: 'gmail_auth_expired', draftCreateAttempts: 0 }
    });
    expect(s.noticeText()).not.toContain(UNCONFIRMED);
  });

  test('does not count a try when the sender cannot be read (no draft was tried)', async () => {
    const s = setup(processingRequest({ send: sendState({ attempts: 3 }) }), {
      gmail: { getSenderAddress: async () => Promise.reject(new GmailError('failed', 503)) }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { draftCreateAttempts: 0 } });
    expect(s.noticeText()).not.toContain(UNCONFIRMED);
  });

  test('does not make the draft when the lease is taken by another run between the sender and the count (the count save checks it)', async () => {
    const s = setup(undefined, {
      gmail: {
        getSenderAddress: async () => {
          const doc = s.docs.get(PATH) as { send: Record<string, unknown> };
          s.docs.set(PATH, { ...doc, send: { ...doc.send, leaseToken: 'another-run' } });
          return 'sender@example.com';
        }
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.createDraft).not.toHaveBeenCalled();
    expect(sendOf(s)).toMatchObject({ leaseToken: 'another-run', draftCreateAttempts: 0 });
  });
});

describe('the time of the 4th run with the extra save (R1-2)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('every Firestore call takes 2 s, the check ends at 165 s, the sender takes 15 s and the draft call times out: FAILED is saved before 240 s', async () => {
    vi.useFakeTimers({ now: NOW });
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    let endedAt = 0;
    const s = setup(processingRequest({ send: sendState({ attempts: 3 }) }), {
      now: () => new Date(),
      checkFiles: () => new Promise(resolve => setTimeout(() => resolve([]), 164_999)),
      gmail: {
        getSenderAddress: async () => {
          await sleep(14_999);
          return 'sender@example.com';
        },
        createDraft: () =>
          new Promise<never>((_resolve, reject) => setTimeout(() => reject(new GmailError('failed')), 15_000))
      },
      wrap: store => ({
        ...store,
        hasLease: async (guard, minRemainingMs) => {
          await sleep(2000);
          return store.hasLease(guard, minRemainingMs);
        },
        patchSend: async (guard, patch) => {
          await sleep(2000);
          return store.patchSend(guard, patch);
        },
        failAndUnlock: async params => {
          await sleep(2000);
          const result = await store.failAndUnlock(params);
          endedAt = Date.now();
          return result;
        }
      })
    });
    const result = s.service.handleSend(REQUEST_ID);

    await vi.advanceTimersByTimeAsync(240_000);

    expect(await result).toBe('failed');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'retries_exhausted' } });
    expect(endedAt - NOW.getTime()).toBeLessThan(240_000);
    expect(s.noticeText()).toContain(UNCONFIRMED);
  });
});

describe('the kind of a Gmail failure is in the log (R1-10)', () => {
  test('writes the kind in problems and the status in the error, and nothing from the message', async () => {
    const secretError = Object.assign(new GmailError('failed', 403), {
      message: 'secret-person@example.com Bearer ya29.x'
    });
    const s = setup(undefined, { gmail: { createDraft: async () => Promise.reject(secretError) } });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    const line = s.logged().find(entry => entry.message === 'send.attempt_failed');
    expect(line).toMatchObject({ problems: ['failed'], error: { status: 403 } });
    expect(JSON.stringify(line)).not.toMatch(/secret-person|ya29/);
  });

  test('has no problems for a failure that is not from Gmail', async () => {
    const s = setup(undefined, { checkFiles: async () => Promise.reject(new Error('Drive is down')) });

    await s.service.handleSend(REQUEST_ID);

    expect(s.logged().find(entry => entry.message === 'send.attempt_failed')).not.toHaveProperty('problems');
  });
});

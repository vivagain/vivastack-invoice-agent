/**
 * @module tests/services/send-flow
 * 送信のタスクの骨組み（Phase 5 のスライス 5）を、実際の {@link createSendStore}（メモリ上の Firestore）と {@link createSendService} を組み合わせて
 * テストする。排他・再試行・45 分・宛先の確認・中止の知らせ・ログの重大度を、保存された文書で確かめる。
 */
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test } from 'vitest';
import { GmailError } from '../../src/services/gmail.ts';
import { createSendStore, SEND_LEASE_MS } from '../../src/services/send-store.ts';
import {
  approvalFile,
  approvalRequest,
  processingRequest,
  REQUEST_ID,
  sendState
} from '../approval-request-fixture.ts';
import type { StoredDoc } from '../fake-firestore.ts';
import { LOCK_IDS, lockOf, NOW, PATH, STARTED, setup, type Wrap } from './send-flow-setup.ts';

describe('the send task for an approved request', () => {
  test('completes with SENT, releases lease and locks, and notifies thread', async () => {
    const s = setup();

    const result = await s.service.handleSend(REQUEST_ID);

    expect(result).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({
      status: 'SENT',
      notifiedAt: Timestamp.fromDate(NOW),
      logRecordedAt: Timestamp.fromDate(NOW),
      send: { phase: 'SENT_SAVED', attempts: 1, leaseToken: null, leaseUntil: null }
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.postThreadMessage).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channelId: 'C0000001',
        threadTs: '1700000000.000100',
        text: '<@U0000002> <@U0000001> 請求書を送信しました。'
      })
    );
  });

  test('releases only the locks of this request', async () => {
    const s = setup(undefined, {
      extraDocs: {
        'invoice_locks/key_26-1099-1_zzz': lockOf('EvOther01'),
        'invoice_locks/file_other': lockOf('EvOther01')
      }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.lockIds().sort()).toEqual(['file_other', 'key_26-1099-1_zzz']);
  });

  test('keeps a lock whose owner changed (not written by this request) and one that has no owner', async () => {
    const s = setup(undefined, {
      extraDocs: {
        'invoice_locks/key_26-1031-1_cls': lockOf('EvOther01'),
        'invoice_locks/file_id-VS26-1031-01_CLS-pdf': {}
      }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.lockIds().sort()).toEqual(['file_id-VS26-1031-01_CLS-pdf', 'key_26-1031-1_cls']);
  });

  test('reads the history and checks Drive, writes no customers, and records sent file_states on success (and none when stopped)', async () => {
    const s = setup(undefined, { extraDocs: { 'file_states/file-1': { fileId: 'file-1' } } });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get('file_states/file-1')).toEqual({ fileId: 'file-1' });
    expect([...s.docs.keys()].filter(path => path.startsWith('customers'))).toEqual([]);
    // 履歴の読み直し：ファイル ID とキーの 2 回（どちらも読み取り）
    expect(s.getAllCalls).toHaveLength(1);
    expect(s.queryCalls).toEqual([
      expect.objectContaining({ collection: 'file_states', field: 'invoiceKey', op: 'in' })
    ]);
    expect(s.checkFiles).toHaveBeenCalledTimes(2);
    expect(s.docs.get('file_states/id-VS26-1031-01_CLS-pdf')).toMatchObject({ lastSendStatus: 'SENT' });

    const stopped = setup(undefined, {
      checkFiles: async () => [{ fileId: 'id-VS26-1031-01_CLS-pdf', problem: 'trashed' }]
    });
    await stopped.service.handleSend(REQUEST_ID);
    expect([...stopped.docs.keys()].some(path => path.startsWith('file_states/'))).toBe(false);
  });
});

describe('the addresses are checked against the allowlist', () => {
  const customer = (toEmails: string[], ccEmails: string[] = []) => ({
    ...processingRequest().customer,
    toEmails,
    ccEmails
  });

  test.each([
    ['a To that is not on the list', customer(['stranger@example.com'])],
    ['a CC that is not on the list', customer(['cls@example.com'], ['stranger@example.com'])],
    ['no address at all', customer([])]
  ])('stops for %s', async (_name, who) => {
    const s = setup(processingRequest({ customer: who }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'recipient_not_allowed' } });
    expect(s.noticeText()).toContain('宛先が許可リストにない');
    expect(s.lockIds()).toEqual([]);
  });

  test('compares in lower case, and counts a repeated address once', async () => {
    const s = setup(
      processingRequest({ customer: customer(['CLS@Example.com', 'cls@example.com'], ['cc@EXAMPLE.com']) })
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
  });

  test('lets any address through when there is no limit (prod), but still needs one', async () => {
    const free = setup(processingRequest({ customer: customer(['anyone@example.org']) }), {
      recipients: { kind: 'unrestricted' }
    });
    const none = setup(processingRequest({ customer: customer([]) }), { recipients: { kind: 'unrestricted' } });

    expect(await free.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(await none.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(free.docs.get(PATH)).toMatchObject({ status: 'SENT' });
    expect(none.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'recipient_not_allowed' } });
  });
});

describe('the approver is checked again (D3)', () => {
  test('stops when the person who approved is no longer an approver, and tells to ask again', async () => {
    const s = setup(undefined, { approvers: { kind: 'users', userIds: ['U0000003'] } });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: 'approver_removed' } });
    expect(s.noticeText()).toContain('もう一度依頼してください');
    expect(s.lockIds()).toEqual([]);
  });

  test('accepts anyone when the approvers are not limited', async () => {
    const s = setup(undefined, { approvers: { kind: 'anyone' } });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
  });

  test('stops when nobody is recorded as the approver', async () => {
    const s = setup(processingRequest({ approvedBy: null }));

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ send: { failureReason: 'approver_removed' } });
    expect(s.noticeText()).toBe(
      '<@U0000002> 承認した人が承認者でなくなったため、送信を中止しました。今の承認者で、もう一度依頼してください。'
    );
  });
});

describe('severity of the logs (an ERROR sounds the alarm)', () => {
  const severityOf = async (s: ReturnType<typeof setup>, message: string) => {
    await s.service.handleSend(REQUEST_ID);
    return s.logged().find(entry => entry.message === message)?.severity;
  };

  test('send.sent is INFO', async () => {
    expect(await severityOf(setup(), 'send.sent')).toBe('INFO');
  });

  test('a recipient that is not allowed is WARNING', async () => {
    const s = setup(processingRequest({ customer: { ...processingRequest().customer, toEmails: ['x@example.org'] } }));
    expect(await severityOf(s, 'send.recipient_not_allowed')).toBe('WARNING');
  });

  test('an approver who was removed is WARNING', async () => {
    const s = setup(undefined, { approvers: { kind: 'users', userIds: ['U0000009'] } });
    expect(await severityOf(s, 'send.approver_removed')).toBe('WARNING');
  });

  test('a request over 45 minutes is ERROR', async () => {
    const s = setup(undefined, { now: new Date(STARTED.getTime() + 45 * 60_000) });
    expect(await severityOf(s, 'send.stale_request')).toBe('ERROR');
  });

  test('nothing but the expected ones is an ERROR for a normal stop', async () => {
    const s = setup();
    await s.service.handleSend(REQUEST_ID);
    expect(s.logged().filter(entry => entry.severity === 'ERROR' || entry.severity === 'WARNING')).toEqual([]);
  });
});

describe('the 45 minutes after the approval', () => {
  test('after 44 minutes 59 seconds the request succeeds with SENT', async () => {
    const s = setup(undefined, { now: new Date(STARTED.getTime() + 45 * 60_000 - 1000) });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');
    expect(s.docs.get(PATH)).toMatchObject({ status: 'SENT' });
  });

  test.each([
    ['45 minutes', 45 * 60_000, 'stale_request'],
    ['one hour', 60 * 60_000, 'stale_request']
  ])('after %s the reason is %s', async (_name, elapsed, reason) => {
    const s = setup(undefined, { now: new Date(STARTED.getTime() + elapsed) });

    await s.service.handleSend(REQUEST_ID);

    expect(s.docs.get(PATH)).toMatchObject({ status: 'FAILED', send: { failureReason: reason } });
    expect(s.lockIds()).toEqual([]);
  });

  test('says so in the thread, before the other reasons', async () => {
    const s = setup(undefined, {
      now: new Date(STARTED.getTime() + 50 * 60_000),
      approvers: { kind: 'users', userIds: ['U0000009'] }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.noticeText()).toContain('45 分を過ぎた');
  });
});

describe('the lease (the exclusion of one run)', () => {
  const leased = (until: Date, attempts = 1) =>
    processingRequest({
      send: sendState({ leaseToken: 'other-run', leaseUntil: Timestamp.fromDate(until), attempts })
    });

  test('answers busy, without counting an attempt, while another run holds the lease, and leaves its lease', async () => {
    const stored = leased(new Date(NOW.getTime() + 1000));
    const s = setup(stored);

    expect(await s.service.handleSend(REQUEST_ID)).toBe('busy');

    expect(s.docs.get(PATH)).toEqual(stored);
    expect(s.postThreadMessage).not.toHaveBeenCalled();
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.lease_busy', severity: 'WARNING' }));
  });

  test('takes the lease for 330 seconds and counts one attempt, once the other lease has expired', async () => {
    const s = setup(leased(NOW, 2));
    const claim = await s.realStore.claim(REQUEST_ID);

    expect(claim).toMatchObject({ kind: 'claimed', send: { attempts: 3 } });
    expect(s.docs.get(PATH)).toMatchObject({
      send: {
        attempts: 3,
        leaseToken: (claim as { leaseToken: string }).leaseToken,
        leaseUntil: Timestamp.fromMillis(NOW.getTime() + SEND_LEASE_MS)
      }
    });
    expect(SEND_LEASE_MS).toBe(330_000);
  });

  test('resumes 330 seconds after a run that fell right after it started', async () => {
    let at = NOW;
    const s = setup(undefined, { now: () => at });
    await s.realStore.claim(REQUEST_ID);

    at = new Date(NOW.getTime() + 329_999);
    expect(await s.service.handleSend(REQUEST_ID)).toBe('busy');
    at = new Date(NOW.getTime() + 330_000);
    expect(await s.service.handleSend(REQUEST_ID)).toBe('sent');

    expect(s.docs.get(PATH)).toMatchObject({ send: { attempts: 2 } });
  });

  test('does not release a lease that another run took, when its own run ends', async () => {
    const s = setup();
    const mine = await s.realStore.claim(REQUEST_ID);
    s.docs.set(PATH, {
      ...s.docs.get(PATH),
      send: { ...(s.docs.get(PATH)?.send as object), leaseToken: 'someone-else' }
    });

    await s.realStore.release(REQUEST_ID, (mine as { leaseToken: string }).leaseToken);

    expect(s.docs.get(PATH)).toMatchObject({ send: { leaseToken: 'someone-else' } });
  });

  test('does not write FAILED when the lease is no longer its own, or its 240 seconds have passed', async () => {
    const s = setup();
    const mine = (await s.realStore.claim(REQUEST_ID)) as { leaseToken: string };
    const before = structuredClone(s.docs.get(PATH));
    const params = {
      requestId: REQUEST_ID,
      reason: 'send_not_ready' as const,
      deadline: new Date(NOW.getTime() + 240_000)
    };

    expect(await s.realStore.failAndUnlock({ ...params, leaseToken: 'not-mine' })).toBe('lease_lost');
    expect(await s.realStore.failAndUnlock({ ...params, leaseToken: mine.leaseToken, deadline: NOW })).toBe(
      'lease_lost'
    );

    expect(s.docs.get(PATH)).toEqual(before);
    expect(s.lockIds()).toHaveLength(LOCK_IDS.length);
  });

  test('answers retryable_error, and does not notify, when the lease was lost before FAILED could be saved', async () => {
    const s = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) },
      wrap: store => ({ ...store, failAndUnlock: async () => 'lease_lost' })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { leaseToken: null } });
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });
});

describe('a transient failure and the limit of 4 runs', () => {
  const failing =
    (times: number): Wrap =>
    store => {
      let calls = 0;
      return {
        ...store,
        failAndUnlock: async params => {
          if (++calls <= times) throw new Error('Firestore operation timeout');
          return store.failAndUnlock(params);
        }
      };
    };

  test.each([1, 2, 3])('answers retryable_error and releases its lease on run %s', async attempts => {
    const s = setup(
      processingRequest({
        customer: { ...processingRequest().customer, toEmails: ['stranger@example.com'] },
        send: sendState({ attempts: attempts - 1 })
      }),
      { wrap: failing(1) }
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'PROCESSING',
      send: { attempts, leaseToken: null, leaseUntil: null }
    });
    expect(s.lockIds()).toHaveLength(LOCK_IDS.length);
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });

  /** 宛先が許可リストになく、`CHECKING` の段階で `FAILED` を保存しようとする依頼（下書きができる前の失敗）。 */
  const notAllowed = (attempts: number) =>
    processingRequest({
      customer: { ...processingRequest().customer, toEmails: ['stranger@example.com'] },
      send: sendState({ attempts })
    });

  test('fails the request on run 4, when the transient failure continues, with an ERROR', async () => {
    const s = setup(notAllowed(3), { wrap: failing(1) });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toMatchObject({
      status: 'FAILED',
      send: { attempts: 4, failureReason: 'retries_exhausted' }
    });
    expect(s.lockIds()).toEqual([]);
    expect(s.noticeText()).toContain('続けて失敗');
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.retries_exhausted', severity: 'ERROR' })
    );
  });

  test('asks for a retry when even FAILED cannot be saved on run 4, and releases the lease', async () => {
    const s = setup(notAllowed(3), { wrap: failing(2) });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');

    expect(s.docs.get(PATH)).toMatchObject({ status: 'PROCESSING', send: { attempts: 4, leaseToken: null } });
    // 2 つ目の失敗も、`error` 付きの警告で残す
    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        message: 'send.fail_unsaved',
        severity: 'WARNING',
        retry_count: 4,
        error: expect.anything()
      })
    );
  });

  test('gives up quietly on the release, and still answers retryable_error, when the lease cannot be released', async () => {
    const s = setup(
      processingRequest({ customer: { ...processingRequest().customer, toEmails: ['stranger@example.com'] } }),
      {
        wrap: store => ({
          ...store,
          failAndUnlock: async () => Promise.reject(new Error('Firestore operation timeout')),
          release: async () => Promise.reject(new Error('Firestore operation timeout'))
        })
      }
    );

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.release_failed', severity: 'WARNING' }));
  });

  test('lets the error out, for Cloud Tasks to retry, when the lease cannot even be taken', async () => {
    const s = setup(undefined, { wrap: store => ({ ...store, claim: async () => Promise.reject(new Error('down')) }) });

    await expect(s.service.handleSend(REQUEST_ID)).rejects.toThrow('down');
  });
});

describe('after FAILED is saved, a failure to tell (the retry only posts and saves notifiedAt; FAILED is kept)', () => {
  test('keeps FAILED when the post fails, and the retry only posts and saves notifiedAt', async () => {
    let posts = 0;
    const s = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) },
      post: async () => {
        if (++posts === 1) throw new Error('Slack is down');
      }
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    const afterFirst = structuredClone(s.docs.get(PATH));
    expect(afterFirst).toMatchObject({ status: 'FAILED', notifiedAt: null, send: { leaseToken: null, attempts: 1 } });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)).toEqual({
      ...afterFirst,
      notifiedAt: Timestamp.fromDate(NOW),
      updatedAt: Timestamp.fromDate(NOW)
    });
    expect(s.postThreadMessage).toHaveBeenCalledTimes(2);
    expect(s.postThreadMessage.mock.calls[1]?.[0].text).toContain('拒否');
  });

  test('posts the notice again, together with notifiedAt, when only notifiedAt could not be saved (the post is done twice)', async () => {
    let saves = 0;
    const s = setup(undefined, {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) },
      wrap: store => ({
        ...store,
        markNotified: async id => {
          if (++saves === 1) throw new Error('Firestore operation timeout');
          return store.markNotified(id);
        }
      })
    });

    expect(await s.service.handleSend(REQUEST_ID)).toBe('retryable_error');
    expect(await s.service.handleSend(REQUEST_ID)).toBe('failed');

    expect(s.docs.get(PATH)?.notifiedAt).toEqual(Timestamp.fromDate(NOW));
    expect(s.postThreadMessage).toHaveBeenCalledTimes(2);
  });

  test('does nothing for a failed request that was told and recorded already', async () => {
    const done = Timestamp.fromDate(NOW);
    const s = setup(processingRequest({ status: 'FAILED', notifiedAt: done, logRecordedAt: done }));
    const before = structuredClone(s.docs.get(PATH));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('ignored');

    expect(s.docs.get(PATH)).toEqual(before);
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });

  test('says a generic text for a failed request whose reason is not known', async () => {
    const s = setup(processingRequest({ status: 'FAILED', send: sendState({ failureReason: 'something_else' }) }));
    const noReason = setup(processingRequest({ status: 'FAILED', send: null }));

    await s.service.handleSend(REQUEST_ID);
    await noReason.service.handleSend(REQUEST_ID);

    expect(s.noticeText()).toContain('送信は中止されました');
    expect(noReason.noticeText()).toContain('送信は中止されました');
    // 手で片付けた依頼（`manual_cleanup`）などは、何も送られていないとは言い切れない
    expect(s.noticeText()).not.toContain('何も送られていません');
    expect(noReason.noticeText()).not.toContain('何も送られていません');
  });

  test('refuses to save notifiedAt on a request that has not failed', async () => {
    const s = setup();

    await expect(s.realStore.markNotified(REQUEST_ID)).rejects.toThrow('has not ended');
  });

  test('keeps the first notifiedAt when it is saved again', async () => {
    const s = setup(processingRequest({ status: 'FAILED' }));
    await s.realStore.markNotified(REQUEST_ID);
    const first = structuredClone(s.docs.get(PATH));

    await createSendStore(s.db, () => new Date(NOW.getTime() + 1000)).markNotified(REQUEST_ID);

    expect(s.docs.get(PATH)).toEqual(first);
  });
});

describe('a request that the task has nothing to do with', () => {
  test.each([
    ['PENDING', 'WARNING'],
    ['POSTING', 'WARNING'],
    ['REJECTED', 'INFO'],
    ['SENT', 'INFO'],
    ['EXPIRED', 'INFO'],
    ['SEND_UNKNOWN', 'INFO']
  ] as const)('does nothing for a %s request (%s)', async (status, severity) => {
    // 終わりの状態は、知らせと記録が済んでいれば、することがない（済んでいなければ、その分をやり直す。`send-draft.test.ts`）
    const done =
      status === 'SEND_UNKNOWN' ? { notifiedAt: Timestamp.fromDate(NOW), logRecordedAt: Timestamp.fromDate(NOW) } : {};
    const s = setup(approvalRequest({ status, files: [approvalFile('a.pdf')], ...done }));
    const before = structuredClone([...s.docs.entries()]);

    expect(await s.service.handleSend(REQUEST_ID)).toBe('ignored');

    expect([...s.docs.entries()]).toEqual(before);
    expect(s.postThreadMessage).not.toHaveBeenCalled();
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.not_processing', severity, problems: [status] })
    );
  });

  test.each([
    ['a missing document', undefined, ['missing']],
    ['a document that does not satisfy the contract', { requestId: REQUEST_ID, status: 'PROCESSING' }, undefined],
    ['a PROCESSING request without the send state', processingRequest({ send: null }), ['send']]
  ] as const)('ends with an ERROR and 200 for %s', async (_name, stored, problems) => {
    const s = setup(stored as StoredDoc | undefined);
    if (stored === undefined) s.docs.delete(PATH);

    expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');

    expect(s.logged()).toContainEqual(
      expect.objectContaining({ message: 'send.invalid_request', severity: 'ERROR', ...(problems && { problems }) })
    );
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });

  test('does not go on to the check when the request has no files (an empty list would pass any check)', async () => {
    const s = setup(processingRequest({ files: [] }));

    expect(await s.service.handleSend(REQUEST_ID)).toBe('abandoned');

    expect(s.checkFiles).not.toHaveBeenCalled();
    expect(s.logged()).toContainEqual(expect.objectContaining({ message: 'send.invalid_request', severity: 'ERROR' }));
    expect(s.postThreadMessage).not.toHaveBeenCalled();
  });
});

describe('the transaction may be called twice by Firestore', () => {
  test('takes one attempt, and fails the request once, with the same documents as a single call', async () => {
    const once = setup();
    const twice = setup(undefined, { fake: { replayTransactions: true } });

    await once.service.handleSend(REQUEST_ID);
    await twice.service.handleSend(REQUEST_ID);

    const strip = (docs: Map<string, StoredDoc>) =>
      JSON.stringify([...docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
    expect(strip(twice.docs)).toBe(strip(once.docs));
    expect(twice.docs.get(PATH)).toMatchObject({ send: { attempts: 1 } });
    expect(twice.postThreadMessage).toHaveBeenCalledOnce();
  });

  test('keeps a lock that another request took between the two calls', async () => {
    const s = setup(undefined, {
      fake: {
        replayTransactions: true,
        betweenReplays: docs => {
          docs.set('invoice_locks/key_26-1031-1_cls', lockOf('EvOther01'));
        }
      }
    });

    await s.service.handleSend(REQUEST_ID);

    // この依頼のロックだけを消す。ほかの依頼に変わったロックは、そのまま残る
    expect(s.docs.get('invoice_locks/key_26-1031-1_cls')).toEqual(lockOf('EvOther01'));
    expect(s.lockIds()).toEqual(['key_26-1031-1_cls']);
  });
});

describe('what is written to the logs (NFR-06)', () => {
  test('has neither the company, the files, the addresses nor the mail in any of the logs', async () => {
    const runs = [
      setup(),
      setup(processingRequest({ customer: { ...processingRequest().customer, toEmails: ['stranger@example.com'] } })),
      setup(undefined, { post: async () => Promise.reject(new Error('Slack said cls@example.com')) }),
      setup(approvalRequest())
    ];
    for (const run of runs) await run.service.handleSend(REQUEST_ID);

    const output = runs.flatMap(run => run.lines).join('\n');
    for (const secret of [
      'Example CLS Co',
      'VS26-1031-01_CLS.pdf',
      'cls@example.com',
      'stranger@example.com',
      'Taro'
    ]) {
      expect(output).not.toContain(secret);
    }
  });

  test('shows the number of the run, and the reason, as fixed fields', async () => {
    const s = setup(processingRequest({ send: sendState({ attempts: 1 }) }), {
      gmail: { sendDraft: async () => Promise.reject(new GmailError('failed', 403)) }
    });

    await s.service.handleSend(REQUEST_ID);

    expect(s.logged()).toContainEqual(
      expect.objectContaining({
        message: 'send.gmail_rejected',
        request_id: REQUEST_ID,
        retry_count: 2,
        outcome: 'terminal_failed'
      })
    );
  });
});

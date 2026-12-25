/**
 * @module tests/domain/invoice-history
 * 送信履歴の判定（未送信・同じ内容・訂正版・内容変更・結果不明）と、最後の送信の選び方をテストする。
 */
import { describe, expect, it } from 'vitest';
import { resolveSendHistory, type SendRecord } from '../../src/domain/invoice-history.ts';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const KEY = '26-0731-1_cls';
const at = (iso: string) => ({ toMillis: () => new Date(iso).getTime() });

const record = (patch: Partial<SendRecord> = {}): SendRecord => ({
  fileId: 'old',
  invoiceKey: KEY,
  lastSentAt: at('2026-10-01T03:00:00.000Z'),
  lastSendStatus: 'SENT',
  lastSentSha256: SHA_A,
  lastRequestId: 'Req1',
  shareStatus: 'PUBLIC',
  shareExpiresAt: '2026-10-31',
  ...patch
});
const target = (patch: Partial<{ fileId: string; invoiceKey: string; sha256: string }> = {}) => ({
  fileId: 'new',
  invoiceKey: KEY,
  sha256: SHA_A,
  ...patch
});

describe('resolveSendHistory', () => {
  it('is unsent when no record matches by file id or key', () => {
    expect(resolveSendHistory(target(), [])).toEqual({ sendHistory: 'unsent', last: null, otherRevokeFailed: false });
    expect(resolveSendHistory(target(), [record({ fileId: 'other', invoiceKey: '26-0731-2_cls' })]).sendHistory).toBe(
      'unsent'
    );
  });

  it('ignores records that never recorded a send (lastSendStatus null)', () => {
    const blank = record({ lastSendStatus: null, lastSentAt: null, lastSentSha256: null, lastRequestId: null });
    expect(resolveSendHistory(target(), [blank])).toEqual({
      sendHistory: 'unsent',
      last: null,
      otherRevokeFailed: false
    });
  });

  it('TC-FR-06-05: same key, different file id, same hash is same_content', () => {
    const result = resolveSendHistory(target(), [record()]);
    expect(result.sendHistory).toBe('same_content');
    expect(result.last?.fileId).toBe('old');
  });

  it('TC-FR-15-01: same key and a different hash after a SENT is a correction', () => {
    expect(resolveSendHistory(target({ sha256: SHA_B }), [record()]).sendHistory).toBe('correction');
  });

  it('is content_changed when only the file id matches and the hash differs', () => {
    const renamed = record({ fileId: 'same-id', invoiceKey: '26-0731-9_cls' });
    expect(resolveSendHistory(target({ fileId: 'same-id', sha256: SHA_B }), [renamed]).sendHistory).toBe(
      'content_changed'
    );
  });

  it('is same_content when only the file id matches and the hash is the same', () => {
    const renamed = record({ fileId: 'same-id', invoiceKey: '26-0731-9_cls' });
    expect(resolveSendHistory(target({ fileId: 'same-id' }), [renamed]).sendHistory).toBe('same_content');
  });

  it('TC-FR-15-07: a last SEND_UNKNOWN is unknown_result whatever the hash is', () => {
    const unknown = record({ lastSendStatus: 'SEND_UNKNOWN' });
    expect(resolveSendHistory(target({ sha256: SHA_B }), [unknown]).sendHistory).toBe('unknown_result');
    expect(resolveSendHistory(target(), [unknown]).sendHistory).toBe('unknown_result');
  });

  it('TC-FR-15-06: compares with the newest record, so a corrected file re-requested is same_content', () => {
    const older = record({ fileId: 'v1', lastSentAt: at('2026-10-01T00:00:00.000Z'), lastSentSha256: SHA_A });
    const newer = record({
      fileId: 'v2',
      lastSentAt: at('2026-10-05T00:00:00.000Z'),
      lastSentSha256: SHA_B,
      lastRequestId: 'Req2'
    });
    const forB = resolveSendHistory(target({ fileId: 'v3', sha256: SHA_B }), [older, newer]);
    expect(forB.sendHistory).toBe('same_content');
    expect(forB.last?.fileId).toBe('v2');
    // 並びが逆でも同じ
    expect(resolveSendHistory(target({ fileId: 'v3', sha256: SHA_B }), [newer, older]).last?.fileId).toBe('v2');
    // 古い版と同じ内容に戻した場合は、最新と違うので訂正版
    expect(resolveSendHistory(target({ fileId: 'v3', sha256: SHA_A }), [older, newer]).sendHistory).toBe('correction');
  });

  it('picks the newest record even when it is a SEND_UNKNOWN after an older SENT', () => {
    const sent = record({ lastSentAt: at('2026-10-01T00:00:00.000Z') });
    const unknown = record({
      fileId: 'v2',
      lastSendStatus: 'SEND_UNKNOWN',
      lastSentAt: at('2026-10-05T00:00:00.000Z')
    });
    expect(resolveSendHistory(target({ sha256: SHA_B }), [sent, unknown]).sendHistory).toBe('unknown_result');
  });

  it('breaks a tie on the send time deterministically, whatever the input order', () => {
    const a = record({ fileId: 'fa' });
    const b = record({ fileId: 'fb' });
    expect(resolveSendHistory(target(), [a, b]).last?.fileId).toBe(resolveSendHistory(target(), [b, a]).last?.fileId);
  });

  it('cannot call it same_content when the hash is unknown (previous-month guidance has no hash)', () => {
    const { sendHistory } = resolveSendHistory({ fileId: 'new', invoiceKey: KEY }, [record()]);
    expect(sendHistory).toBe('correction');
  });

  it('treats a record without a stored hash as not the same content', () => {
    expect(resolveSendHistory(target(), [record({ lastSentSha256: null })]).sendHistory).toBe('correction');
  });

  it('R1-8: the same id and the same key with a different hash is a correction, and the last file is the target itself', () => {
    const overwritten = record({ fileId: 'same-id' });
    const result = resolveSendHistory(target({ fileId: 'same-id', sha256: SHA_B }), [overwritten]);
    expect(result.sendHistory).toBe('correction');
    expect(result.last?.fileId).toBe('same-id');
  });

  it('R1-10: breaks a tie by code unit order, not by locale (descending file id)', () => {
    // localeCompare は 'a' < 'B'、文字コードの順では 'B' < 'a'。降順なので、文字コードの大きい 'a' が先
    const upper = record({ fileId: 'B' });
    const lower = record({ fileId: 'a' });
    expect(resolveSendHistory(target(), [upper, lower]).last?.fileId).toBe('a');
    expect(resolveSendHistory(target(), [lower, upper]).last?.fileId).toBe('a');
  });

  describe('otherRevokeFailed (R1-1, R1-2)', () => {
    const failed = (patch: Partial<SendRecord> = {}) => record({ shareStatus: 'REVOKE_FAILED', ...patch });

    it('is true when another file with the same key failed to revoke, even if it is not the last send', () => {
      const oldFailed = failed({ fileId: 'v1', lastSentAt: at('2026-10-01T00:00:00.000Z') });
      const newer = record({ fileId: 'v2', lastSentAt: at('2026-10-05T00:00:00.000Z'), shareStatus: 'REVOKED' });
      const newest = record({ fileId: 'v3', lastSentAt: at('2026-10-09T00:00:00.000Z'), shareStatus: 'REVOKED' });
      const result = resolveSendHistory(target({ fileId: 'v4' }), [oldFailed, newer, newest]);
      expect(result.last?.fileId).toBe('v3');
      expect(result.otherRevokeFailed).toBe(true);
    });

    it('also looks at records that never recorded a send', () => {
      const blank = failed({ fileId: 'v1', lastSendStatus: null, lastSentAt: null, lastSentSha256: null });
      expect(resolveSendHistory(target(), [blank]).otherRevokeFailed).toBe(true);
    });

    it('is true for a correction, a same_content and an unknown_result alike', () => {
      const other = failed({ fileId: 'v1' });
      expect(resolveSendHistory(target({ sha256: SHA_B }), [other]).otherRevokeFailed).toBe(true);
      expect(resolveSendHistory(target(), [other]).otherRevokeFailed).toBe(true);
      expect(
        resolveSendHistory(target(), [other, record({ fileId: 'v2', lastSendStatus: 'SEND_UNKNOWN' })])
          .otherRevokeFailed
      ).toBe(true);
    });

    it('is false for the target itself (its own REVOKE_FAILED is shown by its own share status)', () => {
      expect(resolveSendHistory(target({ fileId: 'same-id' }), [failed({ fileId: 'same-id' })]).otherRevokeFailed).toBe(
        false
      );
    });

    it('is false for other states, including PUBLIC, and for records of another invoice', () => {
      expect(resolveSendHistory(target(), [record({ fileId: 'v1', shareStatus: 'PUBLIC' })]).otherRevokeFailed).toBe(
        false
      );
      const unrelated = failed({ fileId: 'v9', invoiceKey: '26-0731-2_cls' });
      expect(resolveSendHistory(target(), [unrelated]).otherRevokeFailed).toBe(false);
    });
  });
});

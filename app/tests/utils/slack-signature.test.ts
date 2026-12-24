import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { hasValidSlackSignatureHeaders, isSlackSignatureValid } from '../../src/utils/slack-signature.ts';

const SECRET = 'test-secret-0000';
const TIMESTAMP = '1700000000';
const body = Buffer.from('{"text":"請求書"}');
const valid = `v0=${createHmac('sha256', SECRET).update(`v0:${TIMESTAMP}:`).update(body).digest('hex')}`;

describe('isSlackSignatureValid', () => {
  test('accepts the signature of the same secret, time and bytes', () => {
    expect(isSlackSignatureValid(SECRET, TIMESTAMP, valid, body)).toBe(true);
  });

  test.each<[string, string, string, string, Buffer]>([
    ['another secret', 'other-secret-000', TIMESTAMP, valid, body],
    ['another time', SECRET, '1700000001', valid, body],
    ['another body', SECRET, TIMESTAMP, valid, Buffer.from('{}')],
    ['a shorter signature', SECRET, TIMESTAMP, valid.slice(0, -1), body],
    ['a longer signature', SECRET, TIMESTAMP, `${valid}0`, body],
    ['an empty signature', SECRET, TIMESTAMP, '', body]
  ])('refuses %s without throwing', (_name, secret, timestamp, signature, raw) => {
    expect(isSlackSignatureValid(secret, timestamp, signature, raw)).toBe(false);
  });
});

describe('hasValidSlackSignatureHeaders', () => {
  const NOW = 1_700_000_000;
  const VALID_SIG = `v0=${'a'.repeat(64)}`;

  test('accepts valid timestamp within +-300s and 64-char lowercase hex signature', () => {
    expect(hasValidSlackSignatureHeaders(String(NOW), VALID_SIG, NOW)).toBe(true);
    expect(hasValidSlackSignatureHeaders(String(NOW - 300), VALID_SIG, NOW)).toBe(true);
    expect(hasValidSlackSignatureHeaders(String(NOW + 300), VALID_SIG, NOW)).toBe(true);
  });

  test.each([
    ['past > 300s', String(NOW - 301), VALID_SIG],
    ['future > 300s', String(NOW + 301), VALID_SIG],
    ['negative timestamp', '-100', VALID_SIG],
    ['float timestamp', `${NOW}.1`, VALID_SIG],
    ['too long timestamp', '1234567890123', VALID_SIG],
    ['array timestamp', [String(NOW)], VALID_SIG],
    ['missing timestamp', undefined, VALID_SIG],
    ['uppercase hex signature', String(NOW), `v0=${'A'.repeat(64)}`],
    ['wrong prefix signature', String(NOW), `v1=${'a'.repeat(64)}`],
    ['short signature', String(NOW), `v0=${'a'.repeat(63)}`],
    ['missing signature', String(NOW), undefined]
  ])('rejects %s', (_label, ts, sig) => {
    expect(hasValidSlackSignatureHeaders(ts, sig, NOW)).toBe(false);
  });
});

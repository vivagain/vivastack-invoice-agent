/**
 * @module tests/utils/mime
 * Gmail の `drafts.create` に渡す MIME メッセージの組み立てをテストする（Phase 1 の `buildRawMessage` を移したもの）。
 * 組み立てたものを base64url から戻して、ヘッダ・本文・日本語の符号化・ヘッダへの改行の混入を確かめる。
 */
import { describe, expect, test } from 'vitest';
import { buildRawMessage, isPlainAddress, MimeError, type RawMessageInput } from '../../src/utils/mime.ts';

const input: RawMessageInput = {
  from: { name: '株式会社VivaStack', address: 'sender@example.com' },
  to: ['to@example.com'],
  cc: [],
  subject: '[DEV] 請求書送付・VivaStack（202607）',
  body: '株式会社CLS\nご担当者様\n\nこんにちは。\n'
};

/** 組み立てた値を、ヘッダ（折り返しを戻したもの）と本文に分けて戻す。 */
function decode(raw: string): { headers: Map<string, string>; headerBlock: string; body: string } {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const [headerBlock = '', ...rest] = text.split('\r\n\r\n');
  const headers = new Map<string, string>();
  for (const line of headerBlock.replaceAll('\r\n ', ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    headers.set(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return {
    headers,
    headerBlock,
    body: Buffer.from(rest.join('').replaceAll('\r\n', ''), 'base64').toString('utf8')
  };
}

/** `=?UTF-8?B?…?=` の連なりを、元の文字に戻す。 */
const decodeWords = (value: string): string =>
  value
    .replace(/(\?=)\s+(=\?UTF-8)/g, '$1$2')
    .replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g, (_all, word: string) =>
      Buffer.from(word, 'base64').toString('utf8')
    );

describe('buildRawMessage', () => {
  test('writes exactly the allowed headers, in order, for a message without CC', () => {
    const { headerBlock } = decode(buildRawMessage(input));

    expect(headerBlock.split('\r\n').map(line => line.split(':')[0])).toEqual([
      'From',
      'To',
      'Subject',
      'MIME-Version',
      'Content-Type',
      'Content-Transfer-Encoding'
    ]);
  });

  test('adds a Cc header only when there is a CC, and lists every address in To and Cc', () => {
    const { headers } = decode(
      buildRawMessage({ ...input, to: ['a@example.com', 'b@example.com'], cc: ['c@example.com'] })
    );

    expect(headers.get('To')).toBe('a@example.com, b@example.com');
    expect(headers.get('Cc')).toBe('c@example.com');
    expect(decode(buildRawMessage(input)).headers.has('Cc')).toBe(false);
  });

  test('round-trips a Japanese sender name, subject and body, and uses plain ASCII for an ASCII subject', () => {
    const { headers, body } = decode(buildRawMessage(input));
    const ascii = decode(buildRawMessage({ ...input, subject: 'Invoice 202607' }));

    expect(decodeWords(headers.get('From') ?? '')).toBe('株式会社VivaStack <sender@example.com>');
    expect(decodeWords(headers.get('Subject') ?? '')).toBe(input.subject);
    expect(body).toBe(input.body);
    expect(ascii.headers.get('Subject')).toBe('Invoice 202607');
    expect(headers.get('Content-Type')).toBe('text/plain; charset=UTF-8');
    expect(headers.get('Content-Transfer-Encoding')).toBe('base64');
  });

  test('keeps every encoded word and every body line within the limits for a long subject and body', () => {
    const subject = `請求書${'あ'.repeat(80)}`;
    const raw = buildRawMessage({ ...input, subject, body: '本文'.repeat(400) });
    const text = Buffer.from(raw, 'base64url').toString('utf8');
    const [headerBlock = '', bodyBlock = ''] = text.split('\r\n\r\n');

    expect(headerBlock.split('\r\n').every(line => line.length <= 998)).toBe(true);
    expect(bodyBlock.split('\r\n').every(line => line.length <= 76)).toBe(true);
    expect(text.match(/=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/g)?.every(word => word.length <= 75)).toBe(true);
    expect(decodeWords(decode(raw).headers.get('Subject') ?? '')).toBe(subject);
  });

  test.each([
    ['the subject', { subject: 'x\r\nBcc: attacker@example.com' }],
    ['the sender name', { from: { name: 'x\nBcc: attacker@example.com', address: 'sender@example.com' } }],
    ['a NUL in the subject', { subject: 'x\0y' }]
  ])('refuses a line break in %s, so that no header can be added', (_name, patch) => {
    expect(() => buildRawMessage({ ...input, ...patch })).toThrow(MimeError);
  });

  test.each([
    ['a To address with a line break', { to: ['a@example.com\r\nBcc: x@example.com'] }],
    ['a Cc address with a comma', { cc: ['a@example.com,b@example.com'] }],
    ['a To address with a display name', { to: ['Name <a@example.com>'] }],
    ['an address without @', { to: ['nobody'] }],
    ['a sender address with a space', { from: { name: 'x', address: 'a b@example.com' } }],
    ['no To address at all', { to: [] }]
  ])('refuses %s', (_name, patch) => {
    expect(() => buildRawMessage({ ...input, ...patch })).toThrow(MimeError);
  });

  test('has no value in the error message', () => {
    const build = () => buildRawMessage({ ...input, to: ['secret-person@example.com\r\nBcc: x'] });

    expect(build).toThrow(MimeError);
    expect(() => build()).toThrow(/^Cannot build the mail message: /);
    expect(() => build()).not.toThrow(/secret-person/);
  });
});

describe('isPlainAddress', () => {
  test.each([
    ['a@example.com', true],
    ['a.b+c@example.co.jp', true],
    ['first_last-1+tag@sub-domain.example.com', true],
    ["o'brien!#$%&*/=?^`{|}~@example.com", true],
    ['Name <a@example.com>', false],
    ['a@example.com\n', false],
    ['a@b@c', false],
    ['', false]
  ])('%j -> %s', (value, expected) => {
    expect(isPlainAddress(value)).toBe(expected);
  });

  test.each([
    ['a control character in the local part', 'a\u0001b@example.com'],
    ['a tab', 'a\tb@example.com'],
    ['U+0085 (next line)', 'a\u0085b@example.com'],
    ['a full-width letter in the local part', 'ａ@example.com'],
    ['a full-width letter in the domain', 'a@ｅxample.com'],
    ['a Japanese letter in the domain', 'a@例え.jp'],
    ['an opening parenthesis', 'a(b@example.com'],
    ['a closing parenthesis', 'a)b@example.com'],
    ['a colon', 'a:b@example.com'],
    ['a plus sign in the domain', 'a@exa+mple.com'],
    ['an underscore in the domain', 'a@exa_mple.com']
  ])('refuses %s', (_name, value) => {
    expect(isPlainAddress(value)).toBe(false);
    expect(() => buildRawMessage({ ...input, to: [value] })).toThrow(MimeError);
  });
});

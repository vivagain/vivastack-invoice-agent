/**
 * @module utils/mime
 * Gmail の `drafts.create` に渡す MIME メッセージ（RFC 2822・UTF-8・base64url）を組み立てる。Phase 1 の `scripts/phase-1/gmail-draft-check.js` の
 * `buildRawMessage` を TypeScript に移し、複数の To と CC に対応した（`dev` で文字化けなく届くことは Phase 1 の V-09 で確かめ済み）。
 *
 * 出すヘッダは `From`・`To`・`Cc`（CC があるときだけ）・`Subject`・`MIME-Version`・`Content-Type`・`Content-Transfer-Encoding` に限る。
 * ヘッダに入る値（名前・件名・アドレス）に改行・NUL があれば、別のヘッダ（`Bcc` など）を足されないように、組み立てずに断る。
 */

/** 値を含めない、組み立てを断ったことを表すエラー。 */
export class MimeError extends Error {
  constructor(reason: string) {
    super(`Cannot build the mail message: ${reason}`);
    this.name = 'MimeError';
  }
}

/**
 * 1 つの素のアドレス（表示名付きや複数は断る）。ASCII の決まった文字だけを通す：ローカル部は英数字と `.!#$%&'*+/=?^_`{|}~-`（RFC 5322 の atext と `.`）、
 * ドメインは英数字・`.`・`-`。制御文字・U+0085・全角の文字・括弧・コロン・引用符・空白・コンマ・山括弧は通さない。
 */
const ADDRESS_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/;
/** RFC 2047 の符号化語の元の長さ（バイト）。45 バイト → base64 で 60 字 → 枠を含めて 72 字（上限 75）。 */
const MAX_WORD_BYTES = 45;
/** 本文の base64 の 1 行の長さ（RFC 2045 の上限）。 */
const BODY_LINE_LENGTH = 76;
const FOLD = '\r\n ';

/** 1 つの素のアドレスか。 */
export const isPlainAddress = (value: string): boolean => ADDRESS_PATTERN.test(value);

/** 改行・NUL を含む値を断る（ヘッダの値は 1 行でなければならない）。 */
function assertHeaderValue(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) throw new MimeError(`${label} must be a single line`);
}

function assertAddress(value: string, label: string): void {
  assertHeaderValue(value, label);
  if (!isPlainAddress(value)) throw new MimeError(`${label} is not a plain address`);
}

/** RFC 2047 の符号化語に分ける。1 語が 75 字を超えないよう、文字の境界で切る。 */
function encodeWords(text: string): string {
  const parts: string[] = [];
  let current = '';
  for (const ch of text) {
    if (Buffer.byteLength(current + ch) > MAX_WORD_BYTES) {
      parts.push(current);
      current = '';
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts.map(part => `=?UTF-8?B?${Buffer.from(part).toString('base64')}?=`).join(FOLD);
}

const headerText = (text: string): string => (/^[\x20-\x7e]*$/.test(text) ? text : encodeWords(text));

/** {@link buildRawMessage} の入力。 */
export type RawMessageInput = Readonly<{
  /** 差出人の表示名とアドレス。 */
  from: Readonly<{ name: string; address: string }>;
  /** To の宛先（1 件以上。素のアドレスだけ）。 */
  to: readonly string[];
  /** CC の宛先（なければ空。`Cc` のヘッダも出さない）。 */
  cc: readonly string[];
  subject: string;
  body: string;
}>;

/**
 * Gmail の `drafts.create` に渡す、base64url の MIME メッセージを組み立てる。
 *
 * @param input - 差出人・宛先・件名・本文。
 * @returns base64url で符号化した RFC 2822 のメッセージ。
 * @throws {MimeError} ヘッダの値に改行・NUL がある、アドレスが素の形でない、To が空のとき（エラーに値は含めない）。
 */
export function buildRawMessage({ from, to, cc, subject, body }: RawMessageInput): string {
  assertHeaderValue(from.name, 'the sender name');
  assertAddress(from.address, 'the sender address');
  if (to.length === 0) throw new MimeError('there is no To address');
  for (const address of to) assertAddress(address, 'a To address');
  for (const address of cc) assertAddress(address, 'a Cc address');
  assertHeaderValue(subject, 'the subject');
  const bodyLines =
    Buffer.from(body, 'utf8')
      .toString('base64')
      .match(new RegExp(`.{1,${BODY_LINE_LENGTH}}`, 'g')) ?? [];
  const headers = [
    `From: ${encodeWords(from.name)} <${from.address}>`,
    `To: ${to.join(`,${FOLD}`)}`,
    ...(cc.length > 0 ? [`Cc: ${cc.join(`,${FOLD}`)}`] : []),
    `Subject: ${headerText(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64'
  ];
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${bodyLines.join('\r\n')}`, 'utf8').toString('base64url');
}

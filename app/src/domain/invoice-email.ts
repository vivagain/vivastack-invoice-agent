/**
 * @module domain/invoice-email
 * 請求書メールの件名・本文を組み立てる純粋モジュール。プレビュー（URL は「承認・公開後に発行」）と送信（実際の URL）で、同じ関数を使う。
 * 文面は PRD「メールの文面」のとおり。1 件でも訂正版（FR-15）があれば、件名と本文を訂正版の文面にする。
 * `preview-formatter.ts` から import される側なので、このモジュールから `preview-formatter.ts` を import しない（循環する）。
 */

/**
 * 年月（`YYYY-MM`）を和文（例: `2026年7月`）にする。
 *
 * @param ym - `YYYY-MM` 形式の年月。
 * @returns `{年}年{月}月`。
 */
export const jpYm = (ym: string): string => {
  const [y, m] = ym.split('-');
  return `${Number(y)}年${Number(m)}月`;
};

/**
 * 日付（`YYYY-MM-DD`）を和文（例: `2026年11月4日`）にする。
 *
 * @param ymd - `YYYY-MM-DD` 形式の日付。
 * @returns `{年}年{月}月{日}日`。
 */
export const jpDate = (ymd: string): string => {
  const [y, m, d] = ymd.split('-');
  return `${Number(y)}年${Number(m)}月${Number(d)}日`;
};

/** 1 行に出す値の改行・タブ類（U+0085・U+2028・U+2029 を含む）を空白にする。本文に偽の行を作らせない（プレビューと送信で同じ文面にするため、ここで行う）。 */
const toSingleLine = (value: string): string => value.replace(/[\r\n\t\v\f\u0085\u2028\u2029]/g, ' ');

/** メールに載せる 1 ファイル。`url` が `null` のときは「（承認・公開後に発行）」と書く。`isCorrection` のファイルだけ、名前の後ろに「（訂正版）」を付ける。 */
export type InvoiceEmailFile = Readonly<{ fileName: string; url: string | null; isCorrection: boolean }>;

/** {@link buildInvoiceEmail} の入力。 */
export type InvoiceEmailInput = Readonly<{
  appEnv: 'dev' | 'prod';
  customer: Readonly<{ companyName: string; contactName: string }>;
  /** `YYYY-MM`。 */
  targetMonth: string;
  files: readonly InvoiceEmailFile[];
  /** 共有の有効期限（`YYYY-MM-DD`）。 */
  expiresAt: string;
  /** 署名の全文（呼び出し側が、未設定のときの代わりの文言も決める）。 */
  signature: string;
}>;

/** メールの件名と本文。 */
export type InvoiceEmail = Readonly<{ subject: string; body: string }>;

/**
 * 請求書メールの件名・本文を組み立てる。
 *
 * @param input - 環境・宛名・対象月・ファイル（名前・URL・訂正版か）・期限・署名。
 * @returns 件名と本文。`dev` では件名の先頭に `[DEV] `。1 件でも訂正版があれば、件名は `【訂正版】請求書送付・…`、
 *   本文の案内の行は訂正版の 2 行になり、訂正したファイルの名前の後ろにだけ「（訂正版）」が付く。
 */
export function buildInvoiceEmail(input: InvoiceEmailInput): InvoiceEmail {
  const isCorrection = input.files.some(file => file.isCorrection);
  const subject = `${input.appEnv === 'dev' ? '[DEV] ' : ''}${isCorrection ? '【訂正版】' : ''}請求書送付・VivaStack（${input.targetMonth.replace('-', '')}）`;
  const contactName = toSingleLine(input.customer.contactName).trim();
  const contact = contactName ? `${contactName} 様` : 'ご担当者様';
  const lead = isCorrection
    ? `先にお送りした${jpYm(input.targetMonth)}分の請求書に訂正がございましたので、訂正版をお送りいたします。\nお手数ですが、差し替えをお願いいたします。`
    : `${jpYm(input.targetMonth)}分の請求書をご案内いたします。`;
  const files = input.files
    .map(
      f => `・${toSingleLine(f.fileName)}${f.isCorrection ? '（訂正版）' : ''}\n  ${f.url ?? '（承認・公開後に発行）'}`
    )
    .join('\n');
  const body = `${toSingleLine(input.customer.companyName)}
${contact}

いつもお世話になっております。
株式会社VivaStackでございます。

${lead}
下記URLよりダウンロードをお願いいたします。

${files}

※有効期限：${jpDate(input.expiresAt)}まで（期限を過ぎた場合は再送をご依頼ください）
※お手数ですが、期限内にダウンロードのうえ、貴社にて保存をお願いいたします

ご査収のほどよろしくお願いいたします。

${input.signature}`;
  return { subject, body };
}

/** 組み立てを断った（送れる形でない）ことを表すエラー。値は含めない。 */
export class IncompleteEmailError extends Error {
  constructor(reason: 'url' | 'signature' | 'files') {
    super(`The invoice mail is incomplete: ${reason}`);
    this.name = 'IncompleteEmailError';
  }
}

/**
 * 実際に送るメールの件名・本文を組み立てる。{@link buildInvoiceEmail} はプレビューのために URL がないファイルを受け取れる（「（承認・公開後に発行）」と書く）ので、
 * そのまま取引先に送ってしまわないよう、全ファイルの URL と署名がそろっているときだけ作る。
 *
 * @param input - {@link buildInvoiceEmail} と同じ入力。
 * @returns 件名と本文。
 * @throws {IncompleteEmailError} ファイルがない、URL が欠けている（空を含む）、署名が空白だけのとき。
 */
export function buildSendableEmail(input: InvoiceEmailInput): InvoiceEmail {
  if (input.files.length === 0) throw new IncompleteEmailError('files');
  if (input.files.some(file => !file.url)) throw new IncompleteEmailError('url');
  if (!input.signature.trim()) throw new IncompleteEmailError('signature');
  return buildInvoiceEmail(input);
}

/** 送信先。許可リストの検査と、メールの `To`・`Cc` のヘッダは、この 1 つの値から作る（検査した宛先と送る宛先が食い違わないため）。 */
export type Recipients = Readonly<{ to: readonly string[]; cc: readonly string[] }>;

const normalize = (emails: readonly string[]): string[] => [
  ...new Set(emails.map(email => email.trim().toLowerCase()))
];

/**
 * 送信先の To と CC を、小文字にそろえ、空白を除き、重複を除く。To と CC の両方にある宛先は To だけに残す。
 * To が空になるときは、空のまま返す（CC だけでは宛先にならない。呼び出し側が中止する）。
 *
 * @param customer - `approval_requests` に保存した、To と CC。
 * @returns 正規化した {@link Recipients}（それぞれ、元の順）。
 */
export function collectRecipients(
  customer: Readonly<{ toEmails: readonly string[]; ccEmails: readonly string[] }>
): Recipients {
  const to = normalize(customer.toEmails);
  return { to, cc: normalize(customer.ccEmails).filter(email => !to.includes(email)) };
}

/**
 * 許可リストの検査に使う、To に続けて CC を並べた配列。
 *
 * @param recipients - {@link collectRecipients} の結果。
 * @returns To、CC の順の宛先。
 */
export const allRecipients = (recipients: Recipients): string[] => [...recipients.to, ...recipients.cc];

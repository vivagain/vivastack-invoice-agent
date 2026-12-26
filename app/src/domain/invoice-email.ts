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
  const contact = input.customer.contactName.trim() ? `${input.customer.contactName.trim()} 様` : 'ご担当者様';
  const lead = isCorrection
    ? `先にお送りした${jpYm(input.targetMonth)}分の請求書に訂正がございましたので、訂正版をお送りいたします。\nお手数ですが、差し替えをお願いいたします。`
    : `${jpYm(input.targetMonth)}分の請求書をご案内いたします。`;
  const files = input.files
    .map(f => `・${f.fileName}${f.isCorrection ? '（訂正版）' : ''}\n  ${f.url ?? '（承認・公開後に発行）'}`)
    .join('\n');
  const body = `${input.customer.companyName}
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

/**
 * 送信先の宛先（To と CC）を、小文字にそろえ、重複を除いた 1 つの配列にする。許可リストの検査と、メールの組み立ての両方がこの配列を使う
 * （検査した宛先と、送る宛先が食い違わないため）。
 *
 * @param customer - `approval_requests` に保存した、To と CC。
 * @returns 小文字・重複なしの宛先（To の順、CC の順）。
 */
export function collectRecipients(
  customer: Readonly<{ toEmails: readonly string[]; ccEmails: readonly string[] }>
): string[] {
  return [...new Set([...customer.toEmails, ...customer.ccEmails].map(email => email.trim().toLowerCase()))];
}

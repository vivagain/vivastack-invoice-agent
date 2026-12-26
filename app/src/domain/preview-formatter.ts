/**
 * @module domain/preview-formatter
 * Slack プレビュー・各種聞き返し/案内・メール文面プレビューを生成する純粋フォーマッタモジュール。
 */
import type { MatchedCustomer } from './customer-matcher.ts';
import { buildInvoiceEmail, jpYm } from './invoice-email.ts';
import type { SendHistory, ShareStatus } from './invoice-history.ts';
import { formatButtonValue } from './slack-interaction.ts';

const MAX_BLOCK_TEXT = 3000;
const MAX_BLOCKS = 50;
const MAX_TOKENS = 10;
const MAX_TOKEN_LEN = 80;
const MAX_ADDRESS_LINE_LEN = 1000;
const ALLOWED_HOSTS: ReadonlySet<string> = new Set(['drive.google.com', 'docs.google.com']);
const SLACK_USER_ID_RE = /^[UW][A-Z0-9]+$/;

const isStrippedControlCode = (code: number): boolean =>
  (code >= 0x0000 && code <= 0x0008) ||
  (code >= 0x000b && code <= 0x001f) ||
  (code >= 0x007f && code <= 0x009f) ||
  code === 0x00ad ||
  code === 0x034f ||
  code === 0x061c ||
  code === 0x180e ||
  (code >= 0x200b && code <= 0x200f) ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2060 && code <= 0x206f) ||
  code === 0xfeff;

function stripControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (!isStrippedControlCode(text.charCodeAt(i))) out += text[i];
  }
  return out;
}

function hasUnsafeUrlChar(url: string): boolean {
  if (/[|<>\s]/.test(url)) return true;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** 過去の送信状態コード。 */
export type SendStatus = 'SENT' | 'SEND_UNKNOWN' | null;

/**
 * プレビューに表示する 1 ファイル分の状態情報。
 * 「最後の送信」（`lastSentAtJst`・`lastSendStatus`・`lastFileId`・`lastShareStatus`・`lastShareExpiresAt`）は、同じ請求書の最後に送ったファイルの値で、
 * 対象のファイルとは別のファイルのことがある。`shareStatus`・`shareExpiresAt` は対象のファイル自身の共有の状態。
 * `otherRevokeFailed` は、同じ請求書の対象以外のファイルに共有解除の失敗（`REVOKE_FAILED`）があるか（最後の送信より前のものも含む）。
 */
export type FilePreviewState = Readonly<{
  fileId: string;
  fileName: string;
  webViewLink?: string;
  sendHistory: SendHistory;
  lastSentAtJst: string | null;
  lastSendStatus: SendStatus;
  lastFileId: string | null;
  lastShareStatus: ShareStatus | null;
  lastShareExpiresAt: string | null;
  shareStatus: ShareStatus | null;
  shareExpiresAt: string | null;
  otherRevokeFailed: boolean;
}>;

/** Slack Block Kit ブロックの最小互換型。 */
export type SlackBlock =
  | { type: 'section'; text: { type: 'mrkdwn'; text: string } }
  | { type: 'divider' }
  | { type: 'context'; elements: Array<{ type: 'mrkdwn'; text: string }> }
  | {
      type: 'actions';
      elements: Array<{
        type: 'button';
        action_id: string;
        text: { type: 'plain_text'; text: string };
        value: string;
        style?: 'primary' | 'danger';
      }>;
    };

/** Slack スレッド投稿ペイロード。`text` は通知用の非 PII 固定文言。 */
export type SlackMessagePayload = Readonly<{ text: string; blocks: readonly SlackBlock[] }>;

/** プレビュー生成に必要な入力パラメータ。 */
export type PreviewMessageInput = Readonly<{
  requestId: string;
  /** 承認ボタンの値に入れる承認コード（平文）。承認依頼にはハッシュ値だけを保存する。 */
  approveCode: string;
  /** 拒否ボタンの値に入れる承認コード（平文。承認用とは別の値）。 */
  rejectCode: string;
  requestedBy: string;
  appEnv: 'dev' | 'prod';
  customer: MatchedCustomer;
  targetMonth: string;
  files: readonly FilePreviewState[];
  previewEstimatedExpiresAt: string;
  shareTtlDays: number;
  /** 署名（設定で必須。送信するメールと同じもの）。 */
  mailSignature: string;
}>;

/** プレビュー用メール件名・本文。 */
export type EmailPreview = Readonly<{ subject: string; body: string }>;

/** 聞き返し・案内メッセージの種別入力。 */
export type ClarificationInput =
  | { kind: 'usage_guidance' }
  | { kind: 'request_too_long'; maxLength: number }
  | { kind: 'missing_customer' }
  | { kind: 'missing_month'; targetYear: number }
  | { kind: 'relative_year_unresolved' }
  | { kind: 'relative_month_unresolved' }
  | { kind: 'invalid_filename'; invalidTokens: readonly string[]; expectedFormat: string }
  | { kind: 'inconsistent_filenames' }
  | { kind: 'conflict_with_filename'; conflictReason: 'year_or_month' | 'customer' }
  | { kind: 'customer_not_found' }
  | { kind: 'customer_ambiguous' }
  | { kind: 'customer_duplicate_id'; customerId: string }
  | { kind: 'customer_inactive'; companyName: string }
  | { kind: 'customer_invalid_emails'; companyName: string }
  | { kind: 'files_not_found'; targetMonth: string }
  | { kind: 'missing_files'; missingFilenames: readonly string[] }
  | { kind: 'duplicate_conflict'; conflictingFilenames: readonly string[] }
  | { kind: 'checksum_unavailable'; fileNames: readonly string[] }
  | { kind: 'prev_month_available'; prevTargetMonth: string; companyName: string }
  | { kind: 'prev_month_unknown_only'; prevTargetMonth: string; companyName: string };

/**
 * Slack `mrkdwn` 向けに bidi・制御文字（`\n`・`\t` 除く）を除去し、`&`, `<`, `>` をエスケープする。
 * @param text 対象文字列 @returns エスケープ済み文字列
 */
export const escapeMrkdwn = (text: string): string =>
  stripControlChars(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const escapeInlineCode = (text: string): string =>
  escapeMrkdwn(text)
    .replace(/[\r\n\t]+/g, ' ')
    .replaceAll('`', "'");

const escapeCodeBlock = (text: string): string => escapeMrkdwn(text).replace(/`{3,}/g, m => "'".repeat(m.length));

/**
 * Drive 社内確認リンクを検証し、安全な場合のみ Slack `mrkdwn` 用に `&` をエスケープした正規化 URL（`p.href`）を返す。
 * @param url 対象 URL @returns 安全な正規化 URL または `null`
 */
export function sanitizeDriveUrl(url: string | undefined): string | null {
  if (!url || hasUnsafeUrlChar(url)) return null;
  try {
    const p = new URL(url);
    return p.protocol === 'https:' &&
      p.port === '' &&
      p.username === '' &&
      p.password === '' &&
      ALLOWED_HOSTS.has(p.hostname)
      ? p.href.replaceAll('&', '&amp;')
      : null;
  } catch {
    return null;
  }
}

const sanitizeList = (tokens: readonly string[]): string[] => {
  const items = tokens
    .slice(0, MAX_TOKENS)
    .map(r => `• \`${escapeInlineCode(r.length > MAX_TOKEN_LEN ? `${r.slice(0, MAX_TOKEN_LEN)}…` : r)}\``);
  if (tokens.length > MAX_TOKENS) items.push(`…他 ${tokens.length - MAX_TOKENS} 件`);
  return items;
};

function formatAddressLines(label: string, items: readonly string[]): string {
  if (items.length === 0) return `${label}: なし`;
  const lines: string[] = [];
  let current = `${label}: ${items[0]}`;
  for (const item of items.slice(1)) {
    const next = `${current}, ${item}`;
    if (next.length > MAX_ADDRESS_LINE_LEN) {
      lines.push(`${current},`);
      current = `  ${item}`;
    } else {
      current = next;
    }
  }
  lines.push(current);
  return lines.join('\n');
}

function pushSections(blocks: SlackBlock[], text: string, maxBlocks: number): boolean {
  let chunk = '';
  let overflowed = false;
  const flush = (): void => {
    if (chunk === '') return;
    if (blocks.length < maxBlocks) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: chunk } });
    else overflowed = true;
    chunk = '';
  };
  for (const raw of text.split('\n')) {
    if (raw.length > MAX_BLOCK_TEXT) overflowed = true;
    const line = raw.length > MAX_BLOCK_TEXT ? `${raw.slice(0, MAX_BLOCK_TEXT - 1)}…` : raw;
    const next = chunk === '' ? line : `${chunk}\n${line}`;
    if (next.length > MAX_BLOCK_TEXT) {
      flush();
      chunk = line;
    } else chunk = next;
  }
  flush();
  return overflowed;
}

/**
 * PRD「メールの文面」に準拠した件名・本文プレビューを生成する。文面は送信と同じ {@link buildInvoiceEmail} で作り、URL は「承認・公開後に発行」とする。
 * 1 件でも訂正版（`sendHistory` が `correction`）があれば、訂正版の文面にする。
 * @param input 環境・顧客・対象月・ファイル一覧・想定期限・任意署名 @returns 件名と本文
 */
export function buildEmailPreview(
  input: Pick<
    PreviewMessageInput,
    'appEnv' | 'customer' | 'targetMonth' | 'files' | 'previewEstimatedExpiresAt' | 'mailSignature'
  >
): EmailPreview {
  return buildInvoiceEmail({
    appEnv: input.appEnv,
    customer: input.customer,
    targetMonth: input.targetMonth,
    files: input.files.map(f => ({ fileName: f.fileName, url: null, isCorrection: f.sendHistory === 'correction' })),
    expiresAt: input.previewEstimatedExpiresAt,
    signature: input.mailSignature.trim()
  });
}

/** 1 行の見出しに入れる値の改行・タブ類（U+2028・U+2029 を含む）を空白にし、偽の行を作らせない。 */
const toSingleLine = (value: string): string => value.replace(/[\r\n\t\v\f\u0085\u2028\u2029]/g, ' ');

/** 1 行に出す値（日時・状態・ファイル名）を、改行を空白にしてから mrkdwn のエスケープをする。 */
const inline = (value: string): string => escapeMrkdwn(toSingleLine(value));

/** 最後に送ったファイルの共有の状態と期限（例: `共有状態: PUBLIC / 期限: 2026-10-31`）。 */
const describeLastShare = (file: FilePreviewState, label: string): string =>
  `${label}: ${inline(file.lastShareStatus ?? '不明')}${file.lastShareExpiresAt ? ` / 期限: ${inline(file.lastShareExpiresAt)}` : ''}`;

/** 最後の送信（別のファイルのことがある）についての 1 行。未送信は `null`。訂正版は警告ではなく案内なので、警告の印を付けない。 */
function describeLastSend(file: FilePreviewState): string | null {
  const sentAt = inline(file.lastSentAtJst ?? '不明');
  switch (file.sendHistory) {
    case 'unsent':
      return null;
    case 'same_content':
      return `  ⚠️ 同じ内容を送信済み（前回送信: ${sentAt} / ${describeLastShare(file, '共有状態')}）`;
    case 'content_changed':
      return `  ⚠️ 送信済み（前回送信: ${sentAt} / ${describeLastShare(file, '共有状態')}）`;
    case 'correction':
      return `  📝 訂正版として送ります（前回送信: ${sentAt} / ${describeLastShare(file, '前回のファイルの共有状態')}）`;
    case 'unknown_result':
      return `  ⚠️ 送信結果不明（送信済みの可能性があります。送信元 Gmail の「送信済み」を確認してから承認してください / ${describeLastShare(file, '共有状態')}）`;
    default: {
      const _exhaustive: never = file.sendHistory;
      return _exhaustive;
    }
  }
}

/**
 * 送信済みの PDF に上書きされているとき（訂正版で、最後に送ったファイルが対象のファイル自身）の警告の 1 行。それ以外は `null`。
 * 共有中（`PUBLIC`・解除に失敗した `REVOKE_FAILED`）は、取引先の手元のリンクで、承認の前に訂正後の内容が見えることを書く。
 */
function describeOverwrite(file: FilePreviewState): string | null {
  if (file.sendHistory !== 'correction' || file.lastFileId !== file.fileId) return null;
  const base = '  ⚠️ 送信済みのファイルに上書きされています';
  const visible = '取引先の手元のリンクで、承認の前に訂正後の内容が見えます';
  if (file.lastShareStatus === 'PUBLIC') return `${base}（共有中のため、${visible}）`;
  if (file.lastShareStatus === 'REVOKE_FAILED') return `${base}（共有の解除に失敗しているため、${visible}）`;
  return base;
}

function formatFileLine(file: FilePreviewState): string {
  const url = sanitizeDriveUrl(file.webViewLink);
  const label = inline(file.fileName);
  const name = url ? `<${url}|${label}>` : label;
  const lastSend = describeLastSend(file);
  const overwrite = describeOverwrite(file);
  const warnings: string[] = [lastSend, overwrite].filter((line): line is string => line !== null);
  // 対象のファイル自身の共有の状態は、最後に送ったファイルが別でも、履歴に関わらず表示する
  if (file.shareStatus === 'REVOKE_FAILED') warnings.push('  🚨 前回の共有解除に失敗しています（REVOKE_FAILED）');
  else if (file.shareStatus === 'PUBLIC' && file.lastFileId !== file.fileId) warnings.push('  ⚠️ 共有状態: PUBLIC');
  // 対象のファイル以外（最後の送信より前のものも含む）の共有解除の失敗は、履歴の種類によらず表示する
  if (file.otherRevokeFailed)
    warnings.push('  🚨 この請求書の以前のファイルの共有解除に失敗しています（REVOKE_FAILED）');
  return [`• ${name}`, ...warnings].join('\n');
}

/** Slack のユーザー ID ならメンション、そうでなければエスケープした文字にする（偽のメンションを作らせない）。 */
const mentionOf = (userId: string): string => (SLACK_USER_ID_RE.test(userId) ? `<@${userId}>` : escapeMrkdwn(userId));

/**
 * 承認・拒否ボタン付きの Slack プレビュー投稿ペイロードを生成する。
 * 宛先・ファイル・警告・本文のいずれかが 3,000 文字 / 50 ブロック上限で欠落する場合は承認ボタンを出さず分割依頼案内へ切り替える。
 * @param input プレビュー対象データ @returns Slack 投稿ペイロード
 */
export function buildPreviewMessage(input: PreviewMessageInput): SlackMessagePayload {
  const email = buildEmailPreview(input);
  const toLine = formatAddressLines('To', input.customer.toEmails.map(escapeMrkdwn));
  const ccLine = formatAddressLines('CC', input.customer.ccEmails.map(escapeMrkdwn));
  const contactName = toSingleLine(input.customer.contactName).trim();
  const contact = contactName ? `（${escapeMrkdwn(contactName)} 様）` : '';
  const requester = mentionOf(input.requestedBy);
  const header = [
    '*請求書送信の承認プレビュー*',
    `申請者: ${requester}`,
    `取引先: ${escapeMrkdwn(toSingleLine(input.customer.companyName))}（\`${escapeInlineCode(input.customer.customerId)}\`）${contact}`,
    `対象月: ${jpYm(input.targetMonth)}`,
    ...(input.files.some(f => f.sendHistory === 'correction') ? ['種別: 訂正版'] : []),
    toLine,
    ccLine,
    `共有解除予定日: ${escapeMrkdwn(input.previewEstimatedExpiresAt)}（*本日承認した場合の目安*。翌日以降に承認すると「承認日 + ${input.shareTtlDays}日」で再計算されます）`
  ].join('\n');
  const files = `*対象ファイル（${input.files.length} 件 / プレビュー時点では非公開のまま）*\n${input.files.map(formatFileLine).join('\n')}`;
  const mail = `*メールプレビュー*\n件名: \`${escapeInlineCode(email.subject)}\`\n\`\`\`\n${escapeCodeBlock(email.body)}\n\`\`\``;
  const maxContentBlocks = MAX_BLOCKS - 1;
  const blocks: SlackBlock[] = [];
  let overflowed = pushSections(blocks, header, maxContentBlocks);
  overflowed = pushSections(blocks, files, maxContentBlocks) || overflowed;
  if (blocks.length < maxContentBlocks) {
    blocks.push({ type: 'divider' });
    overflowed = pushSections(blocks, mail, maxContentBlocks) || overflowed;
  } else {
    overflowed = true;
  }
  if (overflowed) {
    return {
      text: '請求書送信のプレビューが表示上限を超えました',
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: 'プレビュー内容が Slack の表示上限（3,000 文字 / 50 ブロック）を超えたため、内容を省略せず安全に表示できません。対象ファイルや依頼を分割して再度ご依頼ください。'
          }
        }
      ]
    };
  }
  const btn = (action_id: string, text: string, style: 'primary' | 'danger', code: string) =>
    ({
      type: 'button',
      action_id,
      text: { type: 'plain_text', text },
      style,
      value: formatButtonValue(input.requestId, code)
    }) as const;
  blocks.push({
    type: 'actions',
    elements: [
      btn('approve_invoice', '承認して送信', 'primary', input.approveCode),
      btn('reject_invoice', '拒否', 'danger', input.rejectCode)
    ]
  });
  return { text: '請求書送信の承認プレビューです', blocks };
}

/** 拒否・承認した後のプレビューの要約に出すファイル名の上限（これを超える分は「…他 N 件」とする）。 */
export const MAX_SUMMARY_FILES = 30;

/** {@link buildRejectedMessage}・{@link buildApprovedMessage} の入力。値はどれも `approval_requests` の文書から取る。 */
export type DecisionSummaryInput = Readonly<{
  /** 操作した人（拒否または承認）の Slack ユーザー ID。 */
  decidedBy: string;
  companyName: string;
  /** 対象月（`YYYY-MM`）。 */
  targetMonth: string;
  fileNames: readonly string[];
}>;

/** 操作の後に、プレビューの投稿を書き換える要約。ボタン（actions ブロック）は含めない。メール本文・宛先・共有リンクは出さない。 */
function buildDecisionSummary(
  input: DecisionSummaryInput,
  heading: string,
  decidedByLabel: string,
  fallbackText: string
): SlackMessagePayload {
  const shown = input.fileNames.slice(0, MAX_SUMMARY_FILES).map(name => `• ${inline(name)}`);
  const omitted = input.fileNames.length - shown.length;
  const text = [
    heading,
    `${decidedByLabel}: ${mentionOf(input.decidedBy)}`,
    `取引先: ${inline(input.companyName)}`,
    `対象月: ${jpYm(input.targetMonth)}`,
    `*対象ファイル（${input.fileNames.length} 件）*`,
    ...shown,
    ...(omitted > 0 ? [`…他 ${omitted} 件`] : [])
  ].join('\n');
  const blocks: SlackBlock[] = [];
  pushSections(blocks, text, MAX_BLOCKS);
  return { text: fallbackText, blocks };
}

/**
 * 知らせの箇条書きの 1 行（ファイル名など、依頼の値を 1 行にして、Slack の `mrkdwn` 用にエスケープする）。
 * @param value 表示する値 @returns `• ` で始まる 1 行
 */
export const bulletOf = (value: string): string => `• ${inline(value)}`;

/**
 * 拒否した後に、プレビューの投稿を書き換える内容（要約）を生成する。ファイル名は {@link MAX_SUMMARY_FILES} 件までで、超えた分は件数だけ出す。
 * @param input 拒否した人・会社名・対象月・ファイル名 @returns Slack の書き換えペイロード
 */
export const buildRejectedMessage = (input: DecisionSummaryInput): SlackMessagePayload =>
  buildDecisionSummary(input, '*請求書送信を拒否しました*', '拒否した人', '請求書送信は拒否されました');

/**
 * 承認した後に、プレビューの投稿を書き換える内容（要約）を生成する。ボタンは含めない（もう押せない）。
 * @param input 承認した人・会社名・対象月・ファイル名 @returns Slack の書き換えペイロード
 */
export const buildApprovedMessage = (input: DecisionSummaryInput): SlackMessagePayload =>
  buildDecisionSummary(input, '*承認されました。送信中です*', '承認した人', '請求書の送信を始めました');

/**
 * 送信完了後に、プレビューの投稿を書き換える内容（要約）を生成する。ボタンは含めない。
 * @param input 承認した人・会社名・対象月・ファイル名 @returns Slack の書き換えペイロード
 */
export const buildSentMessage = (input: DecisionSummaryInput): SlackMessagePayload =>
  buildDecisionSummary(input, '*送信完了：請求書を送信しました*', '承認した人', '請求書を送信しました');

/**
 * 送信中止後に、プレビューの投稿を書き換える内容（要約）を生成する。ボタンは含めない。
 * @param input 承認した人・会社名・対象月・ファイル名 @returns Slack の書き換えペイロード
 */
export const buildFailedMessage = (input: DecisionSummaryInput): SlackMessagePayload =>
  buildDecisionSummary(input, '*中止：請求書の送信を中止しました*', '承認した人', '請求書の送信を中止しました');

/**
 * 送信結果不明時に、プレビューの投稿を書き換える内容（要約）を生成する。ボタンは含めない。
 * @param input 承認した人・会社名・対象月・ファイル名 @returns Slack の書き換えペイロード
 */
export const buildSendUnknownMessage = (input: DecisionSummaryInput): SlackMessagePayload =>
  buildDecisionSummary(
    input,
    '*送信結果不明：送信元の Gmail を確認してください*',
    '承認した人',
    '請求書の送信結果が不明です'
  );

/**
 * スレッドに出す短い知らせ（先頭に、指定した人へのメンションを付ける）。本文は呼び出し側の固定の文で、依頼の値は含めない。
 * @param mentions 知らせる人の Slack ユーザー ID（重複は 1 回にする） @param text 本文 @returns Slack の投稿ペイロード
 */
export function buildThreadNotice(mentions: readonly string[], text: string): SlackMessagePayload {
  const heads = [...new Set(mentions)].map(mentionOf).join(' ');
  const full = heads === '' ? text : `${heads} ${text}`;
  const blocks: SlackBlock[] = [];
  pushSections(blocks, full, MAX_BLOCKS);
  return { text: full, blocks };
}

function renderClarificationText(input: ClarificationInput): string {
  switch (input.kind) {
    case 'usage_guidance':
      return '請求書送信ボットです。例: `@viva-worker 10月の請求書をCLSに送ってください` または `@viva-worker VS26-0731-01_CLS.pdf を送って` のようにご依頼ください。';
    case 'request_too_long':
      return `依頼文が長すぎます（${input.maxLength} 文字以内）。要点を短くして再度ご依頼ください。`;
    case 'missing_customer':
      return '取引先を特定できませんでした。会社名または請求先コードを含めて再度ご依頼ください。';
    case 'missing_month':
      return `${input.targetYear}年のどの月の請求書か指定してください（例: ${input.targetYear}年10月）。`;
    case 'relative_year_unresolved':
      return '「去年」「今年」などの言葉から対象の年を特定できませんでした。年と月を数字で書いて、もう一度ご依頼ください（例: 「2026年10月の請求書をCLSに送って」）。';
    case 'relative_month_unresolved':
      return '「来月」「翌月」などの言葉から対象の月を特定できませんでした。年と月を数字で書いて、もう一度ご依頼ください（例: 「2026年10月の請求書をCLSに送って」）。';
    case 'invalid_filename':
      return [
        `ファイル名が命名規則に合いません。正しい形式: \`${escapeInlineCode(input.expectedFormat)}\``,
        ...sanitizeList(input.invalidTokens)
      ].join('\n');
    case 'inconsistent_filenames':
      return '指定されたファイル名で取引先または対象月が揃っていません。同じ取引先・同じ月ごとに分けてご依頼ください。';
    case 'conflict_with_filename':
      return input.conflictReason === 'customer'
        ? 'ファイル名の請求先コードと依頼文中の取引先が食い違っています。正しい取引先またはファイル名を指定してやり直してください。'
        : 'ファイル名の年月と依頼文中の年・月が食い違っています。正しい年月またはファイル名を指定してやり直してください。';
    case 'customer_not_found':
      return '指定された取引先が顧客マスタに見つかりませんでした。会社名・別名・顧客マスタをご確認ください。';
    case 'customer_ambiguous':
      return '該当する取引先が複数見つかりました。正式社名または請求先コードで一意に指定してください。';
    case 'customer_duplicate_id':
      return `顧客マスタで顧客コード \`${escapeInlineCode(input.customerId)}\` が重複しています。顧客マスタを修正してください。`;
    case 'customer_inactive':
      return `取引先「${escapeMrkdwn(input.companyName)}」は無効（is_active=FALSE）のため送信できません。`;
    case 'customer_invalid_emails':
      return `取引先「${escapeMrkdwn(input.companyName)}」のメールアドレス設定（to_emails / cc_emails）に空欄または不正な形式があります。顧客マスタを修正してください。`;
    case 'files_not_found':
      return `${jpYm(input.targetMonth)}の請求書 PDF が Drive に見つかりませんでした。`;
    case 'missing_files':
      return ['指定されたファイルの一部が Drive に見つかりませんでした:', ...sanitizeList(input.missingFilenames)].join(
        '\n'
      );
    case 'duplicate_conflict':
      return [
        '同じ日付・採番・請求先コードの PDF が複数見つかりました。同じ請求書ごとに 1 件だけを残し、ほかは請求書フォルダの中の「旧版」フォルダへ移してから、もう一度ご依頼ください:',
        ...sanitizeList(input.conflictingFilenames)
      ].join('\n');
    case 'checksum_unavailable':
      return [
        '次のファイルは、Drive から読み込めないか、大きすぎる（20 MB まで）ため、内容を確かめられず、送信できません（承認のボタンは出していません）。Drive でファイルを確かめ、PDF を置き直してから、もう一度ご依頼ください:',
        ...sanitizeList(input.fileNames)
      ].join('\n');
    case 'prev_month_available':
      return `当月分の請求書は見つかりませんでしたが、${escapeMrkdwn(input.companyName)} の前月（${jpYm(input.prevTargetMonth)}）に未送信の請求書があります。送る場合は「${jpYm(input.prevTargetMonth)}の請求書を${escapeMrkdwn(input.companyName)}に送って」のように月を指定してご依頼ください。`;
    case 'prev_month_unknown_only':
      return `当月分の請求書は見つかりませんでした。${escapeMrkdwn(input.companyName)} の前月（${jpYm(input.prevTargetMonth)}）には送信結果不明（SEND_UNKNOWN）のファイルがあります。送信元 Gmail の「送信済み」をご確認のうえ、必要な場合のみ月またはファイル名を指定してご依頼ください。`;
    default: {
      const _exhaustive: never = input;
      return _exhaustive;
    }
  }
}

/** 聞き返し・案内・業務エラー用の Slack メッセージペイロードを生成する。@param input 案内種別 @returns Slack 投稿ペイロード */
export function buildClarificationMessage(input: ClarificationInput): SlackMessagePayload {
  const blocks: SlackBlock[] = [];
  pushSections(blocks, renderClarificationText(input), MAX_BLOCKS);
  return { text: '請求書送信依頼の確認事項があります', blocks: blocks.slice(0, MAX_BLOCKS) };
}

/** システムエラー時の非 PII 定型 Slack 通知ペイロードを生成する。@returns 定型エラー通知ペイロード */
export const buildSystemErrorMessage = (): SlackMessagePayload => ({
  text: '請求書送信の処理中にエラーが発生しました',
  blocks: [
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '一時的なエラーにより処理を完了できませんでした。時間をおいて再度お試しください。' }
    }
  ]
});

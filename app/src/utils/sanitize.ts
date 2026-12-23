import { fileURLToPath } from 'node:url';

const MAX_CAUSE_DEPTH = 3;

/** `maskText` が受け付ける長さ。Drive のファイル名の上限（255 字）に合わせる。正規表現が長さの 2 乗の時間を使うので、入口で切る */
export const MAX_MASKED_TEXT_LENGTH = 256;

/** アプリのディレクトリ（`app/`、コンテナでは `/app/`。末尾に `/` を含む）。呼び出し位置は、この下と `node:` だけを出す */
const APP_DIR = fileURLToPath(new URL('../../', import.meta.url));

const SENSITIVE =
  /https?:\/\/\S+|\b[Bb]earer\s+\S+|[^\s<>()[\],;:"']+@[^\s<>()[\],;:"']+|\beyJ[\w-]+(?:\.[\w-]+)*|\b(?:xox[a-z]|xapp)-[\w-]+|\bya29\.[\w.-]+|\bAIza[\w-]+|\bGOCSPX-[\w-]+|\b1\/\/[\w-]+/g;

/** 識別子の形：403、ECONNRESET・ERR_HTTP2_ERROR、not_found、notFound・Http2Error。長い英数字の並び（ファイル ID・キー）は通さない */
const IDENTIFIERS = [
  /^\d{1,5}$/,
  /^[A-Z][A-Z0-9]{0,19}(?:_[A-Z0-9]{1,20}){0,5}$/,
  /^[a-z][a-z0-9]{0,19}(?:_[a-z0-9]{1,20}){0,5}$/,
  /^[A-Za-z]{1,40}$/,
  /^[A-Za-z][A-Za-z0-9]{0,19}$/
];

/** 呼び出し位置だけに合う形。`https:` の URL や、メッセージの中の `at` で始まる行を通さない */
const CODE_LOCATION =
  /^at (?:async )?(?:.+ \()?((?:file:\/\/)?(\/[\w@.+/-]+\.[cm]?[jt]s):\d+:\d+|node:[\w/]+:\d+:\d+)\)?$/;

export const INVALID = '[invalid]';

export type SafeError = {
  name: string;
  code?: string;
  status?: number;
  stack: string[];
  cause?: SafeError;
};

export const maskText = (text: string): string =>
  text.length > MAX_MASKED_TEXT_LENGTH ? INVALID : text.replace(SENSITIVE, '[masked]');

/** getter が例外を投げる値でも、ログの処理を止めない */
function read(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function identifier(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value);
  return IDENTIFIERS.some(pattern => pattern.test(text)) ? maskText(text) : INVALID;
}

/** 呼び出し位置の行を、アプリのディレクトリの下（`..` を含まない）と `node:` に限って出す。メッセージの偽の行（`at /victim@example.com.js:1:1`）を出さないため */
function codeLocation(line: string): string[] {
  const match = CODE_LOCATION.exec(line.trim());
  if (!match?.[1]) return [];
  const path = match[2];
  if (path === undefined) return [match[1]];
  return path.startsWith(APP_DIR) && !path.split('/').includes('..') ? [match[1]] : [];
}

/**
 * `message` の行と同じ行はスタックから除く（メッセージに混ぜた、アプリのディレクトリの下や `node:` に見せかけた偽の行を出さない）。
 * 限界：作成後に `message` を書き換えたエラーは、古いメッセージの偽の行が `stack` に残るので、除けない（本物の位置は失わない）。
 */
const codeLocations = (stack: unknown, message: unknown): string[] => {
  if (typeof stack !== 'string') return [];
  const messageLines = new Set(typeof message === 'string' ? message.split('\n').map(line => line.trim()) : []);
  return stack
    .split('\n')
    .filter(line => !messageLines.has(line.trim()))
    .flatMap(codeLocation);
};

/** 例外を、ログに出してよい項目だけに写す。message・config・response は、宛先やトークンを含みうるので写さない（NFR-06） */
export function toSafeError(error: unknown, depth = 0): SafeError {
  if (!(error instanceof Error)) return { name: 'NonError', stack: [] };

  const code = identifier(read(error, 'code'));
  const status = read(error, 'status');
  const cause = read(error, 'cause');
  return {
    name: identifier(read(error, 'name')) ?? INVALID,
    ...(code !== undefined && { code }),
    ...(typeof status === 'number' && { status }),
    stack: codeLocations(read(error, 'stack'), read(error, 'message')),
    ...(cause !== undefined && depth < MAX_CAUSE_DEPTH && { cause: toSafeError(cause, depth + 1) })
  };
}

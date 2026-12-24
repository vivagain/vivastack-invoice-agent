/**
 * @module utils/slack-signature
 * Slack のリクエスト署名（`v0`、HMAC-SHA256）を検証する（NFR-01）。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const SLACK_TIMESTAMP_PATTERN = /^\d{1,12}$/;
const SLACK_SIGNATURE_PATTERN = /^v0=[0-9a-f]{64}$/;
const SLACK_TIMESTAMP_TOLERANCE_SECONDS = 300;

/**
 * Slack リクエストのタイムスタンプおよび署名ヘッダの基本形式と許容時間幅を検証する。
 *
 * @param timestamp - `x-slack-request-timestamp` ヘッダ値。
 * @param signature - `x-slack-signature` ヘッダ値。
 * @param nowSec - 比較基準となる現在 UNIX 時刻（秒）。省略時は現在時刻を使用。
 * @returns ヘッダ形式とタイムスタンプ許容範囲（±300秒）を満たす場合 `true`。
 */
export function hasValidSlackSignatureHeaders(
  timestamp: unknown,
  signature: unknown,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  if (typeof timestamp !== 'string' || !SLACK_TIMESTAMP_PATTERN.test(timestamp)) return false;
  if (Math.abs(nowSec - Number(timestamp)) > SLACK_TIMESTAMP_TOLERANCE_SECONDS) return false;
  return typeof signature === 'string' && SLACK_SIGNATURE_PATTERN.test(signature);
}

/**
 * 受け取ったままの本文から署名を計算し、`x-slack-signature` と一致するか確かめる。
 * 先に {@link hasValidSlackSignatureHeaders} で、形と時刻を確かめておくこと。
 *
 * @param signingSecret - Slack アプリの Signing Secret。
 * @param timestamp - `x-slack-request-timestamp` ヘッダ値。
 * @param signature - `x-slack-signature` ヘッダ値。
 * @param rawBody - 受け取ったままの本文（解析や文字コードの変換をする前のバイト列）。
 * @returns 署名が一致する場合 `true`。比較の時間は、一致した長さによらない。
 */
export function isSlackSignatureValid(
  signingSecret: string,
  timestamp: string,
  signature: string,
  rawBody: Buffer
): boolean {
  const digest = createHmac('sha256', signingSecret).update(`v0:${timestamp}:`).update(rawBody).digest('hex');
  const expected = Buffer.from(`v0=${digest}`);
  const actual = Buffer.from(signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

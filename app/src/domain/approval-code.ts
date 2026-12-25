/**
 * @module domain/approval-code
 * 承認・拒否のボタンに入れる、推測できない承認コード（Phase 5 の Q1 の案 A）。
 * 平文は、Slack のボタンの値と Cloud Tasks の本文にだけ置く。Firestore にはハッシュ値だけを保存する。
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const CODE_BYTES = 32;
const SHA256_BYTES = 32;

/** 承認コードの形。32 バイトの乱数を base64url にした 43 文字。 */
export const APPROVAL_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * 承認コードを作る。承認用と拒否用は、別々に作る。
 *
 * @returns 32 バイトの乱数の base64url（43 文字）。
 */
export const generateApprovalCode = (): string => randomBytes(CODE_BYTES).toString('base64url');

/**
 * 承認コードの SHA-256 を、小文字の 16 進で返す。
 *
 * @param code - 承認コード。
 * @returns 64 文字の 16 進。`approval_requests` に保存する値。
 */
export const hashApprovalCode = (code: string): string => createHash('sha256').update(code, 'utf8').digest('hex');

/**
 * 承認コードが、保存したハッシュ値のものかを、一定の時間で確かめる。
 * 比べる前に、どちらも SHA-256 の 32 バイトにそろえる（`timingSafeEqual` は長さが違うと例外を投げるため）。
 *
 * @param code - ボタンの値から読んだ承認コード。
 * @param expectedHash - `approval_requests` に保存したハッシュ値。形が誤っていれば `false`。
 * @returns 一致したときだけ `true`。例外は投げない。
 */
export function matchesApprovalCode(code: string, expectedHash: string): boolean {
  const expected = Buffer.from(expectedHash, 'hex');
  if (expected.length !== SHA256_BYTES || expected.toString('hex') !== expectedHash.toLowerCase()) return false;
  return timingSafeEqual(Buffer.from(hashApprovalCode(code), 'hex'), expected);
}

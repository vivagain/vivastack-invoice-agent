import { describe, expect, test } from 'vitest';
import {
  APPROVAL_CODE_PATTERN,
  generateApprovalCode,
  hashApprovalCode,
  matchesApprovalCode
} from '../../src/domain/approval-code.ts';

describe('approval code', () => {
  test('generates a 43-character base64url code that differs every time', () => {
    const codes = new Set(Array.from({ length: 50 }, generateApprovalCode));

    expect(codes.size).toBe(50);
    for (const code of codes) expect(code).toMatch(APPROVAL_CODE_PATTERN);
  });

  test('hashes to a lowercase SHA-256 hex digest that does not contain the code', () => {
    const code = generateApprovalCode();

    const hash = hashApprovalCode(code);

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(code);
    expect(hashApprovalCode(code)).toBe(hash);
  });

  test('matches only the code that the hash was made from', () => {
    const [code, other] = [generateApprovalCode(), generateApprovalCode()];
    const hash = hashApprovalCode(code);

    expect(matchesApprovalCode(code, hash)).toBe(true);
    expect(matchesApprovalCode(other, hash)).toBe(false);
    expect(matchesApprovalCode('', hash)).toBe(false);
  });

  test.each([
    ['empty', ''],
    ['too short', 'ab'],
    ['not hex', 'z'.repeat(64)],
    ['too long', 'a'.repeat(66)]
  ])('does not throw and does not match when the stored hash is %s', (_name, hash) => {
    expect(matchesApprovalCode(generateApprovalCode(), hash)).toBe(false);
  });
});

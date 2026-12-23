import { describe, expect, test } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env.ts';
import { validEnv } from '../helpers.ts';

const without = (name: string): Record<string, string> => {
  const { [name as keyof typeof validEnv]: _removed, ...rest } = validEnv;
  return rest;
};

const problemsOf = (env: Record<string, string | undefined>): readonly string[] => {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  throw new Error('loadConfig did not throw');
};

const BLANK_VALUES = [undefined, '', '   ', ',', ' , ,'] as const;

describe('loadConfig', () => {
  test('returns a typed configuration for valid settings', () => {
    expect(loadConfig(validEnv)).toEqual({
      appEnv: 'dev',
      port: 8080,
      version: 'unknown',
      approvers: { kind: 'users', userIds: ['U0000001'] },
      recipients: { kind: 'allowlist', emails: ['allowed@example.com'] },
      invoiceFilePrefixes: ['VS', 'VG']
    });
  });

  test.each(BLANK_VALUES)('reports the version as unknown when APP_VERSION is %j', value => {
    expect(loadConfig({ ...validEnv, APP_VERSION: value }).version).toBe('unknown');
  });

  test('reports the commit SHA that is set as the version', () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    expect(loadConfig({ ...validEnv, APP_VERSION: sha }).version).toBe(sha);
  });

  test.each([
    ['an email address', 'allowed@example.com'],
    ['a short SHA', '0123456'],
    ['a 39-digit SHA', '0123456789abcdef0123456789abcdef0123456'],
    ['a 41-digit SHA', '0123456789abcdef0123456789abcdef012345678'],
    ['an upper-case 40-digit SHA', '0123456789ABCDEF0123456789ABCDEF01234567']
  ])('refuses an APP_VERSION that is %s, without echoing it', (_label, value) => {
    expect(problemsOf({ ...validEnv, APP_VERSION: value })).toEqual(['APP_VERSION must be a full commit SHA']);
  });

  test('accepts several values with spaces around the commas', () => {
    const config = loadConfig({
      ...validEnv,
      APPROVER_USER_IDS: ' U0000001 , W0000002 ',
      ALLOWED_RECIPIENT_EMAILS: 'A@Example.com, b@example.com'
    });
    expect(config.approvers).toEqual({ kind: 'users', userIds: ['U0000001', 'W0000002'] });
    expect(config.recipients).toEqual({ kind: 'allowlist', emails: ['a@example.com', 'b@example.com'] });
  });

  describe.each(BLANK_VALUES)('when INVOICE_FILE_PREFIXES is %j', value => {
    test('TC-FR-05-10: fails at startup and names the variable', () => {
      const problems = problemsOf({ ...validEnv, INVOICE_FILE_PREFIXES: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('INVOICE_FILE_PREFIXES');
    });
  });

  describe.each(BLANK_VALUES)('when APPROVER_USER_IDS is %j', value => {
    test('TC-FR-07-05: fails at startup and names the variable', () => {
      const problems = problemsOf({ ...validEnv, APPROVER_USER_IDS: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('APPROVER_USER_IDS');
    });
  });

  describe.each(BLANK_VALUES)('when ALLOWED_RECIPIENT_EMAILS is %j and APP_ENV is dev', value => {
    test('TC-NFR-02-03: fails at startup and names the variable', () => {
      const problems = problemsOf({ ...validEnv, ALLOWED_RECIPIENT_EMAILS: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('ALLOWED_RECIPIENT_EMAILS');
    });
  });

  describe.each([undefined, '', 'staging', 'PROD', 'dev '])('when APP_ENV is %j', value => {
    test('TC-NFR-02-03: fails at startup and names the variable', () => {
      const problems = problemsOf({ ...validEnv, APP_ENV: value });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain('APP_ENV');
    });
  });

  test('reports only APP_ENV when nothing is set, because the other rules depend on it', () => {
    const problems = problemsOf({});
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('APP_ENV');
  });

  describe.each(['dev', 'prod'])('allowlist values in %s', appEnv => {
    test.each(['*', '@example.com', 'example.com', 'a@example.com，b@example.com', 'allowed@example.com,wrong-person'])(
      'rejects %j',
      value => {
        const problems = problemsOf({ ...validEnv, APP_ENV: appEnv, ALLOWED_RECIPIENT_EMAILS: value });
        expect(problems).toEqual([expect.stringContaining('ALLOWED_RECIPIENT_EMAILS')]);
      }
    );
  });

  describe('prod allowlist', () => {
    // R1-6: 変数があるのに中身が空なら、黙って制限なしにせず、起動しない
    test.each(['', '   ', ',', ' , ,'])(
      'fails at startup and names the variable when it is set but empty (%j)',
      value => {
        const problems = problemsOf({ ...validEnv, APP_ENV: 'prod', ALLOWED_RECIPIENT_EMAILS: value });
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain('ALLOWED_RECIPIENT_EMAILS');
      }
    );

    test('still restricts to the listed addresses when values are set', () => {
      const config = loadConfig({ ...validEnv, APP_ENV: 'prod', ALLOWED_RECIPIENT_EMAILS: 'Ops@Example.com' });
      expect(config.recipients).toEqual({ kind: 'allowlist', emails: ['ops@example.com'] });
    });

    test('means no restriction only when ALLOWED_RECIPIENT_EMAILS is not set at all', () => {
      const config = loadConfig({ ...without('ALLOWED_RECIPIENT_EMAILS'), APP_ENV: 'prod' });
      expect(config.appEnv).toBe('prod');
      expect(config.recipients).toEqual({ kind: 'unrestricted' });
    });
  });

  describe('approvers', () => {
    test('treats "*" as everyone', () => {
      expect(loadConfig({ ...validEnv, APPROVER_USER_IDS: '*' }).approvers).toEqual({ kind: 'anyone' });
      expect(loadConfig({ ...validEnv, APPROVER_USER_IDS: ' * ' }).approvers).toEqual({ kind: 'anyone' });
    });

    test.each(['*,U0000001', 'u0000001', 'U0000001，U0000002', '＊', 'A0000001', 'U-1'])('rejects %j', value => {
      expect(problemsOf({ ...validEnv, APPROVER_USER_IDS: value })).toEqual([
        expect.stringContaining('APPROVER_USER_IDS')
      ]);
    });
  });

  describe('invoice file prefixes', () => {
    test.each(['vs', '*', 'ＶＳ', 'VS，VG', 'V1', 'VS-'])('rejects %j', value => {
      expect(problemsOf({ ...validEnv, INVOICE_FILE_PREFIXES: value })).toEqual([
        expect.stringContaining('INVOICE_FILE_PREFIXES')
      ]);
    });
  });

  describe('PORT', () => {
    test.each([undefined, '', '  '])('defaults to 8080 when it is %j', value => {
      expect(loadConfig({ ...validEnv, PORT: value }).port).toBe(8080);
    });

    test.each([
      ['3000', 3000],
      ['0', 0],
      ['65535', 65535]
    ])('accepts %s', (value, expected) => {
      expect(loadConfig({ ...validEnv, PORT: value }).port).toBe(expected);
    });

    test.each(['-1', '65536', 'abc', '1.5'])('rejects %j', value => {
      expect(problemsOf({ ...validEnv, PORT: value })).toEqual([expect.stringContaining('PORT')]);
    });
  });

  describe('ConfigError', () => {
    test('lists all invalid variables at once without echoing the configured values', () => {
      const secret = 'private-person@example.org';
      let caught: unknown;
      try {
        loadConfig({
          ...validEnv,
          APPROVER_USER_IDS: 'not-a-user',
          INVOICE_FILE_PREFIXES: 'lower',
          ALLOWED_RECIPIENT_EMAILS: `${secret},wrong-person`
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      const error = caught as ConfigError;
      expect(error.problems).toHaveLength(3);
      const text = `${error.message} ${error.problems.join(' ')}`;
      expect(text).toContain('APPROVER_USER_IDS');
      expect(text).toContain('INVOICE_FILE_PREFIXES');
      expect(text).toContain('ALLOWED_RECIPIENT_EMAILS');
      expect(text).not.toMatch(/private-person|wrong-person|not-a-user|lower/);
      expect(error.name).toBe('ConfigError');
    });
  });
});

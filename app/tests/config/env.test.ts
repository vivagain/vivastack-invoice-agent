import { describe, expect, test } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env.ts';
import { validEnv } from '../helpers.ts';

const validProdEnv = {
  ...validEnv,
  APP_ENV: 'prod',
  GCP_PROJECT_ID: 'vivastack-invoice-prod-000001',
  TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-prod-tasks@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
  TASKS_INTAKE_SA_EMAIL: 'vivastack-invoice-prod-intake@vivastack-invoice-prod-000001.iam.gserviceaccount.com'
} as const;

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
      invoiceFilePrefixes: ['VS', 'VG'],
      gcpProjectId: 'vivastack-invoice-dev-000001',
      gcpRegion: 'asia-northeast1',
      firestoreDatabaseId: 'vivastack-invoice-dev-db',
      cloudTasksSendQueue: 'vivastack-invoice-dev-send',
      tasksInvokerSaEmail: 'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      tasksIntakeSaEmail: 'vivastack-invoice-dev-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      serviceUrl: 'https://invoice-dev.example.com',
      allowedChannelId: 'C0000001',
      slackBotToken: 'xoxb-dummy',
      geminiApiKey: 'dummy-gemini-key-0001',
      driveInvoiceFolderId: 'dummy-folder-id',
      spreadsheetId: 'dummy-spreadsheet-id',
      geminiModel: 'gemini-3.5-flash-lite',
      shareTtlDays: 30,
      gmailCredentials: {
        clientId: 'dummy-client-id.example.com',
        clientSecret: 'dummy-client-secret',
        refreshToken: 'dummy-refresh-token'
      },
      mailSignature: 'Test Org\nSupport'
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

  describe.each(['dev', 'prod'] as const)('allowlist values in %s', appEnv => {
    test.each(['*', '@example.com', 'example.com', 'a@example.com，b@example.com', 'allowed@example.com,wrong-person'])(
      'rejects %j',
      value => {
        const base = appEnv === 'prod' ? validProdEnv : validEnv;
        const problems = problemsOf({ ...base, ALLOWED_RECIPIENT_EMAILS: value });
        expect(problems).toEqual([expect.stringContaining('ALLOWED_RECIPIENT_EMAILS')]);
      }
    );
  });

  describe('prod allowlist', () => {
    // R1-6: 変数があるのに中身が空なら、黙って制限なしにせず、起動しない
    test.each(['', '   ', ',', ' , ,'])(
      'fails at startup and names the variable when it is set but empty (%j)',
      value => {
        const problems = problemsOf({ ...validProdEnv, ALLOWED_RECIPIENT_EMAILS: value });
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain('ALLOWED_RECIPIENT_EMAILS');
      }
    );

    test('still restricts to the listed addresses when values are set', () => {
      const config = loadConfig({
        ...validEnv,
        APP_ENV: 'prod',
        GCP_PROJECT_ID: 'vivastack-invoice-prod-000001',
        TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-prod-tasks@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
        TASKS_INTAKE_SA_EMAIL: 'vivastack-invoice-prod-intake@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
        ALLOWED_RECIPIENT_EMAILS: 'Ops@Example.com'
      });
      expect(config.recipients).toEqual({ kind: 'allowlist', emails: ['ops@example.com'] });
    });

    test('means no restriction only when ALLOWED_RECIPIENT_EMAILS is not set at all', () => {
      const config = loadConfig({
        ...without('ALLOWED_RECIPIENT_EMAILS'),
        APP_ENV: 'prod',
        GCP_PROJECT_ID: 'vivastack-invoice-prod-000001',
        TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-prod-tasks@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
        TASKS_INTAKE_SA_EMAIL: 'vivastack-invoice-prod-intake@vivastack-invoice-prod-000001.iam.gserviceaccount.com'
      });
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
          ALLOWED_RECIPIENT_EMAILS: `${secret},wrong-person`,
          SLACK_BOT_TOKEN: 'secret-bot-token-value',
          GEMINI_API_KEY: 'short'
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigError);
      const error = caught as ConfigError;
      expect(error.problems).toHaveLength(5);
      const text = `${error.message} ${error.problems.join(' ')}`;
      expect(text).toContain('APPROVER_USER_IDS');
      expect(text).toContain('INVOICE_FILE_PREFIXES');
      expect(text).toContain('ALLOWED_RECIPIENT_EMAILS');
      expect(text).toContain('SLACK_BOT_TOKEN');
      expect(text).toContain('GEMINI_API_KEY');
      expect(text).not.toMatch(/private-person|wrong-person|not-a-user|lower|secret-bot-token-value|short/);
      expect(error.name).toBe('ConfigError');
    });
  });

  describe.each([
    'GCP_PROJECT_ID',
    'GCP_REGION',
    'FIRESTORE_DATABASE_ID',
    'CLOUD_TASKS_SEND_QUEUE',
    'TASKS_INVOKER_SA_EMAIL',
    'TASKS_INTAKE_SA_EMAIL',
    'SERVICE_URL',
    'ALLOWED_CHANNEL_ID',
    'SLACK_BOT_TOKEN',
    'GEMINI_API_KEY',
    'DRIVE_INVOICE_FOLDER_ID',
    'SPREADSHEET_ID'
  ] as const)('required Phase 4 variable %s', name => {
    test.each([undefined, '', '   '])('fails at startup when %s is %j', value => {
      const problems = problemsOf({ ...validEnv, [name]: value });
      expect(problems).toContainEqual(expect.stringContaining(name));
    });
  });

  describe('GCP_PROJECT_ID and TASKS_INVOKER_SA_EMAIL', () => {
    test.each([
      'vivastack-invoice-prod-000001',
      'vivastack-invoice-dev-',
      'other-project-dev-000001',
      'vivastack-invoice-dev-UPPER'
    ])('rejects GCP_PROJECT_ID %j when APP_ENV is dev', projectId => {
      const problems = problemsOf({ ...validEnv, GCP_PROJECT_ID: projectId });
      expect(problems).toContainEqual(expect.stringContaining('GCP_PROJECT_ID'));
    });

    test.each([
      'not-an-email',
      'vivastack-invoice-dev-app@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      'vivastack-invoice-dev-tasks@vivastack-invoice-dev-999999.iam.gserviceaccount.com',
      'vivastack-invoice-prod-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      // 受け口のアカウント。本体が受け付けると、受け口から内部の処理をすべて呼べてしまう
      'vivastack-invoice-dev-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      'someone@example.com'
    ])('rejects TASKS_INVOKER_SA_EMAIL %j when outside expected project SA', email => {
      const problems = problemsOf({ ...validEnv, TASKS_INVOKER_SA_EMAIL: email });
      expect(problems).toEqual([expect.stringContaining('TASKS_INVOKER_SA_EMAIL')]);
    });

    test('normalizes uppercase TASKS_INVOKER_SA_EMAIL to lowercase when matching', () => {
      const config = loadConfig({
        ...validEnv,
        TASKS_INVOKER_SA_EMAIL: 'VIVASTACK-INVOICE-DEV-TASKS@vivastack-invoice-dev-000001.iam.gserviceaccount.com'
      });
      expect(config.tasksInvokerSaEmail).toBe(
        'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com'
      );
    });
  });

  describe('TASKS_INTAKE_SA_EMAIL', () => {
    test.each([
      'not-an-email',
      // 本体の呼び出し元と同じアカウント。受け口のアカウントとして認めると、受け口の側の区別がなくなる
      'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      'vivastack-invoice-dev-app@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      'vivastack-invoice-dev-intake@vivastack-invoice-dev-999999.iam.gserviceaccount.com',
      'vivastack-invoice-prod-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
      'vivastack-invoice-dev-intake@vivastack-invoice-prod-000001.iam.gserviceaccount.com',
      'someone@example.com'
    ])('rejects %j when it is not the intake account for GCP_PROJECT_ID', email => {
      const problems = problemsOf({ ...validEnv, TASKS_INTAKE_SA_EMAIL: email });
      expect(problems).toEqual([expect.stringContaining('TASKS_INTAKE_SA_EMAIL')]);
      expect(problems.join()).not.toContain(email);
    });

    test('rejects the prod intake account when APP_ENV is dev, and the dev one when it is prod', () => {
      expect(
        problemsOf({
          ...validEnv,
          TASKS_INTAKE_SA_EMAIL: 'vivastack-invoice-prod-intake@vivastack-invoice-prod-000001.iam.gserviceaccount.com'
        })
      ).toEqual([expect.stringContaining('TASKS_INTAKE_SA_EMAIL')]);
      expect(problemsOf({ ...validProdEnv, TASKS_INTAKE_SA_EMAIL: validEnv.TASKS_INTAKE_SA_EMAIL })).toEqual(
        expect.arrayContaining([expect.stringContaining('TASKS_INTAKE_SA_EMAIL')])
      );
    });

    test('normalizes upper case to lower case when matching', () => {
      const config = loadConfig({ ...validEnv, TASKS_INTAKE_SA_EMAIL: validEnv.TASKS_INTAKE_SA_EMAIL.toUpperCase() });
      expect(config.tasksIntakeSaEmail).toBe(validEnv.TASKS_INTAKE_SA_EMAIL);
    });
  });

  describe('SERVICE_URL', () => {
    test.each([
      'http://invoice-dev.example.com',
      'https://invoice-dev.example.com/',
      'https://invoice-dev.example.com/path',
      'https://invoice-dev.example.com/a/..',
      'https://invoice-dev.example.com\\',
      'https://invoice-dev.example.com/%2e%2e',
      'https://invoice-dev.example.com?query=1',
      'https://invoice-dev.example.com?',
      'https://invoice-dev.example.com#frag',
      'https://invoice-dev.example.com#',
      'https://@invoice-dev.example.com',
      'https://user@invoice-dev.example.com',
      'https://user:pass@invoice-dev.example.com',
      'https://invoice-dev.example.com:443',
      'https://invoice-dev.example.com:8443',
      'https://INVOICE-DEV.example.com',
      'https://invoice-dev.example.com.',
      ' https://invoice-dev.example.com',
      'not-a-url'
    ])('rejects %j', url => {
      expect(problemsOf({ ...validEnv, SERVICE_URL: url })).toEqual([expect.stringContaining('SERVICE_URL')]);
    });
  });

  describe('ALLOWED_CHANNEL_ID and SLACK_BOT_TOKEN', () => {
    test('accepts C and G channel IDs', () => {
      expect(loadConfig({ ...validEnv, ALLOWED_CHANNEL_ID: 'C123ABC' }).allowedChannelId).toBe('C123ABC');
      expect(loadConfig({ ...validEnv, ALLOWED_CHANNEL_ID: 'G123ABC' }).allowedChannelId).toBe('G123ABC');
    });

    test.each(['D123ABC', 'c123ABC', 'C123_ABC'])('rejects channel ID %j', channelId => {
      expect(problemsOf({ ...validEnv, ALLOWED_CHANNEL_ID: channelId })).toEqual([
        expect.stringContaining('ALLOWED_CHANNEL_ID')
      ]);
    });

    test.each(['xoxp-dummy', 'dummy', 'xoxb-', 'xoxb-dummy token'])('rejects bot token %j', token => {
      expect(problemsOf({ ...validEnv, SLACK_BOT_TOKEN: token })).toEqual([expect.stringContaining('SLACK_BOT_TOKEN')]);
    });
  });

  describe('GEMINI_API_KEY', () => {
    test.each(['short-secret', '123456789012345', 'abcd efgh ijkl mnop'])('rejects key %j', value => {
      expect(problemsOf({ ...validEnv, GEMINI_API_KEY: value })).toEqual([expect.stringContaining('GEMINI_API_KEY')]);
    });

    test('trims outer whitespace when value has at least 16 non-space characters', () => {
      const config = loadConfig({ ...validEnv, GEMINI_API_KEY: '  dummy-gemini-key-0001\n' });
      expect(config.geminiApiKey).toBe('dummy-gemini-key-0001');
    });
  });

  test.each(['bad queue', 'queue/name', 'queue_name'])('rejects the send queue name %j', value => {
    expect(problemsOf({ ...validEnv, CLOUD_TASKS_SEND_QUEUE: value })).toEqual([
      'CLOUD_TASKS_SEND_QUEUE must be a valid Cloud Tasks queue name'
    ]);
  });

  test.each([undefined, '', 'bad queue'])('does not need CLOUD_TASKS_QUEUE (only the receiver enqueues): %j', value => {
    const config = loadConfig({ ...validEnv, CLOUD_TASKS_QUEUE: value });
    expect(config).not.toHaveProperty('cloudTasksQueue');
  });

  describe('SLACK_SIGNING_SECRET (only the Slack receiver verifies signatures, since Phase 8)', () => {
    test.each([undefined, '', 'short'])('is not needed, and not checked, when it is %j', value => {
      const config = loadConfig({ ...validEnv, SLACK_SIGNING_SECRET: value });
      expect(config).not.toHaveProperty('slackSigningSecret');
    });
  });

  describe('GEMINI_MODEL', () => {
    test('defaults to gemini-3.5-flash-lite only when undefined', () => {
      expect(loadConfig({ ...validEnv, GEMINI_MODEL: undefined }).geminiModel).toBe('gemini-3.5-flash-lite');
    });

    test('accepts custom model IDs', () => {
      expect(loadConfig({ ...validEnv, GEMINI_MODEL: 'gemini-3.8-flash' }).geminiModel).toBe('gemini-3.8-flash');
    });

    test.each(['', '   ', 'Gemini-3.5', 'gemini..flash', 'gemini-'])('rejects %j', model => {
      expect(problemsOf({ ...validEnv, GEMINI_MODEL: model })).toEqual([expect.stringContaining('GEMINI_MODEL')]);
    });
  });

  describe('SHARE_TTL_DAYS', () => {
    test('defaults to 30 only when undefined', () => {
      expect(loadConfig({ ...validEnv, SHARE_TTL_DAYS: undefined }).shareTtlDays).toBe(30);
    });

    test.each([
      ['1', 1],
      ['365', 365]
    ])('accepts %s', (value, expected) => {
      expect(loadConfig({ ...validEnv, SHARE_TTL_DAYS: value }).shareTtlDays).toBe(expected);
    });

    test.each(['', '   ', '0', '366', '30.5', '030', '-1', 'abc', ' 30 '])('rejects %j', value => {
      expect(problemsOf({ ...validEnv, SHARE_TTL_DAYS: value })).toEqual([expect.stringContaining('SHARE_TTL_DAYS')]);
    });
  });

  describe('MAIL_SIGNATURE (required: a mail without a signature is never sent)', () => {
    test.each([undefined, '', '   ', ' \n \n'])('refuses %j and names only the variable', value => {
      expect(problemsOf({ ...validEnv, MAIL_SIGNATURE: value })).toEqual([expect.stringContaining('MAIL_SIGNATURE')]);
    });

    test('preserves a trimmed multi-line signature', () => {
      expect(loadConfig({ ...validEnv, MAIL_SIGNATURE: '  Test Org\nSupport  ' }).mailSignature).toBe(
        'Test Org\nSupport'
      );
    });
  });

  describe('GMAIL_CREDENTIALS (the JSON of the Secret Manager version)', () => {
    const credentials = (patch: Record<string, unknown>): string =>
      JSON.stringify({ client_id: 'id-1', client_secret: 'secret-1', refresh_token: 'token-1', ...patch });

    test('reads the three items and ignores any other', () => {
      expect(loadConfig({ ...validEnv, GMAIL_CREDENTIALS: credentials({ extra: 'x' }) }).gmailCredentials).toEqual({
        clientId: 'id-1',
        clientSecret: 'secret-1',
        refreshToken: 'token-1'
      });
    });

    test.each([
      ['not set', undefined],
      ['empty', ''],
      ['not JSON', 'client_id=secret-leak'],
      ['a JSON array', '["secret-leak"]'],
      ['a JSON string', '"secret-leak"'],
      ['a missing client_secret', JSON.stringify({ client_id: 'a', refresh_token: 'b' })],
      ['an empty refresh_token', credentials({ refresh_token: '' })],
      ['a refresh_token that is not a string', credentials({ refresh_token: 1 })]
    ])('refuses %s, and names only the variable (no value in the error)', (_name, value) => {
      const problems = problemsOf({ ...validEnv, GMAIL_CREDENTIALS: value });

      expect(problems).toEqual([expect.stringContaining('GMAIL_CREDENTIALS')]);
      expect(problems.join()).not.toContain('secret-leak');
      expect(problems.join()).not.toContain('token-1');
    });
  });
});

import { z } from 'zod';

const DEFAULT_PORT = 8080;
const MAX_PORT = 65535;
const ANYONE = '*';
const UNKNOWN_VERSION = 'unknown';

export type ApproverPolicy = { kind: 'anyone' } | { kind: 'users'; userIds: readonly string[] };
export type RecipientPolicy = { kind: 'unrestricted' } | { kind: 'allowlist'; emails: readonly string[] };

export type Config = Readonly<{
  appEnv: 'dev' | 'prod';
  port: number;
  version: string;
  approvers: ApproverPolicy;
  recipients: RecipientPolicy;
  invoiceFilePrefixes: readonly string[];
}>;

/** 起動時の設定の誤り。problems は変数名と固定の文だけで、設定された値を含まない（NFR-06） */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`invalid configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const splitList = (value: string): string[] =>
  value
    .split(',')
    .map(item => item.trim())
    .filter(item => item !== '');

const list = <T extends z.ZodType<string, string>>(item: T) =>
  z.string().transform(splitList).pipe(z.array(item).min(1));

const approvers = z.union([
  z
    .string()
    .trim()
    .refine(value => value === ANYONE)
    .transform((): ApproverPolicy => ({ kind: 'anyone' })),
  list(z.string().regex(/^[UW][A-Z0-9]+$/)).transform((userIds): ApproverPolicy => ({ kind: 'users', userIds }))
]);

const allowlist = list(z.email().toLowerCase()).transform((emails): RecipientPolicy => ({ kind: 'allowlist', emails }));

const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && splitList(value).length === 0 ? undefined : value;

const common = {
  // 0 なら、空いているポートを OS が選ぶ（テストで使う）
  PORT: z.preprocess(blankToUndefined, z.coerce.number().int().min(0).max(MAX_PORT).default(DEFAULT_PORT)),
  // イメージを作るときに埋め込む commit の SHA。手元では付かない
  APP_VERSION: z.preprocess(
    blankToUndefined,
    z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .default(UNKNOWN_VERSION)
  ),
  APPROVER_USER_IDS: approvers,
  INVOICE_FILE_PREFIXES: list(z.string().regex(/^[A-Z]+$/))
};

const envSchema = z.discriminatedUnion('APP_ENV', [
  z.object({ APP_ENV: z.literal('dev'), ALLOWED_RECIPIENT_EMAILS: allowlist, ...common }),
  z.object({
    APP_ENV: z.literal('prod'),
    // 制限なしは、変数が未設定のときだけ。あるのに空（空白・コンマだけを含む）なら起動しない
    ALLOWED_RECIPIENT_EMAILS: allowlist
      .optional()
      .transform((policy): RecipientPolicy => policy ?? { kind: 'unrestricted' }),
    ...common
  })
]);

const REQUIREMENTS: Readonly<Record<string, string>> = {
  APP_ENV: 'must be "dev" or "prod"',
  PORT: 'must be a port number',
  APP_VERSION: 'must be a full commit SHA',
  APPROVER_USER_IDS: 'must list one or more Slack user IDs, or be "*" to allow everyone',
  ALLOWED_RECIPIENT_EMAILS: 'must list one or more email addresses (may be unset only when APP_ENV is "prod")',
  INVOICE_FILE_PREFIXES: 'must list one or more prefixes of uppercase letters'
};

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    const names = new Set(result.error.issues.map(issue => String(issue.path[0])));
    throw new ConfigError([...names].map(name => `${name} ${REQUIREMENTS[name] ?? 'is invalid'}`));
  }
  const { data } = result;
  return {
    appEnv: data.APP_ENV,
    port: data.PORT,
    version: data.APP_VERSION,
    approvers: data.APPROVER_USER_IDS,
    recipients: data.ALLOWED_RECIPIENT_EMAILS,
    invoiceFilePrefixes: data.INVOICE_FILE_PREFIXES
  };
}

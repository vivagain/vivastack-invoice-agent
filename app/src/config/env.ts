/**
 * @module config/env
 * 環境変数のスキーマ検証と型安全なアプリケーション設定オブジェクトの生成を担う。
 */
import { z } from 'zod';

const DEFAULT_PORT = 8080;
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_SHARE_TTL_DAYS = 30;
const MAX_SHARE_TTL_DAYS = 365;
const MIN_SECRET_LENGTH = 16;
const MAX_PORT = 65535;
const ANYONE = '*';
const UNKNOWN_VERSION = 'unknown';

/** 承認者ポリシー。全員許可（`anyone`）または指定 Slack ユーザー ID 群（`users`）。 */
export type ApproverPolicy = { kind: 'anyone' } | { kind: 'users'; userIds: readonly string[] };

/** 送信先メールアドレスの許可ポリシー。制限なし（`unrestricted`、prod のみ）または許可リスト（`allowlist`）。 */
export type RecipientPolicy = { kind: 'unrestricted' } | { kind: 'allowlist'; emails: readonly string[] };

/** Gmail の OAuth の認証情報（Secret Manager の `gmail-oauth-client` の版。値の JSON は `{ client_id, client_secret, refresh_token }`）。ログ・エラーに出さない。 */
export type GmailCredentials = Readonly<{ clientId: string; clientSecret: string; refreshToken: string }>;

/**
 * 検証済みのアプリケーション起動設定。
 */
export type Config = Readonly<{
  appEnv: 'dev' | 'prod';
  port: number;
  version: string;
  approvers: ApproverPolicy;
  recipients: RecipientPolicy;
  invoiceFilePrefixes: readonly string[];
  gcpProjectId: string;
  gcpRegion: string;
  firestoreDatabaseId: string;
  cloudTasksSendQueue: string;
  tasksInvokerSaEmail: string;
  tasksIntakeSaEmail: string;
  serviceUrl: string;
  allowedChannelId: string;
  slackBotToken: string;
  geminiApiKey: string;
  driveInvoiceFolderId: string;
  spreadsheetId: string;
  geminiModel: string;
  shareTtlDays: number;
  gmailCredentials: GmailCredentials;
  /** メール末尾の署名（必須。空白だけは起動しない）。 */
  mailSignature: string;
}>;

/**
 * 起動時の設定検証失敗を表す例外。
 * `problems` は変数名と固定の説明文のみを含み、設定された秘密値自体は含まない（NFR-06）。
 */
export class ConfigError extends Error {
  /** 検証に失敗した環境変数と要件の説明一覧。 */
  readonly problems: readonly string[];

  /**
   * @param problems - 変数名と要件説明の配列（秘密値を含めないこと）。
   */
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

/** 前後の空白を除いて {@link MIN_SECRET_LENGTH} 字以上で、途中に空白がない秘密の値。 */
export const nonBlankSecret = z
  .string()
  .transform(value => value.trim())
  .refine(value => value.length >= MIN_SECRET_LENGTH && !/\s/.test(value));

const httpsOriginUrl = z.string().refine(raw => {
  if (raw !== raw.trim() || /\s/.test(raw) || raw.includes('@')) {
    return false;
  }
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && raw === url.origin && url.port === '' && !url.hostname.endsWith('.');
  } catch {
    return false;
  }
});

/** 本体と Slack の受け口（`config/receiver-env.ts`）が共通で使う項目。 */
export const sharedFields = {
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
  GCP_REGION: z.string().regex(/^[a-z0-9-]+$/),
  TASKS_INVOKER_SA_EMAIL: z.email().toLowerCase(),
  SERVICE_URL: httpsOriginUrl,
  ALLOWED_CHANNEL_ID: z.string().regex(/^[CG][A-Z0-9]+$/)
} as const;

const common = {
  ...sharedFields,
  // Slack の受け口のアカウント。`/internal/tasks/prepare` と `/internal/tasks/decision` だけを呼べる（`utils/oidc-auth.ts`）。受け口の設定には入らない
  TASKS_INTAKE_SA_EMAIL: z.email().toLowerCase(),
  APPROVER_USER_IDS: approvers,
  INVOICE_FILE_PREFIXES: list(z.string().regex(/^[A-Z]+$/)),
  FIRESTORE_DATABASE_ID: z.string().regex(/^[a-z0-9()-]+$/),
  // 承認の確定の後に、送信のタスクを入れるキュー（`…-send`）。受け口は使わないので、受け口の設定には入らない
  CLOUD_TASKS_SEND_QUEUE: z.string().regex(/^[A-Za-z0-9-]+$/),
  SLACK_BOT_TOKEN: z.string().regex(/^xoxb-[A-Za-z0-9-]+$/),
  GEMINI_API_KEY: nonBlankSecret,
  DRIVE_INVOICE_FOLDER_ID: z.string().regex(/^[A-Za-z0-9_-]+$/),
  SPREADSHEET_ID: z.string().regex(/^[A-Za-z0-9_-]+$/),
  GEMINI_MODEL: z
    .string()
    .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/)
    .default(DEFAULT_GEMINI_MODEL),
  SHARE_TTL_DAYS: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_SHARE_TTL_DAYS))
    .default(DEFAULT_SHARE_TTL_DAYS),
  // 送信するメールの署名。なければ、署名のないメールが取引先に届くので、起動しない
  MAIL_SIGNATURE: z
    .string()
    .transform(value => value.trim())
    .refine(value => value !== ''),
  // JSON の中身は、エラーにも出さない（形が違うときは、変数の名前だけを出す）
  GMAIL_CREDENTIALS: z
    .string()
    .transform((raw, ctx): unknown => {
      try {
        return JSON.parse(raw);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'invalid' });
        return z.NEVER;
      }
    })
    .pipe(
      z.object({ client_id: z.string().min(1), client_secret: z.string().min(1), refresh_token: z.string().min(1) })
    )
    .transform(
      (value): GmailCredentials => ({
        clientId: value.client_id,
        clientSecret: value.client_secret,
        refreshToken: value.refresh_token
      })
    )
};

type AccountField = 'TASKS_INVOKER_SA_EMAIL' | 'TASKS_INTAKE_SA_EMAIL';
type AccountData<Field extends AccountField> = { APP_ENV: string; GCP_PROJECT_ID: string } & Record<Field, string>;

/**
 * サービスアカウントの環境変数が、`APP_ENV` と `GCP_PROJECT_ID` の、指定した役割のアカウントであることを確かめる検査を作る。
 *
 * @param field - 検査する環境変数の名前。
 * @param role - アカウント名の末尾（`tasks` か `intake`）。
 * @returns 合わないときに `field` の問題を足す検査（Zod の `superRefine` 用）。
 */
const checkAccount =
  <Field extends AccountField>(field: Field, role: 'tasks' | 'intake') =>
  (data: AccountData<Field>, ctx: z.RefinementCtx): void => {
    if (!data.GCP_PROJECT_ID.startsWith(`vivastack-invoice-${data.APP_ENV}-`)) return;
    const expectedSa = `vivastack-invoice-${data.APP_ENV}-${role}@${data.GCP_PROJECT_ID}.iam.gserviceaccount.com`;
    if (data[field] !== expectedSa) {
      ctx.addIssue({
        code: 'custom',
        path: [field],
        message: `must match the ${role} service account for GCP_PROJECT_ID`
      });
    }
  };

/**
 * Cloud Tasks の呼び出し元のアカウント（`TASKS_INVOKER_SA_EMAIL`）が、`APP_ENV` と `GCP_PROJECT_ID` のものであることを確かめる検査を作る。
 *
 * @param role - アカウント名の末尾。本体は `tasks`、受け口は `intake`（依頼の受付だけを呼べる）。
 * @returns 合わないときに `TASKS_INVOKER_SA_EMAIL` の問題を足す検査。
 */
export const checkTasksAccount = (role: 'tasks' | 'intake') => checkAccount('TASKS_INVOKER_SA_EMAIL', role);

const envSchema = z
  .discriminatedUnion('APP_ENV', [
    z.object({
      APP_ENV: z.literal('dev'),
      GCP_PROJECT_ID: z.string().regex(/^vivastack-invoice-dev-[a-z0-9-]+$/),
      ALLOWED_RECIPIENT_EMAILS: allowlist,
      ...common
    }),
    z.object({
      APP_ENV: z.literal('prod'),
      GCP_PROJECT_ID: z.string().regex(/^vivastack-invoice-prod-[a-z0-9-]+$/),
      // 制限なしは、変数が未設定のときだけ。あるのに空（空白・コンマだけを含む）なら起動しない
      ALLOWED_RECIPIENT_EMAILS: allowlist
        .optional()
        .transform((policy): RecipientPolicy => policy ?? { kind: 'unrestricted' }),
      ...common
    })
  ])
  .superRefine(checkTasksAccount('tasks'))
  .superRefine(checkAccount('TASKS_INTAKE_SA_EMAIL', 'intake'));

const REQUIREMENTS: Readonly<Record<string, string>> = {
  APP_ENV: 'must be "dev" or "prod"',
  PORT: 'must be a port number',
  APP_VERSION: 'must be a full commit SHA',
  APPROVER_USER_IDS: 'must list one or more Slack user IDs, or be "*" to allow everyone',
  ALLOWED_RECIPIENT_EMAILS: 'must list one or more email addresses (may be unset only when APP_ENV is "prod")',
  INVOICE_FILE_PREFIXES: 'must list one or more prefixes of uppercase letters',
  GCP_PROJECT_ID: 'must match vivastack-invoice-<APP_ENV>-*',
  GCP_REGION: 'must be a valid GCP region',
  FIRESTORE_DATABASE_ID: 'must be a valid Firestore database ID',
  CLOUD_TASKS_QUEUE: 'must be a valid Cloud Tasks queue name',
  CLOUD_TASKS_SEND_QUEUE: 'must be a valid Cloud Tasks queue name',
  TASKS_INVOKER_SA_EMAIL: 'must be the Cloud Tasks caller account of this service for GCP_PROJECT_ID',
  TASKS_INTAKE_SA_EMAIL: 'must be the Slack receiver account (intake) of this environment for GCP_PROJECT_ID',
  SERVICE_URL: 'must be an HTTPS origin URL without trailing slash, path, query, or fragment',
  ALLOWED_CHANNEL_ID: 'must be a Slack channel ID starting with C or G',
  SLACK_BOT_TOKEN: 'must be a Slack bot token starting with xoxb-',
  SLACK_SIGNING_SECRET: 'must be at least 16 non-whitespace characters',
  GEMINI_API_KEY: 'must be at least 16 non-whitespace characters',
  DRIVE_INVOICE_FOLDER_ID: 'must be a valid Google Drive folder ID',
  SPREADSHEET_ID: 'must be a valid Google Spreadsheet ID',
  GEMINI_MODEL: 'must be a valid Gemini model ID',
  SHARE_TTL_DAYS: 'must be an integer between 1 and 365',
  GMAIL_CREDENTIALS: 'must be a JSON object with client_id, client_secret and refresh_token',
  MAIL_SIGNATURE: 'must not be blank'
};

/**
 * Zod の検証エラーを、変数名と固定の説明だけの {@link ConfigError} に変える（値は含めない）。
 *
 * @param error - 環境変数の検証エラー。
 * @returns 変数ごとに 1 件の説明を持つエラー。
 */
export function toConfigError(error: z.ZodError): ConfigError {
  const names = new Set(error.issues.map(issue => String(issue.path[0])));
  return new ConfigError([...names].map(name => `${name} ${REQUIREMENTS[name] ?? 'is invalid'}`));
}

/**
 * 環境変数マップを検証し、アプリケーション設定オブジェクトを返す。
 *
 * @param env - 検証対象の環境変数オブジェクト（通常は `process.env`）。
 * @returns 検証済みの {@link Config} オブジェクト。
 * @throws {ConfigError} 必須項目の欠落または形式・整合性違反がある場合。
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) throw toConfigError(result.error);
  const { data } = result;
  return {
    appEnv: data.APP_ENV,
    port: data.PORT,
    version: data.APP_VERSION,
    approvers: data.APPROVER_USER_IDS,
    recipients: data.ALLOWED_RECIPIENT_EMAILS,
    invoiceFilePrefixes: data.INVOICE_FILE_PREFIXES,
    gcpProjectId: data.GCP_PROJECT_ID,
    gcpRegion: data.GCP_REGION,
    firestoreDatabaseId: data.FIRESTORE_DATABASE_ID,
    cloudTasksSendQueue: data.CLOUD_TASKS_SEND_QUEUE,
    tasksInvokerSaEmail: data.TASKS_INVOKER_SA_EMAIL,
    tasksIntakeSaEmail: data.TASKS_INTAKE_SA_EMAIL,
    serviceUrl: data.SERVICE_URL,
    allowedChannelId: data.ALLOWED_CHANNEL_ID,
    slackBotToken: data.SLACK_BOT_TOKEN,
    geminiApiKey: data.GEMINI_API_KEY,
    driveInvoiceFolderId: data.DRIVE_INVOICE_FOLDER_ID,
    spreadsheetId: data.SPREADSHEET_ID,
    geminiModel: data.GEMINI_MODEL,
    shareTtlDays: data.SHARE_TTL_DAYS,
    gmailCredentials: data.GMAIL_CREDENTIALS,
    mailSignature: data.MAIL_SIGNATURE
  };
}

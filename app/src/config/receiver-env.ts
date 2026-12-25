/**
 * @module config/receiver-env
 * Slack の受け口（`receiver.ts`）の環境変数を検証する。本体の秘密の値（Bot トークン・Gemini・Drive など）は求めない。
 */
import { z } from 'zod';
import { checkTasksAccount, nonBlankSecret, sharedFields, toConfigError } from './env.ts';

/** 検証済みの、受け口の起動設定。 */
export type ReceiverConfig = Readonly<{
  appEnv: 'dev' | 'prod';
  port: number;
  version: string;
  gcpProjectId: string;
  gcpRegion: string;
  cloudTasksQueue: string;
  /** 本体の `/internal/tasks/prepare` と `/internal/tasks/decision` だけを呼べる、受け口専用のアカウント（`…-intake`）。 */
  tasksInvokerSaEmail: string;
  /** タスクを処理する本体の URL（受け口の URL ではない）。 */
  serviceUrl: string;
  allowedChannelId: string;
  slackSigningSecret: string;
}>;

// 署名の検証と依頼の投入は、受け口だけが行う（本体は読まない。Phase 8）
const receiverFields = {
  ...sharedFields,
  CLOUD_TASKS_QUEUE: z.string().regex(/^[A-Za-z0-9-]+$/),
  SLACK_SIGNING_SECRET: nonBlankSecret
} as const;

const receiverSchema = z
  .discriminatedUnion('APP_ENV', [
    z.object({
      APP_ENV: z.literal('dev'),
      GCP_PROJECT_ID: z.string().regex(/^vivastack-invoice-dev-[a-z0-9-]+$/),
      ...receiverFields
    }),
    z.object({
      APP_ENV: z.literal('prod'),
      GCP_PROJECT_ID: z.string().regex(/^vivastack-invoice-prod-[a-z0-9-]+$/),
      ...receiverFields
    })
  ])
  .superRefine(checkTasksAccount('intake'));

/**
 * 環境変数を検証し、受け口の設定を返す。
 *
 * @param env - 検証対象の環境変数（通常は `process.env`）。
 * @returns 検証済みの {@link ReceiverConfig}。
 * @throws {ConfigError} 必須項目の欠落、または形式・整合性の違反がある場合。
 */
export function loadReceiverConfig(env: NodeJS.ProcessEnv): ReceiverConfig {
  const result = receiverSchema.safeParse(env);
  if (!result.success) throw toConfigError(result.error);
  const { data } = result;
  return {
    appEnv: data.APP_ENV,
    port: data.PORT,
    version: data.APP_VERSION,
    gcpProjectId: data.GCP_PROJECT_ID,
    gcpRegion: data.GCP_REGION,
    cloudTasksQueue: data.CLOUD_TASKS_QUEUE,
    tasksInvokerSaEmail: data.TASKS_INVOKER_SA_EMAIL,
    serviceUrl: data.SERVICE_URL,
    allowedChannelId: data.ALLOWED_CHANNEL_ID,
    slackSigningSecret: data.SLACK_SIGNING_SECRET
  };
}

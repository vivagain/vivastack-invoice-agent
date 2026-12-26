/**
 * @module tests/helpers
 * テスト全体で共有するロガーキャプチャユーティリティおよび有効な環境変数フィクスチャを提供する。
 */
import { createLogger, type Logger } from '../src/utils/logger.ts';

/**
 * 出力を配列にためるテスト用ロガーを生成する。1 要素が 1 行（1 件の JSON）に対応する。
 *
 * @returns 生成した {@link Logger} と出力行配列の組。
 */
export function createCapturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger({
    write: line => {
      lines.push(line);
    }
  });
  return { logger, lines };
}

/** `loadConfig` の検証を通過する最小限の `dev` 環境変数フィクスチャ。 */
export const validEnv = {
  APP_ENV: 'dev',
  APPROVER_USER_IDS: 'U0000001',
  ALLOWED_RECIPIENT_EMAILS: 'allowed@example.com',
  INVOICE_FILE_PREFIXES: 'VS,VG',
  GCP_PROJECT_ID: 'vivastack-invoice-dev-000001',
  GCP_REGION: 'asia-northeast1',
  FIRESTORE_DATABASE_ID: 'vivastack-invoice-dev-db',
  CLOUD_TASKS_QUEUE: 'vivastack-invoice-dev-app',
  CLOUD_TASKS_SEND_QUEUE: 'vivastack-invoice-dev-send',
  TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
  TASKS_INTAKE_SA_EMAIL: 'vivastack-invoice-dev-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
  SERVICE_URL: 'https://invoice-dev.example.com',
  ALLOWED_CHANNEL_ID: 'C0000001',
  SLACK_BOT_TOKEN: 'xoxb-dummy',
  SLACK_SIGNING_SECRET: 'test-secret-0000',
  GEMINI_API_KEY: 'dummy-gemini-key-0001',
  DRIVE_INVOICE_FOLDER_ID: 'dummy-folder-id',
  SPREADSHEET_ID: 'dummy-spreadsheet-id',
  GMAIL_CREDENTIALS: JSON.stringify({
    client_id: 'dummy-client-id.example.com',
    client_secret: 'dummy-client-secret',
    refresh_token: 'dummy-refresh-token'
  }),
  MAIL_SIGNATURE: 'Test Org\nSupport'
} as const;

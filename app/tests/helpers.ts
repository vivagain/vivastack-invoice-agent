import { createLogger, type Logger } from '../src/utils/logger.ts';

/** 出力を配列にためるロガー。1 行 = 1 件の JSON */
export function createCapturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = createLogger({
    write: line => {
      lines.push(line);
    }
  });
  return { logger, lines };
}

export const validEnv = {
  APP_ENV: 'dev',
  APPROVER_USER_IDS: 'U0000001',
  ALLOWED_RECIPIENT_EMAILS: 'allowed@example.com',
  INVOICE_FILE_PREFIXES: 'VS,VG',
  GCP_PROJECT_ID: 'vivastack-invoice-dev-000001',
  GCP_REGION: 'asia-northeast1',
  FIRESTORE_DATABASE_ID: 'vivastack-invoice-dev-db',
  CLOUD_TASKS_QUEUE: 'vivastack-invoice-dev-app',
  TASKS_INVOKER_SA_EMAIL: 'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com',
  SERVICE_URL: 'https://invoice-dev.example.com',
  ALLOWED_CHANNEL_ID: 'C0000001',
  SLACK_BOT_TOKEN: 'xoxb-dummy',
  SLACK_SIGNING_SECRET: 'test-secret-0000',
  GEMINI_API_KEY: 'dummy-gemini-key-0001',
  DRIVE_INVOICE_FOLDER_ID: 'dummy-folder-id',
  SPREADSHEET_ID: 'dummy-spreadsheet-id'
} as const;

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
  INVOICE_FILE_PREFIXES: 'VS,VG'
} as const;

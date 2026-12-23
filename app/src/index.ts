import type { AddressInfo } from 'node:net';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config/env.ts';
import { createLogger } from './utils/logger.ts';

const logger = createLogger();

const exitOnCrash = (error: unknown): never => {
  logger.fatal('process.crashed', { error });
  process.exit(1);
};
process.on('uncaughtException', exitOnCrash);
process.on('unhandledRejection', exitOnCrash);

function start(): void {
  const config = loadConfig(process.env);
  const server = createApp(logger, config.version).listen(config.port, error => {
    if (error) return exitOnCrash(error);
    logger.info('server.started', {
      appEnv: config.appEnv,
      port: (server.address() as AddressInfo).port,
      recipientPolicy: config.recipients.kind,
      ...(config.recipients.kind === 'allowlist' && { allowedRecipientCount: config.recipients.emails.length }),
      approverPolicy: config.approvers.kind
    });
  });
  // コンテナの PID 1 には既定のシグナル処理が効かないため、明示して終える
  process.once('SIGTERM', signal => {
    logger.info('server.stopping', { signal });
    server.close();
  });
}

try {
  start();
} catch (error) {
  if (!(error instanceof ConfigError)) exitOnCrash(error);
  else {
    logger.fatal('config.invalid', { problems: error.problems });
    process.exitCode = 1;
  }
}

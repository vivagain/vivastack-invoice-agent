import type { AddressInfo } from 'node:net';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config/env.ts';
import { createInternalPrepareHandler } from './handlers/internal-prepare.ts';
import { createLogger } from './utils/logger.ts';
import { createOidcAuthMiddleware, verifyRuntimeProjectId } from './utils/oidc-auth.ts';

const logger = createLogger();

const exitOnCrash = (error: unknown): never => {
  logger.fatal('process.crashed', { error });
  process.exit(1);
};
process.on('uncaughtException', exitOnCrash);
process.on('unhandledRejection', exitOnCrash);

async function start(): Promise<void> {
  const config = loadConfig(process.env);
  await verifyRuntimeProjectId(config.gcpProjectId, process.env);

  const oidcAuth = createOidcAuthMiddleware({
    audience: config.serviceUrl,
    allowedServiceAccount: config.tasksInvokerSaEmail,
    logger
  });
  const prepareHandler = createInternalPrepareHandler({
    allowedChannelId: config.allowedChannelId,
    logger
  });

  const server = createApp(logger, config.version, undefined, { oidcAuth, prepareHandler }).listen(
    config.port,
    error => {
      if (error) return exitOnCrash(error);
      logger.info('server.started', {
        appEnv: config.appEnv,
        port: (server.address() as AddressInfo).port,
        recipientPolicy: config.recipients.kind,
        ...(config.recipients.kind === 'allowlist' && { allowedRecipientCount: config.recipients.emails.length }),
        approverPolicy: config.approvers.kind
      });
    }
  );
  // コンテナの PID 1 には既定のシグナル処理が効かないため、明示して終える
  process.once('SIGTERM', signal => {
    logger.info('server.stopping', { signal });
    server.close();
  });
}

start().catch((error: unknown) => {
  if (!(error instanceof ConfigError)) exitOnCrash(error);
  else {
    logger.fatal('config.invalid', { problems: error.problems });
    process.exitCode = 1;
  }
});

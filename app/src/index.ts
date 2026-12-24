import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config/env.ts';
import { createInternalPrepareHandler } from './handlers/internal-prepare.ts';
import { createSlackEventsRouter } from './handlers/slack-events.ts';
import { createEventStore, createFirestoreDb } from './services/firestore.ts';
import { createTaskEnqueuer } from './services/tasks.ts';
import { createLogger, type Logger } from './utils/logger.ts';
import { createOidcAuthMiddleware, verifyRuntimeProjectId } from './utils/oidc-auth.ts';

export async function closeResources(closables: readonly (() => Promise<void>)[], logger: Logger): Promise<void> {
  const results = await Promise.allSettled(closables.map(close => close()));
  for (const result of results) {
    if (result.status === 'rejected') {
      logger.error('server.close_failed', { error: result.reason });
    }
  }
}

const defaultLogger = createLogger();

const exitOnCrash = (error: unknown): never => {
  defaultLogger.fatal('process.crashed', { error });
  process.exit(1);
};
process.on('uncaughtException', exitOnCrash);
process.on('unhandledRejection', exitOnCrash);

async function start(): Promise<void> {
  const config = loadConfig(process.env);
  await verifyRuntimeProjectId(config.gcpProjectId, process.env);

  const db = createFirestoreDb(config.gcpProjectId, config.firestoreDatabaseId);
  const eventStore = createEventStore(db);
  const taskEnqueuer = createTaskEnqueuer({
    projectId: config.gcpProjectId,
    location: config.gcpRegion,
    queue: config.cloudTasksQueue,
    serviceUrl: config.serviceUrl,
    serviceAccountEmail: config.tasksInvokerSaEmail
  });

  const slackEventsRouter = createSlackEventsRouter({
    signingSecret: config.slackSigningSecret,
    botToken: config.slackBotToken,
    allowedChannelId: config.allowedChannelId,
    eventStore,
    taskEnqueuer,
    logger: defaultLogger
  });
  const oidcAuth = createOidcAuthMiddleware({
    audience: config.serviceUrl,
    allowedServiceAccount: config.tasksInvokerSaEmail,
    logger: defaultLogger
  });
  const prepareHandler = createInternalPrepareHandler({
    allowedChannelId: config.allowedChannelId,
    logger: defaultLogger
  });

  const server = createApp(
    defaultLogger,
    config.version,
    app => {
      app.use(slackEventsRouter);
    },
    { oidcAuth, prepareHandler }
  ).listen(config.port, error => {
    if (error) return exitOnCrash(error);
    defaultLogger.info('server.started', {
      appEnv: config.appEnv,
      port: (server.address() as AddressInfo).port,
      recipientPolicy: config.recipients.kind,
      ...(config.recipients.kind === 'allowlist' && { allowedRecipientCount: config.recipients.emails.length }),
      approverPolicy: config.approvers.kind
    });
  });
  // コンテナの PID 1 には既定のシグナル処理が効かないため、明示して終える
  process.once('SIGTERM', signal => {
    defaultLogger.info('server.stopping', { signal });
    server.close(async closeError => {
      if (closeError) {
        defaultLogger.error('server.close_failed', { error: closeError });
      }
      await closeResources([() => eventStore.close(), () => taskEnqueuer.close()], defaultLogger);
    });
  });
}

const isMainModule = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  start().catch((error: unknown) => {
    if (!(error instanceof ConfigError)) exitOnCrash(error);
    else {
      defaultLogger.fatal('config.invalid', { problems: error.problems });
      process.exitCode = 1;
    }
  });
}

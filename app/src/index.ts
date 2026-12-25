/**
 * @module index
 * アプリケーションのエントリーポイント。設定読み込み・ランタイム検証・依存初期化・HTTP サーバー起動および SIGTERM によるグレースフルシャットダウンを行う。
 */
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config/env.ts';
import { createInternalPrepareHandler } from './handlers/internal-prepare.ts';
import { createSlackEventsRouter } from './handlers/slack-events.ts';
import { createDriveFolderReader, createReadonlyDriveClient } from './services/drive.ts';
import { createDriveContentHasher } from './services/drive-content.ts';
import { createApprovalStore, createEventStore, createFirestoreDb, createPrepareStore } from './services/firestore.ts';
import { createGeminiExtractor } from './services/gemini.ts';
import { createPrepareService } from './services/prepare-service.ts';
import { createCustomerSheetReader } from './services/sheets.ts';
import { createSlackPoster } from './services/slack-poster.ts';
import { createTaskEnqueuer } from './services/tasks.ts';
import { createLogger, type Logger } from './utils/logger.ts';
import { createInternalOidcAuth, verifyRuntimeProjectId } from './utils/oidc-auth.ts';

/**
 * 登録されたすべてのクリーンアップ関数を並列実行し、失敗したものがあればエラーログに記録する。
 * 一部が失敗しても他のリソースのクローズを継続し、呼び出し元へ例外は伝播しない。
 *
 * @param closables - 終了処理を実行する非同期関数の配列。
 * @param logger - クローズ失敗時の記録に使用するロガー。
 * @returns すべての終了処理が完了したときに解決する Promise。
 */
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
  const prepareStore = createPrepareStore(db);
  const geminiExtractor = createGeminiExtractor({
    apiKey: config.geminiApiKey,
    model: config.geminiModel
  });
  const customerSheetReader = createCustomerSheetReader({
    spreadsheetId: config.spreadsheetId
  });
  const slackPoster = createSlackPoster({
    botToken: config.slackBotToken,
    logger: defaultLogger
  });
  const driveClient = createReadonlyDriveClient();
  const prepareService = createPrepareService({
    prepareStore,
    geminiExtractor,
    customerSheetReader,
    slackPoster,
    driveFolderReader: createDriveFolderReader({ folderId: config.driveInvoiceFolderId, driveClient }),
    driveContentHasher: createDriveContentHasher({ driveClient, logger: defaultLogger }),
    approvalStore: createApprovalStore(db),
    invoiceFilePrefixes: config.invoiceFilePrefixes,
    appEnv: config.appEnv,
    shareTtlDays: config.shareTtlDays,
    mailSignature: config.mailSignature,
    logger: defaultLogger
  });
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
  const { oidcAuth, prepareOidcAuth } = createInternalOidcAuth(config, defaultLogger);
  const prepareHandler = createInternalPrepareHandler({
    allowedChannelId: config.allowedChannelId,
    prepareService,
    logger: defaultLogger
  });

  const server = createApp(
    defaultLogger,
    config.version,
    app => {
      app.use(slackEventsRouter);
    },
    { oidcAuth, prepareOidcAuth, prepareHandler }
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

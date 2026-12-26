/**
 * @module index
 * アプリケーションのエントリーポイント。設定読み込み・ランタイム検証・依存初期化・HTTP サーバー起動および SIGTERM によるグレースフルシャットダウンを行う。
 */
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config/env.ts';
import { createInternalDecisionHandler } from './handlers/internal-decision.ts';
import { createInternalPrepareHandler } from './handlers/internal-prepare.ts';
import { createInternalSendHandler } from './handlers/internal-send.ts';
import { createDecisionService } from './services/decision-service.ts';
import { createDecisionStore } from './services/decision-store.ts';
import { createDriveFolderReader, createReadonlyDriveClient } from './services/drive.ts';
import { createDriveContentHasher } from './services/drive-content.ts';
import { createDriveFileChecker } from './services/drive-files.ts';
import { createDriveShareClient } from './services/drive-share.ts';
import { createApprovalStore, createFirestoreDb, createPrepareStore } from './services/firestore.ts';
import { createGeminiExtractor } from './services/gemini.ts';
import { createGmailClient } from './services/gmail.ts';
import { createPrepareService } from './services/prepare-service.ts';
import { createSendLogWriter } from './services/send-log.ts';
import { createSendService } from './services/send-service.ts';
import { createSendStore } from './services/send-store.ts';
import { createCustomerSheetReader } from './services/sheets.ts';
import { createSlackPoster } from './services/slack-poster.ts';
import { createRestTaskEnqueuer } from './services/tasks-rest.ts';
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

/** 送信のタスクの投入の制限時間。ボタンの操作は受け口が先に 200 を返しているので、受け口（2 秒）より長く待ってよい。 */
const SEND_ENQUEUE_TIMEOUT_MS = 10_000;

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
  const sendLogWriter = createSendLogWriter({ spreadsheetId: config.spreadsheetId, logger: defaultLogger });
  const driveClient = createReadonlyDriveClient();
  const driveContentHasher = createDriveContentHasher({ driveClient, logger: defaultLogger });
  const approvalStore = createApprovalStore(db);
  const prepareService = createPrepareService({
    prepareStore,
    geminiExtractor,
    customerSheetReader,
    slackPoster,
    driveFolderReader: createDriveFolderReader({ folderId: config.driveInvoiceFolderId, driveClient }),
    driveContentHasher,
    approvalStore,
    invoiceFilePrefixes: config.invoiceFilePrefixes,
    appEnv: config.appEnv,
    shareTtlDays: config.shareTtlDays,
    mailSignature: config.mailSignature,
    logger: defaultLogger
  });
  const decisionService = createDecisionService({
    decisionStore: createDecisionStore(db),
    slackPoster,
    enqueueSendTask: createRestTaskEnqueuer({
      projectId: config.gcpProjectId,
      location: config.gcpRegion,
      queue: config.cloudTasksSendQueue,
      serviceUrl: config.serviceUrl,
      serviceAccountEmail: config.tasksInvokerSaEmail,
      timeoutMs: SEND_ENQUEUE_TIMEOUT_MS
    }).enqueueSendTask,
    recordRejection: request => sendLogWriter.record(request, { status: 'REJECTED', note: '' }),
    approvers: config.approvers,
    logger: defaultLogger
  });
  const sendHandler = createInternalSendHandler({
    sendService: createSendService({
      sendStore: createSendStore(db),
      approvalStore,
      driveFileChecker: createDriveFileChecker({
        folderId: config.driveInvoiceFolderId,
        driveClient,
        contentHasher: driveContentHasher
      }),
      driveShare: createDriveShareClient(),
      sendLog: sendLogWriter,
      slackPoster,
      gmail: createGmailClient({ credentials: config.gmailCredentials }),
      appEnv: config.appEnv,
      shareTtlDays: config.shareTtlDays,
      mailSignature: config.mailSignature,
      approvers: config.approvers,
      recipients: config.recipients,
      logger: defaultLogger
    }),
    logger: defaultLogger
  });
  const decisionHandler = createInternalDecisionHandler({
    allowedChannelId: config.allowedChannelId,
    decisionService,
    logger: defaultLogger
  });
  const { oidcAuth, prepareOidcAuth, decisionOidcAuth } = createInternalOidcAuth(config, defaultLogger);
  const prepareHandler = createInternalPrepareHandler({
    allowedChannelId: config.allowedChannelId,
    prepareService,
    logger: defaultLogger
  });

  const server = createApp(defaultLogger, config.version, undefined, {
    oidcAuth,
    prepareOidcAuth,
    prepareHandler,
    decisionOidcAuth,
    decisionHandler,
    sendHandler
  }).listen(config.port, error => {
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
      await closeResources([() => db.terminate()], defaultLogger);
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

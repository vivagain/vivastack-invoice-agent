/**
 * @module receiver/compose
 * 検証済みの設定から、受け口のサーバーと Cloud Tasks のクライアントを組み立てる。
 */
import type { Server } from 'node:http';
import type { ReceiverConfig } from '../config/receiver-env.ts';
import { createRestTaskEnqueuer } from '../services/tasks-rest.ts';
import type { Logger } from '../utils/logger.ts';
import { createReceiverServer } from './server.ts';

/**
 * 受け口を組み立てる（まだ待ち受けず、通信もしない）。
 *
 * @param config - 検証済みの設定。
 * @param logger - 構造化ログの出力先。
 * @param fetchImpl - テストで差し替える fetch。
 * @returns 呼び出し側が `listen` するサーバーと、トークンを先に取り始める関数。
 */
export function composeReceiver(
  config: ReceiverConfig,
  logger: Logger,
  fetchImpl: typeof fetch = fetch
): Readonly<{ server: Server; prefetchToken: () => void }> {
  const { enqueuePrepareTask, enqueueDecisionTask, prefetchToken } = createRestTaskEnqueuer({
    projectId: config.gcpProjectId,
    location: config.gcpRegion,
    queue: config.cloudTasksQueue,
    serviceUrl: config.serviceUrl,
    serviceAccountEmail: config.tasksInvokerSaEmail,
    fetchImpl
  });
  const server = createReceiverServer({
    signingSecret: config.slackSigningSecret,
    allowedChannelId: config.allowedChannelId,
    version: config.version,
    enqueuePrepareTask,
    enqueueDecisionTask,
    logger
  });
  return { server, prefetchToken };
}

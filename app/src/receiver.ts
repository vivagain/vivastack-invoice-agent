/**
 * @module receiver
 * Slack の受け口のエントリーポイント。本体（`index.ts`）と同じイメージで動く、別の Cloud Run サービス。
 * ここから読み込むファイルが増えると、停止した状態からの応答が Slack の 3 秒に間に合わなくなる
 * （上限は `tests/receiver/startup.test.ts` で確かめる）。
 */
import { ConfigError } from './config/env.ts';
import { loadReceiverConfig } from './config/receiver-env.ts';
import { composeReceiver } from './receiver/compose.ts';
import { createLogger } from './utils/logger.ts';

const logger = createLogger();

const exitOnCrash = (error: unknown): never => {
  logger.fatal('process.crashed', { error });
  process.exit(1);
};
process.on('uncaughtException', exitOnCrash);
process.on('unhandledRejection', exitOnCrash);

function start(): void {
  const config = loadReceiverConfig(process.env);
  const { server, prefetchToken } = composeReceiver(config, logger);
  // Cloud Run の中だけ。最初の依頼を待たせないように、起動と並行して取り始める
  if (process.env.K_SERVICE) prefetchToken();
  server.listen(config.port, () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;
    logger.info('server.started', { appEnv: config.appEnv, port });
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

/**
 * @module app
 * Express アプリケーションの組み立てと共通ミドルウェア（ヘルスチェック・内部ルート保護・404・エラーハンドリング）を提供する。
 */
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from 'express';
import type { Logger } from './utils/logger.ts';

const SERVER_ERROR = 500;

/**
 * `/internal` 配下にマウントする認証ミドルウェアおよびタスクハンドラの組。
 */
export type InternalAppRoutes = Readonly<{
  /** Cloud Tasks 等の内部リクエストを検証する OIDC 認証ミドルウェア。 */
  oidcAuth: RequestHandler;
  /** `/internal/tasks/prepare` を処理するリクエストハンドラ。 */
  prepareHandler: RequestHandler;
}>;

const rejectInternalByDefault =
  (logger: Logger): RequestHandler =>
  (_req, res) => {
    logger.warn('oidc.rejected', { status: 401, component: 'oidc' });
    res.status(401).json({ error: 'unauthorized' });
  };

/**
 * リクエストの誤りだと分かるエラーだけを 4xx で返す。外部の API の 401・403・429 も `status` を持つので、
 * `status` だけでは決めない。不正な URL は router が URIError に、本文の誤りは body-parser が `expose` と `type` に印を付ける
 */
function responseStatus(error: unknown): number {
  if (!(error instanceof Error)) return SERVER_ERROR;
  const { status, expose, type } = error as Error & { status?: unknown; expose?: unknown; type?: unknown };
  const isRequestError = error instanceof URIError || (expose === true && typeof type === 'string');
  return isRequestError && typeof status === 'number' && status >= 400 && status < SERVER_ERROR ? status : SERVER_ERROR;
}

/** Express の既定の処理は、エラーのメッセージを標準エラー出力に書く。それを避けて、安全な項目だけを記録する（NFR-06） */
const handleError =
  (logger: Logger): ErrorRequestHandler =>
  (error, _req, res, _next) => {
    const status = responseStatus(error);
    if (status === SERVER_ERROR) logger.error('http.unhandled_error', { error });
    else logger.warn('http.bad_request', { status });
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.status(status).json({ error: status === SERVER_ERROR ? 'internal_error' : 'bad_request' });
  };

/**
 * Express アプリケーションを構築して返す。
 *
 * @param logger - 構造化ログを出力するロガー。
 * @param version - `/health` レスポンスに含めるアプリバージョン。
 * @param addRoutes - Slack 等の追加ルートを登録するコールバック。省略時は何もしない。
 * @param internal - `/internal` 配下の OIDC 認証およびハンドラ設定。省略時は `/internal` を既定拒否（401）する。
 * @returns 設定済みの Express アプリケーションインスタンス。
 */
export function createApp(
  logger: Logger,
  version: string,
  addRoutes: (app: Express) => void = () => {},
  internal?: InternalAppRoutes
): Express {
  const app = express();
  app.disable('x-powered-by');
  // `/healthz` は、Cloud Run の外からの URL では使えないことがある（末尾が z の予約パス）
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', version });
  });
  app.use('/internal', internal?.oidcAuth ?? rejectInternalByDefault(logger));
  addRoutes(app);
  app.use('/internal', express.json({ limit: '64kb' }));
  if (internal) {
    app.post('/internal/tasks/prepare', internal.prepareHandler);
  }
  // Express の既定の 404 は HTML で、パスの中身を写す。ログは足さない（Cloud Run のリクエストのログに残る）
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use(handleError(logger));
  return app;
}

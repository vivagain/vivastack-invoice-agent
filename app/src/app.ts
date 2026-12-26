/**
 * @module app
 * Express アプリケーションの組み立てと共通ミドルウェア（ヘルスチェック・内部ルート保護・404・エラーハンドリング）を提供する。
 */
import express, { type ErrorRequestHandler, type Express, type RequestHandler, type Router } from 'express';
import type { Logger } from './utils/logger.ts';

const SERVER_ERROR = 500;

/**
 * `/internal` 配下にマウントする認証ミドルウェアおよびタスクハンドラの組。
 */
export type InternalAppRoutes = Readonly<{
  /** `/internal` 配下の既定の OIDC 認証ミドルウェア。許可するのは Cloud Tasks のアカウント（`…-tasks`）だけ。 */
  oidcAuth: RequestHandler;
  /** `/internal/tasks/prepare` の 1 ルートだけに付ける OIDC 認証ミドルウェア。`…-tasks` のほかに受け口のアカウントも通す。 */
  prepareOidcAuth: RequestHandler;
  /** `/internal/tasks/prepare` を処理するリクエストハンドラ。 */
  prepareHandler: RequestHandler;
  /** `/internal/tasks/decision` の 1 ルートだけに付ける OIDC 認証ミドルウェア。許可するのは受け口のアカウント（`…-intake`）だけで、`…-tasks` も通さない。 */
  decisionOidcAuth: RequestHandler;
  /** `/internal/tasks/decision`（承認・拒否のボタンの操作）を処理するリクエストハンドラ。 */
  decisionHandler: RequestHandler;
  /** `/internal/tasks/send`（承認が確定した依頼の送信）を処理するリクエストハンドラ。認証は既定の `oidcAuth`（`…-tasks` だけ）で、受け口のアカウントは通らない。 */
  sendHandler: RequestHandler;
}>;

/** 本文の上限。`prepare` は依頼文（4,000 文字）が入る。`decision` は項目が決まった短い JSON。 */
const PREPARE_BODY_LIMIT = '64kb';
const DECISION_BODY_LIMIT = '8kb';
const SEND_BODY_LIMIT = '1kb';

const rejectInternalByDefault =
  (logger: Logger): RequestHandler =>
  (_req, res) => {
    logger.warn('oidc.rejected', { status: 401, component: 'oidc' });
    res.status(401).json({ error: 'unauthorized' });
  };

/**
 * 受け口のアカウントを通す 2 つのルート（`/internal/tasks/prepare`・`/internal/tasks/decision`。どちらも POST）だけを、ルートごとの認証で受けるルーターを作る。
 * 許可はパスの文字列の比較ではなくルートに付けた認証で決める。完全一致にするため、末尾の `/` と大文字小文字を区別する。
 * 一致しないリクエストはここでは何もせず、既定の認証（`…-tasks` だけ）に進む。認証は本文の解析より前に行う。
 * POST 以外は、ルーターを抜ける。抜けないと、Express が OPTIONS に認証の前に 200 を返す。
 *
 * @param internal - ルートごとの認証（`prepareOidcAuth`・`decisionOidcAuth`）とハンドラを持つ設定。
 * @returns `app.use` に渡す、2 つのルートの POST だけを処理するルーター。
 */
function createReceiverRouter(internal: InternalAppRoutes): Router {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.use((req, _res, next) => (req.method === 'POST' ? next() : next('router')));
  router.post(
    '/internal/tasks/prepare',
    internal.prepareOidcAuth,
    express.json({ limit: PREPARE_BODY_LIMIT }),
    internal.prepareHandler
  );
  router.post(
    '/internal/tasks/decision',
    internal.decisionOidcAuth,
    express.json({ limit: DECISION_BODY_LIMIT }),
    internal.decisionHandler
  );
  return router;
}

/**
 * `/internal/tasks/send` の 1 ルート（POST だけ）を作る。他の `/internal` と同じく、既定の認証（`…-tasks` だけ）の後に置き、
 * 受け口のアカウントは通さない。完全一致にするため、末尾の `/` と大文字小文字を区別する。
 */
function createSendRouter(sendHandler: RequestHandler): Router {
  const router = express.Router({ strict: true, caseSensitive: true });
  router.post('/internal/tasks/send', express.json({ limit: SEND_BODY_LIMIT }), sendHandler);
  return router;
}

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
 * @param addRoutes - 追加のルート（Phase 5 の承認など）を登録するコールバック。省略時は何もしない。Slack のイベントは受け口が受けるので、本体には入口がない。
 * @param internal - `/internal` 配下の OIDC 認証およびハンドラ設定。省略時は `/internal` を既定拒否（401）する。
 *   `/internal/tasks/prepare`・`/internal/tasks/decision` 以外（`/internal/tasks/send` を含む）は `internal.oidcAuth`（`…-tasks` だけ）で守る。
 *   `/internal` に共通の本文の解析はない。ルートを足すときは、認証の後に `express.json` を自分で付ける。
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
  // 先に、prepare と decision の 2 ルートだけが、ルートごとの認証で受け口のアカウントを通す。それ以外の `/internal` は、下の既定の認証（既定拒否）に進む
  if (internal) app.use(createReceiverRouter(internal));
  app.use('/internal', internal?.oidcAuth ?? rejectInternalByDefault(logger));
  if (internal) app.use(createSendRouter(internal.sendHandler));
  addRoutes(app);
  // Express の既定の 404 は HTML で、パスの中身を写す。ログは足さない（Cloud Run のリクエストのログに残る）
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  app.use(handleError(logger));
  return app;
}

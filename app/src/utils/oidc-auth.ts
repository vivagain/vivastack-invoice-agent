/**
 * @module utils/oidc-auth
 * Cloud Tasks 等からの内部 HTTP リクエスト向け Google OIDC トークン検証ミドルウェアと、Cloud Run 実行時プロジェクト ID 検証を提供する。
 */
import type { RequestHandler } from 'express';
import { type LoginTicket, OAuth2Client } from 'google-auth-library';
import type { Config } from '../config/env.ts';
import type { Logger } from './logger.ts';

const MAX_ID_TOKEN_LENGTH = 4096;
const JWT_FORMAT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const CERT_FETCH_TIMEOUT_MS = 5_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 8_000;
const METADATA_PROJECT_ID_URL = 'http://metadata.google.internal/computeMetadata/v1/project/project-id';
const METADATA_TIMEOUT_MS = 3_000;

/** Google OIDC ID トークンを検証するベリファイアの最小インターフェース。 */
export type IdTokenVerifier = {
  /** ID トークンと audience を検証して {@link LoginTicket} を返す。 */
  verifyIdToken(options: { idToken: string; audience: string }): Promise<LoginTicket>;
};

/** {@link createOidcAuthMiddleware} に渡す認証設定オプション。 */
export type OidcAuthOptions = Readonly<{
  /** 期待する OIDC `aud` クレーム値（通常はサービスの HTTPS オリジン URL）。 */
  audience: string;
  /** 呼び出しを許可する Google サービスアカウントのメールアドレス（1 つ以上。空だと生成時に例外）。 */
  allowedServiceAccounts: readonly string[];
  /** 認証拒否時の警告記録に使用するロガー。 */
  logger: Logger;
  /** 差し替え用の ID トークン検証器。省略時は Google OAuth2Client を生成する。 */
  verifier?: IdTokenVerifier;
  /** 検証のタイムアウト時間（ミリ秒）。省略時は 8000ms。 */
  verifyTimeoutMs?: number;
}>;

function extractBearerToken(authorization: string | undefined): string | undefined {
  if (!authorization?.startsWith('Bearer ')) return undefined;
  const token = authorization.slice('Bearer '.length);
  if (token.length === 0 || token.length > MAX_ID_TOKEN_LENGTH || !JWT_FORMAT.test(token)) {
    return undefined;
  }
  return token;
}

function rejectOidc(res: Parameters<RequestHandler>[1], logger: Logger, status: 401 | 403): void {
  logger.warn('oidc.rejected', { status, component: 'oidc' });
  res.status(status).json({ error: status === 401 ? 'unauthorized' : 'forbidden' });
}

async function verifyWithTimeout(
  verifier: IdTokenVerifier,
  idToken: string,
  audience: string,
  timeoutMs: number
): Promise<LoginTicket> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      verifier.verifyIdToken({ idToken, audience }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('OIDC verification timed out')), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Google の ID トークンの検証器を作る。証明書の取得結果は検証器の中に保たれるので、複数のミドルウェアで共有する。
 *
 * @returns Google が発行した ID トークンだけを受け付ける検証器。
 */
export function createGoogleIdTokenVerifier(): IdTokenVerifier {
  return new OAuth2Client({
    issuers: GOOGLE_ISSUERS,
    transporterOptions: { timeout: CERT_FETCH_TIMEOUT_MS }
  });
}

/**
 * Cloud Tasks 等からの内部 HTTP リクエストに対し、Google 署名 OIDC トークンを検証するミドルウェアを生成する（NFR-01、既定拒否）。
 * トークン不正・欠落は 401、検証済みでも許可サービスアカウント不一致または email 未検証は 403 を返す。
 * メールアドレスは大文字小文字を区別せずに比べる。
 *
 * @param options - audience・許可サービスアカウント・ロガー等の認証オプション。
 * @returns Express 用の OIDC 認証ミドルウェア。
 * @throws {Error} 許可サービスアカウントが空のとき（誰も通さない設定は起動の誤りなので、起動時に失敗させる）。
 */
export function createOidcAuthMiddleware(options: OidcAuthOptions): RequestHandler {
  if (options.allowedServiceAccounts.length === 0) {
    throw new Error('allowedServiceAccounts must list at least one service account');
  }
  const verifier = options.verifier ?? createGoogleIdTokenVerifier();
  const allowedEmails = new Set(options.allowedServiceAccounts.map(email => email.toLowerCase()));
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;

  return async (req, res, next) => {
    const idToken = extractBearerToken(req.headers.authorization);
    if (!idToken) {
      rejectOidc(res, options.logger, 401);
      return;
    }

    let payload: ReturnType<LoginTicket['getPayload']>;
    try {
      const ticket = await verifyWithTimeout(verifier, idToken, options.audience, verifyTimeoutMs);
      payload = ticket.getPayload();
    } catch {
      rejectOidc(res, options.logger, 401);
      return;
    }

    if (!payload) {
      rejectOidc(res, options.logger, 401);
      return;
    }

    if (
      payload.email_verified !== true ||
      typeof payload.email !== 'string' ||
      !allowedEmails.has(payload.email.toLowerCase())
    ) {
      rejectOidc(res, options.logger, 403);
      return;
    }

    next();
  };
}

/** {@link createInternalOidcAuth} が設定から読む項目。 */
export type InternalOidcAuthConfig = Pick<Config, 'serviceUrl' | 'tasksInvokerSaEmail' | 'tasksIntakeSaEmail'>;

/**
 * `/internal` の認証を、ルートごとの許可アカウントに分けて作る。
 * 既定（`oidcAuth`）は `…-tasks`（`tasksInvokerSaEmail`）だけ。`prepareOidcAuth` は `…-tasks` と `…-intake`（`tasksIntakeSaEmail`）を通す。
 * `decisionOidcAuth` は `…-intake` だけを通す（承認・拒否の操作は受け口だけが投入するので、`…-tasks` は 403）。
 * `prepareOidcAuth`・`decisionOidcAuth` は、`createApp` がそれぞれ `/internal/tasks/prepare`・`/internal/tasks/decision` の 1 ルートだけに付ける。
 * 設定の項目との対応はここだけに置く（呼び出し側は設定をそのまま渡す）。
 *
 * @param config - 本体の URL（`aud`）と 2 つのアカウントを持つ設定。
 * @param logger - 認証拒否時の警告記録に使用するロガー。
 * @param verifier - 差し替え用の検証器。省略時は Google の検証器を 1 つ作り、2 つのミドルウェアで共有する。
 * @returns `createApp` の `internal` に渡す 3 つの認証ミドルウェア。
 */
export function createInternalOidcAuth(
  config: InternalOidcAuthConfig,
  logger: Logger,
  verifier: IdTokenVerifier = createGoogleIdTokenVerifier()
): Readonly<{ oidcAuth: RequestHandler; prepareOidcAuth: RequestHandler; decisionOidcAuth: RequestHandler }> {
  const shared = { audience: config.serviceUrl, logger, verifier };
  return {
    oidcAuth: createOidcAuthMiddleware({ ...shared, allowedServiceAccounts: [config.tasksInvokerSaEmail] }),
    prepareOidcAuth: createOidcAuthMiddleware({
      ...shared,
      allowedServiceAccounts: [config.tasksInvokerSaEmail, config.tasksIntakeSaEmail]
    }),
    decisionOidcAuth: createOidcAuthMiddleware({ ...shared, allowedServiceAccounts: [config.tasksIntakeSaEmail] })
  };
}

/**
 * Cloud Run 実行時（`K_SERVICE` 設定時）に、メタデータサーバーの project-id と起動設定の `GCP_PROJECT_ID` が一致するか確認する。
 * Cloud Run 外（`K_SERVICE` 未設定）では何もせず終了する。
 *
 * @param expectedProjectId - 設定ファイルから読み込んだ期待する GCP プロジェクト ID。
 * @param env - 実行環境判定に使う環境変数マップ。省略時は `process.env`。
 * @param fetchImpl - メタデータサーバー取得に使う fetch 実装（テスト差し替え用）。
 * @returns 検証完了時に解決する Promise。
 * @throws {Error} メタデータサーバーが非 2xx を返した場合、またはプロジェクト ID が不一致の場合。
 */
export async function verifyRuntimeProjectId(
  expectedProjectId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  if (!env.K_SERVICE) return;

  const response = await fetchImpl(METADATA_PROJECT_ID_URL, {
    headers: { 'Metadata-Flavor': 'Google' },
    redirect: 'error',
    signal: AbortSignal.timeout(METADATA_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error('Metadata server returned non-OK status');
  }

  const actualProjectId = (await response.text()).trim();
  if (actualProjectId !== expectedProjectId) {
    throw new Error('Runtime GCP project ID mismatch');
  }
}

/**
 * @module utils/oidc-auth
 * Cloud Tasks 等からの内部 HTTP リクエスト向け Google OIDC トークン検証ミドルウェアと、Cloud Run 実行時プロジェクト ID 検証を提供する。
 */
import type { RequestHandler } from 'express';
import { type LoginTicket, OAuth2Client } from 'google-auth-library';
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
  /** 呼び出しを許可する Google サービスアカウントのメールアドレス。 */
  allowedServiceAccount: string;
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
 * Cloud Tasks 等からの内部 HTTP リクエストに対し、Google 署名 OIDC トークンを検証するミドルウェアを生成する（NFR-01、既定拒否）。
 * トークン不正・欠落は 401、検証済みでも許可サービスアカウント不一致または email 未検証は 403 を返す。
 *
 * @param options - audience・許可サービスアカウント・ロガー等の認証オプション。
 * @returns Express 用の OIDC 認証ミドルウェア。
 */
export function createOidcAuthMiddleware(options: OidcAuthOptions): RequestHandler {
  const verifier =
    options.verifier ??
    new OAuth2Client({
      issuers: GOOGLE_ISSUERS,
      transporterOptions: { timeout: CERT_FETCH_TIMEOUT_MS }
    });
  const expectedEmail = options.allowedServiceAccount.toLowerCase();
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
      payload.email.toLowerCase() !== expectedEmail
    ) {
      rejectOidc(res, options.logger, 403);
      return;
    }

    next();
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

/**
 * @module services/gmail
 * Gmail の API（`@googleapis/gmail`。権限は `gmail.compose` だけ）の部品。差出人のアドレス（`getProfile`）・下書きの作成・取得・送信・削除を行う。
 *
 * - 認証は、Secret Manager の OAuth の認証情報（クライアントとリフレッシュトークン）。アクセストークンの更新は、ライブラリが API の呼び出しの前に行う。
 * - 1 回の呼び出しに 15 秒の上限を付ける（{@link GMAIL_CALL_TIMEOUT_MS}）。ライブラリの自動の再試行は使わない（`retry: false`）。使うと、`drafts.delete`
 *   （DELETE は、既定で 3 回まで再試行される）や `drafts.get`（GET も既定で再試行される）が成功/一時失敗後に再試行される。
 *   トークンの更新の再試行はライブラリの中で行われ、上限（15 秒）の内に収まる。
 * - 失敗は {@link GmailError} に写し直す。ライブラリのエラー（Gaxios）はリクエストのヘッダ（トークン）と本文（宛先・本文）を持つので、メッセージも `cause` も引き継がない。
 */
import { auth, gmail, type gmail_v1 } from '@googleapis/gmail';
import type { GmailCredentials } from '../config/env.ts';
import { isPlainAddress } from '../utils/mime.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import {
  classifyGmailSendFailure,
  GMAIL_CALL_TIMEOUT_MS,
  type GmailClient,
  GmailError,
  type GmailSendFailureClass
} from './gmail-contract.ts';

export { classifyGmailSendFailure, GMAIL_CALL_TIMEOUT_MS, type GmailClient, GmailError, type GmailSendFailureClass };

const TIMEOUT_MESSAGE = 'Gmail request timeout';
/** Gmail の下書き ID・メッセージ ID の形。URL のパスに入るので、素のトークンだけを通す（`.`・`..` はパスを変える）。 */
const GMAIL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** API の各呼び出しに渡す設定。 */
export type GmailCallOptions = Readonly<{ retry: false; timeout: number; signal: AbortSignal }>;

/** テスト差し替え用の Gmail API の最小クライアント型（`gmail({ version: 'v1' })` が合う）。 */
export type GmailApiClient = Readonly<{
  users: Readonly<{
    getProfile: (
      params: { userId: 'me' },
      options: GmailCallOptions
    ) => Promise<{ data: { emailAddress?: string | null | undefined } }>;
    drafts: Readonly<{
      create: (
        params: { userId: 'me'; requestBody: { message: { raw: string } } },
        options: GmailCallOptions
      ) => Promise<{ data: { id?: string | null | undefined } }>;
      get: (
        params: { userId: 'me'; id: string; format: 'minimal' },
        options: GmailCallOptions
      ) => Promise<{ data: { id?: string | null | undefined } }>;
      send: (
        params: { userId: 'me'; requestBody: { id: string } },
        options: GmailCallOptions
      ) => Promise<{ data: { id?: string | null | undefined } }>;
      delete: (params: { userId: 'me'; id: string }, options: GmailCallOptions) => Promise<unknown>;
    }>;
  }>;
}>;

/** {@link createGmailClient} の設定。 */
export type GmailClientOptions = Readonly<{
  credentials: GmailCredentials;
  /** 1 回の呼び出しの上限（ミリ秒、既定 {@link GMAIL_CALL_TIMEOUT_MS}）。 */
  timeoutMs?: number;
  /** テスト用の API クライアント差し替え。 */
  apiClient?: GmailApiClient;
}>;

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const dataRecord = (response: { data?: unknown } | null | undefined): Record<string, unknown> => {
  const data = asRecord(response?.data);
  if (data === undefined) throw new GmailError('failed');
  return data;
};

/** ライブラリのエラーから、HTTP の状態とトークンのエラーコードだけを読む（ほかは読まない）。 */
function toGmailError(error: unknown): GmailError {
  if (error instanceof GmailError) return error;
  const record = asRecord(error);
  const response = asRecord(record?.response);
  const status = typeof response?.status === 'number' ? response.status : undefined;
  const oauthCode = asRecord(response?.data)?.error;
  if (oauthCode === 'invalid_grant' || record?.message === 'invalid_grant' || status === 401) {
    return new GmailError('auth_expired', status);
  }
  return new GmailError(status === 404 ? 'not_found' : 'failed', status);
}

/**
 * Gmail の部品 {@link GmailClient} を生成する。
 *
 * @param options - 認証情報・上限・API クライアントの差し替え。
 * @returns {@link GmailClient} の実装。
 */
export function createGmailClient(options: GmailClientOptions): GmailClient {
  const { credentials, timeoutMs = GMAIL_CALL_TIMEOUT_MS } = options;
  const api: GmailApiClient = options.apiClient ?? createApiClient(credentials);

  /** 時間の上限を付けて 1 回だけ呼び、失敗は {@link GmailError} に写す。 */
  const call = async <T>(run: (callOptions: GmailCallOptions) => Promise<T>): Promise<T> => {
    try {
      return await runWithTimeout(timeoutMs, TIMEOUT_MESSAGE, signal =>
        run({ retry: false, timeout: timeoutMs, signal })
      );
    } catch (error) {
      throw toGmailError(error);
    }
  };

  const assertGmailId = (id: unknown): string => {
    if (typeof id !== 'string' || !GMAIL_ID_PATTERN.test(id)) throw new GmailError('failed');
    return id;
  };

  return {
    async getSenderAddress() {
      const response = await call(callOptions => api.users.getProfile({ userId: 'me' }, callOptions));
      const address = dataRecord(response).emailAddress;
      if (typeof address !== 'string' || !isPlainAddress(address)) throw new GmailError('failed');
      return address;
    },
    async createDraft(raw) {
      const response = await call(callOptions =>
        api.users.drafts.create({ userId: 'me', requestBody: { message: { raw } } }, callOptions)
      );
      return assertGmailId(dataRecord(response).id);
    },
    async getDraft(draftId) {
      const id = assertGmailId(draftId);
      const response = await call(callOptions =>
        api.users.drafts.get({ userId: 'me', id, format: 'minimal' }, callOptions)
      );
      const fetchedId = assertGmailId(dataRecord(response).id);
      if (fetchedId !== id) throw new GmailError('failed');
      return fetchedId;
    },
    async sendDraft(draftId) {
      const id = assertGmailId(draftId);
      const response = await call(callOptions =>
        api.users.drafts.send({ userId: 'me', requestBody: { id } }, callOptions)
      );
      return assertGmailId(dataRecord(response).id);
    },
    async deleteDraft(draftId) {
      const id = assertGmailId(draftId);
      await call(callOptions => api.users.drafts.delete({ userId: 'me', id }, callOptions));
    }
  };
}

/**
 * ライブラリのクライアントを、最小の {@link GmailApiClient} に包む。呼び出しごとの薄い関数で包むので、ライブラリの型と食い違えば型検査で見つかる
 * （キャストしない）。実体の組み立てと、`gmail-library.test.ts`（偽のサーバーに向けた実ライブラリ）が、同じこの関数を通る。
 *
 * @param api - `gmail({ version: 'v1', ... })` が返すクライアント。
 * @returns 5 つの呼び出し（`getProfile`・`drafts.create`・`drafts.get`・`drafts.send`・`drafts.delete`）だけを持つクライアント。
 */
export const wrapGmailApi = (api: gmail_v1.Gmail): GmailApiClient => ({
  users: {
    getProfile: (params, options) => api.users.getProfile(params, options),
    drafts: {
      create: (params, options) => api.users.drafts.create(params, options),
      get: (params, options) => api.users.drafts.get(params, options),
      send: (params, options) => api.users.drafts.send(params, options),
      delete: (params, options) => api.users.drafts.delete(params, options)
    }
  }
});

/** 本物の Gmail の API クライアント（リフレッシュトークンから、アクセストークンをライブラリが更新する）。 */
function createApiClient(credentials: GmailCredentials): GmailApiClient {
  const oauth = new auth.OAuth2({ clientId: credentials.clientId, clientSecret: credentials.clientSecret });
  oauth.setCredentials({ refresh_token: credentials.refreshToken });
  return wrapGmailApi(gmail({ version: 'v1', auth: oauth }));
}

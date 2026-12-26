/**
 * @module services/drive-share
 * Google Drive API（`@googleapis/drive`、`drive` スコープ）の最小の公開・解除部品。
 * `permissions.list`・`permissions.create`・`permissions.delete` のみを使用し、ファイルの更新・削除は行わない。
 *
 * - 1 ファイルの権限操作は直列に行う。自動の再試行は無効（`retry: false`）とし、1 回の呼び出しに 15 秒の上限（{@link DRIVE_SHARE_CALL_TIMEOUT_MS}）を付ける。
 * - 解除の成功は、`permissions.list` が成功し `anyone` 権限がないことで判定する（`permissions.delete` の 404 だけでは成功にしない）。
 * - 失敗は {@link DriveShareError} に写し直し、メッセージ・`cause`・ファイル ID・権限 ID・URL・トークンを残さない（NFR-06）。
 */
import { auth, drive, type drive_v3 } from '@googleapis/drive';
import { z } from 'zod';
import { runWithTimeout } from '../utils/timeout.ts';
import {
  DRIVE_SHARE_CALL_TIMEOUT_MS,
  type DriveAnyonePermission,
  type DriveShareClient,
  DriveShareError
} from './drive-share-contract.ts';

export { DRIVE_SHARE_CALL_TIMEOUT_MS, type DriveAnyonePermission, type DriveShareClient, DriveShareError };

/** Google Drive 読み書き OAuth スコープ（`permissions.create`・`delete` に必要）。 */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

const TIMEOUT_MESSAGE = 'Drive share request timeout';
const LIST_FIELDS = 'nextPageToken, permissions(id, type, role, allowFileDiscovery)';
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PERMISSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FORBIDDEN = 403;
const NOT_FOUND = 404;

/** 403 のうち、待てば直る利用の制限。 */
const LIMIT_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'sharingRateLimitExceeded',
  'dailyLimitExceeded',
  'quotaExceeded'
]);

const errorBodySchema = z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })) }) });
const driveErrorSchema = z.object({
  status: z.number().optional(),
  message: z.string().catch(''),
  response: z.object({ status: z.number().optional(), data: z.unknown() }).optional().catch(undefined)
});

/** API の各呼び出しに渡す設定。 */
export type DriveShareCallOptions = Readonly<{ retry: false; timeout: number; signal: AbortSignal }>;

/** テスト差し替え用の Drive `permissions` 最小クライアント型（ファイル操作は含めない）。 */
export type DrivePermissionsClient = Readonly<{
  permissions: Readonly<{
    list: (
      params: { fileId: string; fields: string; pageSize: number; pageToken?: string },
      options: DriveShareCallOptions
    ) => Promise<{
      data: {
        permissions?: unknown[] | null | undefined;
        nextPageToken?: string | null | undefined;
      };
    }>;
    create: (
      params: {
        fileId: string;
        fields: string;
        requestBody: { type: 'anyone'; role: 'reader'; allowFileDiscovery: false };
      },
      options: DriveShareCallOptions
    ) => Promise<{ data: { id?: string | null | undefined } }>;
    delete: (params: { fileId: string; permissionId: string }, options: DriveShareCallOptions) => Promise<unknown>;
  }>;
}>;

/** {@link createDriveShareClient} の設定。 */
export type DriveShareClientOptions = Readonly<{
  /** 1 回の呼び出しの上限（ミリ秒、既定 {@link DRIVE_SHARE_CALL_TIMEOUT_MS}）。 */
  timeoutMs?: number;
  /** テスト用の Drive クライアント差し替え。 */
  driveClient?: DrivePermissionsClient;
}>;

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** ライブラリのエラーから、HTTP の状態と Drive のエラー理由だけを読む（値やメッセージは引き継がない）。 */
function toDriveShareError(error: unknown): DriveShareError {
  if (error instanceof DriveShareError) return error;
  const parsed = driveErrorSchema.safeParse(error);
  if (!parsed.success) return new DriveShareError('failed');
  const status = parsed.data.status ?? parsed.data.response?.status;
  if (status === NOT_FOUND) return new DriveShareError('not_found', status);
  if (status === FORBIDDEN) {
    const rawData = parsed.data.response?.data;
    const parsedData = typeof rawData === 'string' ? parseJson(rawData) : rawData;
    const bodyFromData = errorBodySchema.safeParse(parsedData);
    const body = bodyFromData.success ? bodyFromData : errorBodySchema.safeParse(parseJson(parsed.data.message));
    const reasons = body.success ? body.data.error.errors.map(e => e.reason) : [];
    const kind = reasons.some(reason => LIMIT_REASONS.has(reason)) ? 'failed' : 'forbidden';
    return new DriveShareError(kind, status);
  }
  return new DriveShareError('failed', status);
}

/** `permissions.list` の 1 要素が `anyone` なら {@link DriveAnyonePermission} として返す。 */
function toAnyonePermission(entry: unknown): DriveAnyonePermission | undefined {
  if (typeof entry !== 'object' || entry === null) throw new DriveShareError('failed');
  const { id, type, role, allowFileDiscovery } = entry as Record<string, unknown>;
  if (typeof type !== 'string') throw new DriveShareError('failed');
  if (type !== 'anyone') return undefined;
  if (typeof id !== 'string' || !PERMISSION_ID_PATTERN.test(id)) throw new DriveShareError('failed');
  return {
    id,
    ...(typeof role === 'string' && { role }),
    ...(typeof allowFileDiscovery === 'boolean' && { allowFileDiscovery })
  };
}

/**
 * ライブラリのクライアントを、最小の {@link DrivePermissionsClient} に包む。キャストは使わない。
 *
 * @param api - `drive({ version: 'v3', ... })` が返すクライアント。
 * @returns `permissions.list`・`create`・`delete` だけを持つクライアント。
 */
export const wrapDrivePermissionsApi = (api: drive_v3.Drive): DrivePermissionsClient => ({
  permissions: {
    list: (params, options) => api.permissions.list(params, options),
    create: (params, options) => api.permissions.create(params, options),
    delete: (params, options) => api.permissions.delete(params, options)
  }
});

/** 共有操作用の Drive API クライアントを生成する。 */
export const createShareDriveApiClient = (): DrivePermissionsClient =>
  wrapDrivePermissionsApi(drive({ version: 'v3', auth: new auth.GoogleAuth({ scopes: [DRIVE_SCOPE] }) }));

/**
 * Google Drive の公開・解除サービス {@link DriveShareClient} を生成する。
 *
 * @param options - タイムアウト・クライアント差し替え設定。
 * @returns {@link DriveShareClient} の実装。
 */
export function createDriveShareClient(options: DriveShareClientOptions = {}): DriveShareClient {
  const timeoutMs = options.timeoutMs ?? DRIVE_SHARE_CALL_TIMEOUT_MS;
  const api = options.driveClient ?? createShareDriveApiClient();

  const call = async <T>(
    run: (callOptions: DriveShareCallOptions) => Promise<T>,
    callTimeoutMs = timeoutMs
  ): Promise<T> => {
    try {
      return await runWithTimeout(callTimeoutMs, TIMEOUT_MESSAGE, signal =>
        run({ retry: false, timeout: callTimeoutMs, signal })
      );
    } catch (error) {
      throw toDriveShareError(error);
    }
  };

  const assertFileId = (fileId: string): void => {
    if (!FILE_ID_PATTERN.test(fileId)) throw new DriveShareError('failed');
  };

  async function listAnyone(fileId: string): Promise<readonly DriveAnyonePermission[]> {
    assertFileId(fileId);
    const anyone: DriveAnyonePermission[] = [];
    const deadline = Date.now() + timeoutMs;
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) throw new DriveShareError('failed');
      const response = await call(
        callOptions =>
          api.permissions.list(
            { fileId, fields: LIST_FIELDS, pageSize: PAGE_SIZE, ...(pageToken !== undefined && { pageToken }) },
            callOptions
          ),
        remainingMs
      );
      if (!isRecord(response) || !isRecord(response.data)) throw new DriveShareError('failed');
      const { data } = response;
      if (!Array.isArray(data.permissions)) throw new DriveShareError('failed');
      for (const entry of data.permissions) {
        const perm = toAnyonePermission(entry);
        if (perm !== undefined) anyone.push(perm);
      }
      if (data.nextPageToken === undefined || data.nextPageToken === null || data.nextPageToken === '') {
        return anyone;
      }
      if (typeof data.nextPageToken !== 'string' || seenTokens.has(data.nextPageToken)) {
        throw new DriveShareError('failed');
      }
      seenTokens.add(data.nextPageToken);
      pageToken = data.nextPageToken;
    }
    throw new DriveShareError('failed');
  }

  async function publish(fileId: string): Promise<void> {
    assertFileId(fileId);
    const response = await call(callOptions =>
      api.permissions.create(
        {
          fileId,
          fields: 'id',
          requestBody: { type: 'anyone', role: 'reader', allowFileDiscovery: false }
        },
        callOptions
      )
    );
    if (!isRecord(response) || !isRecord(response.data)) throw new DriveShareError('failed');
    if (typeof response.data.id !== 'string' || !PERMISSION_ID_PATTERN.test(response.data.id)) {
      throw new DriveShareError('failed');
    }
  }

  async function unpublish(fileId: string): Promise<void> {
    assertFileId(fileId);
    const initial = await listAnyone(fileId);
    if (initial.length === 0) return;

    let firstFailure: DriveShareError | undefined;
    for (const perm of initial) {
      try {
        await call(callOptions => api.permissions.delete({ fileId, permissionId: perm.id }, callOptions));
      } catch (error) {
        const shareError = error instanceof DriveShareError ? error : toDriveShareError(error);
        if (shareError.kind === 'not_found') continue;
        if (firstFailure === undefined || (firstFailure.kind === 'forbidden' && shareError.kind === 'failed')) {
          firstFailure = shareError;
        }
      }
    }
    if (firstFailure !== undefined) throw firstFailure;

    const remaining = await listAnyone(fileId);
    if (remaining.length > 0) throw new DriveShareError('failed');
  }

  return { listAnyone, publish, unpublish };
}

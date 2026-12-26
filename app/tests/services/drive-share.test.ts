/**
 * @module tests/services/drive-share
 * Drive の共有（`listAnyone`・`publish`・`unpublish`）を、API の代役でテストする。
 * `permissions.list`・`create`・`delete` のみを使うこと、解除の成功は `permissions.list` で `anyone` がないことで決めること、
 * 403 の分類（権限不足は `forbidden`、利用の制限は `failed`）、`retry: false` と時間切れ、NFR-06（値やファイル ID をエラーに出さない）を確かめる。
 */
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createDriveShareClient,
  DRIVE_SHARE_CALL_TIMEOUT_MS,
  type DrivePermissionsClient,
  DriveShareError
} from '../../src/services/drive-share.ts';
import { toSafeError } from '../../src/utils/sanitize.ts';

function apiError(
  status: number | undefined,
  extra: { reason?: string; message?: string; viaMessageJson?: boolean; rawData?: unknown } = {}
): Error {
  const errorBody = extra.reason ? { error: { errors: [{ reason: extra.reason }] } } : {};
  const message = extra.viaMessageJson
    ? JSON.stringify(errorBody)
    : (extra.message ?? 'Drive failed for file-secret-id https://drive.google.com/file/d/secret');
  const data = extra.rawData !== undefined ? extra.rawData : extra.viaMessageJson ? undefined : errorBody;
  return Object.assign(new Error(message), {
    config: { headers: { Authorization: 'Bearer ya29.secret-token' } },
    ...(status !== undefined && {
      status,
      response: { status, data }
    })
  });
}

function setup(
  behavior: {
    list?: (callIndex: number) => Promise<unknown>;
    create?: () => Promise<unknown>;
    delete?: (permissionId: string) => Promise<unknown>;
  } = {}
) {
  const calls: { list: unknown[]; create: unknown[]; delete: unknown[] } = { list: [], create: [], delete: [] };
  let listCount = 0;
  const permissions = new Proxy(
    {
      list: async (params: unknown, options: unknown) => {
        calls.list.push({ params, options });
        return (behavior.list ? await behavior.list(listCount++) : { data: { permissions: [] } }) as never;
      },
      create: async (params: unknown, options: unknown) => {
        calls.create.push({ params, options });
        return (behavior.create ? await behavior.create() : { data: { id: 'anyoneWithLink' } }) as never;
      },
      delete: async (params: { fileId: string; permissionId: string }, options: unknown) => {
        calls.delete.push({ params, options });
        return (behavior.delete ? await behavior.delete(params.permissionId) : {}) as never;
      }
    },
    {
      get: (target, prop) => {
        if (prop === 'list' || prop === 'create' || prop === 'delete') return target[prop];
        throw new Error(`Forbidden Drive permissions operation: ${String(prop)}`);
      }
    }
  );
  const driveClient = new Proxy(
    { permissions },
    {
      get: (target, prop) => {
        if (prop === 'permissions') return target.permissions;
        throw new Error(`Forbidden Drive resource: ${String(prop)}`);
      }
    }
  ) as unknown as DrivePermissionsClient;
  return { share: createDriveShareClient({ driveClient }), calls };
}

describe('listAnyone', () => {
  test('returns only anyone permissions (including inherited ones), paginating with pageSize 100 and retry: false', async () => {
    vi.useFakeTimers();
    try {
      const s = setup({
        list: async index =>
          index === 0
            ? {
                data: {
                  nextPageToken: 'page-2',
                  permissions: [
                    { id: 'u1', type: 'user', role: 'owner' },
                    { id: 'anyoneWithLink', type: 'anyone', role: 'reader', allowFileDiscovery: false }
                  ]
                }
              }
            : {
                data: {
                  permissions: [{ id: 'anyoneInherited', type: 'anyone', role: 'reader', allowFileDiscovery: true }]
                }
              }
      });

      const list = await s.share.listAnyone('file-1');

      expect(list).toEqual([
        { id: 'anyoneWithLink', role: 'reader', allowFileDiscovery: false },
        { id: 'anyoneInherited', role: 'reader', allowFileDiscovery: true }
      ]);
      expect(s.calls.list).toEqual([
        {
          params: {
            fileId: 'file-1',
            fields: 'nextPageToken, permissions(id, type, role, allowFileDiscovery)',
            pageSize: 100
          },
          options: { retry: false, timeout: DRIVE_SHARE_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
        },
        {
          params: {
            fileId: 'file-1',
            fields: 'nextPageToken, permissions(id, type, role, allowFileDiscovery)',
            pageSize: 100,
            pageToken: 'page-2'
          },
          options: { retry: false, timeout: DRIVE_SHARE_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
        }
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('rejects an invalid fileId without calling Drive', async () => {
    const s = setup();

    await expect(s.share.listAnyone('../other')).rejects.toMatchObject({ kind: 'failed' });
    expect(s.calls.list).toEqual([]);
  });

  test('rejects malformed permissions response', async () => {
    const s = setup({ list: async () => ({ data: { permissions: [{ type: 'anyone' }] } }) });

    await expect(s.share.listAnyone('file-1')).rejects.toMatchObject({ kind: 'failed' });
  });

  test('rejects null or non-object list response data', async () => {
    const s = setup({ list: async () => ({ data: null }) });

    await expect(s.share.listAnyone('file-1')).rejects.toMatchObject({ kind: 'failed' });
  });

  test('rejects non-string or cyclic nextPageToken', async () => {
    const nonString = setup({
      list: async () => ({ data: { permissions: [], nextPageToken: 123 } })
    });
    await expect(nonString.share.listAnyone('file-1')).rejects.toMatchObject({ kind: 'failed' });

    const cyclic = setup({
      list: async () => ({ data: { permissions: [], nextPageToken: 'same-token' } })
    });
    await expect(cyclic.share.listAnyone('file-1')).rejects.toMatchObject({ kind: 'failed' });
    expect(cyclic.calls.list).toHaveLength(2);
  });

  test('enforces total timeoutMs budget across paginated listAnyone calls', async () => {
    vi.useFakeTimers();
    try {
      const listCalls: { params: unknown; options: { timeout: number } }[] = [];
      const share = createDriveShareClient({
        driveClient: {
          permissions: {
            list: (params, options) => {
              listCalls.push({ params, options });
              return (
                listCalls.length === 1
                  ? new Promise(resolve =>
                      setTimeout(() => resolve({ data: { permissions: [], nextPageToken: 'p2' } }), 60)
                    )
                  : new Promise<never>(() => {})
              ) as never;
            },
            create: async () => ({ data: { id: 'a' } }),
            delete: async () => ({})
          }
        },
        timeoutMs: 100
      });

      const result = share.listAnyone('file-1').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(100);
      expect(await result).toMatchObject({ kind: 'failed' });
      expect(listCalls[1]?.options.timeout).toBeLessThanOrEqual(40);

      // Stops before calling page 2 when page 1 exhausts the full timeout budget
      const singlePageCalls: number[] = [];
      const exhausted = createDriveShareClient({
        driveClient: {
          permissions: {
            list: () => {
              singlePageCalls.push(Date.now());
              return new Promise(resolve =>
                setTimeout(() => resolve({ data: { permissions: [], nextPageToken: 'p2' } }), 100)
              ) as never;
            },
            create: async () => ({ data: { id: 'a' } }),
            delete: async () => ({})
          }
        },
        timeoutMs: 100
      });
      const exhaustedResult = exhausted.listAnyone('file-1').catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(100);
      expect(await exhaustedResult).toMatchObject({ kind: 'failed' });
      expect(singlePageCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('publish', () => {
  test('creates an anyone/reader permission with allowFileDiscovery: false and retry: false', async () => {
    const s = setup();

    await s.share.publish('file-1');

    expect(s.calls.create).toEqual([
      {
        params: {
          fileId: 'file-1',
          fields: 'id',
          requestBody: { type: 'anyone', role: 'reader', allowFileDiscovery: false }
        },
        options: { retry: false, timeout: DRIVE_SHARE_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
      }
    ]);
  });

  test('rejects response without permission id', async () => {
    const s = setup({ create: async () => ({ data: {} }) });

    await expect(s.share.publish('file-1')).rejects.toMatchObject({ kind: 'failed' });
  });

  test('rejects null data or invalid permission id format', async () => {
    const empty = setup({ create: async () => ({ data: null }) });
    await expect(empty.share.publish('file-1')).rejects.toMatchObject({ kind: 'failed' });

    const invalidId = setup({ create: async () => ({ data: { id: '../bad-id' } }) });
    await expect(invalidId.share.publish('file-1')).rejects.toMatchObject({ kind: 'failed' });
  });
});

describe('unpublish', () => {
  test('succeeds without calling delete when permissions.list already shows no anyone permission', async () => {
    const s = setup({ list: async () => ({ data: { permissions: [{ id: 'u1', type: 'user' }] } }) });

    await s.share.unpublish('file-1');

    expect(s.calls.list).toHaveLength(1);
    expect(s.calls.delete).toEqual([]);
  });

  test('deletes anyone permissions serially and confirms removal by calling permissions.list again', async () => {
    const order: string[] = [];
    const s = setup({
      list: async index => {
        order.push(`list-${index}`);
        return index === 0
          ? {
              data: {
                permissions: [
                  { id: 'anyone-1', type: 'anyone', role: 'reader' },
                  { id: 'anyone-2', type: 'anyone', role: 'reader' }
                ]
              }
            }
          : { data: { permissions: [] } };
      },
      delete: async id => {
        order.push(`delete-${id}`);
        return {};
      }
    });

    await s.share.unpublish('file-1');

    expect(order).toEqual(['list-0', 'delete-anyone-1', 'delete-anyone-2', 'list-1']);
  });

  test('when delete returns 404, decides only from the confirming permissions.list (empty passes, non-empty fails)', async () => {
    const ok = setup({
      list: async index =>
        index === 0 ? { data: { permissions: [{ id: 'anyone-1', type: 'anyone' }] } } : { data: { permissions: [] } },
      delete: async () => Promise.reject(apiError(404))
    });
    await ok.share.unpublish('file-1');
    expect(ok.calls.list).toHaveLength(2);

    const stillPublic = setup({
      list: async () => ({ data: { permissions: [{ id: 'anyone-1', type: 'anyone' }] } }),
      delete: async () => Promise.reject(apiError(404))
    });
    await expect(stillPublic.share.unpublish('file-1')).rejects.toMatchObject({ kind: 'failed' });
  });

  test('tries remaining anyone permissions before throwing when one delete returns 403', async () => {
    const s = setup({
      list: async () => ({
        data: {
          permissions: [
            { id: 'inherited-1', type: 'anyone' },
            { id: 'direct-1', type: 'anyone' }
          ]
        }
      }),
      delete: async id => {
        if (id === 'inherited-1') throw apiError(403, { reason: 'cannotDeletePermission' });
        return {};
      }
    });

    await expect(s.share.unpublish('file-1')).rejects.toMatchObject({ kind: 'forbidden', status: 403 });
    expect(s.calls.delete).toHaveLength(2);
  });

  test('prefers failed over forbidden when deleting multiple anyone permissions yields both', async () => {
    const s = setup({
      list: async () => ({
        data: {
          permissions: [
            { id: 'inherited-1', type: 'anyone' },
            { id: 'direct-1', type: 'anyone' }
          ]
        }
      }),
      delete: async id => {
        if (id === 'inherited-1') throw apiError(403, { reason: 'cannotDeletePermission' });
        throw apiError(503);
      }
    });

    await expect(s.share.unpublish('file-1')).rejects.toMatchObject({ kind: 'failed', status: 503 });
    expect(s.calls.delete).toHaveLength(2);
  });
});

describe('error classification and NFR-06', () => {
  test.each([
    ['403 cannotDeletePermission', apiError(403, { reason: 'cannotDeletePermission' }), 'forbidden', 403],
    ['403 insufficientFilePermissions', apiError(403, { reason: 'insufficientFilePermissions' }), 'forbidden', 403],
    ['403 generic', apiError(403), 'forbidden', 403],
    ['403 sharingRateLimitExceeded', apiError(403, { reason: 'sharingRateLimitExceeded' }), 'failed', 403],
    ['403 quotaExceeded', apiError(403, { reason: 'quotaExceeded' }), 'failed', 403],
    [
      '403 rateLimitExceeded in JSON string response.data',
      apiError(403, { rawData: JSON.stringify({ error: { errors: [{ reason: 'rateLimitExceeded' }] } }) }),
      'failed',
      403
    ],
    [
      '403 empty object response.data falls back to JSON message',
      apiError(403, {
        rawData: {},
        message: JSON.stringify({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } })
      }),
      'failed',
      403
    ],
    [
      '403 rateLimitExceeded in JSON message',
      apiError(403, { reason: 'rateLimitExceeded', viaMessageJson: true }),
      'failed',
      403
    ],
    ['404 notFound', apiError(404), 'not_found', 404],
    ['429', apiError(429), 'failed', 429],
    ['500', apiError(500), 'failed', 500],
    ['network error', apiError(undefined), 'failed', undefined]
  ])('classifies %s as %s', async (_name, error, kind, status) => {
    const s = setup({ list: async () => Promise.reject(error) });

    await expect(s.share.listAnyone('file-1')).rejects.toMatchObject({
      name: 'DriveShareError',
      kind,
      status
    });
  });

  test('does not leak file IDs, URLs, tokens, or error messages in DriveShareError or toSafeError', async () => {
    const s = setup({ create: async () => Promise.reject(apiError(403, { reason: 'insufficientFilePermissions' })) });

    const error = await s.share.publish('file-secret-id').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveShareError);
    expect((error as DriveShareError).cause).toBeUndefined();
    const visible = JSON.stringify([(error as Error).message, Object.entries(error as object), toSafeError(error)]);
    for (const secret of ['file-secret-id', 'drive.google.com', 'ya29']) {
      expect(visible).not.toContain(secret);
    }
  });
});

describe('timeouts', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test('aborts a hanging request after 15 seconds', async () => {
    vi.useFakeTimers();
    const s = setup({ create: () => new Promise<never>(() => {}) });
    const settled = vi.fn();
    const promise = s.share.publish('file-1').catch((e: unknown) => {
      settled();
      return e;
    });

    await vi.advanceTimersByTimeAsync(DRIVE_SHARE_CALL_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    expect(await promise).toMatchObject({ kind: 'failed' });
  });
});

describe('restricted Drive operations', () => {
  test('drive-share.ts only uses permissions.list, create, and delete (no file updates or deletes)', async () => {
    const source = await readFile(new URL('../../src/services/drive-share.ts', import.meta.url), 'utf8');

    expect(source).not.toMatch(/\.files\.|permissions\.update|permissions\.get|emptyTrash/);
    expect(source).toMatch(/permissions\.list/);
    expect(source).toMatch(/permissions\.create/);
    expect(source).toMatch(/permissions\.delete/);
  });
});

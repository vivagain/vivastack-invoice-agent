import { auth, drive } from '@googleapis/drive';
import { describe, expect, test, vi } from 'vitest';
import {
  createDriveFolderReader,
  DRIVE_READONLY_SCOPE,
  DriveLimitError,
  type DriveListClient,
  DriveSchemaError
} from '../../src/services/drive.ts';

vi.mock('@googleapis/drive', () => ({
  drive: vi.fn(() => ({ files: { list: vi.fn(async () => ({ data: { files: [] } })) } })),
  auth: {
    GoogleAuth: vi.fn(function GoogleAuth(this: { scopes?: unknown }, options: { scopes?: unknown }) {
      this.scopes = options.scopes;
    })
  }
}));

type ListParams = Parameters<DriveListClient['files']['list']>[0];
type Page = { files?: unknown[]; nextPageToken?: string | null; incompleteSearch?: boolean };

function createClient(pages: Page[]) {
  const list = vi.fn(async (_params: ListParams, _options?: { timeout?: number; signal?: AbortSignal }) => ({
    data: pages.shift() ?? {}
  }));
  return { client: { files: { list } } as unknown as DriveListClient, list };
}

describe('createDriveFolderReader', () => {
  test('requests only the read-only scope constant and lists PDFs of the folder with a narrow field mask', async () => {
    const { client, list } = createClient([
      { files: [{ id: 'f1', name: 'VS26-1031-01_CLS.pdf', webViewLink: 'https://drive.google.com/file/d/f1/view' }] }
    ]);
    const reader = createDriveFolderReader({ folderId: 'Folder_01-x', driveClient: client });

    const files = await reader.listPdfFiles();

    expect(DRIVE_READONLY_SCOPE).toBe('https://www.googleapis.com/auth/drive.readonly');
    expect(files).toEqual([
      { id: 'f1', name: 'VS26-1031-01_CLS.pdf', webViewLink: 'https://drive.google.com/file/d/f1/view' }
    ]);
    const params = list.mock.calls[0]?.[0];
    expect(params).toMatchObject({
      pageSize: 1000,
      fields: 'nextPageToken, incompleteSearch, files(id, name, webViewLink, sha256Checksum)'
    });
    expect(params?.q).toContain("'Folder_01-x' in parents");
    expect(params?.q).toContain("mimeType = 'application/pdf'");
    expect(params?.q).toContain('trashed = false');
  });

  test('TC-FR-06-06: keeps a lowercase 64-hex sha256Checksum and leaves it out when it is missing, uppercase, short or not a string', async () => {
    const good = `${'a'.repeat(63)}0`;
    const { client } = createClient([
      {
        files: [
          { id: 'ok', name: 'ok.pdf', sha256Checksum: good },
          { id: 'none', name: 'none.pdf' },
          { id: 'upper', name: 'upper.pdf', sha256Checksum: good.toUpperCase().replace('0', 'F') },
          { id: 'short', name: 'short.pdf', sha256Checksum: 'abc123' },
          { id: 'num', name: 'num.pdf', sha256Checksum: 5 },
          { id: 'null', name: 'null.pdf', sha256Checksum: null }
        ]
      }
    ]);
    const reader = createDriveFolderReader({ folderId: 'F1', driveClient: client });

    const files = await reader.listPdfFiles();

    expect(files).toEqual([
      { id: 'ok', name: 'ok.pdf', sha256: good },
      { id: 'none', name: 'none.pdf' },
      { id: 'upper', name: 'upper.pdf' },
      { id: 'short', name: 'short.pdf' },
      { id: 'num', name: 'num.pdf' },
      { id: 'null', name: 'null.pdf' }
    ]);
  });

  test('rejects a folder id containing characters outside [A-Za-z0-9_-] without echoing it', () => {
    expect(() => createDriveFolderReader({ folderId: "x' or name contains 'a" })).toThrow(/Invalid Drive folder id/);
    expect(() => createDriveFolderReader({ folderId: "x' or name contains 'a" })).not.toThrow(/or name/);
    expect(() => createDriveFolderReader({ folderId: '' })).toThrow();
  });

  test('uses a GoogleAuth limited to the read-only scope when no client is injected', async () => {
    createDriveFolderReader({ folderId: 'F1' });

    const authOptions = vi.mocked(auth.GoogleAuth).mock.calls.at(-1)?.[0];
    expect(authOptions).toEqual({ scopes: [DRIVE_READONLY_SCOPE] });
    const driveOptions = vi.mocked(drive).mock.calls.at(-1)?.[0] as { version: string; auth: unknown };
    expect(driveOptions.version).toBe('v3');
    expect(driveOptions.auth).toBeInstanceOf(auth.GoogleAuth);
    expect(driveOptions.auth).toMatchObject({ scopes: [DRIVE_READONLY_SCOPE] });
  });

  test('follows nextPageToken across pages and ignores a non-string webViewLink', async () => {
    const { client, list } = createClient([
      { files: [{ id: 'a', name: 'a.pdf' }], nextPageToken: 'tok1' },
      { files: [{ id: 'd', name: 'd.pdf', webViewLink: 5 }] }
    ]);
    const reader = createDriveFolderReader({ folderId: 'F1', driveClient: client });

    const files = await reader.listPdfFiles();

    expect(files).toEqual([
      { id: 'a', name: 'a.pdf' },
      { id: 'd', name: 'd.pdf' }
    ]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]?.[0]).toMatchObject({ pageToken: 'tok1' });
  });

  test.each([
    ['an entry without a name', { id: 'b' }],
    ['an entry without an id', { name: 'secret-name.pdf' }],
    ['a non-object entry', 'secret-value']
  ])('fails closed with DriveSchemaError (no values in the message) on %s', async (_name, entry) => {
    const { client } = createClient([{ files: [{ id: 'a', name: 'a.pdf' }, entry] }]);
    const reader = createDriveFolderReader({ folderId: 'F1', driveClient: client });

    const error = await reader.listPdfFiles().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DriveSchemaError);
    expect((error as Error).message).not.toContain('secret');
  });

  test('requests incompleteSearch and fails closed with DriveLimitError when Drive reports an incomplete search', async () => {
    const { client, list } = createClient([{ files: [{ id: 'a', name: 'a.pdf' }], incompleteSearch: true }]);
    const reader = createDriveFolderReader({ folderId: 'F1', driveClient: client });

    await expect(reader.listPdfFiles()).rejects.toBeInstanceOf(DriveLimitError);
    expect(list.mock.calls[0]?.[0].fields).toBe(
      'nextPageToken, incompleteSearch, files(id, name, webViewLink, sha256Checksum)'
    );
  });

  test('fails closed with DriveLimitError when the page limit is reached while a nextPageToken remains', async () => {
    const { client, list } = createClient([
      { files: [], nextPageToken: 't1' },
      { files: [], nextPageToken: 't2' },
      { files: [], nextPageToken: 't3' }
    ]);
    const reader = createDriveFolderReader({ folderId: 'F1', driveClient: client, maxPages: 2 });

    await expect(reader.listPdfFiles()).rejects.toBeInstanceOf(DriveLimitError);
    expect(list).toHaveBeenCalledTimes(2);
  });

  test('returns the list when the page limit is reached exactly on the last page', async () => {
    const { client } = createClient([{ files: [{ id: 'a', name: 'a.pdf' }], nextPageToken: 't1' }, { files: [] }]);
    const reader = createDriveFolderReader({ folderId: 'F1', driveClient: client, maxPages: 2 });

    await expect(reader.listPdfFiles()).resolves.toEqual([{ id: 'a', name: 'a.pdf' }]);
  });

  test('fails closed with DriveLimitError when the overall deadline passes while a nextPageToken remains', async () => {
    const { client, list } = createClient([{ files: [], nextPageToken: 't1' }, { files: [] }]);
    const ticks = [0, 0, 41_000, 41_000];
    const reader = createDriveFolderReader({
      folderId: 'F1',
      driveClient: client,
      deadlineMs: 40_000,
      now: () => ticks.shift() ?? 99_000
    });

    await expect(reader.listPdfFiles()).rejects.toBeInstanceOf(DriveLimitError);
    expect(list).toHaveBeenCalledTimes(1);
  });

  test('limits each page request to min(page timeout, remaining deadline)', async () => {
    const { client, list } = createClient([{ files: [], nextPageToken: 't1' }, { files: [] }]);
    const ticks = [0, 0, 30_000, 30_000];
    const reader = createDriveFolderReader({
      folderId: 'F1',
      driveClient: client,
      pageTimeoutMs: 15_000,
      deadlineMs: 40_000,
      now: () => ticks.shift() ?? 99_000
    });

    await reader.listPdfFiles();

    expect(list.mock.calls[0]?.[1]?.timeout).toBe(15_000);
    expect(list.mock.calls[1]?.[1]?.timeout).toBe(10_000);
  });

  test('aborts a page request that exceeds the page timeout without leaking error details', async () => {
    const list = vi.fn(
      (_params: ListParams, options?: { timeout?: number; signal?: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted for secret-folder')));
        })
    );
    const reader = createDriveFolderReader({
      folderId: 'F1',
      driveClient: { files: { list } } as unknown as DriveListClient,
      pageTimeoutMs: 20
    });

    const error = await reader.listPdfFiles().catch((e: unknown) => e);
    expect(String((error as Error).message)).toMatch(/timeout/i);
    expect(String((error as Error).message)).not.toContain('secret-folder');
  });
});

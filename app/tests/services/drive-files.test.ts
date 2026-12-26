/**
 * @module tests/services/drive-files
 * 送信前の照合（Phase 5 のスライス 6）。承認の後に、対象のファイルの名前・ゴミ箱・親フォルダ・ハッシュ値が、プレビューのときと同じかを
 * Drive の `files.get`（読み取り）だけで確かめる。
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, test, vi } from 'vitest';
import { createDriveFileChecker, type DriveGetClient } from '../../src/services/drive-files.ts';

const FOLDER = 'folder-1';
const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const TARGETS = [
  { fileId: 'file-1', fileName: 'VS26-1031-01_CLS.pdf', sha256: HASH },
  { fileId: 'file-2', fileName: 'VS26-1031-02_CLS.pdf', sha256: HASH }
] as const;

type Entry = Record<string, unknown>;
const entryOf = (target: (typeof TARGETS)[number], patch: Entry = {}): Entry => ({
  id: target.fileId,
  name: target.fileName,
  trashed: false,
  parents: [FOLDER],
  sha256Checksum: target.sha256,
  ...patch
});

/** `files.get` だけを持つクライアント。ほかの操作（作成・更新・削除・共有）に触れたら、その場で失敗する。 */
function setup(responses: Record<string, Entry | Error | unknown>, hashes: Record<string, string> = {}) {
  const get = vi.fn(async (params: { fileId: string; fields: string }) => {
    const response = responses[params.fileId];
    if (response instanceof Error) throw response;
    return { data: response };
  });
  const files = new Proxy(
    { get },
    {
      get: (target, property) => {
        if (property === 'get') return target.get;
        throw new Error(`Drive call that is not a read: ${String(property)}`);
      }
    }
  );
  const driveClient = new Proxy(
    { files },
    {
      get: (target, property) => {
        if (property === 'files') return target.files;
        throw new Error(`Drive resource that is not a file read: ${String(property)}`);
      }
    }
  ) as unknown as DriveGetClient;
  const hashPdfContents = vi.fn(
    async (ids: readonly string[]) =>
      new Map(ids.flatMap(id => (hashes[id] === undefined ? [] : [[id, hashes[id] as string] as const])))
  );
  const checker = createDriveFileChecker({ folderId: FOLDER, driveClient, contentHasher: { hashPdfContents } });
  return { checker, get, hashPdfContents };
}

const withStatus = (status: number): Error => Object.assign(new Error('Drive said no'), { status });

describe('the check of the files in Drive', () => {
  test('finds nothing when every file has the same name, folder and hash as at the preview', async () => {
    const s = setup({ 'file-1': entryOf(TARGETS[0]), 'file-2': entryOf(TARGETS[1]) });

    expect(await s.checker.checkFiles(TARGETS, 'EvPrev001')).toEqual([]);
    expect(s.get).toHaveBeenCalledTimes(2);
    expect(s.hashPdfContents).not.toHaveBeenCalled();
  });

  test('asks only for the fields it compares', async () => {
    const s = setup({ 'file-1': entryOf(TARGETS[0]), 'file-2': entryOf(TARGETS[1]) });

    await s.checker.checkFiles(TARGETS, 'EvPrev001');

    expect(s.get.mock.calls[0]?.[0]).toEqual({
      fileId: 'file-1',
      fields: 'id, name, trashed, parents, sha256Checksum'
    });
  });

  test.each([
    ['the content was replaced', { sha256Checksum: OTHER_HASH }, 'content_changed'],
    ['the name was changed', { name: 'VS26-1031-09_CLS.pdf' }, 'renamed'],
    ['the file went to the trash', { trashed: true }, 'trashed'],
    ['the file left the invoice folder', { parents: ['somewhere-else'] }, 'moved'],
    ['the file has no parent', { parents: undefined }, 'moved']
  ])('reports the file when %s, and still checks the others', async (_name, patch, problem) => {
    const s = setup({
      'file-1': entryOf(TARGETS[0], patch),
      'file-2': entryOf(TARGETS[1], { sha256Checksum: OTHER_HASH })
    });

    expect(await s.checker.checkFiles(TARGETS, 'EvPrev001')).toEqual([
      { fileId: 'file-1', problem },
      { fileId: 'file-2', problem: 'content_changed' }
    ]);
  });

  test.each([
    ['the file is gone (404)', withStatus(404)],
    ['the answer does not fit the contract', { id: 'file-1', name: 7 }],
    ['the answer is for another file', { id: 'other', name: 'x', trashed: false }]
  ])('reports the file as unreadable when %s', async (_name, response) => {
    const s = setup({ 'file-1': response, 'file-2': entryOf(TARGETS[1]) });

    expect(await s.checker.checkFiles(TARGETS, 'EvPrev001')).toEqual([{ fileId: 'file-1', problem: 'unreadable' }]);
  });

  test.each([
    ['a server error', withStatus(500)],
    ['a refusal of the permission', withStatus(403)],
    ['an error with no status', new Error('socket hang up')]
  ])('lets %s out, for a retry (a check that could not be made is not a finding)', async (_name, error) => {
    const s = setup({ 'file-1': error, 'file-2': entryOf(TARGETS[1]) });

    await expect(s.checker.checkFiles(TARGETS, 'EvPrev001')).rejects.toBe(error);
  });

  test('gives up on a read that takes too long', async () => {
    const driveClient = { files: { get: () => new Promise<never>(() => {}) } } as unknown as DriveGetClient;
    const checker = createDriveFileChecker({
      folderId: FOLDER,
      driveClient,
      contentHasher: { hashPdfContents: async () => new Map() },
      timeoutMs: 10
    });

    await expect(checker.checkFiles(TARGETS, 'EvPrev001')).rejects.toThrow('timeout');
  });
});

describe('a file for which Drive gives no hash', () => {
  const noHash = (target: (typeof TARGETS)[number]) => entryOf(target, { sha256Checksum: undefined });

  test('hashes the content, once for all such files, and accepts the same hash', async () => {
    const s = setup({ 'file-1': noHash(TARGETS[0]), 'file-2': entryOf(TARGETS[1]) }, { 'file-1': HASH });

    expect(await s.checker.checkFiles(TARGETS, 'EvPrev001')).toEqual([]);
    expect(s.hashPdfContents).toHaveBeenCalledExactlyOnceWith(['file-1'], 'EvPrev001');
  });

  test('reports a different hash of the content', async () => {
    const s = setup(
      { 'file-1': noHash(TARGETS[0]), 'file-2': noHash(TARGETS[1]) },
      { 'file-1': OTHER_HASH, 'file-2': HASH }
    );

    expect(await s.checker.checkFiles(TARGETS, 'EvPrev001')).toEqual([
      { fileId: 'file-1', problem: 'content_changed' }
    ]);
  });

  test('reports a content that cannot be hashed (too large, not downloadable), because it cannot be told the same', async () => {
    const s = setup({ 'file-1': noHash(TARGETS[0]), 'file-2': entryOf(TARGETS[1]) });

    expect(await s.checker.checkFiles(TARGETS, 'EvPrev001')).toEqual([
      { fileId: 'file-1', problem: 'content_changed' }
    ]);
  });

  test('does not hash a file that is already reported for another reason', async () => {
    const s = setup({
      'file-1': entryOf(TARGETS[0], { sha256Checksum: undefined, trashed: true }),
      'file-2': entryOf(TARGETS[1])
    });

    expect(await s.checker.checkFiles(TARGETS, 'EvPrev001')).toEqual([{ fileId: 'file-1', problem: 'trashed' }]);
    expect(s.hashPdfContents).not.toHaveBeenCalled();
  });
});

describe('nothing but reads', () => {
  test('the source calls no Drive operation that writes, shares or deletes', async () => {
    const source = await readFile(new URL('../../src/services/drive-files.ts', import.meta.url), 'utf8');

    expect(source).not.toMatch(/\.(create|update|delete|copy|emptyTrash|export|watch)\(|permissions|\.files\.list\(/);
    expect(source).toMatch(/files\.get\(/);
  });
});

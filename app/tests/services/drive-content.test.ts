import { createHash } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { drive } from '@googleapis/drive';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DriveLimitError } from '../../src/services/drive.ts';
import { createDriveContentHasher, type DriveContentClient } from '../../src/services/drive-content.ts';
import { classifyPrepareError } from '../../src/services/prepare-service.ts';
import { createCapturingLogger } from '../helpers.ts';

const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex');

type GetArgs = Parameters<DriveContentClient['files']['get']>;

/** ファイル ID ごとに、返す中身か投げるエラーを決めた偽のクライアント。 */
function createClient(contents: Record<string, string[] | Error>) {
  const get = vi.fn(async (...[params]: GetArgs) => {
    const content = contents[params.fileId];
    if (content instanceof Error) throw content;
    return { data: Readable.from((content ?? []).map(part => Buffer.from(part))) };
  });
  return { client: { files: { get } } as DriveContentClient, get };
}

/** ストリームで読む要求に、Drive のクライアントが投げるエラーと同じ形。応答の本文は `message` に入る。 */
const httpError = (status: number, reason?: string) =>
  Object.assign(
    new Error(reason === undefined ? 'secret-file-id' : JSON.stringify({ error: { errors: [{ reason }] } })),
    { status, response: { status, data: undefined } }
  );

function setup(contents: Record<string, string[] | Error>, options: { maxBytes?: number; now?: () => number } = {}) {
  const { client, get } = createClient(contents);
  const { logger, lines } = createCapturingLogger();
  const hasher = createDriveContentHasher({ driveClient: client, logger, ...options });
  return { hasher, get, logged: () => lines.map(line => JSON.parse(line) as Record<string, unknown>), lines };
}

describe('createDriveContentHasher', () => {
  test('returns the SHA-256 of the whole content of each file, read as a media stream', async () => {
    const s = setup({ a: ['%PDF-', '1.4 first'], b: ['%PDF-1.4 second'] });

    const hashes = await s.hasher.hashPdfContents(['a', 'b'], 'Ev1');

    expect([...hashes]).toEqual([
      ['a', sha256('%PDF-1.4 first')],
      ['b', sha256('%PDF-1.4 second')]
    ]);
    expect(s.get.mock.calls.map(([params]) => params)).toEqual([
      { fileId: 'a', alt: 'media' },
      { fileId: 'b', alt: 'media' }
    ]);
    expect(s.get.mock.calls[0]?.[1]).toMatchObject({ responseType: 'stream', timeout: 30_000 });
    expect(s.logged()).toEqual([
      expect.objectContaining({ message: 'drive.hashes_computed', component: 'drive', event_id: 'Ev1', file_count: 2 })
    ]);
  });

  test('leaves out a file over the size limit, keeps one of exactly the limit, and says why in the log', async () => {
    const s = setup({ limit: ['12345'], over: ['12345', '6'] }, { maxBytes: 5 });

    const hashes = await s.hasher.hashPdfContents(['limit', 'over'], 'Ev1');

    expect([...hashes.keys()]).toEqual(['limit']);
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ severity: 'WARNING', message: 'drive.hash_file_too_large', event_id: 'Ev1' })
    );
  });

  test.each([
    [404, 'notFound'],
    [403, 'cannotDownloadFile'],
    [403, 'cannotDownloadAbusiveFile'],
    [403, 'fileNotDownloadable']
  ])('leaves out a file that Drive refuses with %i %s and still reads the others', async (status, reason) => {
    const s = setup({ refused: httpError(status, reason), ok: ['x'] });

    const hashes = await s.hasher.hashPdfContents(['refused', 'ok'], 'Ev1');

    expect([...hashes.keys()]).toEqual(['ok']);
    expect(s.logged()).toContainEqual(
      expect.objectContaining({ severity: 'WARNING', message: 'drive.hash_read_refused', status, event_id: 'Ev1' })
    );
    expect(s.lines.join('')).not.toContain('secret-file-id');
  });

  test.each(['userRateLimitExceeded', 'rateLimitExceeded', 'sharingRateLimitExceeded', 'dailyLimitExceeded'])(
    'has the task tried again on a 403 for %s, which is a limit and not a refusal',
    async reason => {
      const s = setup({ a: httpError(403, reason) });

      const error = await s.hasher.hashPdfContents(['a'], 'Ev1').catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Error);
      expect(classifyPrepareError(error)).toMatchObject({ kind: 'retryable' });
      expect(String(error)).not.toContain('secret-file-id');
      expect(s.logged()).toContainEqual(
        expect.objectContaining({
          severity: 'WARNING',
          message: 'drive.hash_rate_limited',
          status: 403,
          event_id: 'Ev1'
        })
      );
    }
  );

  test.each([undefined, 'insufficientFilePermissions'])(
    'ends the task with an error on any other 403 (%s), so that the alert tells a person',
    async reason => {
      const s = setup({ a: httpError(403, reason) });

      const error = await s.hasher.hashPdfContents(['a'], 'Ev1').catch((e: unknown) => e);

      expect(classifyPrepareError(error)).toMatchObject({ kind: 'terminal' });
    }
  );

  test('also reads the reason from a parsed body, the shape of requests without a stream', async () => {
    const error = Object.assign(new Error('no'), {
      status: 403,
      response: { data: { error: { errors: [{ reason: 'cannotDownloadFile' }] } } }
    });
    const s = setup({ a: error });

    await expect(s.hasher.hashPdfContents(['a'], 'Ev1')).resolves.toEqual(new Map());
  });

  test.each([429, 500, 503])('throws on %i, so that the task is tried again', async status => {
    const s = setup({ a: httpError(status) });

    await expect(s.hasher.hashPdfContents(['a'], 'Ev1')).rejects.toMatchObject({ status });
  });

  test('throws DriveLimitError when the overall deadline has passed before the next file', async () => {
    let time = 0;
    const s = setup({ a: ['x'], b: ['y'] }, { now: () => time });
    s.get.mockImplementationOnce(async () => {
      time = 60_000;
      return { data: Readable.from([Buffer.from('x')]) };
    });

    await expect(s.hasher.hashPdfContents(['a', 'b'], 'Ev1')).rejects.toBeInstanceOf(DriveLimitError);
    expect(s.get).toHaveBeenCalledTimes(1);
  });

  test('stops the download as soon as the size limit is passed', async () => {
    const s = setup({}, { maxBytes: 5 });
    const data = Readable.from([Buffer.from('123456'), Buffer.from('more')]);
    s.get.mockResolvedValueOnce({ data });

    await s.hasher.hashPdfContents(['over'], 'Ev1');

    expect(data.destroyed).toBe(true);
  });

  test('limits a file to the time that is left', async () => {
    let time = 0;
    const s = setup({ a: ['x'], b: ['y'] }, { now: () => time });
    s.get.mockImplementationOnce(async () => {
      time = 45_000;
      return { data: Readable.from([Buffer.from('x')]) };
    });

    await s.hasher.hashPdfContents(['a', 'b'], 'Ev1');

    expect(s.get.mock.calls[1]?.[1]).toMatchObject({ timeout: 15_000 });
  });
});

describe('createDriveContentHasher with the real Drive client', () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = undefined;
  });

  async function hasherFor(listener: RequestListener, options: { fileTimeoutMs?: number } = {}) {
    const started = createServer(listener);
    server = started;
    await new Promise<void>(resolve => started.listen(0, '127.0.0.1', resolve));
    const { port } = started.address() as AddressInfo;
    const client = drive({ version: 'v3', rootUrl: `http://127.0.0.1:${port}/` });
    const { logger } = createCapturingLogger();
    return createDriveContentHasher({ driveClient: client, logger, ...options });
  }

  test('asks for the media of the file and hashes the bytes that arrive', async () => {
    const pdf = '%PDF-1.4 '.repeat(20_000);
    const urls: (string | undefined)[] = [];
    const hasher = await hasherFor((req, res) => {
      urls.push(req.url);
      res.setHeader('content-type', 'application/pdf');
      res.end(pdf);
    });

    const hashes = await hasher.hashPdfContents(['file_1-x'], 'Ev1');

    expect(hashes.get('file_1-x')).toBe(sha256(pdf));
    expect(urls).toEqual(['/drive/v3/files/file_1-x?alt=media']);
  });

  const answer403 =
    (reason: string): RequestListener =>
    (_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 403, message: 'no', errors: [{ domain: 'global', reason }] } }));
    };

  test('reads the reason of a 403 from the answer of Drive', async () => {
    const refused = await hasherFor(answer403('cannotDownloadFile'));
    await expect(refused.hashPdfContents(['f'], 'Ev1')).resolves.toEqual(new Map());
    server?.close();

    const limited = await hasherFor(answer403('userRateLimitExceeded'));
    const error = await limited.hashPdfContents(['f'], 'Ev1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(classifyPrepareError(error)).toMatchObject({ kind: 'retryable' });
  });

  test('hashes the content once when the client itself tries again after a 503', async () => {
    let requests = 0;
    const hasher = await hasherFor((_req, res) => {
      requests += 1;
      if (requests === 1) res.writeHead(503).end('busy');
      else res.end('%PDF-1.4');
    });

    const hashes = await hasher.hashPdfContents(['f'], 'Ev1');

    expect(hashes.get('f')).toBe(sha256('%PDF-1.4'));
    expect(requests).toBe(2);
  });

  test('gives up when the content stops arriving, instead of hashing a part of it', async () => {
    const hasher = await hasherFor((_req, res) => void res.write('%PDF-1.4'), { fileTimeoutMs: 100 });

    await expect(hasher.hashPdfContents(['f'], 'Ev1')).rejects.toThrow(/timeout/i);
  });

  test('throws when the connection closes in the middle of the content', async () => {
    const hasher = await hasherFor((_req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('%PDF-1.4', () => res.destroy());
    });

    await expect(hasher.hashPdfContents(['f'], 'Ev1')).rejects.toThrow();
  });
});

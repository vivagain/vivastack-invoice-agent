import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { createCapturingLogger } from './helpers.ts';

const servers: ReturnType<Express['listen']>[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        })
    )
  );
});

/** 空いているポートで起動する。リクエストごとに接続を閉じる */
async function serve(addRoutes?: (app: Express) => void) {
  const { logger, lines } = createCapturingLogger();
  const app = createApp(logger, VERSION, addRoutes);
  // Express の既定のエラー処理は、test 以外の環境で標準エラー出力に書く。それが使われていないことを確かめるため
  app.set('env', 'development');
  const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string) => fetch(`${base}${path}`, { headers: { connection: 'close' } });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return { get, base, lines, logged };
}

const VERSION = '0123456789abcdef0123456789abcdef01234567';
const ADDRESS = 'taro.yamada@example.com';

function spyOnStandardError(): () => string {
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
    written.push(String(chunk));
    return true;
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    written.push(args.map(String).join(' '));
  });
  return () => written.join('');
}

describe('GET /health', () => {
  test('answers 200 with the version and does not reveal the framework', async () => {
    const { get } = await serve();

    const response = await get('/health');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', version: VERSION });
    expect(response.headers.get('x-powered-by')).toBeNull();
  });
});

describe('routes that do not exist', () => {
  test('NFR-06: answers 404 with a fixed JSON body that does not echo the path, and logs nothing', async () => {
    const { get, lines } = await serve();

    const response = await get(`/missing/${ADDRESS}`);
    const body = await response.text();

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(body)).toEqual({ error: 'not_found' });
    expect(body).not.toContain('taro');
    expect(lines).toEqual([]);
  });

  test('still serves the routes added by the caller', async () => {
    const { get } = await serve(app => {
      app.get('/added', (_req, res) => {
        res.json({ added: true });
      });
    });

    expect((await get('/added')).status).toBe(200);
  });
});

describe('error handling', () => {
  test('NFR-06: answers 500 with a fixed body and keeps the address out of the response, the log and stderr', async () => {
    const stderr = spyOnStandardError();
    const { get, lines, logged } = await serve(app => {
      app.get('/boom', () => {
        throw new Error(`could not send to ${ADDRESS}`);
      });
    });

    const response = await get('/boom');
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toEqual({ error: 'internal_error' });
    expect(body).not.toContain(ADDRESS);
    expect(logged()).toEqual([
      expect.objectContaining({
        severity: 'ERROR',
        message: 'http.unhandled_error',
        error: expect.objectContaining({ name: 'Error' })
      })
    ]);
    expect(lines.join('')).not.toContain('taro');
    expect(stderr()).not.toContain('taro');
  });

  test('answers 500 when something other than an Error is thrown', async () => {
    const { get, lines } = await serve(app => {
      app.get('/boom', () => {
        throw ADDRESS;
      });
    });

    const response = await get('/boom');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal_error' });
    expect(lines.join('')).not.toContain('taro');
  });

  test.each([401, 403, 429])(
    'answers 500, not %i, for an external API error and records its status as an error',
    async status => {
      const { get, logged } = await serve(app => {
        app.get('/external', () => {
          throw Object.assign(new Error(`Forbidden for ${ADDRESS}`), { name: 'GaxiosError', status });
        });
      });

      const response = await get('/external');

      expect(response.status).toBe(500);
      expect(logged()).toEqual([
        expect.objectContaining({
          severity: 'ERROR',
          message: 'http.unhandled_error',
          error: expect.objectContaining({ name: 'GaxiosError', status })
        })
      ]);
    }
  );

  test('NFR-06: answers 400 for a malformed URL and logs only the status as a warning', async () => {
    const stderr = spyOnStandardError();
    const { get, lines, logged } = await serve(app => {
      app.get('/items/:id', (_req, res) => {
        res.json({});
      });
    });

    const response = await get(`/items/${ADDRESS}%E0%A4%A`);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'bad_request' });
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'http.bad_request', status: 400 })
    ]);
    expect(lines.join('')).not.toContain('taro');
    expect(stderr()).not.toContain('taro');
  });

  test('answers 400 for a malformed JSON body and 413 for a body that is too large', async () => {
    const { base, logged } = await serve(app => {
      app.post('/echo', express.json({ limit: '1kb' }), (req, res) => {
        res.json(req.body);
      });
    });
    const post = (body: string) =>
      fetch(`${base}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body
      });

    const malformed = await post(`{"to": "${ADDRESS}"`);
    const tooLarge = await post(JSON.stringify({ text: 'x'.repeat(5000) }));

    expect(malformed.status).toBe(400);
    expect(tooLarge.status).toBe(413);
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'http.bad_request', status: 400 }),
      expect.objectContaining({ severity: 'WARNING', message: 'http.bad_request', status: 413 })
    ]);
    expect(JSON.stringify(logged())).not.toContain('taro');
  });

  test('answers 500 when decoding fails inside our own code', async () => {
    const { get, logged } = await serve(app => {
      app.get('/decode', (req, res) => {
        res.json({ value: decodeURIComponent(String(req.query.value)) });
      });
    });

    const response = await get('/decode?value=%E0%A4%A');

    expect(response.status).toBe(500);
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'ERROR', error: expect.objectContaining({ name: 'URIError' }) })
    ]);
  });

  test('cuts the connection and logs when an error occurs after part of the response was sent', async () => {
    const { get, logged } = await serve(app => {
      app.get('/partial', (_req, res) => {
        res.write('partial');
        throw new Error(`late failure for ${ADDRESS}`);
      });
    });

    const outcome = get('/partial').then(response => response.text());

    await expect(outcome).rejects.toThrow();
    await expect.poll(() => logged().length).toBe(1);
    expect(logged()[0]).toMatchObject({ severity: 'ERROR', message: 'http.unhandled_error' });
    expect(JSON.stringify(logged())).not.toContain('taro');
  });
});

import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import type { LoginTicket, TokenPayload } from 'google-auth-library';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createOidcAuthMiddleware, verifyRuntimeProjectId } from '../../src/utils/oidc-auth.ts';
import { createCapturingLogger } from '../helpers.ts';

const AUDIENCE = 'https://invoice-dev.example.com';
const ALLOWED_SA = 'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com';
const VALID_JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';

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

async function serveProtected(
  verifyIdToken: (opts: { idToken: string; audience: string }) => Promise<LoginTicket>,
  verifyTimeoutMs?: number,
  allowedServiceAccounts: readonly string[] = [ALLOWED_SA]
) {
  const { logger, lines } = createCapturingLogger();
  const app = express();
  app.use(
    '/internal',
    createOidcAuthMiddleware({
      audience: AUDIENCE,
      allowedServiceAccounts,
      logger,
      verifier: { verifyIdToken },
      ...(verifyTimeoutMs !== undefined && { verifyTimeoutMs })
    })
  );
  app.post('/internal/test', (_req, res) => {
    res.json({ ok: true });
  });
  const server = await new Promise<ReturnType<Express['listen']>>(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (authorization?: string) =>
    fetch(`${base}/internal/test`, {
      method: 'POST',
      headers: {
        connection: 'close',
        ...(authorization !== undefined && { authorization })
      }
    });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  return { post, lines, logged };
}

function fakeTicket(payload: Partial<TokenPayload> | undefined): LoginTicket {
  return {
    getPayload: () => payload as TokenPayload | undefined
  } as LoginTicket;
}

describe('createOidcAuthMiddleware', () => {
  test('TC-NFR-01-01: rejects missing Authorization header with 401', async () => {
    const verifyIdToken = vi.fn();
    const { post, logged } = await serveProtected(verifyIdToken);

    const response = await post();

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'oidc.rejected', status: 401, component: 'oidc' })
    ]);
  });

  test.each([
    ['Basic dXNlcjpwYXNz'],
    ['Bearer'],
    ['Bearer not-a-jwt'],
    ['Bearer a.b'],
    ['Bearer a.b.c.d'],
    ['Bearer a.b!.c'],
    [`Bearer a.${'b'.repeat(4096)}.c`]
  ])('TC-NFR-01-01: rejects malformed Authorization header %s with 401 before verifyIdToken', async header => {
    const verifyIdToken = vi.fn();
    const { post, lines } = await serveProtected(verifyIdToken);

    const response = await post(header);

    expect(response.status).toBe(401);
    expect(verifyIdToken).not.toHaveBeenCalled();
    expect(lines.join('')).not.toContain('dXNlcjpwYXNz');
  });

  test('TC-NFR-01-01: rejects with 401 when verifyIdToken throws (bad signature / aud / exp) without leaking details', async () => {
    const verifyIdToken = vi.fn().mockRejectedValue(new Error(`Invalid audience for ${VALID_JWT}`));
    const { post, lines, logged } = await serveProtected(verifyIdToken);

    const response = await post(`Bearer ${VALID_JWT}`);
    const body = await response.text();

    expect(response.status).toBe(401);
    expect(JSON.parse(body)).toEqual({ error: 'unauthorized' });
    expect(body).not.toContain(VALID_JWT);
    expect(lines.join('')).not.toContain(VALID_JWT);
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'oidc.rejected', status: 401, component: 'oidc' })
    ]);
  });

  test('TC-NFR-01-01: rejects with 401 when ticket.getPayload() is undefined', async () => {
    const verifyIdToken = vi.fn().mockResolvedValue(fakeTicket(undefined));
    const { post } = await serveProtected(verifyIdToken);

    const response = await post(`Bearer ${VALID_JWT}`);

    expect(response.status).toBe(401);
  });

  test('TC-NFR-01-01: rejects with 403 when email_verified is not true', async () => {
    const verifyIdToken = vi.fn().mockResolvedValue(fakeTicket({ email: ALLOWED_SA, email_verified: false }));
    const { post, lines, logged } = await serveProtected(verifyIdToken);

    const response = await post(`Bearer ${VALID_JWT}`);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden' });
    expect(lines.join('')).not.toContain(ALLOWED_SA);
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'oidc.rejected', status: 403, component: 'oidc' })
    ]);
  });

  test('TC-NFR-01-01: rejects with 403 when email belongs to a different service account', async () => {
    const otherSa = 'other-sa@other-project.iam.gserviceaccount.com';
    const verifyIdToken = vi.fn().mockResolvedValue(fakeTicket({ email: otherSa, email_verified: true }));
    const { post, lines } = await serveProtected(verifyIdToken);

    const response = await post(`Bearer ${VALID_JWT}`);

    expect(response.status).toBe(403);
    expect(lines.join('')).not.toContain('other-sa');
  });

  test('TC-NFR-01-01: rejects with 403 when verified email claim is not a string', async () => {
    const verifyIdToken = vi
      .fn()
      .mockResolvedValue(fakeTicket({ email: 123 as unknown as string, email_verified: true }));
    const { post, logged } = await serveProtected(verifyIdToken);

    const response = await post(`Bearer ${VALID_JWT}`);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'forbidden' });
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'oidc.rejected', status: 403, component: 'oidc' })
    ]);
  });

  test('TC-NFR-01-01: rejects with 401 when verifyIdToken exceeds verifyTimeoutMs', async () => {
    const verifyIdToken = vi.fn(() => new Promise<LoginTicket>(() => {}));
    const { post, logged } = await serveProtected(verifyIdToken, 20);

    const response = await post(`Bearer ${VALID_JWT}`);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'oidc.rejected', status: 401, component: 'oidc' })
    ]);
  });

  test('TC-NFR-01-01: rejects with 401 when verifyIdToken aborts', async () => {
    const verifyIdToken = vi.fn().mockRejectedValue(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    const { post, logged } = await serveProtected(verifyIdToken, 200);

    const response = await post(`Bearer ${VALID_JWT}`);

    expect(response.status).toBe(401);
    expect(logged()).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'oidc.rejected', status: 401, component: 'oidc' })
    ]);
  });

  test('allows request when token and verified service account email match (case-insensitively)', async () => {
    const verifyIdToken = vi
      .fn()
      .mockResolvedValue(fakeTicket({ email: ALLOWED_SA.toUpperCase(), email_verified: true }));
    const { post, logged } = await serveProtected(verifyIdToken);

    const response = await post(`Bearer ${VALID_JWT}`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(verifyIdToken).toHaveBeenCalledWith({ idToken: VALID_JWT, audience: AUDIENCE });
    expect(logged()).toEqual([]);
  });
});

describe('createOidcAuthMiddleware with several allowed accounts', () => {
  const SECOND_SA = 'vivastack-invoice-dev-intake@vivastack-invoice-dev-000001.iam.gserviceaccount.com';
  const OTHER_SA = 'vivastack-invoice-dev-other@vivastack-invoice-dev-000001.iam.gserviceaccount.com';

  test.each([
    ['the first account', ALLOWED_SA],
    ['the second account, in upper case', SECOND_SA.toUpperCase()]
  ])('allows %s', async (_name, email) => {
    const verifyIdToken = vi.fn().mockResolvedValue(fakeTicket({ email, email_verified: true }));
    const { post } = await serveProtected(verifyIdToken, undefined, [ALLOWED_SA, SECOND_SA]);

    expect((await post(`Bearer ${VALID_JWT}`)).status).toBe(200);
  });

  test('rejects an account that is not in the list with 403, and an unverified one even when listed', async () => {
    const other = vi.fn().mockResolvedValue(fakeTicket({ email: OTHER_SA, email_verified: true }));
    const unverified = vi.fn().mockResolvedValue(fakeTicket({ email: SECOND_SA, email_verified: false }));

    const first = await serveProtected(other, undefined, [ALLOWED_SA, SECOND_SA]);
    const second = await serveProtected(unverified, undefined, [ALLOWED_SA, SECOND_SA]);

    expect((await first.post(`Bearer ${VALID_JWT}`)).status).toBe(403);
    expect((await second.post(`Bearer ${VALID_JWT}`)).status).toBe(403);
  });

  test('refuses to be created with no account, so that it cannot allow everyone or be left open', () => {
    const { logger } = createCapturingLogger();

    expect(() => createOidcAuthMiddleware({ audience: AUDIENCE, allowedServiceAccounts: [], logger })).toThrow(
      /allowedServiceAccounts/
    );
  });
});

describe('verifyRuntimeProjectId', () => {
  test('skips metadata fetch when K_SERVICE is not set', async () => {
    const fetchImpl = vi.fn();

    await expect(verifyRuntimeProjectId('vivastack-invoice-dev-000001', {}, fetchImpl)).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('succeeds when metadata project-id matches after trimming whitespace', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('vivastack-invoice-dev-000001\n'));

    await expect(
      verifyRuntimeProjectId('vivastack-invoice-dev-000001', { K_SERVICE: 'vivastack-invoice-dev-app' }, fetchImpl)
    ).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledWith(
      'http://metadata.google.internal/computeMetadata/v1/project/project-id',
      expect.objectContaining({
        headers: { 'Metadata-Flavor': 'Google' },
        redirect: 'error',
        signal: expect.any(AbortSignal)
      })
    );
  });

  test('throws when metadata project-id does not match expected project', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('vivastack-invoice-prod-000001'));

    await expect(
      verifyRuntimeProjectId('vivastack-invoice-dev-000001', { K_SERVICE: 'vivastack-invoice-dev-app' }, fetchImpl)
    ).rejects.toThrow();
  });

  test('throws when metadata server responds with non-OK status', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('forbidden', { status: 403 }));

    await expect(
      verifyRuntimeProjectId('vivastack-invoice-dev-000001', { K_SERVICE: 'vivastack-invoice-dev-app' }, fetchImpl)
    ).rejects.toThrow();
  });

  test('throws when metadata fetch rejects (e.g. redirect or timeout)', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('redirect is error'));

    await expect(
      verifyRuntimeProjectId('vivastack-invoice-dev-000001', { K_SERVICE: 'vivastack-invoice-dev-app' }, fetchImpl)
    ).rejects.toThrow();
  });
});

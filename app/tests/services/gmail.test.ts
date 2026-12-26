/**
 * @module tests/services/gmail
 * Gmail の部品（差出人のアドレス・下書きの作成と削除）を、API の代役でテストする。エラーの分類（認証切れ・見つからない・それ以外）、
 * 1 回の呼び出しの時間切れ、自動の再試行を使わないこと、エラーにリクエストの中身（トークン・宛先）を残さないことを確かめる。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  classifyGmailSendFailure,
  createGmailClient,
  GMAIL_CALL_TIMEOUT_MS,
  type GmailApiClient,
  type GmailCallOptions,
  GmailError
} from '../../src/services/gmail.ts';
import { toSafeError } from '../../src/utils/sanitize.ts';

const CREDENTIALS = { clientId: 'client-id', clientSecret: 'client-secret', refreshToken: 'refresh-token' };

/** ライブラリが投げるエラーに近い形（リクエストのヘッダと本文を持つ）。 */
function apiError(status: number | undefined, extra: { oauth?: string; message?: string } = {}): Error {
  return Object.assign(new Error(extra.message ?? 'Request failed with secret-person@example.com'), {
    config: {
      headers: { Authorization: 'Bearer ya29.secret-access-token' },
      data: { message: { raw: 'secret-raw-body' } }
    },
    ...(status === undefined
      ? { code: 'ECONNRESET' }
      : { response: { status, data: extra.oauth === undefined ? {} : { error: extra.oauth } } })
  });
}

type Calls = { getProfile: unknown[]; create: unknown[]; get: unknown[]; send: unknown[]; delete: unknown[] };

function setup(
  behavior: {
    profile?: () => Promise<unknown>;
    create?: () => Promise<unknown>;
    get?: () => Promise<unknown>;
    send?: () => Promise<unknown>;
    delete?: () => Promise<unknown>;
  } = {}
) {
  const calls: Calls = { getProfile: [], create: [], get: [], send: [], delete: [] };
  const apiClient: GmailApiClient = {
    users: {
      getProfile: async (params, options) => {
        calls.getProfile.push({ params, options });
        return (behavior.profile?.() ?? { data: { emailAddress: 'sender@example.com' } }) as never;
      },
      drafts: {
        create: async (params, options) => {
          calls.create.push({ params, options });
          return (behavior.create?.() ?? { data: { id: 'r-1234_abc' } }) as never;
        },
        get: async (params, options) => {
          calls.get.push({ params, options });
          return (behavior.get?.() ?? { data: { id: params.id } }) as never;
        },
        send: async (params, options) => {
          calls.send.push({ params, options });
          return (behavior.send?.() ?? { data: { id: 'msg-1234_abc' } }) as never;
        },
        delete: async (params, options) => {
          calls.delete.push({ params, options });
          return (behavior.delete?.() ?? {}) as never;
        }
      }
    }
  };
  return { gmail: createGmailClient({ credentials: CREDENTIALS, apiClient }), calls };
}

const failing = (error: Error) => () => Promise.reject(error);

describe('getSenderAddress', () => {
  test('returns the address of the account that the token belongs to, asking for the own mailbox (me)', async () => {
    const s = setup();

    expect(await s.gmail.getSenderAddress()).toBe('sender@example.com');
    expect(s.calls.getProfile).toEqual([
      {
        params: { userId: 'me' },
        options: { retry: false, timeout: GMAIL_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
      }
    ]);
  });

  test.each([
    ['no address', { data: {} }],
    ['null data', { data: null }],
    ['undefined data', { data: undefined }],
    ['non-object data (string)', { data: 'sender@example.com' }],
    ['non-object data (array)', { data: [] }],
    ['an address with a display name', { data: { emailAddress: 'Name <sender@example.com>' } }],
    ['an address with a line break', { data: { emailAddress: 'a@example.com\nBcc: b@example.com' } }]
  ])('refuses %s, because it would go into the From header', async (_name, response) => {
    const s = setup({ profile: async () => response });

    await expect(s.gmail.getSenderAddress()).rejects.toMatchObject({ kind: 'failed' });
  });
});

describe('createDraft', () => {
  test('sends the raw message once with no automatic retry, a time limit and a signal, and returns the draft ID', async () => {
    const s = setup();

    expect(await s.gmail.createDraft('RAW-MESSAGE')).toBe('r-1234_abc');

    expect(s.calls.create).toEqual([
      {
        params: { userId: 'me', requestBody: { message: { raw: 'RAW-MESSAGE' } } },
        options: { retry: false, timeout: GMAIL_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
      }
    ]);
  });

  test.each([
    ['no ID', { data: {} }],
    ['null data', { data: null }],
    ['undefined data', { data: undefined }],
    ['non-object data', { data: 'r-1234_abc' }],
    ['an ID with a path character', { data: { id: '../x' } }],
    ['an ID that is too long', { data: { id: 'a'.repeat(129) } }]
  ])('refuses a response with %s', async (_name, response) => {
    const s = setup({ create: async () => response });

    await expect(s.gmail.createDraft('RAW')).rejects.toMatchObject({ kind: 'failed' });
  });
});

describe('deleteDraft', () => {
  test('deletes the draft once with no automatic retry', async () => {
    const s = setup();

    await s.gmail.deleteDraft('r-1234_abc');

    expect(s.calls.delete).toEqual([
      {
        params: { userId: 'me', id: 'r-1234_abc' },
        options: { retry: false, timeout: GMAIL_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
      }
    ]);
  });

  test('does not call Gmail with an ID that is not a plain token (it goes into the URL path)', async () => {
    const s = setup();

    await expect(s.gmail.deleteDraft('../messages')).rejects.toBeInstanceOf(GmailError);
    expect(s.calls.delete).toEqual([]);
  });
});

describe('getDraft', () => {
  test('checks the draft once with minimal format, no automatic retry, a time limit and a signal', async () => {
    const s = setup();

    expect(await s.gmail.getDraft('r-1234_abc')).toBe('r-1234_abc');

    expect(s.calls.get).toEqual([
      {
        params: { userId: 'me', id: 'r-1234_abc', format: 'minimal' },
        options: { retry: false, timeout: GMAIL_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
      }
    ]);
  });

  test('does not call Gmail with an invalid draft ID', async () => {
    const s = setup();

    await expect(s.gmail.getDraft('../messages')).rejects.toMatchObject({ kind: 'failed' });
    expect(s.calls.get).toEqual([]);
  });

  test.each([
    ['no ID', { data: {} }],
    ['null data', { data: null }],
    ['undefined data', { data: undefined }],
    ['non-object data', { data: 'r-1234_abc' }],
    ['a different ID', { data: { id: 'other-id' } }],
    ['an ID with a path character', { data: { id: '../x' } }]
  ])('refuses a response with %s', async (_name, response) => {
    const s = setup({ get: async () => response });

    await expect(s.gmail.getDraft('r-1234_abc')).rejects.toMatchObject({ kind: 'failed' });
  });
});

describe('sendDraft', () => {
  test('sends the draft once with no automatic retry, a time limit and a signal, and returns gmailMessageId', async () => {
    const s = setup();

    expect(await s.gmail.sendDraft('r-1234_abc')).toBe('msg-1234_abc');

    expect(s.calls.send).toEqual([
      {
        params: { userId: 'me', requestBody: { id: 'r-1234_abc' } },
        options: { retry: false, timeout: GMAIL_CALL_TIMEOUT_MS, signal: expect.any(AbortSignal) }
      }
    ]);
  });

  test('does not call Gmail with an invalid draft ID', async () => {
    const s = setup();

    await expect(s.gmail.sendDraft('../messages')).rejects.toMatchObject({ kind: 'failed' });
    expect(s.calls.send).toEqual([]);
  });

  test.each([
    ['no message ID', { data: {} }],
    ['null data', { data: null }],
    ['undefined data', { data: undefined }],
    ['non-object data', { data: 'msg-1234_abc' }],
    ['an ID with a path character', { data: { id: '../x' } }],
    ['an ID that is too long', { data: { id: 'a'.repeat(129) } }]
  ])('refuses a response with %s', async (_name, response) => {
    const s = setup({ send: async () => response });

    await expect(s.gmail.sendDraft('r-1234_abc')).rejects.toMatchObject({ kind: 'failed' });
  });

  test('classifies sendDraft failures into definitive rejections (400/403, 401, 429), 404, and unclear failures (408/5xx/network)', async () => {
    const cases = [
      [apiError(400, { oauth: 'invalid_grant' }), 'auth_expired'],
      [apiError(401), 'auth_expired'],
      [apiError(400), 'definitive_rejection'],
      [apiError(403), 'definitive_rejection'],
      [apiError(429), 'rate_limited'],
      [apiError(404), 'not_found'],
      [apiError(408), 'unclear_failure'],
      [apiError(500), 'unclear_failure'],
      [apiError(503), 'unclear_failure'],
      [apiError(undefined), 'unclear_failure']
    ] as const;

    for (const [err, expectedClass] of cases) {
      const s = setup({ send: failing(err) });
      const thrown = await s.gmail.sendDraft('r-1234_abc').catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(GmailError);
      expect(classifyGmailSendFailure(thrown as GmailError)).toBe(expectedClass);
    }
  });
});

describe('the kind of a failure', () => {
  test.each([
    [
      'the refresh of the token is refused with invalid_grant (400)',
      apiError(400, { oauth: 'invalid_grant' }),
      'auth_expired'
    ],
    [
      'the refresh of the token fails with the message invalid_grant',
      apiError(undefined, { message: 'invalid_grant' }),
      'auth_expired'
    ],
    ['Gmail answers 401', apiError(401), 'auth_expired'],
    ['Gmail answers 404', apiError(404), 'not_found'],
    ['Gmail answers 400', apiError(400), 'failed'],
    ['Gmail answers 403', apiError(403), 'failed'],
    ['Gmail answers 429', apiError(429), 'failed'],
    ['Gmail answers 500', apiError(500), 'failed'],
    ['the refresh of the token answers 500', apiError(500, { oauth: 'internal_failure' }), 'failed'],
    ['the connection breaks', apiError(undefined), 'failed'],
    ['something that is not an Error is thrown', 'text', 'failed']
  ])('when %s: %s', async (_name, error, kind) => {
    const s = setup({
      create: failing(error as Error),
      get: failing(error as Error),
      send: failing(error as Error),
      delete: failing(error as Error),
      profile: failing(error as Error)
    });

    for (const call of [
      () => s.gmail.createDraft('RAW'),
      () => s.gmail.getDraft('draft-1'),
      () => s.gmail.sendDraft('draft-1'),
      () => s.gmail.deleteDraft('draft-1'),
      () => s.gmail.getSenderAddress()
    ]) {
      await expect(call()).rejects.toMatchObject({ name: 'GmailError', kind });
    }
  });

  test('keeps only the kind and the status: no message, cause, header or body of the request in the error or its log form', async () => {
    const s = setup({ create: failing(apiError(401)) });

    const error = await s.gmail.createDraft('RAW').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GmailError);
    expect(error).toMatchObject({ kind: 'auth_expired', status: 401 });
    expect((error as GmailError).cause).toBeUndefined();
    const visible = JSON.stringify([(error as Error).message, Object.entries(error as object), toSafeError(error)]);
    for (const secret of ['secret-person', 'ya29', 'secret-raw-body', 'Bearer']) expect(visible).not.toContain(secret);
  });
});

describe('the time limit of one call', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ['getSenderAddress', (g: ReturnType<typeof setup>['gmail']) => g.getSenderAddress(), 'profile'],
    ['createDraft', (g: ReturnType<typeof setup>['gmail']) => g.createDraft('RAW'), 'create'],
    ['getDraft', (g: ReturnType<typeof setup>['gmail']) => g.getDraft('draft-1'), 'get'],
    ['sendDraft', (g: ReturnType<typeof setup>['gmail']) => g.sendDraft('draft-1'), 'send'],
    ['deleteDraft', (g: ReturnType<typeof setup>['gmail']) => g.deleteDraft('draft-1'), 'delete']
  ] as const)('%s gives up after 15 seconds and aborts the request', async (_name, call, hanging) => {
    vi.useFakeTimers();
    const s = setup({ [hanging]: () => new Promise<never>(() => {}) });
    const settled = vi.fn();
    const result = call(s.gmail).catch((error: unknown) => {
      settled();
      return error;
    });

    await vi.advanceTimersByTimeAsync(GMAIL_CALL_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(await result).toMatchObject({ name: 'GmailError', kind: 'failed' });
    const options = [...s.calls.getProfile, ...s.calls.create, ...s.calls.get, ...s.calls.send, ...s.calls.delete].map(
      call => (call as { options: GmailCallOptions }).options
    );
    expect(options[0]?.signal.aborted).toBe(true);
  });
});

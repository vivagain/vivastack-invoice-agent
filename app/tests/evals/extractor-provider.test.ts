import type { GenerateContentParameters, GoogleGenAI } from '@google/genai';
import { describe, expect, test, vi } from 'vitest';
import { ExtractorProvider } from '../../evals/extractor-provider.ts';
import type { GeminiExtractor, GeminiExtractorOptions } from '../../src/services/gemini.ts';
import { createGeminiExtractor, GeminiOutputError } from '../../src/services/gemini.ts';

const SECRET_KEY = 'AIza-dummy-secret-key-for-test';
const REQUEST_TEXT = '9月の請求書をアルファ商事に送ってください';
const NOW = '2026-10-15T10:00:00+09:00';
const EXTRACTED = {
  intent: 'send_invoice',
  customerQuery: 'アルファ商事',
  targetYear: null,
  targetMonth: 9,
  reason: 'test'
} as const;

function fakeClient(generate: (params: GenerateContentParameters) => Promise<{ text: string | undefined }>) {
  const calls: GenerateContentParameters[] = [];
  const client = {
    models: {
      generateContent: vi.fn(async (params: GenerateContentParameters) => {
        calls.push(params);
        return generate(params);
      })
    }
  };
  return { client: client as unknown as GoogleGenAI, calls };
}

function providerWith(
  extract: GeminiExtractor['extract'],
  env: Record<string, string | undefined> = { GEMINI_API_KEY: SECRET_KEY }
) {
  const optionsSeen: GeminiExtractorOptions[] = [];
  const provider = new ExtractorProvider(undefined, {
    env,
    createExtractor: options => {
      optionsSeen.push(options);
      return { extract };
    }
  });
  return { provider, optionsSeen };
}

describe('ExtractorProvider', () => {
  test('returns the extractor result as output and passes request text and fixed base time to extract', async () => {
    const extract = vi.fn(async () => EXTRACTED);
    const { provider, optionsSeen } = providerWith(extract);

    const response = await provider.callApi('ignored prompt', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(response).toEqual({ output: EXTRACTED });
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledWith(REQUEST_TEXT, new Date(NOW));
    expect(optionsSeen).toEqual([{ apiKey: SECRET_KEY }]);
  });

  test('uses the base time of each case, not the run date', async () => {
    const extract = vi.fn(async () => EXTRACTED);
    const { provider } = providerWith(extract);

    await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: '2026-12-31T16:30:00Z' } });

    expect(extract).toHaveBeenCalledWith(REQUEST_TEXT, new Date('2026-12-31T16:30:00Z'));
  });

  test('creates the extractor once and reuses it across cases', async () => {
    const extract = vi.fn(async () => EXTRACTED);
    const { provider, optionsSeen } = providerWith(extract);

    await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });
    await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(optionsSeen).toHaveLength(1);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  test('passes the model from the provider config when given', async () => {
    const optionsSeen: GeminiExtractorOptions[] = [];
    const provider = new ExtractorProvider(
      { config: { model: 'gemini-test-model' } },
      {
        env: { GEMINI_API_KEY: SECRET_KEY },
        createExtractor: options => {
          optionsSeen.push(options);
          return { extract: async () => EXTRACTED };
        }
      }
    );

    await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(optionsSeen).toEqual([{ apiKey: SECRET_KEY, model: 'gemini-test-model' }]);
  });

  test.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   ']
  ])('returns an error and never calls the extractor when GEMINI_API_KEY is %s', async (_label, value) => {
    const extract = vi.fn(async () => EXTRACTED);
    const { provider, optionsSeen } = providerWith(extract, { GEMINI_API_KEY: value });

    const response = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(response.output).toBeUndefined();
    expect(response.error).toContain('GEMINI_API_KEY');
    expect(extract).not.toHaveBeenCalled();
    expect(optionsSeen).toHaveLength(0);
  });

  test.each([
    ['vars missing', undefined],
    ['requestText missing', { now: NOW }],
    ['requestText empty', { requestText: '', now: NOW }],
    ['requestText not a string', { requestText: 1, now: NOW }],
    ['now missing', { requestText: REQUEST_TEXT }],
    ['now not a string', { requestText: REQUEST_TEXT, now: 20261015 }],
    ['now unparsable', { requestText: REQUEST_TEXT, now: 'tomorrow' }],
    ['now impossible date', { requestText: REQUEST_TEXT, now: '2026-02-30T10:00:00+09:00' }],
    ['now without offset (depends on the local time zone)', { requestText: REQUEST_TEXT, now: '2026-10-15T10:00:00' }],
    ['now date only', { requestText: REQUEST_TEXT, now: '2026-10-15' }]
  ])('returns an error without calling the extractor when %s', async (_label, vars) => {
    const extract = vi.fn(async () => EXTRACTED);
    const { provider } = providerWith(extract);

    const response = await provider.callApi('', vars === undefined ? undefined : { vars });

    expect(response.output).toBeUndefined();
    expect(response.error).toMatch(/requestText|now/);
    expect(extract).not.toHaveBeenCalled();
  });

  test('does not put the request text, base time, or API key into variable errors', async () => {
    const { provider } = providerWith(
      vi.fn(async () => EXTRACTED),
      { GEMINI_API_KEY: SECRET_KEY }
    );

    const response = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: 'not-a-date-9999' } });

    expect(response.error).not.toContain(REQUEST_TEXT);
    expect(response.error).not.toContain('not-a-date-9999');
    expect(response.error).not.toContain(SECRET_KEY);
  });

  test('turns an API failure into an error that leaks neither the message, request text, nor key', async () => {
    const failure = new Error(`upstream said: ${REQUEST_TEXT} key=${SECRET_KEY}`);
    failure.name = 'ApiError';
    const { provider } = providerWith(async () => {
      throw failure;
    });

    const response = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(response.output).toBeUndefined();
    expect(response.error).toBeTypeOf('string');
    expect(response.error).not.toContain(REQUEST_TEXT);
    expect(response.error).not.toContain(SECRET_KEY);
    expect(response.error).not.toContain('upstream said');
  });

  test('turns an invalid Gemini output into an error without the raw response', async () => {
    const { provider } = providerWith(async () => {
      throw new GeminiOutputError();
    });

    const response = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(response.output).toBeUndefined();
    expect(response.error).toMatch(/output/i);
  });

  test('turns a throw of a non-Error value into an error', async () => {
    const { provider } = providerWith(async () => {
      throw `raw ${SECRET_KEY}`;
    });

    const response = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(response.output).toBeUndefined();
    expect(response.error).not.toContain(SECRET_KEY);
  });

  test('turns an extractor creation failure into an error with a safe name only, and rebuilds the extractor on the next call', async () => {
    let attempts = 0;
    const provider = new ExtractorProvider(undefined, {
      env: { GEMINI_API_KEY: SECRET_KEY },
      createExtractor: () => {
        attempts += 1;
        const failure = new Error(`cannot read prompt ${SECRET_KEY}`);
        failure.name = 'PromptLoadError';
        throw failure;
      }
    });

    const first = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });
    const second = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    for (const response of [first, second]) {
      expect(response.output).toBeUndefined();
      expect(response.error).toContain('PromptLoadError');
      expect(response.error).not.toContain(SECRET_KEY);
      expect(response.error).not.toContain('cannot read prompt');
    }
    expect(attempts).toBe(2);
  });

  test('does not keep a failed extractor: a later call succeeds once creation works', async () => {
    let attempts = 0;
    const provider = new ExtractorProvider(undefined, {
      env: { GEMINI_API_KEY: SECRET_KEY },
      createExtractor: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient');
        return { extract: async () => EXTRACTED };
      }
    });

    const first = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });
    const second = await provider.callApi('', { vars: { requestText: REQUEST_TEXT, now: NOW } });

    expect(first.error).toBeTypeOf('string');
    expect(second).toEqual({ output: EXTRACTED });
    expect(attempts).toBe(2);
  });

  test('has a stable provider id', () => {
    expect(new ExtractorProvider().id()).toBe('viva-invoice-extractor');
  });

  test('calls the production extractor so the production prompt and base date reach the Gemini client', async () => {
    const { client, calls } = fakeClient(async () => ({ text: JSON.stringify(EXTRACTED) }));
    const provider = new ExtractorProvider(undefined, {
      env: { GEMINI_API_KEY: SECRET_KEY },
      createExtractor: options => createGeminiExtractor({ ...options, client })
    });

    const response = await provider.callApi('', {
      vars: { requestText: REQUEST_TEXT, now: '2026-12-31T16:30:00Z' }
    });

    expect(response).toEqual({ output: EXTRACTED });
    expect(calls).toHaveLength(1);
    const contents = calls[0]?.contents as unknown[];
    const lastTurn = JSON.stringify(contents.at(-1));
    expect(lastTurn).toContain('2027-01-01');
    expect(lastTurn).toContain(REQUEST_TEXT);
    expect(calls[0]?.config?.systemInstruction).toBeTruthy();
  });
});

import { LogLevel } from '@slack/web-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createSafeSlackWebLogger,
  createSlackPoster,
  createSlackWebClient,
  SlackPostRejectedError
} from '../../src/services/slack-poster.ts';
import { createCapturingLogger } from '../helpers.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createSafeSlackWebLogger', () => {
  test('discards raw arguments, emits no console output, and logs only fixed event names', () => {
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { logger, lines } = createCapturingLogger();
    const safeLogger = createSafeSlackWebLogger(logger);

    safeLogger.setName('web-api');
    safeLogger.setLevel(LogLevel.DEBUG);
    expect(safeLogger.getLevel()).toBe(LogLevel.DEBUG);

    safeLogger.debug('secret-token xoxb-dummy', 'taro@example.com');
    safeLogger.info('secret body text');
    safeLogger.warn('warning for taro@example.com', { token: 'xoxb-dummy' });
    safeLogger.error('error for taro@example.com', new Error('sensitive body'));

    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleLogSpy).not.toHaveBeenCalled();
    expect(lines.join('')).not.toContain('taro@example.com');
    expect(lines.join('')).not.toContain('xoxb-dummy');
    expect(lines.join('')).not.toContain('sensitive body');

    const parsed = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    expect(parsed).toEqual([
      expect.objectContaining({ severity: 'WARNING', message: 'slack.web_warn', component: 'slack' }),
      expect.objectContaining({ severity: 'ERROR', message: 'slack.web_error', component: 'slack' })
    ]);
  });
});

describe('createSlackWebClient', () => {
  test('configures timeout 10000ms, retries 0, rejectRateLimitedCalls true, allowAbsoluteUrls false, and safe logger', () => {
    const { logger } = createCapturingLogger();
    const client = createSlackWebClient('xoxb-dummy', logger);
    const internal = client as unknown as {
      timeout: number;
      retryConfig: { retries?: number };
      rejectRateLimitedCalls: boolean;
      allowAbsoluteUrls: boolean;
    };

    expect(internal.timeout).toBe(10_000);
    expect(internal.retryConfig).toEqual({ retries: 0 });
    expect(internal.rejectRateLimitedCalls).toBe(true);
    expect(internal.allowAbsoluteUrls).toBe(false);
  });
});

describe('createSlackPoster', () => {
  test('posts thread message via chat.postMessage and returns message ts', async () => {
    const { logger } = createCapturingLogger();
    const postMessage = vi.fn(async () => ({ ok: true, ts: '1700000001.000100' }));
    const client = { chat: { postMessage } };
    const poster = createSlackPoster({ botToken: 'xoxb-dummy', logger, client });

    const res = await poster.postThreadMessage({
      channelId: 'C0000001',
      threadTs: '1700000000.000100',
      text: '請求書送信の承認プレビューです',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'hello' } }]
    });

    expect(res).toEqual({ ok: true, ts: '1700000001.000100' });
    expect(postMessage).toHaveBeenCalledWith({
      channel: 'C0000001',
      thread_ts: '1700000000.000100',
      text: '請求書送信の承認プレビューです',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'hello' } }]
    });
  });

  test('throws SlackPostRejectedError without PII when Slack returns ok: false', async () => {
    const { logger } = createCapturingLogger();
    const postMessage = vi.fn(async () => ({ ok: false, error: 'invalid_blocks for taro@example.com' }));
    const client = { chat: { postMessage } };
    const poster = createSlackPoster({ botToken: 'xoxb-dummy', logger, client });

    let caught: unknown;
    try {
      await poster.postThreadMessage({
        channelId: 'C0000001',
        threadTs: '1700000000.000100',
        text: 'fallback',
        blocks: [{ type: 'divider' }]
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(SlackPostRejectedError);
    expect((caught as Error).message).not.toContain('taro@example.com');
  });

  test.each([
    ['undefined ok', {}],
    ['non-boolean ok', { ok: 'true' }]
  ])('throws ambiguous non-SlackPostRejectedError when Slack returns %s', async (_label, response) => {
    const { logger } = createCapturingLogger();
    const postMessage = vi.fn(async () => response as { ok?: boolean; ts?: string });
    const client = { chat: { postMessage } };
    const poster = createSlackPoster({ botToken: 'xoxb-dummy', logger, client });

    let caught: unknown;
    try {
      await poster.postThreadMessage({
        channelId: 'C0000001',
        threadTs: '1700000000.000100',
        text: 'fallback',
        blocks: [{ type: 'divider' }]
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(SlackPostRejectedError);
  });
});

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runWithTimeout } from '../../src/utils/timeout.ts';

describe('runWithTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test('returns the result, and leaves no timer and no abort behind', async () => {
    let given: AbortSignal | undefined;

    const result = await runWithTimeout(1000, 'too late', async signal => {
      given = signal;
      return 'done';
    });

    expect(result).toBe('done');
    expect(vi.getTimerCount()).toBe(0);
    expect(given?.aborted).toBe(false);
  });

  test('rejects with the given message at the limit, and aborts the signal', async () => {
    let given: AbortSignal | undefined;
    const result = runWithTimeout(1000, 'too late', signal => {
      given = signal;
      return new Promise<never>(() => {});
    });
    const rejected = expect(result).rejects.toThrow('too late');

    await vi.advanceTimersByTimeAsync(999);
    expect(given?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await rejected;
    expect(given?.aborted).toBe(true);
  });

  test('lets the error of the call out as it is, and clears the timer', async () => {
    const failure = new Error('refused');

    await expect(runWithTimeout(1000, 'too late', () => Promise.reject(failure))).rejects.toBe(failure);

    expect(vi.getTimerCount()).toBe(0);
  });
});

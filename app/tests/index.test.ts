import { describe, expect, test, vi } from 'vitest';
import { closeResources } from '../src/index.ts';
import { createCapturingLogger } from './helpers.ts';

describe('closeResources', () => {
  test('logs server.close_failed for each rejected close promise without throwing', async () => {
    const { logger, lines } = createCapturingLogger();
    const closeOk = vi.fn(async () => {});
    const closeFail = vi.fn(async () => {
      throw new Error('close failed');
    });

    await closeResources([closeOk, closeFail], logger);

    expect(closeOk).toHaveBeenCalledTimes(1);
    expect(closeFail).toHaveBeenCalledTimes(1);
    const entries = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toEqual([
      expect.objectContaining({
        severity: 'ERROR',
        message: 'server.close_failed',
        error: expect.objectContaining({ name: 'Error' })
      })
    ]);
  });
});

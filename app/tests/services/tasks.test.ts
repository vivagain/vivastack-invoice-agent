import { describe, expect, test, vi } from 'vitest';
import type { PrepareTaskPayload } from '../../src/handlers/internal-prepare.ts';
import { createTaskEnqueuer } from '../../src/services/tasks.ts';

describe('createTaskEnqueuer', () => {
  const BASE_OPTIONS = {
    projectId: 'vivastack-invoice-dev-000001',
    location: 'asia-northeast1',
    queue: 'vivastack-invoice-dev-app',
    serviceUrl: 'https://invoice-dev.example.com',
    serviceAccountEmail: 'vivastack-invoice-dev-tasks@vivastack-invoice-dev-000001.iam.gserviceaccount.com'
  };

  const VALID_PAYLOAD: PrepareTaskPayload = {
    eventId: 'Ev12345',
    channelId: 'C0000001',
    threadTs: '1700000000.000100',
    messageTs: '1700000000.000200',
    requestedBy: 'U0000001',
    text: 'send invoice'
  };

  test('enqueues a deterministic task with OIDC token, 180s dispatchDeadline, and 2000ms call timeout', async () => {
    const createTask = vi.fn(async (_request: unknown, _options?: unknown) => [{ name: 'ok' }]);
    const close = vi.fn(async () => {});
    const enqueuer = createTaskEnqueuer({ ...BASE_OPTIONS, client: { createTask, close } });

    await enqueuer.enqueuePrepareTask(VALID_PAYLOAD);

    expect(createTask).toHaveBeenCalledTimes(1);
    const [request, callOptions] = createTask.mock.calls[0] ?? [];
    expect(request).toEqual({
      parent: 'projects/vivastack-invoice-dev-000001/locations/asia-northeast1/queues/vivastack-invoice-dev-app',
      task: {
        name: 'projects/vivastack-invoice-dev-000001/locations/asia-northeast1/queues/vivastack-invoice-dev-app/tasks/prepare-Ev12345',
        dispatchDeadline: { seconds: 180 },
        httpRequest: {
          httpMethod: 'POST',
          url: 'https://invoice-dev.example.com/internal/tasks/prepare',
          headers: { 'Content-Type': 'application/json' },
          body: Buffer.from(JSON.stringify(VALID_PAYLOAD), 'utf8'),
          oidcToken: {
            serviceAccountEmail: BASE_OPTIONS.serviceAccountEmail,
            audience: BASE_OPTIONS.serviceUrl
          }
        }
      }
    });
    expect(callOptions).toMatchObject({ timeout: 2000 });
  });

  test('treats gRPC ALREADY_EXISTS (code 6) as success', async () => {
    const createTask = vi.fn(async () => {
      throw Object.assign(new Error('already exists'), { code: 6 });
    });
    const enqueuer = createTaskEnqueuer({ ...BASE_OPTIONS, client: { createTask, close: async () => {} } });

    await expect(enqueuer.enqueuePrepareTask(VALID_PAYLOAD)).resolves.toBeUndefined();
  });

  test('rethrows non-ALREADY_EXISTS errors', async () => {
    const createTask = vi.fn(async () => {
      throw Object.assign(new Error('unavailable'), { code: 14 });
    });
    const enqueuer = createTaskEnqueuer({ ...BASE_OPTIONS, client: { createTask, close: async () => {} } });

    await expect(enqueuer.enqueuePrepareTask(VALID_PAYLOAD)).rejects.toThrow('unavailable');
  });

  test('rejects when task creation exceeds timeoutMs', async () => {
    const createTask = vi.fn(
      () =>
        new Promise(() => {
          // never resolves
        })
    );
    const enqueuer = createTaskEnqueuer({
      ...BASE_OPTIONS,
      timeoutMs: 25,
      client: { createTask, close: async () => {} }
    });

    await expect(enqueuer.enqueuePrepareTask(VALID_PAYLOAD)).rejects.toThrow(/timeout/i);
  });

  test.each(['', '__reserved__', 'bad/id', 'x'.repeat(129)])(
    'rejects invalid or reserved eventId %j without calling Cloud Tasks',
    async badEventId => {
      const createTask = vi.fn(async () => [{}]);
      const enqueuer = createTaskEnqueuer({ ...BASE_OPTIONS, client: { createTask, close: async () => {} } });

      await expect(enqueuer.enqueuePrepareTask({ ...VALID_PAYLOAD, eventId: badEventId })).rejects.toThrow();
      expect(createTask).not.toHaveBeenCalled();
    }
  );

  test('close closes the underlying CloudTasksClient', async () => {
    const close = vi.fn(async () => {});
    const enqueuer = createTaskEnqueuer({
      ...BASE_OPTIONS,
      client: { createTask: async () => [{}], close }
    });

    await enqueuer.close();

    expect(close).toHaveBeenCalledTimes(1);
  });
});

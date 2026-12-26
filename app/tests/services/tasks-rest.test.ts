import { describe, expect, test, vi } from 'vitest';
import { createRestTaskEnqueuer, TaskRequestError } from '../../src/services/tasks-rest.ts';

const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const QUEUE = 'projects/p-1/locations/asia-northeast1/queues/q-1';
const TASKS_URL = `https://cloudtasks.googleapis.com/v2/${QUEUE}/tasks`;
const payload = {
  eventId: 'Ev0001',
  channelId: 'C0000001',
  threadTs: '1700000000.000100',
  messageTs: '1700000000.000100',
  requestedBy: 'U0000001',
  text: '12月の請求書'
};

function setup(
  create: () => Response | Promise<Response>,
  token = () => Response.json({ access_token: 'tok', expires_in: 3600 })
) {
  let nowMs = 1_000_000;
  const fetchImpl = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
    String(url) === TOKEN_URL ? token() : create()
  );
  const {
    enqueuePrepareTask: enqueue,
    enqueueDecisionTask: enqueueDecision,
    enqueueSendTask: enqueueSend,
    prefetchToken
  } = createRestTaskEnqueuer({
    projectId: 'p-1',
    location: 'asia-northeast1',
    queue: 'q-1',
    serviceUrl: 'https://app.example.com',
    serviceAccountEmail: 'tasks@p-1.iam.gserviceaccount.com',
    timeoutMs: 200,
    fetchImpl,
    now: () => nowMs
  });
  const callsTo = (target: string) => fetchImpl.mock.calls.filter(([url]) => String(url) === target);
  return {
    enqueue,
    enqueueDecision,
    enqueueSend,
    prefetchToken,
    fetchImpl,
    callsTo,
    advance: (ms: number) => {
      nowMs += ms;
    }
  };
}

describe('createRestTaskEnqueuer', () => {
  test('creates a task named after the event, signed as the tasks account', async () => {
    const { enqueue, callsTo } = setup(() => Response.json({}));
    expect(await enqueue(payload)).toBe('created');

    expect(callsTo(TOKEN_URL)[0]?.[1]).toMatchObject({ headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error' });
    const init = callsTo(TASKS_URL)[0]?.[1];
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer tok' } });
    const { task } = JSON.parse(String(init?.body));
    expect(task).toMatchObject({
      name: `${QUEUE}/tasks/prepare-Ev0001`,
      dispatchDeadline: '180s',
      httpRequest: {
        httpMethod: 'POST',
        url: 'https://app.example.com/internal/tasks/prepare',
        headers: { 'Content-Type': 'application/json' },
        oidcToken: { serviceAccountEmail: 'tasks@p-1.iam.gserviceaccount.com', audience: 'https://app.example.com' }
      }
    });
    expect(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8'))).toEqual(payload);
  });

  test('reports a task that already exists as a duplicate', async () => {
    const { enqueue } = setup(() => Response.json({ error: { status: 'ALREADY_EXISTS' } }, { status: 409 }));
    expect(await enqueue(payload)).toBe('duplicate');
  });

  test.each([
    ['another conflict', () => Response.json({ error: { status: 'ABORTED' } }, { status: 409 })],
    ['a conflict without JSON', () => new Response('oops', { status: 409 })],
    ['a conflict with an empty body', () => new Response(null, { status: 409 })]
  ])('treats %s as a failure, so that Slack sends the event again', async (_name, create) => {
    const { enqueue } = setup(create);
    await expect(enqueue(payload)).rejects.toMatchObject({ code: 'create_task_failed', status: 409 });
  });

  test('succeeds even if the unused response body cannot be discarded', async () => {
    const { enqueue } = setup(() => {
      const response = Response.json({});
      vi.spyOn(response.body as ReadableStream, 'cancel').mockRejectedValue(new Error('broken stream'));
      return response;
    });
    expect(await enqueue(payload)).toBe('created');
  });

  test('throws the status only, without the response body', async () => {
    const { enqueue } = setup(() => new Response('detail taro@example.com', { status: 403 }));
    const error = await enqueue(payload).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TaskRequestError);
    expect(error).toMatchObject({ status: 403, code: 'create_task_failed' });
    expect(String(error)).not.toContain('taro');
  });

  test('reuses the token until shortly before it expires', async () => {
    const { enqueue, callsTo, advance } = setup(() => Response.json({}));
    await enqueue(payload);
    await enqueue(payload);
    expect(callsTo(TOKEN_URL)).toHaveLength(1);
    advance(3_590_000);
    await enqueue(payload);
    expect(callsTo(TOKEN_URL)).toHaveLength(2);
  });

  test('asks for a new token once after a 401', async () => {
    const statuses = [401, 200];
    const { enqueue, callsTo } = setup(() => Response.json({}, { status: statuses.shift() ?? 500 }));
    expect(await enqueue(payload)).toBe('created');
    expect(callsTo(TOKEN_URL)).toHaveLength(2);
    expect(callsTo(TASKS_URL)).toHaveLength(2);
  });

  test('fails after a second 401', async () => {
    const { enqueue, callsTo } = setup(() => Response.json({}, { status: 401 }));
    await expect(enqueue(payload)).rejects.toMatchObject({ code: 'create_task_failed', status: 401 });
    expect(callsTo(TASKS_URL)).toHaveLength(2);
  });

  test('shares one token request between simultaneous events and the prefetch', async () => {
    const { enqueue, prefetchToken, callsTo } = setup(() => Response.json({}));
    prefetchToken();
    await Promise.all([enqueue(payload), enqueue({ ...payload, eventId: 'Ev0002' })]);
    expect(callsTo(TOKEN_URL)).toHaveLength(1);
  });

  test('a failed prefetch does not reject and the next event asks again', async () => {
    let ok = false;
    const { enqueue, prefetchToken, callsTo } = setup(
      () => Response.json({}),
      () => (ok ? Response.json({ access_token: 'tok', expires_in: 3600 }) : new Response('', { status: 500 }))
    );
    prefetchToken();
    await vi.waitFor(() => expect(callsTo(TOKEN_URL)).toHaveLength(1));
    await new Promise(resolve => setImmediate(resolve));
    ok = true;
    expect(await enqueue(payload)).toBe('created');
  });

  test.each([
    ['a failed token request', () => new Response('', { status: 500 })],
    ['a token response without a token', () => Response.json({ expires_in: 3600 })],
    ['a token response that is not JSON', () => new Response('oops')]
  ])('fails on %s and calls no queue', async (_name, token) => {
    const { enqueue, callsTo } = setup(() => Response.json({}), token);
    await expect(enqueue(payload)).rejects.toMatchObject({ code: 'token_failed' });
    expect(callsTo(TASKS_URL)).toHaveLength(0);
  });

  test('gives up after the time limit', async () => {
    const { enqueue, fetchImpl } = setup(() => Response.json({}));
    fetchImpl.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    await expect(enqueue(payload)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  test('refuses an invalid event id before any request', async () => {
    const { enqueue, fetchImpl } = setup(() => Response.json({}));
    await expect(enqueue({ ...payload, eventId: '../x' })).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  describe('enqueueDecisionTask', () => {
    const decision = {
      requestId: 'Ev0001',
      code: 'C'.repeat(43),
      action: 'approve',
      userId: 'U0000001',
      channelId: 'C0000001',
      messageTs: '1700000001.000100'
    } as const;

    test('creates a task without a name, so that each press is its own task, signed as the same account', async () => {
      const { enqueueDecision, callsTo } = setup(() => Response.json({}));

      await enqueueDecision(decision);

      const { task } = JSON.parse(String(callsTo(TASKS_URL)[0]?.[1]?.body));
      expect(task).not.toHaveProperty('name');
      expect(task).toMatchObject({
        dispatchDeadline: '180s',
        httpRequest: {
          httpMethod: 'POST',
          url: 'https://app.example.com/internal/tasks/decision',
          headers: { 'Content-Type': 'application/json' },
          oidcToken: { serviceAccountEmail: 'tasks@p-1.iam.gserviceaccount.com', audience: 'https://app.example.com' }
        }
      });
      expect(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8'))).toEqual(decision);
    });

    test('refuses an invalid request id before any request', async () => {
      const { enqueueDecision, fetchImpl } = setup(() => Response.json({}));

      await expect(enqueueDecision({ ...decision, requestId: '../x' })).rejects.toThrow();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    test('throws the status only, without the response body or the code', async () => {
      const { enqueueDecision } = setup(() => new Response(`echo ${decision.code}`, { status: 500 }));

      const error = await enqueueDecision(decision).catch((e: unknown) => e);

      expect(error).toMatchObject({ code: 'create_task_failed', status: 500 });
      expect(String(error)).not.toContain(decision.code);
    });

    test('shares the token and the retry on 401 with the prepare tasks', async () => {
      const statuses = [401, 200];
      const { enqueueDecision, callsTo } = setup(() => Response.json({}, { status: statuses.shift() ?? 500 }));

      await enqueueDecision(decision);

      expect(callsTo(TOKEN_URL)).toHaveLength(2);
      expect(callsTo(TASKS_URL)).toHaveLength(2);
    });
  });

  describe('enqueueSendTask', () => {
    test('names the task send-<requestId>, with only the request id, and gives it the 300 seconds of one run', async () => {
      const { enqueueSend, callsTo } = setup(() => Response.json({}));

      expect(await enqueueSend({ requestId: 'Ev0001' })).toBe('created');

      const { task } = JSON.parse(String(callsTo(TASKS_URL)[0]?.[1]?.body));
      expect(task).toMatchObject({
        name: `${QUEUE}/tasks/send-Ev0001`,
        dispatchDeadline: '300s',
        httpRequest: {
          httpMethod: 'POST',
          url: 'https://app.example.com/internal/tasks/send',
          oidcToken: { serviceAccountEmail: 'tasks@p-1.iam.gserviceaccount.com', audience: 'https://app.example.com' }
        }
      });
      expect(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8'))).toEqual({
        requestId: 'Ev0001'
      });
    });

    test('reports a task of the same name as a duplicate, so that a retried approval succeeds', async () => {
      const { enqueueSend } = setup(() => Response.json({ error: { status: 'ALREADY_EXISTS' } }, { status: 409 }));

      expect(await enqueueSend({ requestId: 'Ev0001' })).toBe('duplicate');
    });

    test('does not take an aborted conflict (also 409) for a duplicate', async () => {
      const { enqueueSend } = setup(() => Response.json({ error: { status: 'ABORTED' } }, { status: 409 }));

      await expect(enqueueSend({ requestId: 'Ev0001' })).rejects.toMatchObject({ code: 'create_task_failed' });
    });

    test('refuses an invalid request id before any request', async () => {
      const { enqueueSend, fetchImpl } = setup(() => Response.json({}));

      await expect(enqueueSend({ requestId: '../x' })).rejects.toThrow();
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    test('keeps the 180 seconds of the prepare and decision tasks', async () => {
      const { enqueue, callsTo } = setup(() => Response.json({}));

      await enqueue(payload);

      expect(JSON.parse(String(callsTo(TASKS_URL)[0]?.[1]?.body)).task.dispatchDeadline).toBe('180s');
    });
  });
});

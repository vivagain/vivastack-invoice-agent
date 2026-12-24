import { CloudTasksClient } from '@google-cloud/tasks';
import type { PrepareTaskPayload } from '../handlers/internal-prepare.ts';
import { assertValidEventId } from './firestore.ts';

const DEFAULT_TIMEOUT_MS = 2000;
const DISPATCH_DEADLINE_SECONDS = 180;
const GRPC_ALREADY_EXISTS = 6;

export type TaskCallOptions = Readonly<{
  timeout?: number;
  signal?: AbortSignal;
}>;

export type TasksClientLike = Readonly<{
  createTask: (
    request: {
      parent: string;
      task: {
        name: string;
        dispatchDeadline: { seconds: number };
        httpRequest: {
          httpMethod: 'POST';
          url: string;
          headers: Record<string, string>;
          body: Buffer;
          oidcToken: {
            serviceAccountEmail: string;
            audience: string;
          };
        };
      };
    },
    options?: TaskCallOptions
  ) => Promise<unknown>;
  close: () => Promise<void>;
}>;

export type TaskEnqueuerOptions = Readonly<{
  projectId: string;
  location: string;
  queue: string;
  serviceUrl: string;
  serviceAccountEmail: string;
  timeoutMs?: number;
  client?: TasksClientLike;
}>;

export type TaskEnqueuer = Readonly<{
  enqueuePrepareTask: (payload: PrepareTaskPayload) => Promise<void>;
  close: () => Promise<void>;
}>;

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === GRPC_ALREADY_EXISTS;
}

export function createTaskEnqueuer(options: TaskEnqueuerOptions): TaskEnqueuer {
  const client: TasksClientLike = options.client ?? new CloudTasksClient();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const parent = `projects/${options.projectId}/locations/${options.location}/queues/${options.queue}`;
  const targetUrl = `${options.serviceUrl}/internal/tasks/prepare`;

  async function enqueuePrepareTask(payload: PrepareTaskPayload): Promise<void> {
    assertValidEventId(payload.eventId);

    const request = {
      parent,
      task: {
        name: `${parent}/tasks/prepare-${payload.eventId}`,
        dispatchDeadline: { seconds: DISPATCH_DEADLINE_SECONDS },
        httpRequest: {
          httpMethod: 'POST' as const,
          url: targetUrl,
          headers: { 'Content-Type': 'application/json' },
          body: Buffer.from(JSON.stringify(payload), 'utf8'),
          oidcToken: {
            serviceAccountEmail: options.serviceAccountEmail,
            audience: options.serviceUrl
          }
        }
      }
    };

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new Error('Cloud Tasks createTask timeout');
        controller.abort(timeoutError);
        reject(timeoutError);
      }, timeoutMs);
    });

    try {
      await Promise.race([
        client.createTask(request, { timeout: timeoutMs, signal: controller.signal }),
        timeoutPromise
      ]);
    } catch (error) {
      if (isAlreadyExistsError(error)) return;
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    enqueuePrepareTask,
    close: () => client.close()
  };
}

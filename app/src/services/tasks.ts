/**
 * @module services/tasks
 * Google Cloud Tasks を用いた `/internal/tasks/prepare` タスクの冪等なエンキューを提供する。
 */
import { CloudTasksClient } from '@google-cloud/tasks';
import { assertValidEventId } from '../domain/event-id.ts';
import type { PrepareTaskPayload } from '../handlers/internal-prepare.ts';

const DEFAULT_TIMEOUT_MS = 2000;
const DISPATCH_DEADLINE_SECONDS = 180;
const GRPC_ALREADY_EXISTS = 6;

/** Cloud Tasks クライアントの `createTask` 呼び出しオプション。 */
export type TaskCallOptions = Readonly<{
  /** RPC タイムアウト（ミリ秒）。 */
  timeout?: number;
  /** リクエスト中断用の AbortSignal。 */
  signal?: AbortSignal;
}>;

/** Cloud Tasks クライアントの最小インターフェース（テスト差し替え用）。 */
export type TasksClientLike = Readonly<{
  /** 指定された HTTP タスクをキューに作成する。 */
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
  /** クライアント接続をクローズする。 */
  close: () => Promise<void>;
}>;

/** {@link createTaskEnqueuer} に渡す設定オプション。 */
export type TaskEnqueuerOptions = Readonly<{
  /** GCP プロジェクト ID。 */
  projectId: string;
  /** Cloud Tasks キューのリージョン。 */
  location: string;
  /** Cloud Tasks キュー名。 */
  queue: string;
  /** タスク送信先サービスの HTTPS オリジン URL。 */
  serviceUrl: string;
  /** OIDC トークン発行に使うサービスアカウントメールアドレス。 */
  serviceAccountEmail: string;
  /** タスク投入のタイムアウト時間（ミリ秒）。省略時は 2000ms。 */
  timeoutMs?: number;
  /** 差し替え用 Cloud Tasks クライアント。省略時は実クライアントを生成する。 */
  client?: TasksClientLike;
}>;

/** `prepare` タスクを Cloud Tasks に投入するためのインターフェース。 */
export type TaskEnqueuer = Readonly<{
  /** ペイロードを指定して `prepare` タスクを投入する。同一イベントの既存タスク（ALREADY_EXISTS）は成功扱いにする。 */
  enqueuePrepareTask: (payload: PrepareTaskPayload) => Promise<void>;
  /** 内部の Cloud Tasks クライアントを終了する。 */
  close: () => Promise<void>;
}>;

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === GRPC_ALREADY_EXISTS;
}

/**
 * Cloud Tasks に `prepare` タスクを投入する {@link TaskEnqueuer} を生成する。
 *
 * @param options - キュー情報・送信先 URL・OIDC サービスアカウント等の設定。
 * @returns 生成された {@link TaskEnqueuer} インスタンス。
 */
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

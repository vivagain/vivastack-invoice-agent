/**
 * @module services/tasks-rest
 * Cloud Tasks の REST API で `prepare`・`decision`・`send` タスクを作る。Slack の受け口を速く起動させるため、Google のライブラリを使わない。
 */
import { assertValidEventId } from '../domain/event-id.ts';
import type { DecisionTaskPayload } from '../domain/slack-interaction.ts';
import type { PrepareTaskPayload } from '../handlers/internal-prepare.ts';

const TASKS_API = 'https://cloudtasks.googleapis.com/v2';
const TOKEN_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const DEFAULT_TIMEOUT_MS = 2000;
const DISPATCH_DEADLINE = '180s';
/** 送信のタスクの期限。1 回の処理の上限（300 秒）に合わせる。 */
const SEND_DISPATCH_DEADLINE = '300s';
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const UNAUTHORIZED = 401;
const CONFLICT = 409;

/** タスクを作った（`created`）、または同じイベントのタスクがすでにある（`duplicate`）。 */
export type EnqueueResult = 'created' | 'duplicate';

/** `prepare` タスクを投入する関数。失敗したら例外を投げる。 */
export type EnqueuePrepareTask = (payload: PrepareTaskPayload) => Promise<EnqueueResult>;

/** `decision` タスク（承認・拒否のボタンの操作）を投入する関数。失敗したら例外を投げる。 */
export type EnqueueDecisionTask = (payload: DecisionTaskPayload) => Promise<void>;

/** `send` タスク（承認の確定の後の送信）を投入する関数。名前は `send-<requestId>`。同じ依頼のタスクがすでにあれば `duplicate`。失敗したら例外を投げる。 */
export type EnqueueSendTask = (payload: SendTaskPayload) => Promise<EnqueueResult>;

/** `send` タスクの本文。宛先・ファイル・承認者は含めず、本体が Firestore から読む（D3）。 */
export type SendTaskPayload = Readonly<{ requestId: string }>;

/** {@link TaskRequestError} の、失敗した段階。 */
export type TaskRequestErrorCode = 'token_failed' | 'create_task_failed';

/** Google の API の失敗。応答の本文は、依頼文を含みうるので持たない（NFR-06）。 */
export class TaskRequestError extends Error {
  /** 失敗した段階。 */
  readonly code: TaskRequestErrorCode;
  /** HTTP ステータス。応答の形が誤っていた場合は、受け取ったステータス。 */
  readonly status: number;

  /**
   * @param code - 失敗した段階。
   * @param status - HTTP ステータス。
   */
  constructor(code: TaskRequestErrorCode, status: number) {
    super(`Cloud Tasks request failed: ${code}`);
    this.name = 'TaskRequestError';
    this.code = code;
    this.status = status;
  }
}

/** {@link createRestTaskEnqueuer} の設定。 */
export type RestTaskEnqueuerOptions = Readonly<{
  /** キューのある GCP プロジェクト ID。 */
  projectId: string;
  /** キューのリージョン。 */
  location: string;
  /** キュー名。 */
  queue: string;
  /** タスクを処理する本体の HTTPS オリジン URL。 */
  serviceUrl: string;
  /** タスクの OIDC トークンを発行するサービスアカウント。 */
  serviceAccountEmail: string;
  /** トークンの取得とタスクの作成を合わせた制限時間（ミリ秒）。省略時は 2000。 */
  timeoutMs?: number;
  /** テストで差し替える fetch。 */
  fetchImpl?: typeof fetch;
  /** テストで差し替える現在時刻（ミリ秒）。 */
  now?: () => number;
}>;

/** Cloud Run のサービスアカウントで Cloud Tasks に投入するクライアント。 */
export type RestTaskEnqueuer = Readonly<{
  enqueuePrepareTask: EnqueuePrepareTask;
  enqueueDecisionTask: EnqueueDecisionTask;
  /** `…-send` のキューに投入する（`queue` に送信のキューを渡したときだけ使う）。 */
  enqueueSendTask: EnqueueSendTask;
  /** トークンを先に取り始める。待たず、失敗しても例外を投げない（次の投入が取り直す）。 */
  prefetchToken: () => void;
}>;

type AccessToken = Readonly<{ value: string; expiresIn: number }>;

/** 使わない本文を読まずに捨てて、接続を返す。捨てられなくても、結果には影響させない。 */
const discardBody = async (response: Response): Promise<void> => {
  await response.body?.cancel().catch(() => undefined);
};

async function requestToken(fetchImpl: typeof fetch, timeoutMs: number): Promise<AccessToken> {
  const response = await fetchImpl(TOKEN_URL, {
    headers: { 'Metadata-Flavor': 'Google' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  });
  const fail = () => new TaskRequestError('token_failed', response.status);
  if (!response.ok) {
    await discardBody(response);
    throw fail();
  }
  const body: unknown = await response.json().catch((error: unknown) => {
    // 時間切れは、そのまま伝えて区別できるようにする
    throw error instanceof SyntaxError ? fail() : error;
  });
  if (typeof body !== 'object' || body === null) throw fail();
  const { access_token: value, expires_in: expiresIn } = body as Record<string, unknown>;
  if (typeof value !== 'string' || value === '' || typeof expiresIn !== 'number') throw fail();
  return { value, expiresIn };
}

/** 期限までトークンを使い回す。同時に求められたら、1 回の取得を共有する。 */
function createTokenSource(fetchImpl: typeof fetch, now: () => number, timeoutMs: number) {
  let cached: { value: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;

  async function refresh(): Promise<string> {
    try {
      const { value, expiresIn } = await requestToken(fetchImpl, timeoutMs);
      cached = { value, expiresAt: now() + expiresIn * 1000 - TOKEN_EXPIRY_MARGIN_MS };
      return value;
    } finally {
      pending = undefined;
    }
  }

  return {
    get: async (): Promise<string> => {
      if (cached && now() < cached.expiresAt) return cached.value;
      pending ??= refresh();
      return pending;
    },
    /** 断られたトークンを捨てる。ほかの要求が取り直した新しいトークンは残す。 */
    reject: (value: string): void => {
      if (cached?.value === value) cached = undefined;
    }
  };
}

/**
 * 409 が「同じ名前のタスクがある」ことを表すか確かめる。競合による中断（`ABORTED`）も 409 で返り、
 * そのときタスクは作られていない。区別しないと、Slack が再送せず、依頼が消える。
 */
async function isAlreadyExists(response: Response): Promise<boolean> {
  const body = (await response.json().catch(() => undefined)) as { error?: { status?: unknown } } | null | undefined;
  return body?.error?.status === 'ALREADY_EXISTS';
}

/** 制限時間を過ぎたら、待つのをやめる。 */
async function withinDeadline<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const { promise: expired, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  return Promise.race([start(), expired]).finally(() => signal.removeEventListener('abort', onAbort));
}

/**
 * Cloud Run のサービスアカウントで `prepare`・`decision`・`send` タスクを投入するクライアントを生成する。キューごとに 1 つ作り、そのキューに合う関数だけを使う。
 * `prepare` は、タスクの名前に `event_id` を使うので、Slack が再送したイベントは `duplicate` になる。
 * `send` は、名前を `send-<requestId>` にする。同じ依頼のタスクが 2 つ動かないので、再試行で投入し直しても `duplicate` になり、成功と同じに扱える。
 * `decision` は、名前を付けない（同じ名前を先に使われると、本物の操作が重複として消えるため。押した人ごとの操作は、本体が判定する）。
 *
 * @param options - キュー・送信先・OIDC のアカウントの設定。
 * @returns 投入する関数と、トークンを先に取る関数。投入は、制限時間を超えたとき（`TimeoutError`）と、
 *   API が失敗したとき（{@link TaskRequestError}）に例外を投げる。401 のときだけ、新しいトークンで 1 回やり直す。
 */
export function createRestTaskEnqueuer(options: RestTaskEnqueuerOptions): RestTaskEnqueuer {
  const { fetchImpl = fetch, now = Date.now, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const parent = `projects/${options.projectId}/locations/${options.location}/queues/${options.queue}`;
  const token = createTokenSource(fetchImpl, now, timeoutMs);

  async function createTask(body: string, signal: AbortSignal): Promise<Response> {
    const accessToken = await withinDeadline(token.get, signal);
    const response = await fetchImpl(`${TASKS_API}/${parent}/tasks`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
      body,
      redirect: 'error',
      signal
    });
    if (response.status === UNAUTHORIZED) token.reject(accessToken);
    return response;
  }

  /**
   * 本体の `path` に POST するタスクを作る。`taskId` があれば名前にして、同じ名前のタスクを `duplicate` にする。
   * 名前がなければ、毎回新しいタスクになる。
   */
  async function enqueueTask(
    path: string,
    payload: unknown,
    taskId?: string,
    dispatchDeadline = DISPATCH_DEADLINE
  ): Promise<EnqueueResult> {
    const signal = AbortSignal.timeout(timeoutMs);
    const task = {
      ...(taskId !== undefined && { name: `${parent}/tasks/${taskId}` }),
      dispatchDeadline,
      httpRequest: {
        httpMethod: 'POST',
        url: `${options.serviceUrl}${path}`,
        headers: { 'Content-Type': 'application/json' },
        body: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64'),
        oidcToken: { serviceAccountEmail: options.serviceAccountEmail, audience: options.serviceUrl }
      }
    };
    const body = JSON.stringify({ task });
    let response = await createTask(body, signal);
    if (response.status === UNAUTHORIZED) {
      await discardBody(response);
      response = await createTask(body, signal);
    }
    if (response.status === CONFLICT && (await isAlreadyExists(response))) return 'duplicate';
    await discardBody(response);
    if (response.ok) return 'created';
    throw new TaskRequestError('create_task_failed', response.status);
  }

  const enqueuePrepareTask: EnqueuePrepareTask = async payload => {
    assertValidEventId(payload.eventId);
    return enqueueTask('/internal/tasks/prepare', payload, `prepare-${payload.eventId}`);
  };

  const enqueueDecisionTask: EnqueueDecisionTask = async payload => {
    assertValidEventId(payload.requestId);
    await enqueueTask('/internal/tasks/decision', payload);
  };

  const enqueueSendTask: EnqueueSendTask = async payload => {
    assertValidEventId(payload.requestId);
    return enqueueTask('/internal/tasks/send', payload, `send-${payload.requestId}`, SEND_DISPATCH_DEADLINE);
  };

  return {
    enqueuePrepareTask,
    enqueueDecisionTask,
    enqueueSendTask,
    prefetchToken: () => {
      token.get().catch(() => undefined);
    }
  };
}

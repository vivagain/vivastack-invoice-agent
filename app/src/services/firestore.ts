/**
 * @module services/firestore
 * Firestore 上の `slack_events` コレクションを用いたイベント重複排除、エンキューリース管理、
 * および `prepare` タスク実行リース・`postAttempted` / `POST_UNKNOWN` 管理を提供する。
 */
import { randomUUID } from 'node:crypto';
import { Firestore, Timestamp, type Transaction } from '@google-cloud/firestore';

const SLACK_EVENTS_COLLECTION = 'slack_events';
const ENQUEUE_LEASE_TTL_MS = 30_000;
const PREPARE_LEASE_TTL_MS = 240_000;
const DEFAULT_TRANSACTION_TIMEOUT_MS = 2000;
const TRANSACTION_MAX_ATTEMPTS = 2;
const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FIRESTORE_RESERVED_ID_PATTERN = /^__.*__$/;
const TERMINAL_PREPARE_STATES = new Set(['DONE', 'TERMINAL_FAILED', 'POST_UNKNOWN']);

/** `prepare` リーストークン不一致または状態競合を表すエラー。 */
export class LeaseLostError extends Error {
  constructor() {
    super('Prepare lease lost or state mismatch');
    this.name = 'LeaseLostError';
  }
}

/** {@link createEventStore} / {@link createPrepareStore} の動作オプション。 */
export type EventStoreOptions = Readonly<{
  /** 現在時刻を返すクロック関数（テスト差し替え用）。 */
  clock?: () => Date;
  /** トランザクションのタイムアウト時間（ミリ秒）。 */
  transactionTimeoutMs?: number;
}>;

/**
 * {@link EventStore.claimSlackEvent} の戻り値型。
 * リース取得成功時は `leaseToken` を返し、失敗時は重複・処理中などの理由を返す。
 */
export type ClaimSlackEventResult =
  | { claimed: true; leaseToken: string }
  | { claimed: false; reason: 'already_handled' | 'already_enqueued' | 'enqueue_in_progress' };

/** Slack イベントのエンキュー状態を Firestore で管理するストアインターフェース。 */
export type EventStore = Readonly<{
  /** イベントのエンキューリースをトランザクションで取得する。 */
  claimSlackEvent: (eventId: string, channelId: string) => Promise<ClaimSlackEventResult>;
  /** 取得済みリースのイベントを `ENQUEUED` へ遷移させる。 */
  markEventEnqueued: (eventId: string, leaseToken: string) => Promise<boolean>;
  /** 取得済みリースのイベントを `FAILED` へ遷移させ、再試行可能にする。 */
  markEventFailed: (eventId: string, leaseToken: string) => Promise<boolean>;
  /** 背後にある Firestore クライアント接続を終了する。 */
  close: () => Promise<void>;
}>;

/** {@link PrepareStore.claimPrepare} の戻り値型。 */
export type ClaimPrepareResult =
  | { claimed: true; leaseToken: string }
  | { claimed: false; reason: 'already_handled' | 'post_ambiguous' | 'in_progress' };

/** {@link PrepareStore.markPrepareDone} の追加オプション。 */
export type PrepareDoneOptions = Readonly<{
  /** 最終状態（既定値 `'DONE'`）。 */
  state?: 'DONE' | 'TERMINAL_FAILED';
  /** Slack 投稿成功時の応答メッセージ ts。 */
  replyMessageTs?: string;
}>;

/** `prepare` タスクの実行リースおよび `postAttempted` / `POST_UNKNOWN` 状態を Firestore で管理するストア。 */
export type PrepareStore = Readonly<{
  /** `prepare` 処理の排他リーストークンを取得する。 */
  claimPrepare: (eventId: string) => Promise<ClaimPrepareResult>;
  /** Slack 投稿試行直前に `postAttempted: true` を記録する（`postAttempted !== true` とリース一致を検証）。 */
  markPostAttempted: (eventId: string, leaseToken: string) => Promise<void>;
  /** 未投稿確定の Slack 拒否時に `postAttempted: false` へ戻す（リース一致を検証）。 */
  clearPostAttempted: (eventId: string, leaseToken: string) => Promise<void>;
  /** 再試行可能エラー時に `prepareState: 'RETRYABLE_FAILED'` へ解放する（リース一致を検証）。 */
  releasePrepareForRetry: (eventId: string, leaseToken: string) => Promise<void>;
  /** 終了状態（`DONE` または `TERMINAL_FAILED`）へ遷移させる（リース一致を検証）。 */
  markPrepareDone: (eventId: string, leaseToken: string, options?: PrepareDoneOptions) => Promise<void>;
  /** Slack 投稿結果不明時に `POST_UNKNOWN` へ遷移させる（リース一致を検証）。 */
  markPostUnknown: (eventId: string, leaseToken: string) => Promise<void>;
}>;

/**
 * Firestore ドキュメント ID として安全な Slack イベント ID かどうかを判定する。
 *
 * @param eventId - 検証対象のイベント ID。
 * @returns 許可文字・長さ範囲を満たし Firestore 予約形式（`__*__`）でない場合 `true`。
 */
export function isValidEventId(eventId: string): boolean {
  return EVENT_ID_PATTERN.test(eventId) && !FIRESTORE_RESERVED_ID_PATTERN.test(eventId);
}

/**
 * Slack イベント ID が有効であることを検証し、不正な場合は例外を投げる。
 *
 * @param eventId - 検証対象のイベント ID。
 * @throws {Error} {@link isValidEventId} が `false` を返す場合。
 */
export function assertValidEventId(eventId: string): void {
  if (!isValidEventId(eventId)) {
    throw new Error('Invalid eventId');
  }
}

/**
 * 指定された GCP プロジェクトとデータベース ID に接続する Firestore インスタンスを生成する。
 *
 * @param projectId - GCP プロジェクト ID。
 * @param databaseId - Firestore データベース ID。
 * @returns 生成された Firestore クライアント。
 */
export function createFirestoreDb(projectId: string, databaseId: string): Firestore {
  return new Firestore({ projectId, databaseId });
}

function toMillis(value: unknown): number | undefined {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'object' && value !== null && 'toMillis' in value && typeof value.toMillis === 'function') {
    const ms: unknown = value.toMillis();
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function isLeaseActive(leaseUntil: unknown, now: Date): boolean {
  const untilMs = toMillis(leaseUntil);
  return untilMs !== undefined && now.getTime() < untilMs;
}

async function runTransactionWithTimeout<T>(
  db: Firestore,
  timeoutMs: number,
  fn: (tx: Transaction) => Promise<T>
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Firestore transaction timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([db.runTransaction(fn, { maxAttempts: TRANSACTION_MAX_ATTEMPTS }), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

function resolveStoreConfig(clockOrOptions?: (() => Date) | EventStoreOptions): {
  clock: () => Date;
  transactionTimeoutMs: number;
} {
  const options: EventStoreOptions =
    typeof clockOrOptions === 'function' ? { clock: clockOrOptions } : (clockOrOptions ?? {});
  return {
    clock: options.clock ?? (() => new Date()),
    transactionTimeoutMs: options.transactionTimeoutMs ?? DEFAULT_TRANSACTION_TIMEOUT_MS
  };
}

/**
 * Slack イベントの重複排除およびエンキューリース管理を行う {@link EventStore} を生成する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param clockOrOptions - 現在時刻関数または {@link EventStoreOptions}。省略時はシステム時刻と既定タイムアウトを使用。
 * @returns {@link EventStore} 実装オブジェクト。
 */
export function createEventStore(db: Firestore, clockOrOptions?: (() => Date) | EventStoreOptions): EventStore {
  const { clock, transactionTimeoutMs } = resolveStoreConfig(clockOrOptions);

  const eventDoc = (eventId: string) => {
    assertValidEventId(eventId);
    return db.collection(SLACK_EVENTS_COLLECTION).doc(eventId);
  };

  async function claimSlackEvent(eventId: string, channelId: string): Promise<ClaimSlackEventResult> {
    const ref = eventDoc(eventId);
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const snap = await tx.get(ref);
      const now = clock();
      const nowTs = Timestamp.fromDate(now);
      const leaseUntilTs = Timestamp.fromDate(new Date(now.getTime() + ENQUEUE_LEASE_TTL_MS));

      if (snap.exists) {
        const data: Record<string, unknown> = snap.data() ?? {};
        if (typeof data.prepareState === 'string' && TERMINAL_PREPARE_STATES.has(data.prepareState)) {
          return { claimed: false, reason: 'already_handled' };
        }
        if (data.postAttempted === true) {
          return { claimed: false, reason: 'already_handled' };
        }
        if (data.status === 'ENQUEUED') {
          return { claimed: false, reason: 'already_enqueued' };
        }
        if (data.status === 'ENQUEUING') {
          if (isLeaseActive(data.enqueueLeaseUntil, now)) {
            return { claimed: false, reason: 'enqueue_in_progress' };
          }
        } else if (data.status !== 'FAILED') {
          return { claimed: false, reason: 'already_handled' };
        }
        const leaseToken = randomUUID();
        tx.update(ref, {
          channelId,
          status: 'ENQUEUING',
          enqueueLeaseToken: leaseToken,
          enqueueLeaseUntil: leaseUntilTs,
          updatedAt: nowTs
        });
        return { claimed: true, leaseToken };
      }

      const leaseToken = randomUUID();
      tx.set(ref, {
        eventId,
        channelId,
        status: 'ENQUEUING',
        enqueueLeaseToken: leaseToken,
        enqueueLeaseUntil: leaseUntilTs,
        createdAt: nowTs,
        updatedAt: nowTs
      });
      return { claimed: true, leaseToken };
    });
  }

  async function finishEnqueue(
    eventId: string,
    leaseToken: string,
    nextStatus: 'ENQUEUED' | 'FAILED',
    timestampField: 'enqueuedAt' | 'failedAt'
  ): Promise<boolean> {
    const ref = eventDoc(eventId);
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const data: Record<string, unknown> = snap.data() ?? {};
      if (data.status !== 'ENQUEUING' || data.enqueueLeaseToken !== leaseToken) {
        return false;
      }
      const nowTs = Timestamp.fromDate(clock());
      tx.update(ref, {
        status: nextStatus,
        enqueueLeaseToken: null,
        enqueueLeaseUntil: null,
        [timestampField]: nowTs,
        updatedAt: nowTs
      });
      return true;
    });
  }

  return {
    claimSlackEvent,
    markEventEnqueued: (eventId, leaseToken) => finishEnqueue(eventId, leaseToken, 'ENQUEUED', 'enqueuedAt'),
    markEventFailed: (eventId, leaseToken) => finishEnqueue(eventId, leaseToken, 'FAILED', 'failedAt'),
    close: () => db.terminate()
  };
}

/**
 * `prepare` タスクの実行リースおよび `postAttempted` / `POST_UNKNOWN` を管理する {@link PrepareStore} を生成する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param clockOrOptions - 現在時刻関数または {@link EventStoreOptions}。
 * @returns {@link PrepareStore} 実装オブジェクト。
 */
export function createPrepareStore(db: Firestore, clockOrOptions?: (() => Date) | EventStoreOptions): PrepareStore {
  const { clock, transactionTimeoutMs } = resolveStoreConfig(clockOrOptions);

  const eventDoc = (eventId: string) => {
    assertValidEventId(eventId);
    return db.collection(SLACK_EVENTS_COLLECTION).doc(eventId);
  };

  async function claimPrepare(eventId: string): Promise<ClaimPrepareResult> {
    const ref = eventDoc(eventId);
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const snap = await tx.get(ref);
      const now = clock();
      const nowTs = Timestamp.fromDate(now);
      const leaseUntilTs = Timestamp.fromDate(new Date(now.getTime() + PREPARE_LEASE_TTL_MS));

      if (!snap.exists) {
        const leaseToken = randomUUID();
        tx.set(ref, {
          eventId,
          prepareState: 'RUNNING',
          prepareLeaseToken: leaseToken,
          prepareLeaseUntil: leaseUntilTs,
          postAttempted: false,
          createdAt: nowTs,
          updatedAt: nowTs
        });
        return { claimed: true, leaseToken };
      }

      const data: Record<string, unknown> = snap.data() ?? {};
      if (typeof data.prepareState === 'string' && TERMINAL_PREPARE_STATES.has(data.prepareState)) {
        return { claimed: false, reason: 'already_handled' };
      }

      const leaseUntilMs = toMillis(data.prepareLeaseUntil);
      if (data.prepareState === 'RUNNING' && leaseUntilMs !== undefined && isLeaseActive(data.prepareLeaseUntil, now)) {
        return { claimed: false, reason: 'in_progress' };
      }

      if (data.postAttempted === true) {
        tx.update(ref, {
          prepareState: 'POST_UNKNOWN',
          prepareLeaseToken: null,
          prepareLeaseUntil: null,
          updatedAt: nowTs
        });
        return { claimed: false, reason: 'post_ambiguous' };
      }

      if (data.postAttempted !== undefined && data.postAttempted !== false) {
        return { claimed: false, reason: 'already_handled' };
      }

      const canReclaim =
        data.prepareState === undefined ||
        data.prepareState === 'RETRYABLE_FAILED' ||
        (data.prepareState === 'RUNNING' && leaseUntilMs !== undefined && !isLeaseActive(data.prepareLeaseUntil, now));
      if (!canReclaim) {
        return { claimed: false, reason: 'already_handled' };
      }

      const leaseToken = randomUUID();
      tx.update(ref, {
        prepareState: 'RUNNING',
        prepareLeaseToken: leaseToken,
        prepareLeaseUntil: leaseUntilTs,
        updatedAt: nowTs
      });
      return { claimed: true, leaseToken };
    });
  }

  async function updateWithLease(
    eventId: string,
    leaseToken: string,
    buildPatch: (data: Record<string, unknown>, nowTs: Timestamp) => Record<string, unknown>
  ): Promise<void> {
    const ref = eventDoc(eventId);
    await runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        throw new LeaseLostError();
      }
      const data: Record<string, unknown> = snap.data() ?? {};
      if (data.prepareState !== 'RUNNING' || data.prepareLeaseToken !== leaseToken) {
        throw new LeaseLostError();
      }
      const nowTs = Timestamp.fromDate(clock());
      tx.update(ref, buildPatch(data, nowTs));
    });
  }

  return {
    claimPrepare,
    markPostAttempted: (eventId, leaseToken) =>
      updateWithLease(eventId, leaseToken, (data, nowTs) => {
        if (data.postAttempted === true) {
          throw new LeaseLostError();
        }
        return { postAttempted: true, updatedAt: nowTs };
      }),
    clearPostAttempted: (eventId, leaseToken) =>
      updateWithLease(eventId, leaseToken, (_data, nowTs) => ({
        postAttempted: false,
        updatedAt: nowTs
      })),
    releasePrepareForRetry: (eventId, leaseToken) =>
      updateWithLease(eventId, leaseToken, (_data, nowTs) => ({
        prepareState: 'RETRYABLE_FAILED',
        prepareLeaseToken: null,
        prepareLeaseUntil: null,
        updatedAt: nowTs
      })),
    markPrepareDone: (eventId, leaseToken, options) =>
      updateWithLease(eventId, leaseToken, (_data, nowTs) => ({
        prepareState: options?.state ?? 'DONE',
        prepareLeaseToken: null,
        prepareLeaseUntil: null,
        ...(options?.replyMessageTs !== undefined && { replyMessageTs: options.replyMessageTs }),
        updatedAt: nowTs
      })),
    markPostUnknown: (eventId, leaseToken) =>
      updateWithLease(eventId, leaseToken, (_data, nowTs) => ({
        prepareState: 'POST_UNKNOWN',
        prepareLeaseToken: null,
        prepareLeaseUntil: null,
        updatedAt: nowTs
      }))
  };
}

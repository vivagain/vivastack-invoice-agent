/**
 * @module services/firestore
 * Firestore 上の `slack_events` コレクションを用いた `prepare` タスク実行リース・`postAttempted` / `POST_UNKNOWN` 管理
 * （Slack の受け口は Firestore を使わず、重複は Cloud Tasks のタスク名で防ぐ。Phase 8）、および Phase 5・6 と共有する
 * `file_states`・`approval_requests` の契約（Zod スキーマとストア）を提供する。
 */
import { randomUUID } from 'node:crypto';
import { type DocumentSnapshot, Firestore, Timestamp, type Transaction } from '@google-cloud/firestore';
import { z } from 'zod';
import { assertValidEventId } from '../domain/event-id.ts';
import { INVOICE_KEY_PATTERN, SEND_HISTORIES, SHA256_HEX_PATTERN, SHARE_STATUSES } from '../domain/invoice-history.ts';

const SLACK_EVENTS_COLLECTION = 'slack_events';
const PREPARE_LEASE_TTL_MS = 240_000;
const DEFAULT_TRANSACTION_TIMEOUT_MS = 2000;
const TRANSACTION_MAX_ATTEMPTS = 2;
const TERMINAL_PREPARE_STATES = new Set(['DONE', 'TERMINAL_FAILED', 'POST_UNKNOWN']);
const FILE_STATES_COLLECTION = 'file_states';
const APPROVAL_REQUESTS_COLLECTION = 'approval_requests';
const APPROVAL_TTL_MS = 72 * 60 * 60 * 1000;
/** Drive ファイル ID として許可する文字（パスの区切りなどを含まない）。 */
export const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** `prepare` リーストークン不一致または状態競合を表すエラー。 */
export class LeaseLostError extends Error {
  constructor() {
    super('Prepare lease lost or state mismatch');
    this.name = 'LeaseLostError';
  }
}

/** {@link createPrepareStore} などの、Firestore のストアの動作オプション。 */
export type FirestoreStoreOptions = Readonly<{
  /** 現在時刻を返すクロック関数（テスト差し替え用）。 */
  clock?: () => Date;
  /** トランザクションのタイムアウト時間（ミリ秒）。 */
  transactionTimeoutMs?: number;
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

/**
 * Firestore の操作に制限時間を付ける。超えたら例外を投げる（操作そのものは止められない）。
 *
 * @param timeoutMs - 制限時間（ミリ秒）。
 * @param operation - 待つ操作。
 * @returns 操作の結果。
 * @throws {Error} 制限時間を超えたとき。
 */
export async function withTimeout<T>(timeoutMs: number, operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Firestore operation timeout'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * トランザクションを、制限時間つきで実行する（`decision-store` も使う）。
 *
 * 注意：制限時間を超えて例外を返しても、裏のトランザクションは止まらず、その後に確定することがある（待つのをやめるだけで、取り消さない）。
 * 呼び出し側は、時間切れの後に「書き込みは起きていない」と決めつけず、再試行のときに、保存済みの状態を読み直してから判断すること
 * （書き込みが済んでいれば、その状態に合う処理に進む）。
 *
 * @param db - Firestore。
 * @param timeoutMs - 制限時間（ミリ秒）。
 * @param fn - トランザクションの関数（Firestore が複数回呼ぶことがある）。
 * @returns `fn` の結果。
 * @throws {Error} 制限時間を超えたとき（書き込みの結果は不明）、または `fn` が投げたとき。
 */
export function runTransactionWithTimeout<T>(
  db: Firestore,
  timeoutMs: number,
  fn: (tx: Transaction) => Promise<T>
): Promise<T> {
  return withTimeout(timeoutMs, db.runTransaction(fn, { maxAttempts: TRANSACTION_MAX_ATTEMPTS }));
}

/**
 * ストアの設定（時計・トランザクションの制限時間）に、既定値を補う。
 *
 * @param clockOrOptions - 現在時刻関数または {@link FirestoreStoreOptions}。
 * @returns 既定値を補った設定。
 */
export function resolveStoreConfig(clockOrOptions?: (() => Date) | FirestoreStoreOptions): {
  clock: () => Date;
  transactionTimeoutMs: number;
} {
  const options: FirestoreStoreOptions =
    typeof clockOrOptions === 'function' ? { clock: clockOrOptions } : (clockOrOptions ?? {});
  return {
    clock: options.clock ?? (() => new Date()),
    transactionTimeoutMs: options.transactionTimeoutMs ?? DEFAULT_TRANSACTION_TIMEOUT_MS
  };
}

/**
 * `prepare` タスクの実行リースおよび `postAttempted` / `POST_UNKNOWN` を管理する {@link PrepareStore} を生成する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param clockOrOptions - 現在時刻関数または {@link FirestoreStoreOptions}。
 * @returns {@link PrepareStore} 実装オブジェクト。
 */
export function createPrepareStore(db: Firestore, clockOrOptions?: (() => Date) | FirestoreStoreOptions): PrepareStore {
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

/** `file_states` の文書が契約（{@link FileStateSchema}）に合わない、または Drive ファイル ID が不正なことを表すエラー。値は含めない。 */
export class FileStateSchemaError extends Error {
  constructor() {
    super('Invalid file_states document');
    this.name = 'FileStateSchemaError';
  }
}

/** 実在する日付だけを通す JST の `YYYY-MM-DD`。 */
const jstDateString = z.iso.date();
/** 月が 01〜12 の `YYYY-MM`。 */
const yearMonthString = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/);
const shareStatusSchema = z.enum(SHARE_STATUSES);
const sendStatusSchema = z.enum(['SENT', 'SEND_UNKNOWN']);
const timestampSchema = z.instanceof(Timestamp);
/** 請求書のキー（`invoiceKeyOf`）の形（定義は `domain/invoice-history.ts`）。`file_states` に保存するので、この形は後から変えない。 */
const invoiceKeySchema = z.string().regex(INVOICE_KEY_PATTERN);
/** Drive の `sha256Checksum`（小文字 64 桁の 16 進）。 */
const sha256Schema = z.string().regex(SHA256_HEX_PATTERN);
/** Firestore の `in` で 1 回に渡せる値の最大数。 */
const FIRESTORE_IN_LIMIT = 30;

/**
 * `file_states/{driveFileId}` の正本契約（Phase 5・6 が更新、Phase 4 は読み取りのみ）。
 * 瞬時は Firestore `Timestamp`、期限日は JST `YYYY-MM-DD` 文字列。
 * Phase 5 不変条件: 送信前に失敗した再送では `lastSentAt`・`lastSendStatus`・`shareStatus`・`shareExpiresAt` を上書きしない。
 *
 * - `invoiceKey`: 請求書のキー。ファイルを置き直すとファイル ID が変わるので、キーでも履歴を探す（D5。1 項目の `in` で自動の索引に乗る）。
 * - `lastSentSha256`: 最後に送信を試みたときの PDF のハッシュ値（Drive の `sha256Checksum`）。
 * - `lastSentAt`（D6）: 「最後に送信を試みた日時」。`SEND_UNKNOWN` でも必ず入れる。「最後の送信が結果不明か」を日時の比較で決めるため。
 * - `lastSendStatus` が `null` でないときは、`lastSentAt`・`lastSentSha256`・`lastRequestId` も `null` でないこと。
 */
export const FileStateSchema = z
  .object({
    fileId: z.string(),
    fileName: z.string(),
    invoiceKey: invoiceKeySchema,
    lastSentAt: timestampSchema.nullable(),
    lastSendStatus: sendStatusSchema.nullable(),
    lastSentSha256: sha256Schema.nullable(),
    shareStatus: shareStatusSchema,
    shareExpiresAt: jstDateString.nullable(),
    revokedAt: timestampSchema.nullable(),
    lastRequestId: z.string().nullable()
  })
  .refine(
    state =>
      state.lastSendStatus === null ||
      (state.lastSentAt !== null && state.lastSentSha256 !== null && state.lastRequestId !== null)
  );

/** 検証済みの `file_states` 文書。 */
export type FileState = z.infer<typeof FileStateSchema>;

/** 送信の途中の段階（`send.phase`）。 */
export const SEND_PHASES = ['CHECKING', 'DRAFTED', 'PUBLISHING', 'SENDING', 'SENT_SAVED', 'ROLLING_BACK'] as const;

/** 送信の途中の段階。 */
export type SendPhase = (typeof SEND_PHASES)[number];

/**
 * `approval_requests` の `send`（送信の状態。承認が確定したときに作る）。後のスライスが足す項目（送信のもの）は、ここでは読まない。
 * 書き換えるときは、文書の元の `send` を広げて、この型にない項目を消さないこと。
 *
 * - `leaseToken`・`leaseUntil`: 実行の排他（330 秒）。誰も持っていなければ `null`。
 * - `attempts`: 排他を**取れた**回数（Cloud Tasks のヘッダの回数は使わない）。
 * - `startedAt`: 承認を確定して `PROCESSING` にした日時。45 分の規則の起点。
 * - `failureReason`: 中止の固定の理由コード（`FAILED` のとき）。
 * - `changedFileIds`: 送信前の照合（Drive）で、プレビューのときと違っていたファイルの ID。中止の知らせを出し直すときに、ファイル名を示すために残す。なければ空。
 * - `shareExpiresAt`: 共有の期限（送信日 JST + `SHARE_TTL_DAYS`）。下書きを作る前に 1 回だけ計算して保存し、再試行では保存した値を使う（日付をまたいでも、メールの期限は変わらない）。なければ `null`。
 * - `draftId`: Gmail の下書きの ID（`DRAFTED` にするときに保存）。なければ `null`。下書きを作った後、保存の前に落ちると、ID のない下書きが残る（D9。送られるのは保存した ID だけ）。
 * - `draftCreateAttempts`: 下書きを作ろうとした回数。差出人を読めた後・作る呼び出しの直前に 1 増やして保存する（認可切れの応答は、下書きができていないので戻す）。
 *   終わりのとき、この回数が保存できた ID の数（`draftId` があれば 1、なければ 0）より多ければ、ID の分からない下書きが残っている可能性がある。なければ 0。
 * - `draftDeleteAttemptedAt`: 下書きを消す呼び出しの直前に保存する日時。次の回で 404 になったとき、「自分で消した」と「人が送った」を見分けるための「前の記録」。
 * - `draftDeletedAt`: 下書きを消せた（または、前の記録があって 404 になり、消したとみなした）後に保存する日時。
 * - `files`: 最初の公開の前に 1 回だけ保存する各ファイルの元の公開状態（`{ fileId, wasPublic }`）。再試行ではこの値を使い、Drive を見直して上書きしない。なければ `null`。
 * - `revokeFailedFileIds`: 戻す途中で共有の解除に失敗したファイルの ID。知らせのやり直しと `send_logs` への記録に使う。なければ空。
 * - `sendAttemptedAt`: `drafts.send` を呼ぶ直前に保存する日時。送った直後に落ちても結果不明を判定する。なければ `null`。
 * - `outcomeUnclear`: 送信の試行結果が不明（408・5xx・時間切れ・通信断など）であるか。確定した拒否（400・401・403・429）のときはこの回の前の値に戻す。既定 `false`。
 * - `gmailMessageId`: 送信に成功したときの Gmail メッセージ ID（`SENT_SAVED` 時に保存）。なければ `null`。
 * - `sentAt`: 送信の成功を保存した日時（`SENT_SAVED` 時に保存）。これを保存した後は共有を戻さない。なければ `null`。
 */
export const SendStateSchema = z.object({
  phase: z.enum(SEND_PHASES),
  leaseToken: z.string().nullable(),
  leaseUntil: timestampSchema.nullable(),
  attempts: z.number().int().nonnegative(),
  startedAt: timestampSchema,
  failureReason: z.string().nullable().default(null),
  changedFileIds: z.array(z.string()).default([]),
  shareExpiresAt: jstDateString.nullable().default(null),
  draftId: z.string().nullable().default(null),
  draftCreateAttempts: z.number().int().nonnegative().default(0),
  draftDeleteAttemptedAt: timestampSchema.nullable().default(null),
  draftDeletedAt: timestampSchema.nullable().default(null),
  files: z
    .array(
      z.object({
        fileId: z.string(),
        wasPublic: z.boolean()
      })
    )
    .nullable()
    .default(null),
  revokeFailedFileIds: z.array(z.string()).default([]),
  sendAttemptedAt: timestampSchema.nullable().default(null),
  outcomeUnclear: z.boolean().default(false),
  gmailMessageId: z.string().nullable().default(null),
  sentAt: timestampSchema.nullable().default(null)
});

/** 検証済みの `send`。 */
export type SendState = z.infer<typeof SendStateSchema>;

/**
 * `approval_requests/{requestId}`（`requestId === eventId`）の正本契約。
 * Phase 5・6 が承認・失効の対象にするのは `PENDING` のみ。`POSTING` は Slack 投稿の前に作り、投稿の確定後に `PENDING` へ進める。
 *
 * `approveCodeHash`・`rejectCodeHash`: 承認ボタンと拒否ボタンの承認コード（別々の乱数）の SHA-256。平文は保存しない（Q1 の案 A）。
 *   この項目ができる前に作られた `PENDING` の文書にはないので、契約に合わない文書として扱い、押された操作は「無効」と返す。
 *
 * `approvedBy`: 操作（承認または拒否）を確定した人。`REJECTED` では、拒否した人を指す（承認した人ではない）。
 *   承認者として読むのは、承認が確定した状態（`PROCESSING`・`SENT`・`FAILED`・`SEND_UNKNOWN`）のときだけにし、状態を見ずに承認者として扱わない。
 *
 * `send`: 送信の状態（{@link SendStateSchema}）。承認が確定する前（`POSTING`・`PENDING`・`REJECTED`・`EXPIRED`）は `null`。項目がなければ `null` として読む。
 *
 * `notifiedAt`: 結果の表示（拒否では、プレビューを「拒否しました」に替えること）が済んだ日時。済んでいなければ `null`。
 *   この項目ができる前に作られた文書（`dev` の `PENDING`）にはないので、なくても契約に合い、`null` として読む。新しい文書は `null` で作る。
 *
 * `logRecordedAt`: `send_logs` に記録できた日時（拒否・失敗などの終わりの状態のとき）。記録できていなければ `null`。
 *   この項目ができる前に作られた文書（スライス 3〜5 で終わった依頼）にはないので、なくても契約に合い、`null` として読む（記録は補われていない）。新しい文書は `null` で作る。
 *
 * `files[]` は、対象のファイル自身の値と、その請求書の最後の送信の値を分けて持つ（最後の送信は別のファイルのことがある）：
 * - 対象のファイル自身: `fileId`・`fileName`・`webViewLink`・`invoiceKey`・`sha256`（プレビューのときの PDF のハッシュ値）・
 *   `shareStatus`・`shareExpiresAt`（このファイル自身の共有の状態。記録がなければ `PRIVATE`・`null`）。
 * - `otherRevokeFailed`: 同じ請求書の対象以外のファイル（ID かキーが合う記録。最後の送信より前のものも含む）に、共有解除の失敗（`REVOKE_FAILED`）があるか。
 * - `sendHistory`: 判定（`resolveSendHistory`）。
 * - 最後の送信: `alreadySent`（`lastSendStatus` が `null` でない、つまり `SENT` または結果不明の `SEND_UNKNOWN` のとき `true`）・
 *   `lastSentAt`・`lastSendStatus`・`lastFileId`・`lastRequestId`・`lastShareStatus`・`lastShareExpiresAt`（なければ `null`）。
 */
export const ApprovalRequestSchema = z.object({
  requestId: z.string(),
  eventId: z.string(),
  channelId: z.string(),
  threadTs: z.string(),
  previewMessageTs: z.string().nullable(),
  requestedBy: z.string(),
  approvedBy: z.string().nullable(),
  notifiedAt: timestampSchema.nullable().default(null),
  logRecordedAt: timestampSchema.nullable().default(null),
  send: SendStateSchema.nullable().default(null),
  status: z.enum(['POSTING', 'PENDING', 'PROCESSING', 'SENT', 'REJECTED', 'FAILED', 'EXPIRED', 'SEND_UNKNOWN']),
  customer: z.object({
    customerId: z.string(),
    companyName: z.string(),
    contactName: z.string(),
    toEmails: z.array(z.string()),
    ccEmails: z.array(z.string())
  }),
  targetMonth: yearMonthString,
  approveCodeHash: sha256Schema,
  rejectCodeHash: sha256Schema,
  files: z
    .array(
      z.object({
        fileId: z.string(),
        fileName: z.string(),
        webViewLink: z.string().nullable(),
        invoiceKey: invoiceKeySchema,
        sha256: sha256Schema,
        sendHistory: z.enum(SEND_HISTORIES),
        alreadySent: z.boolean(),
        lastSentAt: timestampSchema.nullable(),
        lastSendStatus: sendStatusSchema.nullable(),
        lastFileId: z.string().nullable(),
        lastRequestId: z.string().nullable(),
        lastShareStatus: shareStatusSchema.nullable(),
        lastShareExpiresAt: jstDateString.nullable(),
        shareStatus: shareStatusSchema,
        shareExpiresAt: jstDateString.nullable(),
        otherRevokeFailed: z.boolean()
      })
    )
    .min(1), // 空の依頼は、送信前の照合を素通りする（照合する対象がない）ので、契約に合わないものとして扱う
  previewEstimatedExpiresAt: jstDateString,
  createdAt: timestampSchema,
  expiresAt: timestampSchema,
  updatedAt: timestampSchema
});

/** 検証済みの `approval_requests` 文書。 */
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

/** {@link ApprovalStore.beginApprovalPosting} に渡す、ストアが状態・時刻を補う前の承認依頼。 */
export type ApprovalRequestDraft = Omit<
  ApprovalRequest,
  | 'status'
  | 'previewMessageTs'
  | 'approvedBy'
  | 'notifiedAt'
  | 'logRecordedAt'
  | 'send'
  | 'createdAt'
  | 'expiresAt'
  | 'updatedAt'
>;

/** 送信履歴の参照と、承認依頼の投稿前後の保存を行うストア。更新はすべて `prepare` 実行リースを検証する。 */
export type ApprovalStore = Readonly<{
  /**
   * `file_states` を一括取得して Zod 検証する。存在しない文書は結果に含めない。空配列は通信しない。
   *
   * @param fileIds - Drive ファイル ID（重複は除く）。
   * @returns ファイル ID をキーとする検証済み文書。
   * @throws {FileStateSchemaError} ID が不正、または文書が契約に合わない場合（フェイルクローズ）。
   * @throws {Error} タイムアウトまたは Firestore 通信失敗時。
   */
  getFileStates: (fileIds: readonly string[]) => Promise<ReadonlyMap<string, FileState>>;
  /**
   * 請求書のキーが合う `file_states` を探す（ファイルを置き直してファイル ID が変わった履歴を見つけるため）。
   * 重複を除き、1 回に 30 件ずつ `where('invoiceKey', 'in', …)` で読む。検査は {@link ApprovalStore.getFileStates} と同じ。空なら通信しない。
   *
   * @param invoiceKeys - 請求書のキー（`invoiceKeyOf` の形）。
   * @returns 検証済みの文書（0 件以上）。
   * @throws {FileStateSchemaError} キーの形が不正、または見つかった文書が契約に合わない・文書の ID と `fileId` が違う場合（フェイルクローズ）。
   * @throws {Error} タイムアウトまたは Firestore 通信失敗時。
   */
  findFileStatesByInvoiceKeys: (invoiceKeys: readonly string[]) => Promise<readonly FileState[]>;
  /**
   * Slack 投稿の直前に、`POSTING` の承認依頼を作り同時に `postAttempted: true` を設定する（トランザクション）。
   * 前回の確定拒否で残った `POSTING` 文書は上書きする。
   *
   * @throws {LeaseLostError} リース不一致・`postAttempted` が既に `true`・既存文書が `POSTING` 以外の場合（何も書かない）。
   */
  beginApprovalPosting: (params: {
    eventId: string;
    leaseToken: string;
    request: ApprovalRequestDraft;
  }) => Promise<void>;
  /**
   * 投稿の確定後に、承認依頼を `PENDING`（`previewMessageTs` 付き）、イベントを `DONE` に同時に更新する（トランザクション）。
   * 冪等：時間切れで結果が不明だった前回の試行がコミット済みで、イベントが `DONE`・`replyMessageTs` が一致し、承認依頼が
   * `PENDING`・`previewMessageTs` 一致のときは、何も書かずに成功とする。
   *
   * @throws {LeaseLostError} リース不一致・`postAttempted` が `true` でない・承認依頼が `POSTING` でない場合（何も書かない）。
   *   保存済みでも `ts` が一致しない場合は同様に投げる。
   */
  saveApprovalPreview: (params: {
    eventId: string;
    leaseToken: string;
    requestId: string;
    previewMessageTs: string;
  }) => Promise<void>;
}>;

function readHeldLease(snap: DocumentSnapshot, leaseToken: string): Record<string, unknown> {
  const data: Record<string, unknown> = snap.data() ?? {};
  if (!snap.exists || data.prepareState !== 'RUNNING' || data.prepareLeaseToken !== leaseToken) {
    throw new LeaseLostError();
  }
  return data;
}

/**
 * `file_states` の参照と `approval_requests` の保存を行う {@link ApprovalStore} を生成する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param clockOrOptions - 現在時刻関数または {@link FirestoreStoreOptions}。
 * @returns {@link ApprovalStore} 実装オブジェクト。
 */
export function createApprovalStore(
  db: Firestore,
  clockOrOptions?: (() => Date) | FirestoreStoreOptions
): ApprovalStore {
  const { clock, transactionTimeoutMs } = resolveStoreConfig(clockOrOptions);

  const eventDoc = (eventId: string) => {
    assertValidEventId(eventId);
    return db.collection(SLACK_EVENTS_COLLECTION).doc(eventId);
  };
  const requestDoc = (requestId: string) => {
    assertValidEventId(requestId);
    return db.collection(APPROVAL_REQUESTS_COLLECTION).doc(requestId);
  };

  async function getFileStates(fileIds: readonly string[]): Promise<ReadonlyMap<string, FileState>> {
    const ids = [...new Set(fileIds)];
    const states = new Map<string, FileState>();
    if (ids.length === 0) return states;
    if (!ids.every(id => DRIVE_FILE_ID_PATTERN.test(id))) throw new FileStateSchemaError();
    const refs = ids.map(id => db.collection(FILE_STATES_COLLECTION).doc(id));
    for (const snap of await withTimeout(transactionTimeoutMs, db.getAll(...refs))) {
      if (!snap.exists) continue;
      const parsed = FileStateSchema.safeParse(snap.data());
      if (!parsed.success || parsed.data.fileId !== snap.id) throw new FileStateSchemaError();
      states.set(snap.id, parsed.data);
    }
    return states;
  }

  async function findFileStatesByInvoiceKeys(invoiceKeys: readonly string[]): Promise<readonly FileState[]> {
    const keys = [...new Set(invoiceKeys)];
    if (keys.length === 0) return [];
    if (!keys.every(key => INVOICE_KEY_PATTERN.test(key))) throw new FileStateSchemaError();
    const chunks = Array.from({ length: Math.ceil(keys.length / FIRESTORE_IN_LIMIT) }, (_, i) =>
      keys.slice(i * FIRESTORE_IN_LIMIT, (i + 1) * FIRESTORE_IN_LIMIT)
    );
    const snapshots = await Promise.all(
      chunks.map(chunk =>
        withTimeout(transactionTimeoutMs, db.collection(FILE_STATES_COLLECTION).where('invoiceKey', 'in', chunk).get())
      )
    );
    return snapshots
      .flatMap(snapshot => snapshot.docs)
      .map(snap => {
        const parsed = FileStateSchema.safeParse(snap.data());
        if (!parsed.success || parsed.data.fileId !== snap.id) throw new FileStateSchemaError();
        return parsed.data;
      });
  }

  async function beginApprovalPosting(params: {
    eventId: string;
    leaseToken: string;
    request: ApprovalRequestDraft;
  }): Promise<void> {
    const { eventId, leaseToken, request } = params;
    if (request.requestId !== eventId || request.eventId !== eventId) {
      throw new Error('requestId and eventId must equal the Slack event id');
    }
    const eventRef = eventDoc(eventId);
    const requestRef = requestDoc(request.requestId);
    await runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const [eventSnap, requestSnap] = await Promise.all([tx.get(eventRef), tx.get(requestRef)]);
      const event = readHeldLease(eventSnap, leaseToken);
      if (event.postAttempted === true || (requestSnap.exists && requestSnap.data()?.status !== 'POSTING')) {
        throw new LeaseLostError();
      }
      const now = clock();
      const nowTs = Timestamp.fromDate(now);
      tx.set(
        requestRef,
        ApprovalRequestSchema.parse({
          ...request,
          status: 'POSTING',
          previewMessageTs: null,
          approvedBy: null,
          notifiedAt: null,
          logRecordedAt: null,
          send: null,
          createdAt: nowTs,
          expiresAt: Timestamp.fromMillis(now.getTime() + APPROVAL_TTL_MS),
          updatedAt: nowTs
        })
      );
      tx.update(eventRef, { postAttempted: true, updatedAt: nowTs });
    });
  }

  async function saveApprovalPreview(params: {
    eventId: string;
    leaseToken: string;
    requestId: string;
    previewMessageTs: string;
  }): Promise<void> {
    const eventRef = eventDoc(params.eventId);
    const requestRef = requestDoc(params.requestId);
    await runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const [eventSnap, requestSnap] = await Promise.all([tx.get(eventRef), tx.get(requestRef)]);
      const saved = requestSnap.data();
      const alreadySaved =
        eventSnap.data()?.prepareState === 'DONE' &&
        eventSnap.data()?.replyMessageTs === params.previewMessageTs &&
        saved?.status === 'PENDING' &&
        saved.previewMessageTs === params.previewMessageTs;
      if (alreadySaved) return;
      const event = readHeldLease(eventSnap, params.leaseToken);
      if (event.postAttempted !== true || !requestSnap.exists || saved?.status !== 'POSTING') {
        throw new LeaseLostError();
      }
      const nowTs = Timestamp.fromDate(clock());
      tx.update(requestRef, { status: 'PENDING', previewMessageTs: params.previewMessageTs, updatedAt: nowTs });
      tx.update(eventRef, {
        prepareState: 'DONE',
        prepareLeaseToken: null,
        prepareLeaseUntil: null,
        replyMessageTs: params.previewMessageTs,
        updatedAt: nowTs
      });
    });
  }

  return { getFileStates, findFileStatesByInvoiceKeys, beginApprovalPosting, saveApprovalPreview };
}

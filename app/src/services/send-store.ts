/**
 * @module services/send-store
 * 送信のタスク（`/internal/tasks/send`）が使う、`approval_requests` の `send`（送信の状態）と `invoice_locks` の読み書き。
 * 実行の排他（`send.leaseToken`・`send.leaseUntil`。330 秒）を取る・外す、排他の持ち主と処理の期限を確かめて `send` を書く、
 * 依頼を `FAILED` か `SEND_UNKNOWN` にしてロックを外す、知らせと記録が済んだ日時を保存する。
 * 書き換えるときは、文書の元の `send` を広げる（後のスライスが足す項目を消さない）。
 */
import { randomUUID } from 'node:crypto';
import { type DocumentSnapshot, type Firestore, Timestamp, type Transaction } from '@google-cloud/firestore';
import { assertValidEventId } from '../domain/event-id.ts';
import { INVOICE_KEY_PATTERN } from '../domain/invoice-history.ts';
import { laterShareExpiresAt } from '../utils/jst-date.ts';
import { FINISHED_STATUSES, toApprovalLookup } from './decision-store.ts';
import {
  type ApprovalRequest,
  DRIVE_FILE_ID_PATTERN,
  type FileState,
  FileStateSchema,
  FileStateSchemaError,
  type FirestoreStoreOptions,
  resolveStoreConfig,
  runTransactionWithTimeout,
  type SendPhase,
  type SendState
} from './firestore.ts';
import { INVOICE_LOCKS_COLLECTION, lockIdsOf, lockOwnerOf } from './invoice-locks.ts';

const APPROVAL_REQUESTS_COLLECTION = 'approval_requests';
const FILE_STATES_COLLECTION = 'file_states';

/** 実行の排他の長さ。1 リクエストの上限（300 秒）より長くする。延長はしない。 */
export const SEND_LEASE_MS = 330_000;

/** `FAILED` にした理由（`send.failureReason`。`send_logs` の `note` にも使う）。 */
export type SendFailureReason =
  | 'send_not_ready'
  | 'recipient_not_allowed'
  | 'approver_removed'
  | 'history_changed'
  | 'files_changed'
  | 'retries_exhausted'
  | 'stale_request'
  /** Gmail の認可が切れている（トークンの更新が `invalid_grant`、または Gmail が 401）。認可のやり直しが要る。 */
  | 'gmail_auth_expired'
  /** Gmail が送信を確定拒否した（400・403）。この回は送られていない。 */
  | 'gmail_rejected'
  /** メールに入れるファイルの URL がない（下書きを作らずに中止）。 */
  | 'email_incomplete'
  /** 下書きが見つからず、送られたかが分からない（`SEND_UNKNOWN`）。 */
  | 'draft_missing'
  /** 送信結果が不明なまま下書きも削除できず上限に達した（`SEND_UNKNOWN`）。 */
  | 'send_unconfirmed';

/** 排他を取った結果。 */
export type SendClaim =
  /** 排他を取れた。`send` は、`attempts`・`leaseToken`・`leaseUntil` を更新した後の値。 */
  | Readonly<{ kind: 'claimed'; request: ApprovalRequest; send: SendState; leaseToken: string }>
  /** ほかの実行の排他が続いている（何も書かない）。 */
  | Readonly<{ kind: 'busy' }>
  /** `PROCESSING` ではない（何も書かない）。終わりの状態の知らせのやり直しなどは、呼び出し側が決める。 */
  | Readonly<{ kind: 'settled'; request: ApprovalRequest }>
  /** 文書がない・契約に合わない・`PROCESSING` なのに `send` がない（何も書かない。再試行しても変わらない）。値は含めず、項目の名前だけ。 */
  | Readonly<{ kind: 'unusable'; problems: readonly string[] }>;

/** 各ファイルの、公開する前の公開状態（`send.files`）。 */
export type SendFileShareState = Readonly<{ fileId: string; wasPublic: boolean }>;

/** {@link SendStore.failAndUnlock} の引数。 */
export type FailAndUnlockParams = Readonly<{
  requestId: string;
  /** 自分が取った排他。 */
  leaseToken: string;
  /** 中止の固定の理由コード（`send.failureReason`）。 */
  reason: SendFailureReason;
  /** 照合で違いが見つかったファイルの ID（`files_changed` のとき）。`send.changedFileIds` に保存する。 */
  changedFileIds?: readonly string[];
  /** 戻す途中で共有の解除に失敗したファイルの ID。`file_states` を `REVOKE_FAILED` にする（送信履歴の項目は変えない）。 */
  revokeFailedFileIds?: readonly string[];
  /** 戻す途中で共有を解除できたファイルの ID。既存の `file_states` が `REVOKE_FAILED` なら `REVOKED`・`revokedAt` に戻す。 */
  revokedFileIds?: readonly string[];
  /** 処理の期限（排他を取ってから 240 秒）。過ぎていれば何も書かない。 */
  deadline: Date;
  /** 終わりの状態（既定 `FAILED`）。送られたかが分からないときだけ `SEND_UNKNOWN`。 */
  status?: 'FAILED' | 'SEND_UNKNOWN';
}>;

/** 排他を持っているかを確かめる（書き込みの条件）の引数。 */
export type LeaseGuard = Readonly<{
  requestId: string;
  /** 自分が取った排他。 */
  leaseToken: string;
  /** 処理の期限（排他を取ってから 240 秒）。 */
  deadline: Date;
}>;

/** {@link SendStore.saveSent} の引数。 */
export type SaveSentParams = Readonly<{
  requestId: string;
  /** 自分が取った排他。 */
  leaseToken: string;
  /** Gmail API が返した送信済みメッセージ ID。 */
  gmailMessageId: string;
  /** 処理の期限（排他を取ってから 240 秒）。 */
  deadline: Date;
}>;

/** {@link SendStore.saveSent} の戻り値。 */
export type SaveSentResult = Readonly<{ kind: 'saved'; request: ApprovalRequest }> | Readonly<{ kind: 'lease_lost' }>;

/**
 * {@link SendStore.patchSend} で書ける項目。書かない項目は、今の値のまま残る。
 * `draftDeleteAttempted`・`draftDeleted`・`sendAttempted` は、ストアの時計で日時を入れる。
 */
export type SendPatch = Readonly<{
  phase?: SendPhase;
  shareExpiresAt?: string;
  draftId?: string;
  /** 下書きを作ろうとした回数（絶対値。排他の持ち主だけが書くので、読み直さずに足した値を渡す）。 */
  draftCreateAttempts?: number;
  draftDeleteAttempted?: true;
  draftDeleted?: true;
  files?: readonly SendFileShareState[];
  failureReason?: SendFailureReason;
  changedFileIds?: readonly string[];
  revokeFailedFileIds?: readonly string[];
  sendAttempted?: true;
  outcomeUnclear?: boolean;
}>;

/** `file_states` 更新時の楽観的排他事前条件（別の送信が履歴を書き換えていれば更新しない）。 */
export type FileShareExpected = Readonly<{
  lastRequestId: string | null;
  lastSentAtMillis: number | null;
}>;

/** `file_states` の共有解除状態の更新パラメータ。 */
export type FileShareStatusUpdate =
  | Readonly<{ fileId: string; shareStatus: 'REVOKED'; revokedAt: Date; expected?: FileShareExpected }>
  | Readonly<{ fileId: string; shareStatus: 'REVOKE_FAILED'; expected?: FileShareExpected }>;

/** {@link FileShareStore.updateFileShareStatus} の戻り値。 */
export type FileShareUpdateResult =
  'updated' | 'already_revoked' | 'already_revoke_failed' | 'not_public' | 'stale' | 'missing';

/** {@link FileShareStore.canRevokeFile} のパラメータ。 */
export type CanRevokeFileParams = Readonly<{
  fileId: string;
  invoiceKey: string;
  expected: FileShareExpected;
  excludeRequestId?: string;
}>;

/**
 * `file_states` の共有解除状態を更新するストア（Phase 5 の訂正版旧ファイル解除・Phase 6 の日次解除バッチで共有）。
 */
export type FileShareStore = Readonly<{
  /**
   * 1 つのトランザクション内で `file_states/{fileId}` と `invoice_locks`（`key_<invoiceKey>`・`file_<fileId>`）を読み、
   * 共有解除に進んでよいか判定する。
   * - `invoice_locks` に破損ロックまたは他依頼（`owner !== excludeRequestId`）の未終了・読取不能ロックがあれば `false`。
   * - `file_states/{fileId}` が存在しない・`shareStatus` が `'PUBLIC'` でも `'REVOKE_FAILED'` でもない・`expected`（`lastRequestId`・`lastSentAtMillis`）と不一致なら `false`。
   * - すべて満たせば `true`。
   *
   * @param params - {@link CanRevokeFileParams}。
   * @returns 共有解除してよければ `true`。
   * @throws {FileStateSchemaError} `fileId`・`invoiceKey` または既存の `file_states` が契約に合わないとき。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  canRevokeFile: (params: CanRevokeFileParams) => Promise<boolean>;
  /**
   * 既存の `file_states/{fileId}` の共有状態を `'REVOKED'` または `'REVOKE_FAILED'` に更新する（送信履歴項目は維持する）。
   * - 文書が存在しない場合は `'missing'` を返す。
   * - `expected` 指定時に `lastRequestId` または `lastSentAt` が変化していれば上書きせず `'stale'` を返す。
   * - すでに `'REVOKED'` の場合は上書きせず `'already_revoked'` を返す。
   * - 既存が `'PRIVATE'` の場合は書込せず `'not_public'` を返す。
   * - 既存が `'REVOKE_FAILED'` かつ更新先も `'REVOKE_FAILED'` の場合は書込を省略し `'already_revoke_failed'` を返す。
   *
   * @param params - 対象ファイル ID と更新後の共有状態（および任意の事前条件）。
   * @returns 更新結果（{@link FileShareUpdateResult}）。
   * @throws {FileStateSchemaError} ファイル ID または既存文書が {@link FileStateSchema} に合わないとき。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  updateFileShareStatus: (params: FileShareStatusUpdate) => Promise<FileShareUpdateResult>;
}>;

/** 送信のタスクの、状態のストア。 */
export type SendStore = Readonly<{
  /**
   * 排他を取る。`PROCESSING` で、ほかの排他が切れている（または誰も持っていない）ときだけ、`attempts` を 1 増やして取る。
   *
   * @param requestId - 承認依頼の ID。
   * @returns {@link SendClaim}。
   * @throws {Error} `requestId` が文書 ID として使えない、または Firestore の時間切れ・通信失敗のとき。
   */
  claim: (requestId: string) => Promise<SendClaim>;
  /**
   * 排他を外す。持ち主が自分（`leaseToken` が一致）のときだけ。持ち主でなくなっていれば何もしない。
   *
   * @param requestId - 承認依頼の ID。
   * @param leaseToken - 自分が取った排他。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  release: (requestId: string, leaseToken: string) => Promise<void>;
  /**
   * 排他の持ち主と処理の期限を確かめて、`send` の項目を書く（1 つのトランザクション）。`PROCESSING` でない・排他の持ち主が違う・処理の期限を過ぎている、
   * のどれかなら何も書かず `lease_lost` を返す。
   *
   * @param guard - 依頼 ID・自分の排他・処理の期限。
   * @param patch - 書く項目。
   * @returns `saved`（書いた）か `lease_lost`（何も書かなかった）。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  patchSend: (guard: LeaseGuard, patch: SendPatch) => Promise<'saved' | 'lease_lost'>;
  /**
   * 外に影響する操作（下書きの作成・削除）の直前の確認。排他が自分のもので、処理の期限まで `minRemainingMs` 以上残っているときだけ `true`。何も書かない。
   *
   * @param guard - 依頼 ID・自分の排他・処理の期限。
   * @param minRemainingMs - 必要な残り時間（ミリ秒）。操作の上限と、失敗を保存する時間を足したもの。
   * @returns 続けてよければ `true`。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  hasLease: (guard: LeaseGuard, minRemainingMs: number) => Promise<boolean>;
  /**
   * 依頼を `FAILED`（`params.status` が `SEND_UNKNOWN` なら `SEND_UNKNOWN`）にして、排他とロックを外す（1 つのトランザクション）。ロックは、持ち主がこの依頼のものだけを消す。
   * `PROCESSING` でない・排他の持ち主が違う・処理の期限を過ぎている、のどれかなら何も書かず `lease_lost` を返す。
   *
   * @param params - {@link FailAndUnlockParams}。
   * @returns `failed`（書き換えた）か `lease_lost`（何も書かなかった）。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  failAndUnlock: (params: FailAndUnlockParams) => Promise<'failed' | 'lease_lost'>;
  /**
   * 送信成功を 1 つのトランザクションで保存する（`send.phase = 'SENT_SAVED'`・`gmailMessageId`・`sentAt`・`outcomeUnclear = false`、
   * 全ファイルの `file_states` 更新、および `invoice_locks` の解除）。排他トークンと期限を確かめ、すでに同じ `gmailMessageId` で
   * `SENT_SAVED` 済みの場合は冪等に `saved` を返す。
   *
   * @param params - {@link SaveSentParams}。
   * @returns {@link SaveSentResult}。
   * @throws {FileStateSchemaError} ファイル ID または既存の `file_states` が契約に合わないとき。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  saveSent: (params: SaveSentParams) => Promise<SaveSentResult>;
  /**
   * `SENT_SAVED` の完了通知・`send_logs` 記録が終わった後に、`status = 'SENT'` へ遷移して排他を外す。
   * すでに `SENT` の場合は冪等に `'sent'` を返す。
   *
   * @param requestId - 承認依頼の ID。
   * @param leaseToken - 自分が取った排他。
   * @returns `'sent'` または `'lease_lost'`。
   * @throws {Error} Firestore の時間切れ・通信失敗のとき。
   */
  markSent: (requestId: string, leaseToken: string) => Promise<'sent' | 'lease_lost'>;
  /**
   * 終わりの状態（`FAILED`・`SEND_UNKNOWN`・`SENT`・`SENT_SAVED`）の依頼に、知らせが済んだ日時（`notifiedAt`）を保存する。
   * すでにあれば何もしない（最初の日時を残す）。
   *
   * @param requestId - 承認依頼の ID。
   * @throws {Error} 文書がない・許可された状態でない、または Firestore の時間切れ・通信失敗のとき。
   */
  markNotified: (requestId: string) => Promise<void>;
  /**
   * 終わりの状態（`FAILED`・`SEND_UNKNOWN`・`SENT`・`SENT_SAVED`）の依頼に、`send_logs` に記録できた日時（`logRecordedAt`）を保存する。
   * すでにあれば何もしない（最初の日時を残す）。
   *
   * @param requestId - 承認依頼の ID。
   * @throws {Error} 文書がない・許可された状態でない、または Firestore の時間切れ・通信失敗のとき。
   */
  markLogRecorded: (requestId: string) => Promise<void>;
  /**
   * 1 つのトランザクション内で `file_states/{fileId}` と `invoice_locks` を検証し、共有解除してよいか判定する（{@link FileShareStore.canRevokeFile}）。
   */
  canRevokeFile: FileShareStore['canRevokeFile'];
  /**
   * 既存の `file_states/{fileId}` の共有状態を `'REVOKED'` または `'REVOKE_FAILED'` に更新する（{@link FileShareStore.updateFileShareStatus}）。
   */
  updateFileShareStatus: FileShareStore['updateFileShareStatus'];
}>;

/** 既存の `file_states` スナップショットを検証して読み取る。存在しなければ `undefined`、契約違反または ID 不一致は {@link FileStateSchemaError}。 */
function parseExistingFileState(snap: DocumentSnapshot | undefined, expectedFileId: string): FileState | undefined {
  if (!snap?.exists) return undefined;
  const parsed = FileStateSchema.safeParse(snap.data());
  if (!parsed.success || parsed.data.fileId !== expectedFileId) throw new FileStateSchemaError();
  return parsed.data;
}

/**
 * {@link FileShareStore} を生成する。Phase 5 の訂正版旧ファイル解除および Phase 6 の日次解除バッチで利用する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param clockOrOptions - 現在時刻関数または {@link FirestoreStoreOptions}。
 * @returns {@link FileShareStore} 実装オブジェクト。
 */
export function createFileShareStore(
  db: Firestore,
  clockOrOptions?: (() => Date) | FirestoreStoreOptions
): FileShareStore {
  const { transactionTimeoutMs } = resolveStoreConfig(clockOrOptions);

  const canRevokeFile: FileShareStore['canRevokeFile'] = async params => {
    if (!DRIVE_FILE_ID_PATTERN.test(params.fileId) || !INVOICE_KEY_PATTERN.test(params.invoiceKey)) {
      throw new FileStateSchemaError();
    }
    const fileRef = db.collection(FILE_STATES_COLLECTION).doc(params.fileId);
    const lockRefs = lockIdsOf([params]).map(id => db.collection(INVOICE_LOCKS_COLLECTION).doc(id));
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const [fileSnap, ...locks] = await Promise.all([tx.get(fileRef), ...lockRefs.map(lockRef => tx.get(lockRef))]);
      const existing = parseExistingFileState(fileSnap, params.fileId);
      if (
        existing === undefined ||
        (existing.shareStatus !== 'PUBLIC' && existing.shareStatus !== 'REVOKE_FAILED') ||
        existing.lastRequestId !== params.expected.lastRequestId ||
        (existing.lastSentAt?.toMillis() ?? null) !== params.expected.lastSentAtMillis
      ) {
        return false;
      }
      const heldBy = locks.map(lock => (lock.exists ? lockOwnerOf(lock.data()) : undefined));
      if (locks.some((lock, index) => lock.exists && heldBy[index] === undefined)) {
        return false;
      }
      const owners = [
        ...new Set(heldBy.filter((owner): owner is string => owner !== undefined && owner !== params.excludeRequestId))
      ];
      if (owners.length === 0) return true;
      const lookups = await Promise.all(
        owners.map(async owner =>
          toApprovalLookup(await tx.get(db.collection(APPROVAL_REQUESTS_COLLECTION).doc(owner)), owner)
        )
      );
      return !lookups.some(lookup => lookup.kind !== 'found' || !FINISHED_STATUSES.has(lookup.request.status));
    });
  };

  const updateFileShareStatus: FileShareStore['updateFileShareStatus'] = async params => {
    if (!DRIVE_FILE_ID_PATTERN.test(params.fileId)) throw new FileStateSchemaError();
    const fileRef = db.collection(FILE_STATES_COLLECTION).doc(params.fileId);
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const existing = parseExistingFileState(await tx.get(fileRef), params.fileId);
      if (existing === undefined) return 'missing';
      if (
        params.expected !== undefined &&
        (existing.lastRequestId !== params.expected.lastRequestId ||
          (existing.lastSentAt?.toMillis() ?? null) !== params.expected.lastSentAtMillis)
      ) {
        return 'stale';
      }
      if (existing.shareStatus === 'REVOKED') return 'already_revoked';
      if (existing.shareStatus === 'PRIVATE') return 'not_public';
      if (existing.shareStatus === 'REVOKE_FAILED' && params.shareStatus === 'REVOKE_FAILED') {
        return 'already_revoke_failed';
      }
      const next =
        params.shareStatus === 'REVOKED'
          ? FileStateSchema.parse({
              ...existing,
              shareStatus: 'REVOKED',
              revokedAt: Timestamp.fromDate(params.revokedAt)
            })
          : FileStateSchema.parse({
              ...existing,
              shareStatus: 'REVOKE_FAILED'
            });
      tx.set(fileRef, next);
      return 'updated';
    });
  };

  return { canRevokeFile, updateFileShareStatus };
}

/**
 * {@link SendStore} を生成する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param clockOrOptions - 現在時刻関数または {@link FirestoreStoreOptions}。
 * @returns {@link SendStore} 実装オブジェクト。
 */
export function createSendStore(db: Firestore, clockOrOptions?: (() => Date) | FirestoreStoreOptions): SendStore {
  const { clock, transactionTimeoutMs } = resolveStoreConfig(clockOrOptions);
  const { canRevokeFile, updateFileShareStatus } = createFileShareStore(db, clockOrOptions);

  const requestRef = (requestId: string) => {
    assertValidEventId(requestId);
    return db.collection(APPROVAL_REQUESTS_COLLECTION).doc(requestId);
  };
  const transaction = <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> =>
    runTransactionWithTimeout(db, transactionTimeoutMs, fn);

  const claim = (requestId: string): Promise<SendClaim> =>
    transaction(async tx => {
      const ref = requestRef(requestId);
      const snap = await tx.get(ref);
      const lookup = toApprovalLookup(snap, requestId);
      if (lookup.kind !== 'found') {
        return {
          kind: 'unusable',
          problems: lookup.kind === 'missing' ? ['missing'] : ['invalid', ...lookup.problems]
        };
      }
      const { request } = lookup;
      if (request.status !== 'PROCESSING') return { kind: 'settled', request };
      if (request.send === null) return { kind: 'unusable', problems: ['send'] };
      const now = clock();
      if (request.send.leaseUntil !== null && request.send.leaseUntil.toMillis() > now.getTime())
        return { kind: 'busy' };
      const leaseToken = randomUUID();
      const update = {
        leaseToken,
        leaseUntil: Timestamp.fromMillis(now.getTime() + SEND_LEASE_MS),
        attempts: request.send.attempts + 1
      };
      tx.update(ref, { send: { ...snap.data()?.send, ...update }, updatedAt: Timestamp.fromDate(now) });
      return { kind: 'claimed', request, send: { ...request.send, ...update }, leaseToken };
    });

  const release = (requestId: string, leaseToken: string): Promise<void> =>
    transaction(async tx => {
      const ref = requestRef(requestId);
      const data = (await tx.get(ref)).data();
      if (data?.status !== 'PROCESSING' || data.send?.leaseToken !== leaseToken) return;
      tx.update(ref, {
        send: { ...data.send, leaseToken: null, leaseUntil: null },
        updatedAt: Timestamp.fromDate(clock())
      });
    });

  /** 排他が自分のもので、処理の期限の内にある `PROCESSING` の依頼か。 */
  const holdsLease = (request: ApprovalRequest, guard: LeaseGuard, now: Date): boolean =>
    request.status === 'PROCESSING' &&
    request.send?.leaseToken === guard.leaseToken &&
    now.getTime() < guard.deadline.getTime();

  /** 既存の `file_states` から引き継ぐ有効な共有期限（`PUBLIC` または `REVOKE_FAILED` のみ）。 */
  const activeExistingExpiry = (existing: FileState | undefined): string | null =>
    existing !== undefined && (existing.shareStatus === 'PUBLIC' || existing.shareStatus === 'REVOKE_FAILED')
      ? existing.shareExpiresAt
      : null;

  const patchSend = (guard: LeaseGuard, patch: SendPatch): Promise<'saved' | 'lease_lost'> =>
    transaction(async tx => {
      const ref = requestRef(guard.requestId);
      const snap = await tx.get(ref);
      const lookup = toApprovalLookup(snap, guard.requestId);
      const now = clock();
      if (lookup.kind !== 'found' || !holdsLease(lookup.request, guard, now)) return 'lease_lost';
      const {
        draftDeleteAttempted,
        draftDeleted,
        sendAttempted,
        changedFileIds,
        files,
        revokeFailedFileIds,
        ...plain
      } = patch;
      tx.update(ref, {
        send: {
          ...snap.data()?.send,
          ...plain,
          ...(changedFileIds !== undefined && { changedFileIds: [...changedFileIds] }),
          ...(files !== undefined && {
            files: files.map(file => ({ fileId: file.fileId, wasPublic: file.wasPublic }))
          }),
          ...(revokeFailedFileIds !== undefined && { revokeFailedFileIds: [...revokeFailedFileIds] }),
          ...(draftDeleteAttempted && { draftDeleteAttemptedAt: Timestamp.fromDate(now) }),
          ...(draftDeleted && { draftDeletedAt: Timestamp.fromDate(now) }),
          ...(sendAttempted &&
            !(snap.data()?.send?.sendAttemptedAt instanceof Timestamp) && {
              sendAttemptedAt: Timestamp.fromDate(now)
            })
        },
        updatedAt: Timestamp.fromDate(now)
      });
      return 'saved';
    });

  const hasLease = (guard: LeaseGuard, minRemainingMs: number): Promise<boolean> =>
    transaction(async tx => {
      const lookup = toApprovalLookup(await tx.get(requestRef(guard.requestId)), guard.requestId);
      const now = clock();
      return (
        lookup.kind === 'found' &&
        holdsLease(lookup.request, guard, now) &&
        guard.deadline.getTime() - now.getTime() >= minRemainingMs
      );
    });

  const failAndUnlock = (params: FailAndUnlockParams): Promise<'failed' | 'lease_lost'> =>
    transaction(async tx => {
      const ref = requestRef(params.requestId);
      const snap = await tx.get(ref);
      const lookup = toApprovalLookup(snap, params.requestId);
      const now = clock();
      if (lookup.kind !== 'found') return 'lease_lost';
      const { request } = lookup;
      if (!holdsLease(request, params, now)) return 'lease_lost';
      const lockRefs = lockIdsOf(request.files).map(id => db.collection(INVOICE_LOCKS_COLLECTION).doc(id));
      const revokeFailedIds = [...new Set(params.revokeFailedFileIds ?? [])];
      const revokedIds = [...new Set(params.revokedFileIds ?? [])].filter(id => !revokeFailedIds.includes(id));
      const unknownFileIds = params.status === 'SEND_UNKNOWN' ? request.files.map(file => file.fileId) : [];
      const trackedFileIds = [...new Set([...revokeFailedIds, ...revokedIds, ...unknownFileIds])];
      if (!trackedFileIds.every(id => DRIVE_FILE_ID_PATTERN.test(id))) throw new FileStateSchemaError();
      const fileStateRefs = trackedFileIds.map(id => db.collection(FILE_STATES_COLLECTION).doc(id));
      const [locks, fileStateSnaps] = await Promise.all([
        Promise.all(lockRefs.map(lockRef => tx.get(lockRef))),
        Promise.all(fileStateRefs.map(fileRef => tx.get(fileRef)))
      ]);
      const nowTs = Timestamp.fromDate(now);
      const fileSnapById = new Map(trackedFileIds.map((id, i) => [id, fileStateSnaps[i]]));
      if (params.status === 'SEND_UNKNOWN') {
        const lastSentAt = request.send?.sendAttemptedAt ?? nowTs;
        const publishedFiles = request.send?.files ?? null;
        const shareExpiresAtCurrent = request.send?.shareExpiresAt ?? null;
        for (const reqFile of request.files) {
          const existing = parseExistingFileState(fileSnapById.get(reqFile.fileId), reqFile.fileId);
          const publishedEntry = publishedFiles?.find(item => item.fileId === reqFile.fileId);
          const nextShare =
            publishedEntry !== undefined
              ? {
                  shareStatus: 'PUBLIC' as const,
                  shareExpiresAt: laterShareExpiresAt(activeExistingExpiry(existing), shareExpiresAtCurrent),
                  revokedAt: null
                }
              : {
                  shareStatus: existing?.shareStatus ?? ('PRIVATE' as const),
                  shareExpiresAt: existing?.shareExpiresAt ?? null,
                  revokedAt: existing?.revokedAt ?? null
                };
          tx.set(
            db.collection(FILE_STATES_COLLECTION).doc(reqFile.fileId),
            FileStateSchema.parse({
              fileId: reqFile.fileId,
              fileName: reqFile.fileName,
              invoiceKey: reqFile.invoiceKey,
              lastSentAt,
              lastSendStatus: 'SEND_UNKNOWN',
              lastSentSha256: reqFile.sha256,
              lastRequestId: request.requestId,
              ...nextShare
            })
          );
        }
      } else {
        for (const fileId of revokeFailedIds) {
          const fileRef = db.collection(FILE_STATES_COLLECTION).doc(fileId);
          const existing = fileSnapById.get(fileId);
          if (existing?.exists) {
            tx.update(fileRef, { shareStatus: 'REVOKE_FAILED' });
            continue;
          }
          const reqFile = request.files.find(file => file.fileId === fileId);
          if (reqFile !== undefined) {
            tx.set(
              fileRef,
              FileStateSchema.parse({
                fileId: reqFile.fileId,
                fileName: reqFile.fileName,
                invoiceKey: reqFile.invoiceKey,
                lastSentAt: null,
                lastSendStatus: null,
                lastSentSha256: null,
                shareStatus: 'REVOKE_FAILED',
                shareExpiresAt: null,
                revokedAt: null,
                lastRequestId: null
              })
            );
          }
        }
        for (const fileId of revokedIds) {
          const existing = fileSnapById.get(fileId);
          if (existing?.exists && existing.data()?.shareStatus === 'REVOKE_FAILED') {
            tx.update(db.collection(FILE_STATES_COLLECTION).doc(fileId), {
              shareStatus: 'REVOKED',
              revokedAt: nowTs
            });
          }
        }
      }
      tx.update(ref, {
        status: params.status ?? 'FAILED',
        send: {
          ...snap.data()?.send,
          leaseToken: null,
          leaseUntil: null,
          failureReason: params.reason,
          ...(params.changedFileIds !== undefined && { changedFileIds: [...params.changedFileIds] }),
          ...(params.revokeFailedFileIds !== undefined && {
            revokeFailedFileIds: revokeFailedIds
          })
        },
        updatedAt: nowTs
      });
      locks.forEach((lock, index) => {
        const lockRef = lockRefs[index];
        if (lockRef !== undefined && lockOwnerOf(lock.data()) === params.requestId) tx.delete(lockRef);
      });
      return 'failed';
    });

  const saveSent = (params: SaveSentParams): Promise<SaveSentResult> =>
    transaction(async tx => {
      const ref = requestRef(params.requestId);
      const snap = await tx.get(ref);
      const lookup = toApprovalLookup(snap, params.requestId);
      const now = clock();
      if (lookup.kind !== 'found') return { kind: 'lease_lost' };
      const { request } = lookup;
      if (
        request.status === 'PROCESSING' &&
        request.send?.phase === 'SENT_SAVED' &&
        request.send.leaseToken === params.leaseToken &&
        request.send.gmailMessageId === params.gmailMessageId &&
        now.getTime() < params.deadline.getTime()
      ) {
        return { kind: 'saved', request };
      }
      if (
        !holdsLease(request, params, now) ||
        request.send?.phase !== 'SENDING' ||
        request.send.shareExpiresAt === null
      ) {
        return { kind: 'lease_lost' };
      }
      const trackedIds = [...new Set(request.files.map(file => file.fileId))];
      if (!trackedIds.every(id => DRIVE_FILE_ID_PATTERN.test(id))) throw new FileStateSchemaError();
      const lockRefs = lockIdsOf(request.files).map(id => db.collection(INVOICE_LOCKS_COLLECTION).doc(id));
      const fileStateRefs = trackedIds.map(id => db.collection(FILE_STATES_COLLECTION).doc(id));
      const [locks, fileStateSnaps] = await Promise.all([
        Promise.all(lockRefs.map(lockRef => tx.get(lockRef))),
        Promise.all(fileStateRefs.map(fileRef => tx.get(fileRef)))
      ]);
      const fileSnapById = new Map(trackedIds.map((id, i) => [id, fileStateSnaps[i]]));
      const nowTs = Timestamp.fromDate(now);
      for (const reqFile of request.files) {
        const existing = parseExistingFileState(fileSnapById.get(reqFile.fileId), reqFile.fileId);
        tx.set(
          db.collection(FILE_STATES_COLLECTION).doc(reqFile.fileId),
          FileStateSchema.parse({
            fileId: reqFile.fileId,
            fileName: reqFile.fileName,
            invoiceKey: reqFile.invoiceKey,
            lastSentAt: nowTs,
            lastSendStatus: 'SENT',
            lastSentSha256: reqFile.sha256,
            shareStatus: 'PUBLIC',
            shareExpiresAt: laterShareExpiresAt(activeExistingExpiry(existing), request.send.shareExpiresAt),
            revokedAt: null,
            lastRequestId: request.requestId
          })
        );
      }
      const nextSend: SendState = {
        ...request.send,
        phase: 'SENT_SAVED',
        gmailMessageId: params.gmailMessageId,
        sentAt: nowTs,
        outcomeUnclear: false,
        failureReason: null,
        changedFileIds: []
      };
      tx.update(ref, {
        send: { ...snap.data()?.send, ...nextSend },
        updatedAt: nowTs
      });
      locks.forEach((lock, index) => {
        const lockRef = lockRefs[index];
        if (lockRef !== undefined && lockOwnerOf(lock.data()) === params.requestId) tx.delete(lockRef);
      });
      return { kind: 'saved', request: { ...request, send: nextSend, updatedAt: nowTs } };
    });

  const markSent = (requestId: string, leaseToken: string): Promise<'sent' | 'lease_lost'> =>
    transaction(async tx => {
      const ref = requestRef(requestId);
      const snap = await tx.get(ref);
      const lookup = toApprovalLookup(snap, requestId);
      if (lookup.kind !== 'found') return 'lease_lost';
      const { request } = lookup;
      if (request.status === 'SENT') return 'sent';
      if (
        request.status !== 'PROCESSING' ||
        request.send?.phase !== 'SENT_SAVED' ||
        request.send.leaseToken !== leaseToken
      ) {
        return 'lease_lost';
      }
      const nowTs = Timestamp.fromDate(clock());
      tx.update(ref, {
        status: 'SENT',
        send: { ...snap.data()?.send, leaseToken: null, leaseUntil: null },
        updatedAt: nowTs
      });
      return 'sent';
    });

  const hasSentSavedPhase = (send: unknown): send is { phase: 'SENT_SAVED' } =>
    typeof send === 'object' && send !== null && 'phase' in send && send.phase === 'SENT_SAVED';

  /** 通知や記録の保存を許す状態（`FAILED`・`SEND_UNKNOWN`・`SENT`・`SENT_SAVED`）。 */
  const canRecordPostOutcome = (data: Record<string, unknown> | undefined): data is Record<string, unknown> =>
    data !== undefined &&
    (data.status === 'FAILED' ||
      data.status === 'SEND_UNKNOWN' ||
      data.status === 'SENT' ||
      (data.status === 'PROCESSING' && hasSentSavedPhase(data.send)));

  /** 終わりの状態（`FAILED`・`SEND_UNKNOWN`・`SENT`・`SENT_SAVED`）の依頼に、日時の項目（`notifiedAt`・`logRecordedAt`）を 1 度だけ保存する。すでにあれば最初の日時を残す。 */
  const markFailed =
    (field: 'notifiedAt' | 'logRecordedAt') =>
    (requestId: string): Promise<void> =>
      transaction(async tx => {
        const ref = requestRef(requestId);
        const snap = await tx.get(ref);
        const data = snap.data();
        if (!snap.exists || !canRecordPostOutcome(data)) {
          throw new Error('approval request has not ended');
        }
        if (data?.[field] instanceof Timestamp) return;
        const now = Timestamp.fromDate(clock());
        tx.update(ref, { [field]: now, updatedAt: now });
      });

  return {
    claim,
    release,
    patchSend,
    hasLease,
    failAndUnlock,
    saveSent,
    markSent,
    markNotified: markFailed('notifiedAt'),
    markLogRecorded: markFailed('logRecordedAt'),
    canRevokeFile,
    updateFileShareStatus
  };
}

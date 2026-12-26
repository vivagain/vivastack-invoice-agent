/**
 * @module services/decision-store
 * 承認・拒否のボタンの操作を判定するための、`approval_requests` の読み取りと、拒否の確定（スライス 3）・承認の確定（スライス 5）。
 */
import { type DocumentSnapshot, type Firestore, Timestamp } from '@google-cloud/firestore';
import { assertValidEventId } from '../domain/event-id.ts';
import type { ApprovalExamination, DecisionLookup, RejectionExamination } from './decision-examination.ts';
import {
  type ApprovalRequest,
  ApprovalRequestSchema,
  type FirestoreStoreOptions,
  resolveStoreConfig,
  runTransactionWithTimeout,
  withTimeout
} from './firestore.ts';
import { INVOICE_LOCKS_COLLECTION, lockIdsOf, lockOwnerOf } from './invoice-locks.ts';

export type { DecisionLookup } from './decision-examination.ts';

const APPROVAL_REQUESTS_COLLECTION = 'approval_requests';

/** `invalid` の `problems` に入れる項目の名前の上限（壊れた文書の `files` が多くても、ログを大きくしない）。 */
const MAX_PROBLEMS = 20;

/** ロックの持ち主の依頼がこの状態なら、終わっているので、ロックを引き継いでよい。`PENDING`・`POSTING`・`PROCESSING` は引き継がない。 */
export const FINISHED_STATUSES: ReadonlySet<string> = new Set([
  'SENT',
  'REJECTED',
  'FAILED',
  'EXPIRED',
  'SEND_UNKNOWN'
]);

/** {@link DecisionStore.confirmRejection} の引数。 */
export type ConfirmRejectionParams = Readonly<{
  /** 承認依頼の ID（文書 ID）。 */
  requestId: string;
  /** 押した人（Slack のユーザー ID）。`proceed` のとき、`approvedBy` に保存する。 */
  userId: string;
  /** 読み直した文書の判定。副作用のない関数にすること（トランザクションの中で複数回呼ばれることがある）。 */
  examine: (lookup: DecisionLookup) => RejectionExamination;
}>;

/** {@link DecisionStore.confirmApproval} の引数。 */
export type ConfirmApprovalParams = Readonly<{
  /** 承認依頼の ID（文書 ID）。 */
  requestId: string;
  /** 押した人（Slack のユーザー ID）。`proceed` のとき、`approvedBy` に保存する。 */
  userId: string;
  /** 読み直した文書の判定。副作用のない関数にすること（トランザクションの中で複数回呼ばれることがある）。 */
  examine: (lookup: DecisionLookup) => ApprovalExamination;
}>;

/**
 * 承認の確定の結果。{@link ApprovalExamination} のほかに、`blocked`（同じ請求書かファイルのロックを、終わっていない依頼が持っている。何も書かない）。
 * `in_progress` は持ち主が処理中（または終わっていない状態）、`unknown_owner` は持ち主の文書がない・契約に合わない（引き継がない）。
 */
export type ApprovalConfirmation =
  | ApprovalExamination
  | Readonly<{ kind: 'blocked'; reason: 'in_progress' | 'unknown_owner'; request: ApprovalRequest }>;

/** 承認・拒否の判定のための、承認依頼のストア。 */
export type DecisionStore = Readonly<{
  /**
   * 承認依頼を 1 件読み、契約に合うか検査する。契約に合わない文書は、例外にせず `invalid` として返す
   * （デプロイ前の文書で、押した人に例外が見えないようにする。文書の値は返さず、合わない項目のパスだけを返す）。
   *
   * @param requestId - 承認依頼の ID（文書 ID）。
   * @returns 読み取り結果。
   * @throws {Error} `requestId` が文書 ID として使えない、または Firestore の時間切れ・通信失敗のとき（タスクの再試行に任せる）。
   */
  getApprovalRequest: (requestId: string) => Promise<DecisionLookup>;
  /**
   * 拒否を 1 回だけ確定する。トランザクションの中で文書を読み直し、呼び出し側が渡した `examine`（サービスが、確かめる順番 ①〜⑤の規則
   * `examineDecision` を使って作る関数）に渡す。
   * 操作の種類が `reject` の `proceed` のときだけ、同じトランザクションで `REJECTED`・`approvedBy`（押した人）に書き換える。
   * `reply`・`redisplay` は何も書かず、判定をそのまま返す（確定と同時に別の操作が状態を変えたときは、このトランザクション側の判定が勝つ）。
   * `reject` 以外の `proceed`（承認）は、何も書かずに例外にする（承認を拒否として保存しないための歯止め）。
   *
   * Firestore はトランザクションの関数を複数回呼ぶことがあるので、`examine` は副作用のない関数にすること。
   *
   * @param params - {@link ConfirmRejectionParams}。
   * @returns `examine` の結果。`proceed` が返ったときは、書き換え済み。
   * @throws {Error} `requestId` が文書 ID として使えない、`reject` 以外の `proceed` が返った、または Firestore の時間切れ・通信失敗のとき
   *   （時間切れ・通信失敗は、タスクの再試行に任せる）。
   */
  confirmRejection: (params: ConfirmRejectionParams) => Promise<RejectionExamination>;
  /**
   * 承認を 1 回だけ確定する。トランザクションの中で文書を読み直し、`examine` に渡す。`proceed`（操作の種類は `approve`）のときだけ、
   * 同じトランザクションで、全ファイルの請求書のキーとファイル ID のロック（`invoice_locks`。D7）を取り、`PROCESSING`・`approvedBy`・
   * `send`（`CHECKING`・`attempts: 0`・`startedAt`）を書く。ロックの持ち主が終わった依頼なら引き継ぎ、そうでなければ（処理中・状態が不明・
   * 持ち主の文書がない・契約に合わない）何も書かずに `blocked` を返す。読み取りはすべて書き込みの前に行う。
   * `reply`・`resume` は何も書かず、判定をそのまま返す。`approve` 以外の `proceed`（拒否）は、何も書かずに例外にする。
   *
   * @param params - {@link ConfirmApprovalParams}。
   * @returns `examine` の結果か `blocked`。`proceed` が返ったときは、書き換え済み。
   * @throws {Error} `requestId` が文書 ID として使えない、`approve` 以外の `proceed` が返った、または Firestore の時間切れ・通信失敗のとき
   *   （時間切れは、書き込みの結果が不明。再試行で保存済みの状態を読み直す）。
   */
  confirmApproval: (params: ConfirmApprovalParams) => Promise<ApprovalConfirmation>;
  /**
   * 結果の表示が済んだ日時（`notifiedAt`）を保存する。すでにあれば何もしない（最初の日時を残す）。
   *
   * @param requestId - 承認依頼の ID（文書 ID）。
   * @throws {Error} 文書がない、または `REJECTED` でないとき、または Firestore の時間切れ・通信失敗のとき（タスクの再試行に任せる）。
   */
  markNotified: (requestId: string) => Promise<void>;
  /**
   * `send_logs` に記録できた日時（`logRecordedAt`）を保存する。すでにあれば何もしない（最初の日時を残す）。
   *
   * @param requestId - 承認依頼の ID（文書 ID）。
   * @throws {Error} 文書がない、または `REJECTED` でないとき、または Firestore の時間切れ・通信失敗のとき（タスクの再試行に任せる）。
   */
  markLogRecorded: (requestId: string) => Promise<void>;
}>;

/** zod の issue のパスを、`a.0.b` の形の名前にする。重複を除き、`MAX_PROBLEMS` 件までにする。 */
const toProblems = (paths: readonly (readonly PropertyKey[])[]): string[] =>
  [...new Set(paths.map(path => (path.length === 0 ? 'document' : path.map(String).join('.'))))].slice(0, MAX_PROBLEMS);

/**
 * 文書のスナップショットを、契約に合うか検査して読み取り結果にする（送信のストアも使う）。
 *
 * @param snap - 文書のスナップショット。
 * @param requestId - 文書 ID（文書の `requestId` と一致すること）。
 * @returns 読み取り結果。値は含めず、合わない項目のパスだけを返す。
 */
export function toApprovalLookup(snap: Pick<DocumentSnapshot, 'exists' | 'data'>, requestId: string): DecisionLookup {
  if (!snap.exists) return { kind: 'missing' };
  const parsed = ApprovalRequestSchema.safeParse(snap.data());
  if (!parsed.success) return { kind: 'invalid', problems: toProblems(parsed.error.issues.map(issue => issue.path)) };
  if (parsed.data.requestId !== requestId) return { kind: 'invalid', problems: ['requestId'] };
  return { kind: 'found', request: parsed.data };
}

/**
 * {@link DecisionStore} を生成する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param clockOrOptions - 現在時刻関数または {@link FirestoreStoreOptions}。
 * @returns {@link DecisionStore} 実装オブジェクト。
 */
export function createDecisionStore(
  db: Firestore,
  clockOrOptions?: (() => Date) | FirestoreStoreOptions
): DecisionStore {
  const { clock, transactionTimeoutMs } = resolveStoreConfig(clockOrOptions);

  const requestRef = (requestId: string) => {
    assertValidEventId(requestId);
    return db.collection(APPROVAL_REQUESTS_COLLECTION).doc(requestId);
  };

  async function getApprovalRequest(requestId: string): Promise<DecisionLookup> {
    const snap = await withTimeout(transactionTimeoutMs, requestRef(requestId).get());
    return toApprovalLookup(snap, requestId);
  }

  async function confirmRejection(params: ConfirmRejectionParams): Promise<RejectionExamination> {
    const ref = requestRef(params.requestId);
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const examination = params.examine(toApprovalLookup(await tx.get(ref), params.requestId));
      if (examination.kind === 'proceed') {
        if (examination.action !== 'reject')
          throw new Error('confirmRejection received a proceed that is not a rejection');
        tx.update(ref, { status: 'REJECTED', approvedBy: params.userId, updatedAt: Timestamp.fromDate(clock()) });
      }
      return examination;
    });
  }

  /** 承認の確定のトランザクション。読み取り（依頼 → ロック → 持ち主の依頼）をすべて終えてから、書き込む。 */
  async function confirmApproval(params: ConfirmApprovalParams): Promise<ApprovalConfirmation> {
    const ref = requestRef(params.requestId);
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const examination = params.examine(toApprovalLookup(await tx.get(ref), params.requestId));
      if (examination.kind !== 'proceed') return examination;
      if (examination.action !== 'approve')
        throw new Error('confirmApproval received a proceed that is not an approval');
      const { request } = examination;

      const lockRefs = lockIdsOf(request.files).map(id => db.collection(INVOICE_LOCKS_COLLECTION).doc(id));
      const locks = await Promise.all(lockRefs.map(lockRef => tx.get(lockRef)));
      const heldBy = locks.map(lock => (lock.exists ? lockOwnerOf(lock.data()) : undefined));
      if (locks.some((lock, index) => lock.exists && heldBy[index] === undefined)) {
        return { kind: 'blocked', reason: 'unknown_owner', request };
      }
      const owners = [
        ...new Set(heldBy.filter((owner): owner is string => owner !== undefined && owner !== params.requestId))
      ];
      const lookups = await Promise.all(
        owners.map(async owner => toApprovalLookup(await tx.get(requestRef(owner)), owner))
      );
      if (lookups.some(lookup => lookup.kind !== 'found')) return { kind: 'blocked', reason: 'unknown_owner', request };
      if (lookups.some(lookup => lookup.kind === 'found' && !FINISHED_STATUSES.has(lookup.request.status))) {
        return { kind: 'blocked', reason: 'in_progress', request };
      }

      const now = Timestamp.fromDate(clock());
      tx.update(ref, {
        status: 'PROCESSING',
        approvedBy: params.userId,
        send: {
          phase: 'CHECKING',
          leaseToken: null,
          leaseUntil: null,
          attempts: 0,
          startedAt: now,
          failureReason: null,
          changedFileIds: [],
          shareExpiresAt: null,
          draftId: null,
          draftCreateAttempts: 0,
          draftDeleteAttemptedAt: null,
          draftDeletedAt: null,
          files: null,
          revokeFailedFileIds: [],
          sendAttemptedAt: null,
          outcomeUnclear: false,
          gmailMessageId: null,
          sentAt: null
        },
        updatedAt: now
      });
      for (const lockRef of lockRefs) tx.set(lockRef, { requestId: params.requestId, lockedAt: now });
      return examination;
    });
  }

  /** 拒否した依頼に、日時の項目（`notifiedAt`・`logRecordedAt`）を 1 度だけ保存する。すでにあれば最初の日時を残す。 */
  const markRejection =
    (field: 'notifiedAt' | 'logRecordedAt') =>
    async (requestId: string): Promise<void> => {
      const ref = requestRef(requestId);
      await runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
        const snap = await tx.get(ref);
        const data = snap.data();
        if (!snap.exists || data?.status !== 'REJECTED') throw new Error('approval request is not rejected');
        if (data[field] instanceof Timestamp) return;
        const now = Timestamp.fromDate(clock());
        tx.update(ref, { [field]: now, updatedAt: now });
      });
    };

  return {
    getApprovalRequest,
    confirmRejection,
    confirmApproval,
    markNotified: markRejection('notifiedAt'),
    markLogRecorded: markRejection('logRecordedAt')
  };
}

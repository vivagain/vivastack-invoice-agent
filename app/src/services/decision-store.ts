/**
 * @module services/decision-store
 * 承認・拒否のボタンの操作を判定するための、`approval_requests` の読み取りと、拒否の確定（Phase 5 のスライス 3。承認の確定はスライス 5）。
 */
import { type DocumentSnapshot, type Firestore, Timestamp } from '@google-cloud/firestore';
import { assertValidEventId } from '../domain/event-id.ts';
import type { DecisionExamination, DecisionLookup } from './decision-examination.ts';
import {
  ApprovalRequestSchema,
  type FirestoreStoreOptions,
  resolveStoreConfig,
  runTransactionWithTimeout,
  withTimeout
} from './firestore.ts';

export type { DecisionLookup } from './decision-examination.ts';

const APPROVAL_REQUESTS_COLLECTION = 'approval_requests';

/** `invalid` の `problems` に入れる項目の名前の上限（壊れた文書の `files` が多くても、ログを大きくしない）。 */
const MAX_PROBLEMS = 20;

/** {@link DecisionStore.confirmRejection} の引数。 */
export type ConfirmRejectionParams = Readonly<{
  /** 承認依頼の ID（文書 ID）。 */
  requestId: string;
  /** 押した人（Slack のユーザー ID）。`proceed` のとき、`approvedBy` に保存する。 */
  userId: string;
  /** 読み直した文書の判定。副作用のない関数にすること（トランザクションの中で複数回呼ばれることがある）。 */
  examine: (lookup: DecisionLookup) => DecisionExamination;
}>;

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
  confirmRejection: (params: ConfirmRejectionParams) => Promise<DecisionExamination>;
  /**
   * 結果の表示が済んだ日時（`notifiedAt`）を保存する。すでにあれば何もしない（最初の日時を残す）。
   *
   * @param requestId - 承認依頼の ID（文書 ID）。
   * @throws {Error} 文書がない、または `REJECTED` でないとき、または Firestore の時間切れ・通信失敗のとき（タスクの再試行に任せる）。
   */
  markNotified: (requestId: string) => Promise<void>;
}>;

/** zod の issue のパスを、`a.0.b` の形の名前にする。重複を除き、`MAX_PROBLEMS` 件までにする。 */
const toProblems = (paths: readonly (readonly PropertyKey[])[]): string[] =>
  [...new Set(paths.map(path => (path.length === 0 ? 'document' : path.map(String).join('.'))))].slice(0, MAX_PROBLEMS);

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

  /** 文書のスナップショットを、契約に合うか検査して読み取り結果にする。 */
  function toLookup(snap: Pick<DocumentSnapshot, 'exists' | 'data'>, requestId: string): DecisionLookup {
    if (!snap.exists) return { kind: 'missing' };
    const parsed = ApprovalRequestSchema.safeParse(snap.data());
    if (!parsed.success) return { kind: 'invalid', problems: toProblems(parsed.error.issues.map(issue => issue.path)) };
    if (parsed.data.requestId !== requestId) return { kind: 'invalid', problems: ['requestId'] };
    return { kind: 'found', request: parsed.data };
  }

  async function getApprovalRequest(requestId: string): Promise<DecisionLookup> {
    const snap = await withTimeout(transactionTimeoutMs, requestRef(requestId).get());
    return toLookup(snap, requestId);
  }

  async function confirmRejection(params: ConfirmRejectionParams): Promise<DecisionExamination> {
    const ref = requestRef(params.requestId);
    return runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const examination = params.examine(toLookup(await tx.get(ref), params.requestId));
      if (examination.kind === 'proceed') {
        if (examination.action !== 'reject')
          throw new Error('confirmRejection received a proceed that is not a rejection');
        tx.update(ref, { status: 'REJECTED', approvedBy: params.userId, updatedAt: Timestamp.fromDate(clock()) });
      }
      return examination;
    });
  }

  async function markNotified(requestId: string): Promise<void> {
    const ref = requestRef(requestId);
    await runTransactionWithTimeout(db, transactionTimeoutMs, async tx => {
      const snap = await tx.get(ref);
      const data = snap.data();
      if (!snap.exists || data?.status !== 'REJECTED') throw new Error('approval request is not rejected');
      if (data.notifiedAt instanceof Timestamp) return;
      const now = Timestamp.fromDate(clock());
      tx.update(ref, { notifiedAt: now, updatedAt: now });
    });
  }

  return { getApprovalRequest, confirmRejection, markNotified };
}

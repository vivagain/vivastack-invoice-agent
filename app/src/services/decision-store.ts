/**
 * @module services/decision-store
 * 承認・拒否のボタンの操作を判定するための、`approval_requests` の読み取り。
 * Phase 5 のスライス 2 は読むだけで、状態を書き換えない（確定はスライス 3・5 で足す）。
 */
import type { Firestore } from '@google-cloud/firestore';
import { assertValidEventId } from '../domain/event-id.ts';
import {
  type ApprovalRequest,
  ApprovalRequestSchema,
  type FirestoreStoreOptions,
  resolveStoreConfig,
  withTimeout
} from './firestore.ts';

const APPROVAL_REQUESTS_COLLECTION = 'approval_requests';

/** `invalid` の `problems` に入れる項目の名前の上限（壊れた文書の `files` が多くても、ログを大きくしない）。 */
const MAX_PROBLEMS = 20;

/**
 * 承認依頼の読み取り結果。
 * `invalid` は、文書が契約（{@link ApprovalRequestSchema}）に合わないこと、または文書の `requestId` が文書 ID と違うこと。
 * 承認コードのハッシュ値ができる前に作られた `PENDING` の文書もここに入る。
 * `problems` は、合わない項目のパス（`files.0.sha256` など。重複なし・20 件まで）。値とメッセージは含めない。
 */
export type DecisionLookup =
  { kind: 'missing' } | { kind: 'invalid'; problems: readonly string[] } | { kind: 'found'; request: ApprovalRequest };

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
}>;

/** zod の issue のパスを、`a.0.b` の形の名前にする。重複を除き、`MAX_PROBLEMS` 件までにする。 */
const toProblems = (paths: readonly (readonly PropertyKey[])[]): string[] =>
  [...new Set(paths.map(path => (path.length === 0 ? 'document' : path.map(String).join('.'))))].slice(0, MAX_PROBLEMS);

/**
 * {@link DecisionStore} を生成する。
 *
 * @param db - 使用する Firestore クライアントインスタンス。
 * @param options - 時計・制限時間。
 * @returns {@link DecisionStore} 実装オブジェクト。
 */
export function createDecisionStore(db: Firestore, options?: FirestoreStoreOptions): DecisionStore {
  const { transactionTimeoutMs } = resolveStoreConfig(options);

  async function getApprovalRequest(requestId: string): Promise<DecisionLookup> {
    assertValidEventId(requestId);
    const snap = await withTimeout(
      transactionTimeoutMs,
      db.collection(APPROVAL_REQUESTS_COLLECTION).doc(requestId).get()
    );
    if (!snap.exists) return { kind: 'missing' };
    const parsed = ApprovalRequestSchema.safeParse(snap.data());
    if (!parsed.success) return { kind: 'invalid', problems: toProblems(parsed.error.issues.map(issue => issue.path)) };
    if (parsed.data.requestId !== requestId) return { kind: 'invalid', problems: ['requestId'] };
    return { kind: 'found', request: parsed.data };
  }

  return { getApprovalRequest };
}

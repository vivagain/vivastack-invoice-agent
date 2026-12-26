/**
 * @module tests/fake-firestore
 * Firestore のトランザクション（読み取り・`set`・`update`・`delete`）と `getAll`、1 文書の読み取り（`doc(id).get()`）、1 項目の `in` の検索（`collection().where(field, 'in', values).get()`）だけを模した、
 * メモリ上のテスト用クライアント。複数のテストで共有する。
 */
import type { Firestore } from '@google-cloud/firestore';
import { vi } from 'vitest';

export type StoredDoc = Record<string, unknown>;

/** Firestore の `in` で 1 回に渡せる値の最大数。 */
const IN_LIMIT = 30;

/**
 * 初期文書から Fake の Firestore を生成する。
 *
 * @param initialDocs - `コレクション/ID` をキーとする初期文書。
 * @param options - `txDelayMs`: トランザクション開始前の遅延（ミリ秒）。`serialTransactions`: `true` のとき、トランザクションを 1 つずつ順に動かす
 *   （実際の Firestore は、同じ文書を読み書きするトランザクションが重なると、後のものを最初からやり直す。その結果と同じにする）。
 *   `replayTransactions`: `true` のとき、トランザクションの関数を 2 回呼び、1 回目の書き込みは捨てる（実際の Firestore が競合でやり直すときと同じ。既定は `false`）。
 *   `betweenReplays`: `replayTransactions` のとき、1 回目と 2 回目の間に呼ぶ関数（別の操作が文書を変えた場合を再現する）。
 * @returns Firestore として渡せる `db` と、検査用の `docs`・呼び出しの記録（`getAllCalls`・`queryCalls`）。
 */
export function createFakeFirestore(
  initialDocs: Record<string, StoredDoc> = {},
  options: {
    txDelayMs?: number;
    serialTransactions?: boolean;
    replayTransactions?: boolean;
    betweenReplays?: (docs: Map<string, StoredDoc>) => void;
  } = {}
) {
  const docs = new Map<string, StoredDoc>(Object.entries(initialDocs).map(([k, v]) => [k, { ...v }]));
  const terminate = vi.fn(async () => {});
  const txOptionsHistory: unknown[] = [];
  const getAllCalls: string[][] = [];
  const queryCalls: { collection: string; field: string; op: string; values: unknown[] }[] = [];
  let previousTransaction: Promise<unknown> = Promise.resolve();

  /** トランザクションの関数を 1 回呼ぶ。書いたものは、関数が終わってから返す（反映は呼び出し側）。 */
  const attempt = async <T>(fn: (tx: unknown) => Promise<T>) => {
    const staged = new Map<string, StoredDoc | null>();
    const tx = {
      get: async (ref: { path: string }) => {
        const data = docs.get(ref.path);
        return {
          exists: data !== undefined,
          data: () => (data ? { ...data } : undefined)
        };
      },
      set: (ref: { path: string }, data: StoredDoc) => {
        staged.set(ref.path, { ...data });
      },
      delete: (ref: { path: string }) => {
        staged.set(ref.path, null);
      },
      update: (ref: { path: string }, patch: StoredDoc) => {
        const current = staged.get(ref.path) ?? docs.get(ref.path);
        if (!current) throw new Error(`NOT_FOUND: ${ref.path}`);
        staged.set(ref.path, { ...current, ...patch });
      }
    };
    const result = await fn(tx);
    return { result, staged };
  };

  /** トランザクション 1 回分。`fn` が書いたものは、`fn` が終わってから反映する。`replayTransactions` のときは、1 回目の書き込みを捨てて、もう 1 回呼ぶ。 */
  const runOne = async <T>(fn: (tx: unknown) => Promise<T>, txOptions?: unknown): Promise<T> => {
    txOptionsHistory.push(txOptions);
    if (options.txDelayMs !== undefined) {
      await new Promise(resolve => setTimeout(resolve, options.txDelayMs));
    }
    if (options.replayTransactions === true) {
      await attempt(fn);
      options.betweenReplays?.(docs);
    }
    const { result, staged } = await attempt(fn);
    for (const [key, value] of staged.entries()) {
      if (value === null) docs.delete(key);
      else docs.set(key, value);
    }
    return result;
  };

  const makeDocRef = (path: string) => ({
    path,
    /** 1 文書の読み取り（`doc(id).get()`）。 */
    get: async () => {
      const data = docs.get(path);
      return { exists: data !== undefined, id: path.split('/')[1], data: () => (data ? { ...data } : undefined) };
    }
  });

  const db = {
    collection: (name: string) => ({
      doc: (id: string) => makeDocRef(`${name}/${id}`),
      where: (field: string, op: string, values: unknown[]) => ({
        get: async () => {
          queryCalls.push({ collection: name, field, op, values });
          if (op !== 'in') throw new Error(`unsupported operator in fake: ${op}`);
          // 実際の Firestore は、`in` に 31 件以上を渡すと失敗する
          if (values.length > IN_LIMIT) throw new Error(`INVALID_ARGUMENT: \`in\` supports at most ${IN_LIMIT} values`);
          const matches = [...docs.entries()].filter(
            ([path, data]) => path.startsWith(`${name}/`) && values.includes(data[field])
          );
          return {
            docs: matches.map(([path, data]) => ({
              id: path.slice(name.length + 1),
              exists: true,
              data: () => ({ ...data })
            }))
          };
        }
      })
    }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>, txOptions?: unknown): Promise<T> => {
      if (options.serialTransactions === true) {
        const turn = previousTransaction.then(() => runOne(fn, txOptions));
        previousTransaction = turn.catch(() => {});
        return turn;
      }
      return runOne(fn, txOptions);
    },
    getAll: async (...refs: { path: string }[]) => {
      getAllCalls.push(refs.map(ref => ref.path));
      return refs.map(ref => {
        const data = docs.get(ref.path);
        return { exists: data !== undefined, id: ref.path.split('/')[1], data: () => (data ? { ...data } : undefined) };
      });
    },
    terminate
  };

  return {
    db: db as unknown as Firestore,
    docs,
    terminate,
    txOptionsHistory,
    getAllCalls,
    queryCalls
  };
}

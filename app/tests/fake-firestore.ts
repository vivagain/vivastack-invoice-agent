/**
 * @module tests/fake-firestore
 * Firestore のトランザクションと `getAll`、1 文書の読み取り（`doc(id).get()`）、1 項目の `in` の検索（`collection().where(field, 'in', values).get()`）だけを模した、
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
 * @param options - `txDelayMs`: トランザクション開始前の遅延（ミリ秒）。
 * @returns Firestore として渡せる `db` と、検査用の `docs`・呼び出しの記録（`getAllCalls`・`queryCalls`）。
 */
export function createFakeFirestore(initialDocs: Record<string, StoredDoc> = {}, options: { txDelayMs?: number } = {}) {
  const docs = new Map<string, StoredDoc>(Object.entries(initialDocs).map(([k, v]) => [k, { ...v }]));
  const terminate = vi.fn(async () => {});
  const txOptionsHistory: unknown[] = [];
  const getAllCalls: string[][] = [];
  const queryCalls: { collection: string; field: string; op: string; values: unknown[] }[] = [];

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
      txOptionsHistory.push(txOptions);
      if (options.txDelayMs !== undefined) {
        await new Promise(resolve => setTimeout(resolve, options.txDelayMs));
      }
      const staged = new Map<string, StoredDoc>();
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
        update: (ref: { path: string }, patch: StoredDoc) => {
          const current = staged.get(ref.path) ?? docs.get(ref.path);
          if (!current) throw new Error(`NOT_FOUND: ${ref.path}`);
          staged.set(ref.path, { ...current, ...patch });
        }
      };
      const result = await fn(tx);
      for (const [key, value] of staged.entries()) {
        docs.set(key, value);
      }
      return result;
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

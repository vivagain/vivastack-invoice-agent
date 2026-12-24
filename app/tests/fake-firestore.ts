/**
 * @module tests/fake-firestore
 * Firestore のトランザクションと `getAll` だけを模した、メモリ上のテスト用クライアント。複数のテストで共有する。
 */
import type { Firestore } from '@google-cloud/firestore';
import { vi } from 'vitest';

export type StoredDoc = Record<string, unknown>;

/**
 * 初期文書から Fake の Firestore を生成する。
 *
 * @param initialDocs - `コレクション/ID` をキーとする初期文書。
 * @param options - `txDelayMs`: トランザクション開始前の遅延（ミリ秒）。
 * @returns Firestore として渡せる `db` と、検査用の `docs`・呼び出しの記録。
 */
export function createFakeFirestore(initialDocs: Record<string, StoredDoc> = {}, options: { txDelayMs?: number } = {}) {
  const docs = new Map<string, StoredDoc>(Object.entries(initialDocs).map(([k, v]) => [k, { ...v }]));
  const terminate = vi.fn(async () => {});
  const txOptionsHistory: unknown[] = [];
  const getAllCalls: string[][] = [];

  const makeDocRef = (path: string) => ({ path });

  const db = {
    collection: (name: string) => ({
      doc: (id: string) => makeDocRef(`${name}/${id}`)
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
    getAllCalls
  };
}

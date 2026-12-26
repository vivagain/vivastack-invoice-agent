/**
 * @module utils/timeout
 * 外への要求に時間の上限を付ける共通の関数。Drive・Sheets・送信の照合で使う。
 */

/**
 * 時間の上限を付けて要求を行う。認証の待ちや、応答の中身の読み込みにも効く。
 *
 * @param timeoutMs - 上限（ミリ秒）。
 * @param timeoutMessage - 上限を過ぎたときのエラーの文言（固定の文。値は含めない）。
 * @param run - 要求。上限を過ぎると、渡した signal が中止になる。
 * @returns `run` の結果。
 * @throws {Error} 上限を過ぎた場合（`timeoutMessage`）、または `run` が失敗した場合。
 */
export async function runWithTimeout<T>(
  timeoutMs: number,
  timeoutMessage: string,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(timeoutMessage));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

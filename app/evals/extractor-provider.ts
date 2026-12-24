/**
 * @module evals/extractor-provider
 * promptfoo のカスタムプロバイダー。本番の {@link createGeminiExtractor} をそのまま呼び、
 * 依頼文と固定の基準日時から構造化抽出の結果を返す。プロンプト・Few-shot・スキーマ・サニタイズは
 * 本番のコードに任せ、ここには書き写さない（評価が本番とずれないようにするため）。
 *
 * API キーは環境変数 `GEMINI_API_KEY` だけから読む。失敗は promptfoo の `error` として返し、
 * そのケースを必ず不合格にする。エラーには変数の値・依頼文・生の応答・API キーを入れない。
 */
import {
  createGeminiExtractor,
  type GeminiExtractor,
  type GeminiExtractorOptions,
  GeminiOutputError
} from '../src/services/gemini.ts';

/** 評価の Provider ID。 */
const PROVIDER_ID = 'viva-invoice-extractor';
/** 例外名として結果に含めてよい形式（識別子のみ。メッセージは含めない）。 */
const SAFE_ERROR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,60}$/;

/** promptfoo がプロバイダーの生成時に渡すオプション（使うものだけ）。 */
export type ExtractorProviderOptions = Readonly<{
  /** `file://` で指定したときの設定。`model` を与えると本番の既定モデルを上書きする。 */
  config?: Readonly<{ model?: unknown }>;
}>;

/** テスト用に差し替えられる依存。 */
export type ExtractorProviderDependencies = Readonly<{
  /** 環境変数（省略時は `process.env`）。 */
  env?: Readonly<Record<string, string | undefined>>;
  /** 抽出器の生成関数（省略時は本番の {@link createGeminiExtractor}）。 */
  createExtractor?: (options: GeminiExtractorOptions) => GeminiExtractor;
}>;

/** promptfoo が `callApi` に渡す文脈（使うものだけ）。 */
export type ProviderCallContext = Readonly<{ vars?: Readonly<Record<string, unknown>> }>;

/** promptfoo に返す応答。`error` があるケースは不合格になる。 */
export type ProviderResponse = Readonly<{ output?: unknown; error?: string }>;

/** 入力変数の検証結果。 */
type ParsedVars = { ok: true; requestText: string; now: Date } | { ok: false; error: string };

/**
 * ケースの変数 `requestText` と `now` を検証する。`now` はタイムゾーン（`Z` か `±hh:mm`）付きの
 * ISO 8601 日時だけを受け付け、実行環境のタイムゾーンや実行日に依存させない。
 *
 * @param vars - ケースの変数。
 * @returns 検証結果。失敗時のメッセージには変数の値を含めない。
 */
function parseVars(vars: Readonly<Record<string, unknown>> | undefined): ParsedVars {
  const requestText = vars?.requestText;
  if (typeof requestText !== 'string' || requestText.trim() === '') {
    return { ok: false, error: 'Case variable "requestText" must be a non-empty string' };
  }
  const nowText = vars?.now;
  if (typeof nowText !== 'string') {
    return { ok: false, error: 'Case variable "now" must be an ISO 8601 date-time string with an offset' };
  }
  try {
    return { ok: true, requestText, now: new Date(Temporal.Instant.from(nowText).epochMilliseconds) };
  } catch {
    return { ok: false, error: 'Case variable "now" must be a valid ISO 8601 date-time with an offset' };
  }
}

/**
 * 例外名のうち、結果に含めてよいもの（識別子の形式）だけを ` (名前)` の形で返す。メッセージは使わない。
 *
 * @param error - 捕まえた例外。
 * @returns ` (名前)`。安全でない・名前がないときは空文字。
 */
function safeNameSuffix(error: unknown): string {
  return error instanceof Error && SAFE_ERROR_NAME_RE.test(error.name) ? ` (${error.name})` : '';
}

/**
 * 抽出の失敗から、値を含まない説明文を作る。メッセージは API キーや依頼文を含み得るので使わない。
 *
 * @param error - 捕まえた例外。
 * @returns `error` に入れる文字列。
 */
function describeFailure(error: unknown): string {
  if (error instanceof GeminiOutputError) return 'Gemini output was empty or invalid';
  return `Gemini request failed${safeNameSuffix(error)}`;
}

/** 本番の Gemini 抽出器を呼ぶ promptfoo のカスタムプロバイダー。 */
export class ExtractorProvider {
  private readonly model: string | undefined;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly createExtractor: (options: GeminiExtractorOptions) => GeminiExtractor;
  private extractor: GeminiExtractor | undefined;

  /**
   * @param options - promptfoo が渡すオプション。`config.model` が文字列ならモデルを上書きする。
   * @param dependencies - 環境変数と抽出器の生成関数の差し替え（テスト用）。
   */
  constructor(options?: ExtractorProviderOptions, dependencies?: ExtractorProviderDependencies) {
    const model = options?.config?.model;
    this.model = typeof model === 'string' && model !== '' ? model : undefined;
    this.env = dependencies?.env ?? process.env;
    this.createExtractor = dependencies?.createExtractor ?? createGeminiExtractor;
  }

  /** @returns promptfoo に示す Provider ID。 */
  id(): string {
    return PROVIDER_ID;
  }

  /**
   * 1 ケースを実行する。
   *
   * @param _prompt - promptfoo が展開したプロンプト（使わない。依頼文は変数 `requestText` から読む）。
   * @param context - ケースの変数（`requestText`・`now`）。
   * @returns 成功時は `{ output: 抽出結果 }`、失敗時は `{ error }`。この関数は例外を投げない。
   */
  async callApi(_prompt: string, context?: ProviderCallContext): Promise<ProviderResponse> {
    const vars = parseVars(context?.vars);
    if (!vars.ok) return { error: vars.error };
    const extractor = this.getExtractor();
    if (!extractor.ok) return { error: extractor.error };
    try {
      return { output: await extractor.value.extract(vars.requestText, vars.now) };
    } catch (error) {
      return { error: describeFailure(error) };
    }
  }

  /**
   * 抽出器を最初の呼び出しで 1 度だけ作る。API キーがない・作成に失敗したときは作らずにエラーを返す。
   *
   * @returns 抽出器、または値を含まないエラー文。
   */
  private getExtractor(): { ok: true; value: GeminiExtractor } | { ok: false; error: string } {
    if (this.extractor) return { ok: true, value: this.extractor };
    const apiKey = this.env.GEMINI_API_KEY;
    if (apiKey === undefined || apiKey.trim() === '') {
      return { ok: false, error: 'Environment variable GEMINI_API_KEY is not set' };
    }
    try {
      this.extractor = this.createExtractor(this.model === undefined ? { apiKey } : { apiKey, model: this.model });
      return { ok: true, value: this.extractor };
    } catch (error) {
      return { ok: false, error: `Failed to create the Gemini extractor${safeNameSuffix(error)}` };
    }
  }
}

export default ExtractorProvider;

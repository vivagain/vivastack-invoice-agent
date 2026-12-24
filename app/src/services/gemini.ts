/**
 * @module services/gemini
 * Gemini API を用いて Slack 依頼文から請求書送信の構造化パラメータを抽出するサービスを提供する。
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Content, GoogleGenAI } from '@google/genai';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { type ExtractedRequest, ExtractedRequestSchema } from '../domain/invoice-request.ts';
import { jstDate } from '../utils/jst-date.ts';

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_GEMINI_TIMEOUT_MS = 25_000;
const DEFAULT_PROMPT_URL = new URL('../../prompts/extract-invoice-request.yaml', import.meta.url);

const INVISIBLE_OR_CONTROL_RE = /(?![\t\n\r])(?:\p{Cc}|\p{Cf}|\u034F|\u180E|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}])/gu;
const SLACK_USER_MENTION_RE = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/g;
const SLACK_SPECIAL_MENTION_RE = /<!(?:here|channel|everyone)(?:\|[^>]*)?>/g;
const SLACK_SUBTEAM_MENTION_RE = /<!subteam\^[A-Z0-9]+(?:\|[^>]*)?>/g;
const SLACK_MAILTO_RE = /<mailto:[^>|]+(?:\|[^>]*)?>/gi;
const EMAIL_RE = /[^\s<>()[\],;:"']+@[^\s<>()[\],;:"']+/g;
const REQUEST_TEXT_TAG_RE = /<\s*\/?\s*request_text\b[^>]*>/gi;
const REQUEST_TEXT_PARTIAL_TAG_RE = /<\s*\/?\s*request_text\b/gi;

const PromptConfigSchema = z.object({
  model: z.string().min(1).optional(),
  systemInstruction: z.string().min(1),
  fewShotExamples: z
    .array(
      z.object({
        currentDateJst: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        requestText: z.string().min(1),
        output: ExtractedRequestSchema
      })
    )
    .min(1)
});

type PromptConfig = z.infer<typeof PromptConfigSchema>;

/** Gemini からの応答が空・不正 JSON・スキーマ違反であることを表すエラー。生応答内容は保持しない（NFR-06）。 */
export class GeminiOutputError extends Error {
  constructor() {
    super('Invalid Gemini structured output');
    this.name = 'GeminiOutputError';
  }
}

/** {@link createGeminiExtractor} に渡す設定および DI オプション。 */
export type GeminiExtractorOptions = Readonly<{
  /** Gemini API キー。 */
  apiKey: string;
  /** 使用する Gemini モデル ID（省略時は `gemini-3.5-flash-lite`）。 */
  model?: string;
  /** リクエストタイムアウト（ミリ秒、省略時は `25000`）。 */
  timeoutMs?: number;
  /** プロンプト YAML ファイルパス（テスト差し替え用、省略時は `import.meta.url` 基準の既定パス）。 */
  promptPath?: string | URL;
  /** テスト用の `@google/genai` クライアント差し替え。 */
  client?: Pick<GoogleGenAI, 'models'>;
}>;

/** 依頼文を構造化抽出するサービスインターフェース。 */
export type GeminiExtractor = Readonly<{
  /**
   * 依頼文と基準時刻（JST 日付に変換）から請求書送信依頼を構造化する。
   *
   * @param text - Slack の依頼文。
   * @param now - 基準時刻。
   * @returns 構造化された依頼パラメータ {@link ExtractedRequest}。
   * @throws {GeminiOutputError} Gemini 応答が空・不正 JSON・スキーマ違反の場合。
   * @throws {Error} リクエストタイムアウトまたは Gemini API 通信失敗時。
   */
  extract: (text: string, now: Date) => Promise<ExtractedRequest>;
}>;

/**
 * Gemini 送信前の多層防御サニタイズを行う。
 * 改行・タブ以外の不可視/制御文字（`\p{Cf}` / `\p{Cc}` / `U+034F` / `U+180E` / 異体字セレクタ）を除去し、
 * NFKC 正規化を適用した上で、Slack メンションを除去し、`mailto:` とメールアドレスを `[email]` にマスクし、
 * `<request_text>` / `</request_text>` タグ脱出を無害化する（TC-NFR-03-01）。
 *
 * @param text - サニタイズ対象の依頼文。
 * @returns サニタイズ済み文字列。
 */
export function sanitizeForGemini(text: string): string {
  return text
    .replace(INVISIBLE_OR_CONTROL_RE, '')
    .normalize('NFKC')
    .replace(SLACK_USER_MENTION_RE, '')
    .replace(SLACK_SPECIAL_MENTION_RE, '')
    .replace(SLACK_SUBTEAM_MENTION_RE, '')
    .replace(SLACK_MAILTO_RE, '[email]')
    .replace(EMAIL_RE, '[email]')
    .replace(REQUEST_TEXT_TAG_RE, '[tag]')
    .replace(REQUEST_TEXT_PARTIAL_TAG_RE, '[tag]')
    .trim();
}

function loadPromptConfig(promptPath: string | URL): PromptConfig {
  const path = promptPath instanceof URL ? fileURLToPath(promptPath) : promptPath;
  const raw = readFileSync(path, 'utf8');
  const parsed: unknown = parseYaml(raw);
  return PromptConfigSchema.parse(parsed);
}

function formatTurnText(currentDateJst: string, sanitizedRequestText: string): string {
  return `currentDateJst: ${currentDateJst}\n<request_text>\n${sanitizedRequestText}\n</request_text>`;
}

function buildFewShotContents(prompt: PromptConfig): Content[] {
  const turns: Content[] = [];
  for (const example of prompt.fewShotExamples) {
    turns.push({
      role: 'user',
      parts: [{ text: formatTurnText(example.currentDateJst, sanitizeForGemini(example.requestText)) }]
    });
    turns.push({
      role: 'model',
      parts: [{ text: JSON.stringify(example.output) }]
    });
  }
  return turns;
}

/**
 * Gemini による依頼文構造化抽出サービス {@link GeminiExtractor} を生成する。
 * 初期化時に `import.meta.url` 基準でプロンプト YAML を読み込み Zod 検証する。
 * `temperature` / `topP` / `topK` は一切送信しない。
 *
 * @param options - API キー・モデル・タイムアウト等の設定。
 * @returns {@link GeminiExtractor} 実装オブジェクト。
 * @throws {Error} プロンプト YAML の読込に失敗、またはスキーマ検証に失敗した場合。
 */
export function createGeminiExtractor(options: GeminiExtractorOptions): GeminiExtractor {
  const prompt = loadPromptConfig(options.promptPath ?? DEFAULT_PROMPT_URL);
  const model = options.model ?? prompt.model ?? DEFAULT_GEMINI_MODEL;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
  const client = options.client ?? new GoogleGenAI({ apiKey: options.apiKey });
  const responseJsonSchema = z.toJSONSchema(ExtractedRequestSchema);
  const baseContents = buildFewShotContents(prompt);

  async function extract(text: string, now: Date): Promise<ExtractedRequest> {
    const currentDateJst = jstDate(now);
    const sanitized = sanitizeForGemini(text);
    const contents: Content[] = [
      ...baseContents,
      { role: 'user', parts: [{ text: formatTurnText(currentDateJst, sanitized) }] }
    ];

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('Gemini request timeout'));
      }, timeoutMs);
    });

    try {
      const response = await Promise.race([
        client.models.generateContent({
          model,
          contents,
          config: {
            systemInstruction: prompt.systemInstruction,
            responseMimeType: 'application/json',
            responseJsonSchema,
            httpOptions: { timeout: timeoutMs },
            abortSignal: controller.signal
          }
        }),
        timeoutPromise
      ]);

      const rawText = response.text;
      if (typeof rawText !== 'string' || rawText.trim() === '') {
        throw new GeminiOutputError();
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        throw new GeminiOutputError();
      }
      const validated = ExtractedRequestSchema.safeParse(parsedJson);
      if (!validated.success) {
        throw new GeminiOutputError();
      }
      return validated.data;
    } finally {
      clearTimeout(timer);
    }
  }

  return { extract };
}

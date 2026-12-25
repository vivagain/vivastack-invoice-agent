/**
 * @module services/slack-poster
 * Slack Web API（`@slack/web-api`）を用いてスレッドへメッセージ投稿を行うサービスを提供する。
 */
import {
  type ChatPostEphemeralArguments,
  type ChatPostMessageArguments,
  type ChatUpdateArguments,
  LogLevel,
  WebClient,
  type Logger as WebLogger
} from '@slack/web-api';
import type { SlackBlock } from '../domain/preview-formatter.ts';
import type { Logger } from '../utils/logger.ts';

const DEFAULT_SLACK_TIMEOUT_MS = 10_000;

/** Slack API が `ok: false` で投稿を拒否したことを表すエラー。生エラー文字列は保持しない（NFR-06）。 */
export class SlackPostRejectedError extends Error {
  constructor() {
    super('Slack chat.postMessage rejected');
    this.name = 'SlackPostRejectedError';
  }
}

/** テスト差し替え用の Slack WebClient 最小インターフェース。 */
export type SlackWebClientLike = Readonly<{
  chat: Readonly<{
    postMessage: (args: ChatPostMessageArguments) => Promise<{ ok?: boolean; ts?: string }>;
    postEphemeral: (args: ChatPostEphemeralArguments) => Promise<{ ok?: boolean }>;
    update: (args: ChatUpdateArguments) => Promise<{ ok?: boolean }>;
  }>;
}>;

/** {@link createSlackPoster} の設定オプション。 */
export type SlackPosterOptions = Readonly<{
  /** Slack Bot ユーザー OAuth トークン。 */
  botToken: string;
  /** 構造化ログ出力先ロガー。 */
  logger: Logger;
  /** API タイムアウト時間（ミリ秒、省略時は `10000`）。 */
  timeoutMs?: number;
  /** テスト用の WebClient 差し替え。 */
  client?: SlackWebClientLike;
}>;

/** スレッド投稿パラメータ。 */
export type PostThreadMessageParams = Readonly<{
  channelId: string;
  threadTs: string;
  text: string;
  blocks: readonly SlackBlock[];
}>;

/** スレッド投稿結果。 */
export type PostThreadMessageResult = Readonly<{
  ok: true;
  ts: string | undefined;
}>;

/** 本人だけに見える投稿のパラメータ。 */
export type PostEphemeralParams = Readonly<{
  channelId: string;
  /** 見える人の Slack ユーザー ID。 */
  userId: string;
  /** 省略すると、スレッドではなくチャンネルに出る。 */
  threadTs?: string | undefined;
  text: string;
}>;

/** 本人だけに見える投稿サービス。配信は保証されないので、呼び出し側は失敗しても処理を続ける。 */
export type SlackEphemeralPoster = Readonly<{
  /**
   * 指定した人にだけ見えるメッセージを投稿する（`chat.postEphemeral`。`chat:write` で足りる）。
   *
   * @param params - 投稿先・見える人・本文。
   * @throws {SlackPostRejectedError} Slack API が `ok: false` で拒否した場合（理由の文字列は保持しない）。
   * @throws {Error} 応答の `ok` が `true` 以外、または API 通信・タイムアウト失敗時。
   */
  postEphemeral: (params: PostEphemeralParams) => Promise<void>;
}>;

/** 投稿済みのメッセージの書き換えのパラメータ。 */
export type UpdateMessageParams = Readonly<{
  channelId: string;
  /** 書き換えるメッセージの `ts`。 */
  ts: string;
  text: string;
  blocks: readonly SlackBlock[];
}>;

/** 投稿済みのメッセージを書き換えるサービス。 */
export type SlackMessageUpdater = Readonly<{
  /**
   * 投稿済みのメッセージの本文とブロックを置き換える（`chat.update`）。ボタンのないブロックを渡せば、ボタンは消える。
   * 同じ内容で何度呼んでも結果は同じ（再試行してよい）。
   *
   * @param params - 書き換える先・本文・Block Kit ブロック。
   * @throws {SlackPostRejectedError} Slack API が `ok: false` で拒否した場合（理由の文字列は保持しない）。
   * @throws {Error} 応答の `ok` が `true` 以外、または API 通信・タイムアウト失敗時。
   */
  updateMessage: (params: UpdateMessageParams) => Promise<void>;
}>;

/** Slack スレッド投稿サービスインターフェース。 */
export type SlackPoster = Readonly<{
  /**
   * 指定スレッドへ Block Kit メッセージを投稿する。
   *
   * @param params - 投稿先チャンネル・スレッド・本文・Block Kit ブロック。
   * @returns 投稿結果（`ok: true` とメッセージ `ts`）。
   * @throws {SlackPostRejectedError} Slack API が `ok: false` で投稿を拒否した場合。
   * @throws {Error} 応答の `ok` が `true` 以外（結果不明）または API 通信・タイムアウト失敗時。
   */
  postThreadMessage: (params: PostThreadMessageParams) => Promise<PostThreadMessageResult>;
}>;

/**
 * `@slack/web-api` の `WebClient` に渡す安全ロガーを生成する。
 * 生引数にはトークンや本文が含まれうるため破棄し、`console` へは出力しない（NFR-06）。
 *
 * @param logger - アプリケーション構造化ロガー。
 * @returns `@slack/web-api` 互換のロガー実装。
 */
export function createSafeSlackWebLogger(logger: Logger): WebLogger {
  let level: LogLevel = LogLevel.WARN;
  return {
    debug: () => {},
    info: () => {},
    warn: () => {
      logger.warn('slack.web_warn', { component: 'slack' });
    },
    error: () => {
      logger.error('slack.web_error', { component: 'slack' });
    },
    setLevel: nextLevel => {
      level = nextLevel;
    },
    getLevel: () => level,
    setName: () => {}
  };
}

/**
 * 安全ロガー・`retries: 0`・`rejectRateLimitedCalls: true`・`allowAbsoluteUrls: false`・明示的タイムアウト付きで `WebClient` を生成する。
 *
 * @param botToken - Slack Bot OAuth トークン。
 * @param logger - 安全ロガーラップ対象の構造化ロガー。
 * @param timeoutMs - タイムアウト時間（ミリ秒、既定値 `10000`）。
 * @returns 設定済みの `WebClient` インスタンス。
 */
export function createSlackWebClient(
  botToken: string,
  logger: Logger,
  timeoutMs = DEFAULT_SLACK_TIMEOUT_MS
): WebClient {
  return new WebClient(botToken, {
    timeout: timeoutMs,
    logger: createSafeSlackWebLogger(logger),
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    allowAbsoluteUrls: false
  });
}

/**
 * Slack スレッド投稿サービス {@link SlackPoster} を生成する。
 *
 * @param options - Bot トークン・ロガー・タイムアウト・クライアント差し替え設定。
 * @returns {@link SlackPoster}・{@link SlackEphemeralPoster}・{@link SlackMessageUpdater} の実装オブジェクト。
 */
export function createSlackPoster(
  options: SlackPosterOptions
): SlackPoster & SlackEphemeralPoster & SlackMessageUpdater {
  const client: SlackWebClientLike =
    options.client ?? createSlackWebClient(options.botToken, options.logger, options.timeoutMs);

  async function postThreadMessage(params: PostThreadMessageParams): Promise<PostThreadMessageResult> {
    const response = await client.chat.postMessage({
      channel: params.channelId,
      thread_ts: params.threadTs,
      text: params.text,
      blocks: [...params.blocks] as Extract<ChatPostMessageArguments, { blocks: unknown }>['blocks']
    });
    if (response.ok === false) {
      throw new SlackPostRejectedError();
    }
    if (response.ok !== true) {
      throw new Error('Slack chat.postMessage returned non-true ok status');
    }
    return { ok: true, ts: response.ts };
  }

  async function postEphemeral(params: PostEphemeralParams): Promise<void> {
    const response = await client.chat.postEphemeral({
      channel: params.channelId,
      user: params.userId,
      ...(params.threadTs !== undefined && { thread_ts: params.threadTs }),
      text: params.text
    });
    if (response.ok === false) {
      throw new SlackPostRejectedError();
    }
    if (response.ok !== true) {
      throw new Error('Slack chat.postEphemeral returned non-true ok status');
    }
  }

  async function updateMessage(params: UpdateMessageParams): Promise<void> {
    const response = await client.chat.update({
      channel: params.channelId,
      ts: params.ts,
      text: params.text,
      blocks: [...params.blocks] as Extract<ChatUpdateArguments, { blocks?: unknown }>['blocks']
    });
    if (response.ok === false) {
      throw new SlackPostRejectedError();
    }
    if (response.ok !== true) {
      throw new Error('Slack chat.update returned non-true ok status');
    }
  }

  return { postThreadMessage, postEphemeral, updateMessage };
}

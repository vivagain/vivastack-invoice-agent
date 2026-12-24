/**
 * @module handlers/internal-prepare
 * Cloud Tasks から呼び出される `/internal/tasks/prepare` エンドポイントのペイロード検証と {@link PrepareService} への委譲を提供する。
 */
import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { PrepareService } from '../services/prepare-service.ts';
import type { Logger } from '../utils/logger.ts';

const MAX_EVENT_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 4000;
const FIRESTORE_RESERVED_ID = /^__.*__$/;
const RETRY_COUNT_PATTERN = /^(?:0|[1-9]\d{0,2})$/;

/**
 * `/internal/tasks/prepare` のリクエスト本文を厳密検証する Zod スキーマを生成する。
 *
 * @param allowedChannelId - 許可された Slack チャンネル ID。一致しないペイロードは拒否される。
 * @returns 未定義キーを拒否する `z.strictObject` スキーマ。
 */
export function createPrepareTaskPayloadSchema(allowedChannelId: string) {
  return z.strictObject({
    eventId: z
      .string()
      .regex(new RegExp(`^[A-Za-z0-9_-]{1,${MAX_EVENT_ID_LENGTH}}$`))
      .refine(id => !FIRESTORE_RESERVED_ID.test(id)),
    channelId: z.literal(allowedChannelId),
    threadTs: z.string().regex(/^\d{1,16}\.\d{1,10}$/),
    messageTs: z.string().regex(/^\d{1,16}\.\d{1,10}$/),
    requestedBy: z.string().regex(/^[UW][A-Z0-9]{1,32}$/),
    text: z
      .string()
      .min(1)
      .max(MAX_TEXT_LENGTH)
      .refine(text => text.trim().length > 0)
  });
}

/** 検証済みの `/internal/tasks/prepare` タスクペイロード型。 */
export type PrepareTaskPayload = z.infer<ReturnType<typeof createPrepareTaskPayloadSchema>>;

/** {@link createInternalPrepareHandler} の設定オプション。 */
export type InternalPrepareOptions = Readonly<{
  /** 受け入れを許可する Slack チャンネル ID。 */
  allowedChannelId: string;
  /** `prepare` タスクを実行するサービス。 */
  prepareService: PrepareService;
  /** 構造化ログの出力先ロガー。 */
  logger: Logger;
}>;

/**
 * Cloud Tasks の `X-CloudTasks-TaskRetryCount` ヘッダを安全な非負整数へ変換する。
 * 欠落・負数・小数・非数値・過大値の場合は `0` を返す。
 *
 * @param rawHeader - 取得されたヘッダ値。
 * @returns 安全な非負整数のリトライ回数。
 */
export function parseTaskRetryCount(rawHeader: unknown): number {
  if (typeof rawHeader !== 'string' || !RETRY_COUNT_PATTERN.test(rawHeader)) {
    return 0;
  }
  return Number(rawHeader);
}

/**
 * `/internal/tasks/prepare` の Express リクエストハンドラを生成する。
 * ペイロードを厳密検証し、不正時は無限再試行を防ぐため ERROR 記録の上で HTTP 200 固定 JSON を返す。
 * 有効時は {@link PrepareService.handlePrepareTask} へ委譲し、返却ステータスと JSON を応答する。
 *
 * @param options - 許可チャンネル ID・サービス・ロガーを含むハンドラ設定。
 * @returns Express 用のリクエストハンドラ。
 */
export function createInternalPrepareHandler(options: InternalPrepareOptions): RequestHandler {
  const payloadSchema = createPrepareTaskPayloadSchema(options.allowedChannelId);

  return async (req, res) => {
    const parsed = payloadSchema.safeParse(req.body);
    if (!parsed.success) {
      options.logger.error('prepare.invalid_payload', { component: 'prepare' });
      res.status(200).json({ status: 'invalid_payload' });
      return;
    }

    const retryCount = parseTaskRetryCount(req.headers['x-cloudtasks-taskretrycount']);
    const result = await options.prepareService.handlePrepareTask(parsed.data, retryCount);
    res.status(result.httpStatus).json({ status: result.status });
  };
}

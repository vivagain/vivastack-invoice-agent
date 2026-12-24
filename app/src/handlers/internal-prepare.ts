/**
 * @module handlers/internal-prepare
 * Cloud Tasks から呼び出される `/internal/tasks/prepare` エンドポイントのペイロード検証とハンドラを提供する。
 */
import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { Logger } from '../utils/logger.ts';

const MAX_EVENT_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 4000;
const FIRESTORE_RESERVED_ID = /^__.*__$/;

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
  /** 構造化ログの出力先ロガー。 */
  logger: Logger;
}>;

/**
 * `/internal/tasks/prepare` の暫定ハンドラを生成する（Slice 2）。
 * ペイロードを厳密検証し、不正時は無限再試行を防ぐため ERROR 記録の上で HTTP 200 固定 JSON を返す。
 *
 * @param options - 許可チャンネル ID とロガーを含むハンドラ設定。
 * @returns Express 用のリクエストハンドラ。
 */
export function createInternalPrepareHandler(options: InternalPrepareOptions): RequestHandler {
  const payloadSchema = createPrepareTaskPayloadSchema(options.allowedChannelId);

  return (req, res) => {
    const parsed = payloadSchema.safeParse(req.body);
    if (!parsed.success) {
      options.logger.error('prepare.invalid_payload', { component: 'prepare' });
      res.status(200).json({ status: 'invalid_payload' });
      return;
    }

    options.logger.info('prepare.received', { requestId: parsed.data.eventId, outcome: 'stub' });
    res.status(200).json({ status: 'accepted' });
  };
}

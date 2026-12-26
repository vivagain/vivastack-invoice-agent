/**
 * @module handlers/internal-send
 * `/internal/tasks/send`（承認が確定した依頼の送信）のペイロード検証と、{@link SendService} への委譲。呼べるのは `…-tasks` だけ（`createApp`）。
 */
import type { RequestHandler } from 'express';
import { z } from 'zod';
import { isValidEventId } from '../domain/event-id.ts';
import type { SendService } from '../services/send-service.ts';
import type { SendTaskPayload } from '../services/tasks-rest.ts';
import type { Logger } from '../utils/logger.ts';

/** 本文は `{ requestId }` だけ。宛先・ファイル・承認者は、本体が Firestore から読む（D3）。 */
const payloadSchema: z.ZodType<SendTaskPayload> = z.strictObject({ requestId: z.string().refine(isValidEventId) });

/** {@link createInternalSendHandler} の設定オプション。 */
export type InternalSendOptions = Readonly<{
  sendService: SendService;
  /** 構造化ログの出力先ロガー。 */
  logger: Logger;
}>;

/**
 * `/internal/tasks/send` の Express リクエストハンドラを生成する。
 * ペイロードを厳密検証し、不正なら無限再試行を防ぐため ERROR を記録して 200 を返す。
 * 有効なら {@link SendService.handleSend} に委譲する。結果が `busy`・`retryable_error` なら 503（Cloud Tasks が再試行する）、
 * それ以外は 200（直らない失敗は、記録して終える）。例外は Express に渡り、500 になる（これも再試行される）。
 *
 * @param options - サービス・ロガー。
 * @returns Express 用のリクエストハンドラ。
 */
export function createInternalSendHandler(options: InternalSendOptions): RequestHandler {
  return async (req, res) => {
    const parsed = payloadSchema.safeParse(req.body);
    if (!parsed.success) {
      options.logger.error('send.invalid_payload', { component: 'send' });
      res.status(200).json({ status: 'invalid_payload' });
      return;
    }
    const status = await options.sendService.handleSend(parsed.data.requestId);
    res.status(status === 'busy' || status === 'retryable_error' ? 503 : 200).json({ status });
  };
}

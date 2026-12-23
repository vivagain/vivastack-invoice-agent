import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { Logger } from '../utils/logger.ts';

const MAX_EVENT_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 4000;
const FIRESTORE_RESERVED_ID = /^__.*__$/;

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

export type PrepareTaskPayload = z.infer<ReturnType<typeof createPrepareTaskPayloadSchema>>;

export type InternalPrepareOptions = Readonly<{
  allowedChannelId: string;
  logger: Logger;
}>;

/**
 * `/internal/tasks/prepare` の暫定ハンドラ（Slice 2）。
 * ペイロードを厳密検証し、不正時は無限再試行を防ぐため ERROR 記録の上で HTTP 200 固定 JSON を返す。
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

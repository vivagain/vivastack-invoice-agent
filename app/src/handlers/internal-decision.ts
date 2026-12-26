/**
 * @module handlers/internal-decision
 * 受け口が投入する `/internal/tasks/decision`（承認・拒否のボタンの操作）のペイロード検証と、{@link DecisionService} への委譲。
 */
import type { RequestHandler } from 'express';
import { z } from 'zod';
import { APPROVAL_CODE_PATTERN } from '../domain/approval-code.ts';
import { isValidEventId } from '../domain/event-id.ts';
import { type DecisionTaskPayload, SLACK_TS_PATTERN, SLACK_USER_ID_PATTERN } from '../domain/slack-interaction.ts';
import type { DecisionService } from '../services/decision-service.ts';
import type { Logger } from '../utils/logger.ts';

/**
 * `/internal/tasks/decision` のリクエスト本文を厳密検証する Zod スキーマを生成する。
 * `requestId` は `prepare` の `eventId` と同じ形（{@link isValidEventId}）、`code` は 43 文字の base64url か、古いボタンの `null`。
 * ユーザー ID と `ts` の形は、受け口の検査（`parseBlockActionsPayload`）と同じ正規表現を使う。
 *
 * @param allowedChannelId - 許可された Slack チャンネル ID。
 * @returns 未定義キーを拒否する `z.strictObject` スキーマ。
 */
export function createDecisionTaskPayloadSchema(allowedChannelId: string): z.ZodType<DecisionTaskPayload> {
  return z.strictObject({
    requestId: z.string().refine(isValidEventId),
    code: z.string().regex(APPROVAL_CODE_PATTERN).nullable(),
    action: z.enum(['approve', 'reject']),
    userId: z.string().regex(SLACK_USER_ID_PATTERN),
    channelId: z.literal(allowedChannelId),
    messageTs: z.string().regex(SLACK_TS_PATTERN)
  });
}

/** {@link createInternalDecisionHandler} の設定オプション。 */
export type InternalDecisionOptions = Readonly<{
  /** 受け入れを許可する Slack チャンネル ID。 */
  allowedChannelId: string;
  /** 操作を判定するサービス。 */
  decisionService: DecisionService;
  /** 構造化ログの出力先ロガー。 */
  logger: Logger;
}>;

/**
 * `/internal/tasks/decision` の Express リクエストハンドラを生成する。
 * ペイロードを厳密検証し、不正なら無限再試行を防ぐため ERROR を記録して 200 を返す。承認コードはログに出さない。
 * 有効なら {@link DecisionService.handleDecision} に委譲する。結果が `retryable_error`（拒否の表示の更新・`notifiedAt` の保存の失敗と、承認の送信のタスクの投入の失敗）なら 503、
 * それ以外は 200。例外は Express に渡り、500 になる（どちらも Cloud Tasks が再試行する）。
 *
 * @param options - 許可チャンネル ID・サービス・ロガー。
 * @returns Express 用のリクエストハンドラ。
 */
export function createInternalDecisionHandler(options: InternalDecisionOptions): RequestHandler {
  const payloadSchema = createDecisionTaskPayloadSchema(options.allowedChannelId);

  return async (req, res) => {
    const parsed = payloadSchema.safeParse(req.body);
    if (!parsed.success) {
      options.logger.error('decision.invalid_payload', { component: 'decision' });
      res.status(200).json({ status: 'invalid_payload' });
      return;
    }
    const status = await options.decisionService.handleDecision(parsed.data);
    // 確定は保存したが、続き（拒否の表示の更新・`notifiedAt` の保存、承認の投入）に失敗したときだけ 503（`prepare` と同じ。再試行で続きをやり直す）。
    // それ以外は、操作の結果が何であっても 200 で終える（再試行しても変わらない）
    res.status(status === 'retryable_error' ? 503 : 200).json({ status });
  };
}

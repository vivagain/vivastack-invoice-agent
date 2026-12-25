/**
 * @module services/decision-service
 * 承認・拒否のボタンの操作を確かめ、押した本人だけに返事を出す（Phase 5 のスライス 2）。
 * 状態は変えない。すべての確認を通った正しい承認・拒否にも「まだ使えません」と返す（スライス 3・5 で置き換える）。
 */

import type { ApproverPolicy } from '../config/env.ts';
import { matchesApprovalCode } from '../domain/approval-code.ts';
import type { DecisionTaskPayload } from '../domain/slack-interaction.ts';
import type { Logger } from '../utils/logger.ts';
import type { DecisionStore } from './decision-store.ts';
import type { ApprovalRequest } from './firestore.ts';
import type { SlackEphemeralPoster } from './slack-poster.ts';

/** 本人に返した理由。`/internal/tasks/decision` の応答の `status` にもなる。 */
export type DecisionReply =
  | 'invalid'
  | 'processing'
  | 'sent'
  | 'rejected'
  | 'failed'
  | 'send_unknown'
  | 'expired'
  | 'not_approver'
  | 'not_available';

/** 承認・拒否の判定サービス。 */
export type DecisionService = Readonly<{
  /**
   * 操作を確かめ、本人だけに返事を出す。確かめる順番は、①文書・チャンネル・メッセージの `ts` ②承認コード
   * ③依頼の状態 ④承認者 ⑤72 時間の期限。
   *
   * @param payload - 検証済みの操作（承認コードの平文を含む。ログ・エラーには出さない）。
   * @returns 返事の理由。Slack への返事が届かなくても、結果は変わらない（警告を残す）。タスクを 200 で終えるのはハンドラが決める。
   * @throws {Error} Firestore の読み取りに失敗したとき（タスクの再試行に任せる）。
   */
  handleDecision: (payload: DecisionTaskPayload) => Promise<DecisionReply>;
}>;

/** {@link createDecisionService} の依存関係と設定。 */
export type DecisionServiceOptions = Readonly<{
  decisionStore: DecisionStore;
  slackPoster: SlackEphemeralPoster;
  /** 承認・拒否を許す人。 */
  approvers: ApproverPolicy;
  logger: Logger;
  /** 現在時刻（テスト差し替え用）。 */
  clock?: () => Date;
}>;

/** 本人だけに出す文。 */
const REPLY_TEXTS: Readonly<Record<DecisionReply, string>> = {
  invalid: 'このプレビューは無効です。もう一度依頼してください',
  processing: '送信の処理中です',
  sent: '送信済みです',
  rejected: '拒否済みです',
  failed: 'この依頼は中止されました。理由はスレッドを見てください',
  send_unknown: '送信の結果を確認中です。送信元の Gmail の「送信済み」を確かめてください',
  expired: '72 時間を過ぎたため失効しました',
  not_approver: '承認者ではないため、操作できません',
  not_available: 'この操作はまだ使えません'
};

/** `PENDING` 以外の状態に返す理由。`POSTING`（投稿の確定前）は、押せるはずがないので無効とする。 */
const REPLY_BY_STATUS: Readonly<Record<Exclude<ApprovalRequest['status'], 'PENDING'>, DecisionReply>> = {
  POSTING: 'invalid',
  PROCESSING: 'processing',
  SENT: 'sent',
  REJECTED: 'rejected',
  FAILED: 'failed',
  SEND_UNKNOWN: 'send_unknown',
  EXPIRED: 'expired'
};

const isApprover = (approvers: ApproverPolicy, userId: string): boolean =>
  approvers.kind === 'anyone' || approvers.userIds.includes(userId);

/** 本人に返す理由と、返すスレッド（別のチャンネルのときなど、スレッドが使えないときは付けない）。 */
type Verdict = Readonly<{ reason: DecisionReply; threadTs?: string | undefined }>;

/** ①②の確認の結果。合わなければ返事（`reply`）、通れば確認済みの文書（`checked`）。 */
type RequestCheck = { kind: 'reply'; verdict: Verdict } | { kind: 'checked'; request: ApprovalRequest };

/**
 * {@link DecisionService} を生成する。
 *
 * @param options - ストア・Slack・承認者・ロガー。
 * @returns {@link DecisionService} 実装オブジェクト。
 */
export function createDecisionService(options: DecisionServiceOptions): DecisionService {
  const { decisionStore, slackPoster, approvers, logger, clock = () => new Date() } = options;

  /** 本人だけに返事を出す。届かないことがあるので、失敗しても結果は変えない。 */
  async function reply(payload: DecisionTaskPayload, { reason, threadTs }: Verdict): Promise<void> {
    try {
      await slackPoster.postEphemeral({
        channelId: payload.channelId,
        userId: payload.userId,
        threadTs,
        text: REPLY_TEXTS[reason]
      });
    } catch (error) {
      logger.warn('decision.reply_failed', {
        requestId: payload.requestId,
        outcome: 'error',
        component: 'slack',
        error
      });
    }
  }

  /** ①②：文書・チャンネル・メッセージの `ts`・承認コードが合うか。合わなければ、返事の理由を返す。 */
  async function checkRequest(payload: DecisionTaskPayload): Promise<RequestCheck> {
    const { requestId } = payload;
    const lookup = await decisionStore.getApprovalRequest(requestId);
    if (lookup.kind !== 'found') {
      logger.warn('decision.invalid_request', {
        requestId,
        problems: lookup.kind === 'missing' ? ['missing'] : ['invalid', ...lookup.problems],
        outcome: 'invalid_request',
        component: 'decision'
      });
      return { kind: 'reply', verdict: { reason: 'invalid' } };
    }
    const { request } = lookup;
    const problems = [
      ...(request.channelId !== payload.channelId ? ['channel_mismatch'] : []),
      ...(request.previewMessageTs !== payload.messageTs ? ['ts_mismatch'] : [])
    ];
    if (problems.length > 0) {
      logger.warn('decision.invalid_request', {
        requestId,
        problems,
        outcome: 'invalid_request',
        component: 'decision'
      });
      // 別のチャンネルのスレッドの ts は、押されたチャンネルでは使えない
      const threadTs = request.channelId === payload.channelId ? request.threadTs : undefined;
      return { kind: 'reply', verdict: { reason: 'invalid', threadTs } };
    }
    const { threadTs } = request;
    if (payload.code === null) {
      logger.info('decision.legacy_button', { requestId, outcome: 'invalid_request', component: 'decision' });
      return { kind: 'reply', verdict: { reason: 'invalid', threadTs } };
    }
    const expectedHash = payload.action === 'approve' ? request.approveCodeHash : request.rejectCodeHash;
    if (!matchesApprovalCode(payload.code, expectedHash)) {
      logger.error('decision.code_mismatch', { requestId, outcome: 'code_mismatch', component: 'decision' });
      return { kind: 'reply', verdict: { reason: 'invalid', threadTs } };
    }
    return { kind: 'checked', request };
  }

  /** ③④⑤：依頼の状態・承認者・期限から、返事の理由を決める。 */
  function judge(payload: DecisionTaskPayload, request: ApprovalRequest): Verdict {
    const { requestId } = payload;
    const { threadTs } = request;
    if (request.status !== 'PENDING') {
      logger.info('decision.already_handled', { requestId, outcome: 'already_handled', component: 'decision' });
      return { reason: REPLY_BY_STATUS[request.status], threadTs };
    }
    if (!isApprover(approvers, payload.userId)) {
      logger.warn('decision.not_approver', { requestId, outcome: 'not_approver', component: 'decision' });
      return { reason: 'not_approver', threadTs };
    }
    if (request.expiresAt.toMillis() <= clock().getTime()) {
      logger.info('decision.expired', { requestId, outcome: 'expired', component: 'decision' });
      return { reason: 'expired', threadTs };
    }
    logger.info('decision.not_available', { requestId, outcome: 'not_available', component: 'decision' });
    return { reason: 'not_available', threadTs };
  }

  async function handleDecision(payload: DecisionTaskPayload): Promise<DecisionReply> {
    const checked = await checkRequest(payload);
    const verdict = checked.kind === 'reply' ? checked.verdict : judge(payload, checked.request);
    await reply(payload, verdict);
    return verdict.reason;
  }

  return { handleDecision };
}

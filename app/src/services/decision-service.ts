/**
 * @module services/decision-service
 * 承認・拒否のボタンの操作を確かめ、結果に応じて本人だけに返事を出す。
 * 拒否は確定する（`REJECTED` にして、プレビューを「拒否しました」に替える。Phase 5 のスライス 3）。
 * 承認は、すべての確認を通っても「まだ使えません」と返す（確定はスライス 5）。
 */

import type { ApproverPolicy } from '../config/env.ts';
import { buildRejectedMessage } from '../domain/preview-formatter.ts';
import type { DecisionTaskPayload } from '../domain/slack-interaction.ts';
import type { Logger } from '../utils/logger.ts';
import {
  type DecisionExamination,
  type DecisionReply,
  type ExaminationContext,
  examineDecision
} from './decision-examination.ts';
import type { DecisionStore } from './decision-store.ts';
import type { ApprovalRequest } from './firestore.ts';
import type { SlackEphemeralPoster, SlackMessageUpdater } from './slack-poster.ts';

export type { DecisionReply } from './decision-examination.ts';

/**
 * 操作の結果。`DecisionReply`（本人に返した理由）のほか、
 * `reject_confirmed`（拒否を確定し、プレビューの表示を替えて保存した）と、
 * `retryable_error`（拒否は保存したが、表示の更新か `notifiedAt` の保存に失敗した。ハンドラは 503 を返し、タスクの再試行に任せる）がある。
 */
export type DecisionOutcome = DecisionReply | 'reject_confirmed' | 'retryable_error';

/** 承認・拒否の判定サービス。 */
export type DecisionService = Readonly<{
  /**
   * 操作を確かめ、結果に応じて動く。確かめる順番は、①文書・チャンネル・メッセージの `ts` ②承認コード
   * ③依頼の状態 ④承認者 ⑤72 時間の期限。
   *
   * - 確かめた結果が返事なら、本人だけに返す。
   * - 拒否が通れば、①〜⑤をトランザクションの中でやり直して確定し、プレビューを「拒否しました」に替えて、`notifiedAt` を保存する。
   *   再試行では、コードの検査の後に、`REJECTED` で同じ人の拒否で `notifiedAt` が空のときだけ、表示のやり直しに進む。
   * - 承認が通っても、まだ使えない（スライス 5 で確定を足す）。
   *
   * @param payload - 検証済みの操作（承認コードの平文を含む。ログ・エラーには出さない）。
   * @returns 操作の結果。Slack への返事が届かなくても、結果は変わらない（警告を残す）。`retryable_error` 以外は、タスクを 200 で終える。
   * @throws {Error} Firestore の読み取りか確定のトランザクションに失敗したとき（タスクの再試行に任せる）。
   */
  handleDecision: (payload: DecisionTaskPayload) => Promise<DecisionOutcome>;
}>;

/** {@link createDecisionService} の依存関係と設定。 */
export type DecisionServiceOptions = Readonly<{
  decisionStore: DecisionStore;
  slackPoster: SlackEphemeralPoster & SlackMessageUpdater;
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

/**
 * {@link DecisionService} を生成する。
 *
 * @param options - ストア・Slack・承認者・ロガー。
 * @returns {@link DecisionService} 実装オブジェクト。
 */
export function createDecisionService(options: DecisionServiceOptions): DecisionService {
  const { decisionStore, slackPoster, approvers, logger, clock = () => new Date() } = options;

  /** 確かめる規則に渡す条件。呼ぶたびに今の時刻を取る（確定のトランザクションの中でも、同じ規則で判定する）。 */
  const context = (): ExaminationContext => ({ approvers, now: clock() });

  /** 本人だけに返事を出す。届かないことがあるので、失敗しても結果は変えない。 */
  async function reply(
    payload: DecisionTaskPayload,
    reason: DecisionReply,
    threadTs: string | undefined
  ): Promise<void> {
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

  /** 判定の結果が返事なら、記録して本人に返す。 */
  async function answer(
    payload: DecisionTaskPayload,
    examination: Extract<DecisionExamination, { kind: 'reply' }>
  ): Promise<DecisionReply> {
    const { level, event, outcome, problems } = examination.log;
    logger[level](event, {
      requestId: payload.requestId,
      ...(problems !== undefined && { problems }),
      outcome,
      component: 'decision'
    });
    await reply(payload, examination.reason, examination.threadTs);
    return examination.reason;
  }

  /** 拒否の結果の表示（プレビューを「拒否しました」に替える）と、`notifiedAt` の保存。どちらの失敗も、タスクの再試行に任せる。 */
  async function showRejection(payload: DecisionTaskPayload, request: ApprovalRequest): Promise<DecisionOutcome> {
    const { requestId } = payload;
    try {
      await slackPoster.updateMessage({
        channelId: payload.channelId,
        ts: payload.messageTs,
        ...buildRejectedMessage({
          rejectedBy: payload.userId,
          companyName: request.customer.companyName,
          targetMonth: request.targetMonth,
          fileNames: request.files.map(file => file.fileName)
        })
      });
    } catch (error) {
      logger.warn('decision.display_failed', { requestId, outcome: 'retryable_error', component: 'slack', error });
      return 'retryable_error';
    }
    try {
      await decisionStore.markNotified(requestId);
    } catch (error) {
      logger.warn('decision.notify_unsaved', { requestId, outcome: 'retryable_error', component: 'firestore', error });
      return 'retryable_error';
    }
    return 'reject_confirmed';
  }

  /** 拒否の操作。確定（まだなら）→ 表示の更新 → `notifiedAt` の保存。 */
  async function handleRejection(
    payload: DecisionTaskPayload,
    examination: Extract<DecisionExamination, { kind: 'proceed' | 'redisplay' }>
  ): Promise<DecisionOutcome> {
    if (examination.kind === 'redisplay') {
      logger.info('decision.redisplay', {
        requestId: payload.requestId,
        outcome: 'in_progress',
        component: 'decision'
      });
      return showRejection(payload, examination.request);
    }
    // 読み取りの後に、ほかの操作が状態を変えたかもしれないので、確定のトランザクションの中で同じ規則をやり直す
    const confirmed = await decisionStore.confirmRejection({
      requestId: payload.requestId,
      userId: payload.userId,
      examine: lookup => examineDecision(lookup, payload, context())
    });
    if (confirmed.kind === 'reply') return answer(payload, confirmed);
    if (confirmed.kind === 'proceed') {
      logger.info('decision.rejected', { requestId: payload.requestId, outcome: 'rejected', component: 'decision' });
    }
    return showRejection(payload, confirmed.request);
  }

  async function handleDecision(payload: DecisionTaskPayload): Promise<DecisionOutcome> {
    const lookup = await decisionStore.getApprovalRequest(payload.requestId);
    const examination = examineDecision(lookup, payload, context());
    if (examination.kind === 'reply') return answer(payload, examination);
    if (payload.action === 'reject') return handleRejection(payload, examination);
    // 承認は、確定をスライス 5 で足すまで使えない（押した人に伝える。状態は変えない）
    logger.info('decision.not_available', {
      requestId: payload.requestId,
      outcome: 'not_available',
      component: 'decision'
    });
    await reply(payload, 'not_available', examination.request.threadTs);
    return 'not_available';
  }

  return { handleDecision };
}

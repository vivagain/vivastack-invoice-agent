/**
 * @module services/decision-service
 * 承認・拒否のボタンの操作を確かめ、結果に応じて本人だけに返事を出す。
 * 拒否は確定する（`REJECTED` にして、プレビューを「拒否しました」に替え、`send_logs` に記録する。スライス 3・6）。
 * 承認は確定し（`PROCESSING` にして、請求書のロックを取る）、プレビューを「承認されました」に替えて、スレッドに知らせてから、送信のタスクを投入する（スライス 5）。
 */

import type { ApproverPolicy } from '../config/env.ts';
import { buildApprovedMessage, buildRejectedMessage, buildThreadNotice } from '../domain/preview-formatter.ts';
import type { DecisionTaskPayload } from '../domain/slack-interaction.ts';
import type { Logger } from '../utils/logger.ts';
import {
  type ApprovalPayload,
  type DecisionExamination,
  type DecisionLookup,
  type DecisionReply,
  type ExaminationContext,
  examineDecision,
  type RejectionPayload
} from './decision-examination.ts';
import type { DecisionStore } from './decision-store.ts';
import type { ApprovalRequest } from './firestore.ts';
import type { SlackEphemeralPoster, SlackMessageUpdater, SlackPoster } from './slack-poster.ts';
import type { EnqueueSendTask } from './tasks-rest.ts';

/** 拒否を `send_logs` に記録する（`REJECTED`。ファイルごとに 1 行。同じ依頼を 2 回記録しても、行は増えない）。 */
export type RecordRejection = (request: ApprovalRequest) => Promise<void>;

export type { DecisionReply } from './decision-examination.ts';

/**
 * 操作の結果。`DecisionReply`（本人に返した理由）のほか、
 * `reject_confirmed`（拒否を確定し、プレビューの表示を替えて保存した）、
 * `approve_confirmed`（承認を確定し、送信のタスクを投入した。表示の更新が 2 回失敗していても、投入できていればこれ）と、
 * `retryable_error`（確定は保存したが、拒否の表示の更新・`notifiedAt` の保存・承認の送信のタスクの投入のどれかに失敗した。
 * ハンドラは 503 を返し、タスクの再試行に任せる）がある。
 */
export type DecisionOutcome = DecisionReply | 'reject_confirmed' | 'approve_confirmed' | 'retryable_error';

/** 承認・拒否の判定サービス。 */
export type DecisionService = Readonly<{
  /**
   * 操作を確かめ、結果に応じて動く。確かめる順番は、①文書・チャンネル・メッセージの `ts` ②承認コード
   * ③依頼の状態 ④承認者 ⑤72 時間の期限。
   *
   * - 確かめた結果が返事なら、本人だけに返す。
   * - 拒否が通れば、①〜⑤をトランザクションの中でやり直して確定し、プレビューを「拒否しました」に替えて `notifiedAt` を保存し、
   *   `send_logs` に記録して `logRecordedAt` を保存する（表示と記録は、一方が失敗しても、もう一方を行う）。
   *   再試行では、コードの検査の後に、`REJECTED` で同じ人の拒否で `notifiedAt` か `logRecordedAt` が空のときだけ、その分のやり直しに進む。
   * - 承認が通れば、同じように確定し（`PROCESSING`・請求書のロック）、プレビューを替え、スレッドに知らせ、`send-<requestId>` のタスクを投入する（この順）。
   *   再試行では、コードの検査の後に、`PROCESSING` で同じ人の承認で送信がまだ始まっていなければ、同じ順に全部をやり直す
   *   （投入は、同じ名前なら重複で成功。知らせは 2 回出てよい）。表示の更新・知らせの失敗では、投入を止めない
   *   （表示は、投入の後に 1 回だけ試し直す）。投入の失敗だけが `retryable_error`。
   *   ロックを終わっていない依頼が持っていれば、確定せずに本人だけに「送信中か、前の送信が終わっていません」と返す。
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
  slackPoster: SlackEphemeralPoster & SlackMessageUpdater & Pick<SlackPoster, 'postThreadMessage'>;
  /** 送信のタスクを投入する（`…-send` のキュー）。 */
  enqueueSendTask: EnqueueSendTask;
  /** 拒否の `send_logs` への記録。 */
  recordRejection: RecordRejection;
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
  locked: '同じ請求書を送信中か、前の送信が終わっていません'
};

/**
 * {@link DecisionService} を生成する。
 *
 * @param options - ストア・Slack・承認者・ロガー。
 * @returns {@link DecisionService} 実装オブジェクト。
 */
export function createDecisionService(options: DecisionServiceOptions): DecisionService {
  const {
    decisionStore,
    slackPoster,
    enqueueSendTask,
    recordRejection,
    approvers,
    logger,
    clock = () => new Date()
  } = options;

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
          decidedBy: payload.userId,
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

  /** 拒否を `send_logs` に記録し、`logRecordedAt` を保存する。失敗しても、拒否の判定は変えない（再試行で、この分だけをやり直す）。 */
  async function recordLog(request: ApprovalRequest): Promise<DecisionOutcome> {
    const { requestId } = request;
    try {
      await recordRejection(request);
      await decisionStore.markLogRecorded(requestId);
    } catch (error) {
      logger.warn('decision.log_failed', { requestId, outcome: 'retryable_error', component: 'sheets', error });
      return 'retryable_error';
    }
    return 'reject_confirmed';
  }

  /** 拒否の結果の、済んでいない分（表示・記録）をそれぞれ行う。一方の失敗で、もう一方を止めない。 */
  async function finishRejection(payload: DecisionTaskPayload, request: ApprovalRequest): Promise<DecisionOutcome> {
    const shown = request.notifiedAt === null ? await showRejection(payload, request) : 'reject_confirmed';
    const recorded = request.logRecordedAt === null ? await recordLog(request) : 'reject_confirmed';
    return shown === 'reject_confirmed' && recorded === 'reject_confirmed' ? 'reject_confirmed' : 'retryable_error';
  }

  /** 拒否の操作。確定（まだなら）→ 表示の更新と `notifiedAt` の保存 → `send_logs` への記録と `logRecordedAt` の保存。 */
  async function handleRejection(payload: RejectionPayload, lookup: DecisionLookup): Promise<DecisionOutcome> {
    const examination = examineDecision(lookup, payload, context());
    if (examination.kind === 'reply') return answer(payload, examination);
    if (examination.kind === 'redisplay') {
      logger.info('decision.redisplay', {
        requestId: payload.requestId,
        outcome: 'in_progress',
        component: 'decision'
      });
      return finishRejection(payload, examination.request);
    }
    // 読み取りの後に、ほかの操作が状態を変えたかもしれないので、確定のトランザクションの中で同じ規則をやり直す
    const confirmed = await decisionStore.confirmRejection({
      requestId: payload.requestId,
      userId: payload.userId,
      examine: current => examineDecision(current, payload, context())
    });
    if (confirmed.kind === 'reply') return answer(payload, confirmed);
    if (confirmed.kind === 'proceed') {
      logger.info('decision.rejected', { requestId: payload.requestId, outcome: 'rejected', component: 'decision' });
    }
    return finishRejection(payload, confirmed.request);
  }

  /**
   * 承認の確定の後の仕事。プレビューの表示の更新 → スレッドへの知らせ → 送信のタスクの投入（`proceed` でも `resume` でも同じ順に全部行う）。
   * 表示と知らせは、投入より先に行う。投入の応答が時間切れになっても出ているようにするためで、再試行（`resume`）で 2 回出てもよい。
   * どちらの失敗も投入を止めない（止めると、表示だけの失敗で `PROCESSING` とロックが残る）。
   * 知らせの失敗は ERROR で残す（承認者が覚えのない承認に気づくための知らせなので、人が気づけるようにする）。
   * 表示の失敗は、投入に成功した後に 1 回だけやり直し、それでも失敗したら警告を残して `approve_confirmed` にする（503 にしても `resume` に入らない）。
   * 投入の失敗だけが `retryable_error`（再試行で、投入は重複として成功する）。
   */
  async function startSending(payload: ApprovalPayload, request: ApprovalRequest): Promise<DecisionOutcome> {
    const { requestId } = payload;
    // `async` にして、組み立ての同期の例外も、表示の失敗として扱う（投入を止めない）
    const showApproval = async (): Promise<void> =>
      slackPoster.updateMessage({
        channelId: payload.channelId,
        ts: payload.messageTs,
        ...buildApprovedMessage({
          decidedBy: payload.userId,
          companyName: request.customer.companyName,
          targetMonth: request.targetMonth,
          fileNames: request.files.map(file => file.fileName)
        })
      });
    const displayed = await showApproval().then(
      () => true,
      (error: unknown) => {
        logger.warn('decision.display_retry', { requestId, outcome: 'in_progress', component: 'slack', error });
        return false;
      }
    );
    try {
      await slackPoster.postThreadMessage({
        channelId: payload.channelId,
        threadTs: request.threadTs,
        ...buildThreadNotice([payload.userId], 'の承認で送信を始めます')
      });
    } catch (error) {
      logger.error('decision.notice_failed', { requestId, outcome: 'error', component: 'slack', error });
    }
    try {
      await enqueueSendTask({ requestId });
    } catch (error) {
      logger.warn('decision.enqueue_failed', { requestId, outcome: 'enqueue_failed', component: 'tasks', error });
      return 'retryable_error';
    }
    if (!displayed) {
      try {
        const latest = await decisionStore.getApprovalRequest(requestId);
        // すでに終了状態または SENT_SAVED に進んでいる場合は、「承認されました。送信中です」で上書きしない
        if (
          latest.kind === 'found' &&
          latest.request.status === 'PROCESSING' &&
          latest.request.send?.phase !== 'SENT_SAVED'
        ) {
          await showApproval();
        }
      } catch (error) {
        logger.warn('decision.display_failed', { requestId, outcome: 'error', component: 'slack', error });
      }
    }
    return 'approve_confirmed';
  }

  /** 承認の操作。確定（まだなら）→ 表示の更新 → 知らせ → 送信のタスクの投入。 */
  async function handleApproval(payload: ApprovalPayload, lookup: DecisionLookup): Promise<DecisionOutcome> {
    const { requestId } = payload;
    const examination = examineDecision(lookup, payload, context());
    if (examination.kind === 'reply') return answer(payload, examination);
    if (examination.kind === 'resume') {
      logger.info('decision.resume', { requestId, outcome: 'in_progress', component: 'decision' });
      return startSending(payload, examination.request);
    }
    // 読み取りの後に、ほかの操作が状態を変えたかもしれないので、確定のトランザクションの中で同じ規則をやり直す
    const confirmed = await decisionStore.confirmApproval({
      requestId,
      userId: payload.userId,
      examine: current => examineDecision(current, payload, context())
    });
    if (confirmed.kind === 'reply') return answer(payload, confirmed);
    if (confirmed.kind === 'blocked') {
      // 持ち主の分からないロックは、人が片付けるまで断られ続けるので ERROR（警告が鳴る）。持ち主が処理中なら、そのうち終わる
      logger[confirmed.reason === 'in_progress' ? 'warn' : 'error']('decision.locked', {
        requestId,
        problems: [confirmed.reason],
        outcome: confirmed.reason === 'in_progress' ? 'in_progress' : 'error',
        component: 'decision'
      });
      await reply(payload, 'locked', confirmed.request.threadTs);
      return 'locked';
    }
    if (confirmed.kind === 'proceed') {
      logger.info('decision.approved', { requestId, outcome: 'accepted', component: 'decision' });
    }
    return startSending(payload, confirmed.request);
  }

  async function handleDecision(payload: DecisionTaskPayload): Promise<DecisionOutcome> {
    const lookup = await decisionStore.getApprovalRequest(payload.requestId);
    if (payload.action === 'reject') return handleRejection({ ...payload, action: payload.action }, lookup);
    return handleApproval({ ...payload, action: payload.action }, lookup);
  }

  return { handleDecision };
}

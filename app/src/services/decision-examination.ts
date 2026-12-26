/**
 * @module services/decision-examination
 * 承認・拒否のボタンの操作を確かめる規則（確かめる順番は ①文書・チャンネル・メッセージの `ts` ②承認コード ③依頼の状態 ④承認者 ⑤72 時間の期限）。
 *
 * 外に何も起こさない純粋な関数だけを置く。操作の判定のサービス（`createDecisionService`）が、この規則（{@link examineDecision}）を、
 * 読み取りの結果に使う。確定のトランザクションの中では、サービスが同じ規則を `examine` として、ストア（`createDecisionStore`）に渡す。
 * ストアは `examineDecision` を直接は使わず、渡された `examine` を、読み直した保存済みの文書に使う。
 * Firestore はトランザクションの関数を複数回呼ぶことがあるので、ログ・Slack の呼び出しはここでは行わず、記録するべきものは値（{@link DecisionLogEntry}）で返す。
 */
import type { ApproverPolicy } from '../config/env.ts';
import { matchesApprovalCode } from '../domain/approval-code.ts';
import type { DecisionTaskPayload } from '../domain/slack-interaction.ts';
import type { EventName, LogOutcome } from '../utils/logger.ts';
import type { ApprovalRequest } from './firestore.ts';

/** 本人に返した理由。`/internal/tasks/decision` の応答の `status` にもなる。 */
export type DecisionReply =
  'invalid' | 'processing' | 'sent' | 'rejected' | 'failed' | 'send_unknown' | 'expired' | 'not_approver' | 'locked';

/**
 * 承認依頼の読み取り結果。
 * `invalid` は、文書が契約（`ApprovalRequestSchema`）に合わないこと、または文書の `requestId` が文書 ID と違うこと。
 * 承認コードのハッシュ値ができる前に作られた `PENDING` の文書もここに入る。
 * `problems` は、合わない項目のパス（`files.0.sha256` など。重複なし・20 件まで）。値とメッセージは含めない。
 */
export type DecisionLookup =
  { kind: 'missing' } | { kind: 'invalid'; problems: readonly string[] } | { kind: 'found'; request: ApprovalRequest };

/** 判定の結果として記録するログ（固定の名前と、値を含まない項目だけ）。 */
export type DecisionLogEntry = Readonly<{
  level: 'info' | 'warn' | 'error';
  event: EventName;
  outcome: LogOutcome;
  /** 合わない項目などの固定の名前。 */
  problems?: readonly string[];
}>;

/** 返事を出す判定の結果。`threadTs` は、返事を出すスレッド（別のチャンネルのときなど、使えないときはない）。 */
type ReplyExamination = Readonly<{
  kind: 'reply';
  reason: DecisionReply;
  threadTs?: string | undefined;
  log: DecisionLogEntry;
}>;

/** ①〜⑤をすべて通った。依頼は `PENDING`（確定してよい）。`action` は、確かめた操作の種類（確定する側が、操作の種類を取り違えないための印）。 */
type ProceedExamination<Action extends DecisionTaskPayload['action']> = Readonly<{
  kind: 'proceed';
  action: Action;
  request: ApprovalRequest;
}>;

/**
 * 拒否の判定の結果。`reply`（本人だけに返事を出す。状態は変えない）・`proceed`（確定してよい）・
 * `redisplay`（①②を通り、`REJECTED` で、押した人が拒否した人と同じで、結果の表示（`notifiedAt`）か `send_logs` への記録（`logRecordedAt`）がまだ済んでいない。済んでいない分だけをやり直す）。
 */
export type RejectionExamination =
  ReplyExamination | ProceedExamination<'reject'> | Readonly<{ kind: 'redisplay'; request: ApprovalRequest }>;

/**
 * 承認の判定の結果。`reply`・`proceed` のほかに、
 * `resume`（①②を通り、`PROCESSING` で、押した人が承認した人と同じで、送信のタスクがまだ動いていない。確定は済んでいるので、その後の表示・知らせ・投入をやり直す）。
 */
export type ApprovalExamination =
  ReplyExamination | ProceedExamination<'approve'> | Readonly<{ kind: 'resume'; request: ApprovalRequest }>;

/** 操作の判定の結果。 */
export type DecisionExamination = RejectionExamination | ApprovalExamination;

/** 操作の種類で狭めた、検証済みの操作。 */
export type RejectionPayload = DecisionTaskPayload & Readonly<{ action: 'reject' }>;
export type ApprovalPayload = DecisionTaskPayload & Readonly<{ action: 'approve' }>;

/** 判定に使う、操作に依らない条件。 */
export type ExaminationContext = Readonly<{
  /** 承認・拒否を許す人。 */
  approvers: ApproverPolicy;
  /** 今の時刻（72 時間の期限の判定に使う）。 */
  now: Date;
}>;

/** 操作を受け付けない状態（`PENDING` 以外）。 */
type DecidedStatus = Exclude<ApprovalRequest['status'], 'PENDING'>;

/** `PENDING` 以外の状態に返す理由。`POSTING`（投稿の確定前）は、押せるはずがないので無効とする。 */
const REPLY_BY_STATUS: Readonly<Record<DecidedStatus, DecisionReply>> = {
  POSTING: 'invalid',
  // 送信の成功を保存した後（`SENT_SAVED`）は、`replyForStatus` が `sent` にする
  PROCESSING: 'processing',
  SENT: 'sent',
  REJECTED: 'rejected',
  FAILED: 'failed',
  SEND_UNKNOWN: 'send_unknown',
  EXPIRED: 'expired'
};

/** `PENDING` 以外の状態に返す理由。送信の成功を保存した後の `PROCESSING` は「送信済み」。 */
const replyForStatus = (request: ApprovalRequest, status: DecidedStatus): DecisionReply =>
  status === 'PROCESSING' && request.send?.phase === 'SENT_SAVED' ? 'sent' : REPLY_BY_STATUS[status];

const isApprover = (approvers: ApproverPolicy, userId: string): boolean =>
  approvers.kind === 'anyone' || approvers.userIds.includes(userId);

const invalidRequest = (problems: readonly string[], threadTs: string | undefined): ReplyExamination => ({
  kind: 'reply',
  reason: 'invalid',
  threadTs,
  log: { level: 'warn', event: 'decision.invalid_request', outcome: 'invalid_request', problems }
});

/** ①②：文書・チャンネル・メッセージの `ts`・承認コードが合うか。合わなければ返事（`reply`）、合えば確認済みの文書（`checked`）。 */
function checkRequest(
  lookup: DecisionLookup,
  payload: DecisionTaskPayload
): ReplyExamination | { kind: 'checked'; request: ApprovalRequest } {
  if (lookup.kind !== 'found') {
    return invalidRequest(lookup.kind === 'missing' ? ['missing'] : ['invalid', ...lookup.problems], undefined);
  }
  const { request } = lookup;
  const problems = [
    ...(request.channelId !== payload.channelId ? ['channel_mismatch'] : []),
    ...(request.previewMessageTs !== payload.messageTs ? ['ts_mismatch'] : [])
  ];
  if (problems.length > 0) {
    // 別のチャンネルのスレッドの ts は、押されたチャンネルでは使えない
    return invalidRequest(problems, request.channelId === payload.channelId ? request.threadTs : undefined);
  }
  const { threadTs } = request;
  if (payload.code === null) {
    return {
      kind: 'reply',
      reason: 'invalid',
      threadTs,
      log: { level: 'info', event: 'decision.legacy_button', outcome: 'invalid_request' }
    };
  }
  const expectedHash = payload.action === 'approve' ? request.approveCodeHash : request.rejectCodeHash;
  if (!matchesApprovalCode(payload.code, expectedHash)) {
    return {
      kind: 'reply',
      reason: 'invalid',
      threadTs,
      log: { level: 'error', event: 'decision.code_mismatch', outcome: 'code_mismatch' }
    };
  }
  return { kind: 'checked', request };
}

/** ③④⑤：依頼の状態・承認者・期限を見る。すべて通れば `null`。 */
function checkStatus(
  request: ApprovalRequest,
  payload: DecisionTaskPayload,
  context: ExaminationContext
): ReplyExamination | null {
  const { threadTs } = request;
  if (request.status !== 'PENDING') {
    return {
      kind: 'reply',
      reason: replyForStatus(request, request.status),
      threadTs,
      log: { level: 'info', event: 'decision.already_handled', outcome: 'already_handled' }
    };
  }
  if (!isApprover(context.approvers, payload.userId)) {
    return {
      kind: 'reply',
      reason: 'not_approver',
      threadTs,
      log: { level: 'warn', event: 'decision.not_approver', outcome: 'not_approver' }
    };
  }
  if (request.expiresAt.toMillis() <= context.now.getTime()) {
    return {
      kind: 'reply',
      reason: 'expired',
      threadTs,
      log: { level: 'info', event: 'decision.expired', outcome: 'expired' }
    };
  }
  return null;
}

/**
 * 結果の表示と `send_logs` への記録の、済んでいない分だけをやり直す場合か。条件は、`REJECTED`・押したのが拒否・拒否した人と押した人が同じ・
 * `notifiedAt` か `logRecordedAt` が空、のすべて。承認者の設定や 72 時間の期限は見ない（拒否はすでに確定している）。
 */
const isRedisplayOfRejection = (request: ApprovalRequest, payload: DecisionTaskPayload): boolean =>
  request.status === 'REJECTED' &&
  payload.action === 'reject' &&
  request.approvedBy === payload.userId &&
  (request.notifiedAt === null || request.logRecordedAt === null);

/**
 * 承認の確定の後、送信のタスクの投入をやり直す場合か。条件は、`PROCESSING`・押したのが承認・承認した人と押した人が同じ・
 * 送信がまだ始まっていない（`CHECKING` で、排他を取れた回数が 0）、のすべて。
 * 投入の失敗の再試行と、同じ人がもう一度押した場合を区別できないので、どちらも表示・知らせ・投入のやり直し（投入は、同じ名前なら重複で成功）にする。
 */
const isResumeOfApproval = (request: ApprovalRequest, payload: DecisionTaskPayload): boolean =>
  request.status === 'PROCESSING' &&
  payload.action === 'approve' &&
  request.approvedBy === payload.userId &&
  request.send?.phase === 'CHECKING' &&
  request.send.attempts === 0;

/**
 * 操作を、保存済みの文書（の読み取り結果）に対して確かめる。副作用はない。同じ入力には同じ結果を返す。
 *
 * @param lookup - 文書の読み取り結果。
 * @param payload - 検証済みの操作（承認コードの平文を含む。結果にも含めない）。
 * @param context - 承認者と現在時刻。
 * @returns 拒否なら返事・確定してよい（`proceed`）・表示のやり直し（`redisplay`）、承認なら返事・`proceed`・表示と知らせと投入のやり直し（`resume`）。
 */
export function examineDecision(
  lookup: DecisionLookup,
  payload: RejectionPayload,
  context: ExaminationContext
): RejectionExamination;
export function examineDecision(
  lookup: DecisionLookup,
  payload: ApprovalPayload,
  context: ExaminationContext
): ApprovalExamination;
export function examineDecision(
  lookup: DecisionLookup,
  payload: DecisionTaskPayload,
  context: ExaminationContext
): DecisionExamination {
  const checked = checkRequest(lookup, payload);
  if (checked.kind === 'reply') return checked;
  const { request } = checked;
  if (isRedisplayOfRejection(request, payload)) return { kind: 'redisplay', request };
  if (isResumeOfApproval(request, payload)) return { kind: 'resume', request };
  return (
    checkStatus(request, payload, context) ??
    (payload.action === 'approve'
      ? { kind: 'proceed', action: 'approve', request }
      : { kind: 'proceed', action: 'reject', request })
  );
}

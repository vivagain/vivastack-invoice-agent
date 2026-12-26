/**
 * @module services/send-messages
 * 送信タスクの通知文面・理由コード定義・プレビュー表示更新ペイロード・終わりの状態要約（{@link Ending}）を組み立てる純粋関数群。
 */
import {
  buildFailedMessage,
  buildSendUnknownMessage,
  buildSentMessage,
  buildThreadNotice,
  bulletOf,
  MAX_SUMMARY_FILES,
  type SlackMessagePayload
} from '../domain/preview-formatter.ts';
import type { EventName } from '../utils/logger.ts';
import type { ApprovalRequest } from './firestore.ts';
import type { SendFailureReason } from './send-store.ts';
import type { UpdateMessageParams } from './slack-poster.ts';

/** 中止の内容。`changedFileIds` は照合で違いのあったファイル、`problems` はログに残す固定の違いの種類。 */
export type Stop = Readonly<{
  reason: SendFailureReason;
  changedFileIds?: readonly string[];
  problems?: readonly string[];
}>;

/** 組み立て済みの送信メール内容。 */
export type MailContent = Readonly<{
  to: readonly string[];
  cc: readonly string[];
  subject: string;
  body: string;
}>;

/** 終わりの状態（`FAILED`・`SEND_UNKNOWN`）の内容。知らせと `send_logs` の記録の両方を、これから作る。 */
export type Ending = Readonly<{
  status: 'FAILED' | 'SEND_UNKNOWN';
  /** 固定の理由コード。手で片付けたものなど、分からないときは `null`。 */
  reason: string | null;
  changedFileIds: readonly string[];
  /** 公開に進んだ後に `SEND_UNKNOWN` となり、Drive の共有を維持している（手動での確認・解除を案内する）。 */
  shareKeptOnUnknown: boolean;
  /** 下書きを消せずに残っている（`FAILED` で人が片付ける）。 */
  draftLeft: boolean;
  /** ID の分からない下書きが残っている可能性がある（{@link isDraftUnconfirmed}）。 */
  draftUnconfirmed: boolean;
  /** 戻す途中で共有を解除できなかったファイルの ID（`REVOKE_FAILED`）。 */
  revokeFailedFileIds: readonly string[];
}>;

/** 中止理由ごとのログレベル・イベント名・スレッド文面の定義。 */
export type FailureMeta = Readonly<{ level: 'info' | 'warn' | 'error'; event: EventName; text: string }>;

/**
 * 中止の理由ごとの、ログの重大度と、スレッドに出す文。ERROR は警告が鳴るので、人の片付けか調査が要るものだけにする。
 * 文に、依頼の値（宛先・会社名・ファイル名）は入れない。
 */
export const FAILURES: Readonly<Record<SendFailureReason, FailureMeta>> = {
  send_not_ready: {
    level: 'info',
    event: 'send.not_ready',
    text: '送信の機能は準備中です。この依頼は送られていません。'
  },
  recipient_not_allowed: {
    level: 'warn',
    event: 'send.recipient_not_allowed',
    text: '宛先が許可リストにないため、送信を中止しました。何も送られていません。'
  },
  approver_removed: {
    level: 'warn',
    event: 'send.approver_removed',
    text: '承認した人が承認者でなくなったため、送信を中止しました。今の承認者で、もう一度依頼してください。'
  },
  history_changed: {
    level: 'warn',
    event: 'send.history_changed',
    text: '同じ請求書が、別の依頼で送信済みか、送信の結果が不明になっていたため、送信を中止しました。何も送られていません。もう一度依頼してください（次のプレビューに警告が出ます）。'
  },
  files_changed: {
    level: 'warn',
    event: 'send.files_changed',
    text: 'PDF が変わっていたか、確かめられなかったため、送信を中止しました。何も送られていません。次のファイルを確かめて、もう一度依頼してください。'
  },
  retries_exhausted: {
    level: 'error',
    event: 'send.retries_exhausted',
    text: '処理が続けて失敗したため、送信を中止しました。何も送られていません。'
  },
  stale_request: {
    level: 'error',
    event: 'send.stale_request',
    text: '承認から 45 分を過ぎたため、送信を中止しました。何も送られていません。'
  },
  gmail_auth_expired: {
    level: 'error',
    event: 'send.gmail_auth_expired',
    text: 'Gmail の認可が切れているか、無効になっています。管理者が認可をやり直してから、もう一度依頼してください。何も送られていません。'
  },
  gmail_rejected: {
    level: 'error',
    event: 'send.gmail_rejected',
    text: 'Gmail が送信を拒否したため、送信を中止しました。何も送られていません。管理者に確認してください。'
  },
  email_incomplete: {
    level: 'warn',
    event: 'send.email_incomplete',
    text: 'メールに入れるファイルのリンクが取れなかったため、送信を中止しました。何も送られていません。もう一度依頼してください。'
  },
  draft_missing: {
    level: 'error',
    event: 'send.draft_missing',
    text: '下書きが見つからず、メールが送られたかどうかを確かめられません。送信元の Gmail の「送信済み」を確かめてください。届いていなければ、もう一度依頼してください（次のプレビューに警告が出ます）。'
  },
  send_unconfirmed: {
    level: 'error',
    event: 'send.send_unconfirmed',
    text: '送信の結果を確かめられず、下書きも削除できませんでした。送信元の Gmail の「送信済み」と「下書き」を確かめてください。届いていなければ、下書きを送らずに削除したうえで、もう一度依頼してください（次のプレビューに警告が出ます）。'
  }
};

/** 送信完了のスレッド通知本文。 */
const SENT_NOTICE_TEXT = '請求書を送信しました。';

/** `SENT_SAVED` の 7 回目上限でも記録・通知に失敗したときのスレッド通知本文。 */
export const SENT_RECORD_FAILED_TEXT =
  '請求書の送信は完了しましたが、記録または表示の更新に失敗しました。管理者が確認して補います。';

/** 訂正版の送信後に、旧ファイルの共有解除に失敗したときにスレッドへ出す重大な警告。 */
const OLD_REVOKE_FAILED_TEXT =
  '🚨 重大な警告: 訂正版を送信したため旧ファイルの共有を解除しようとしましたが、一部のファイルの共有解除に失敗しました（REVOKE_FAILED）。次の日次バッチで再試行しますが、必要に応じて Drive で該当ファイルの共有設定を手動で解除してください。';

/** 訂正版の送信後に、処理時間の都合で旧ファイルの共有解除を未処理のまま打ち切ったときにスレッドへ出す重大な警告。 */
const OLD_REVOKE_DEFERRED_TEXT =
  '🚨 重大な警告: 訂正版を送信したため旧ファイルの共有を解除しようとしましたが、処理時間の都合により一部の旧ファイルの共有解除を未処理のまま終了しました（共有は残っています）。次の日次バッチで解除されますが、必要に応じて Drive で該当ファイルの共有設定を手動で確認・解除してください。';

/** 旧ファイルの共有解除中に後続送信が完了し、新しい送信の共有リンクを誤解除したおそれがあるときにスレッドへ出す重大な警告。 */
const OLD_REVOKE_STALE_TEXT =
  '🚨 重大な警告: 旧ファイルの共有解除中に別の送信が完了したため、新しい送信の共有リンクを誤って解除した可能性があります。Drive で該当ファイルの共有設定を手動で確認してください。';

/** 訂正版の送信後に、旧ファイルの共有状態の検索自体に失敗したときにスレッドへ出す重大な警告。 */
export const OLD_REVOKE_LOOKUP_FAILED_TEXT =
  '🚨 重大な警告: 訂正版の送信は完了しましたが、旧ファイルの共有状態の確認に失敗したため、旧ファイルの共有が残っている可能性があります。日次バッチで解消できない場合があるため、Drive で旧ファイルの共有設定を手動で確認・解除してください。';

/** 訂正版の送信後に旧ファイルの共有状態は更新できたが、`send_logs` の更新に失敗したときのスレッド警告。 */
export const OLD_REVOKE_LOG_FAILED_TEXT =
  '🚨 警告: 訂正版の送信後に旧ファイルの共有状態は更新しましたが、送信台帳（send_logs）の共有状態の更新に失敗しました。次の日次バッチまたは手動で送信台帳を確認してください。';

/** 下書きを消せずに終えたときに、知らせに足す文（人が片付ける）。 */
const DRAFT_LEFT_TEXT =
  '送信元の Gmail の下書きに、送られていない下書きが残っています（削除できませんでした）。人が削除してください。';

/**
 * ID の分からない下書きが、送信元に残っている可能性があるときに、知らせに足す文（言い切らない。人が確かめる）。
 * 下書きを作る呼び出しが、応答の前に切れたか、ID を保存できなかったときに起きる。
 */
const DRAFT_UNCONFIRMED_TEXT =
  '下書きを作る処理の結果を確かめられなかったことがあり、送信元の Gmail の下書きに、この依頼の下書きが残っている可能性があります。確かめて、あれば送らずに削除してください。';

/** 戻す途中で共有を解除できなかったファイルがあるときに、知らせに足す重大な警告（人が手動で解除する）。 */
const REVOKE_FAILED_TEXT =
  '🚨 重大な警告: 一部のファイルの共有解除に失敗し、リンクが公開されたまま残っている可能性があります（REVOKE_FAILED）。Drive で該当ファイルの共有設定を手動で解除してください。';

/** 公開に進んだ後に `SEND_UNKNOWN` となったときに、知らせに足す案内。 */
const SHARE_KEPT_ON_UNKNOWN_TEXT = 'Drive の共有は維持しています。未送信であれば手動で共有を解除してください。';

/** 理由が分からない（手で片付けた `manual_cleanup` など）ときの文。何も送られていないとは言い切らない。 */
const UNKNOWN_FAILURE_TEXT = '送信は中止されました。詳しくは管理者に確かめてください。';

/**
 * 理由コードが定義済みの {@link SendFailureReason} か判定する。
 *
 * @param reason - 判定対象の理由コード。
 * @returns 定義済みの {@link SendFailureReason} であれば `true`。
 */
export const isFailureReason = (reason: string | null): reason is SendFailureReason =>
  reason !== null && Object.hasOwn(FAILURES, reason);

const failureTextOf = (reason: string | null): string =>
  isFailureReason(reason) ? FAILURES[reason].text : UNKNOWN_FAILURE_TEXT;

/**
 * 下書きを作ろうとした回数が、保存できた ID の数（あれば 1、なければ 0）より多いか判定する。
 *
 * @param createAttempts - `draftCreateAttempts` の値。
 * @param draftId - 保存できた `draftId`（なければ `null`）。
 * @returns ID の分からない下書きが残っている可能性があれば `true`。
 */
export const isDraftUnconfirmed = (createAttempts: number, draftId: string | null): boolean =>
  createAttempts > (draftId === null ? 0 : 1);

/**
 * 送信完了通知の本文を組み立てる。`draftUnconfirmed` が `true` のときは残った下書き確認の 1 文を添える。
 *
 * @param draftUnconfirmed - ID の分からない下書きが残っている可能性があるか。
 * @returns Slack スレッド通知本文。
 */
export const sentNoticeTextOf = (draftUnconfirmed: boolean): string =>
  draftUnconfirmed ? `${SENT_NOTICE_TEXT}\n${DRAFT_UNCONFIRMED_TEXT}` : SENT_NOTICE_TEXT;

const summarizeFileListNotice = (header: string, files: readonly { fileName: string }[]): string => {
  const shown = files.slice(0, MAX_SUMMARY_FILES).map(file => bulletOf(file.fileName));
  const omitted = files.length - shown.length;
  return [header, ...shown, ...(omitted > 0 ? [`…他 ${omitted} 件`] : [])].join('\n');
};

/**
 * 訂正版の送信後に旧ファイルの共有解除へ失敗したファイル一覧（ファイル名のみ、{@link MAX_SUMMARY_FILES} 件まで）を含むスレッド警告本文を組み立てる。
 *
 * @param failedFiles - 共有解除に失敗した旧ファイル一覧（`REVOKE_FAILED` 対象）。
 * @returns Slack スレッドに投稿する警告本文。
 */
export const oldRevokeFailedNoticeTextOf = (failedFiles: readonly { fileName: string }[]): string =>
  summarizeFileListNotice(OLD_REVOKE_FAILED_TEXT, failedFiles);

/**
 * 訂正版の送信後に未処理（`PUBLIC` のまま）で残した旧ファイル一覧（ファイル名のみ、{@link MAX_SUMMARY_FILES} 件まで）を含むスレッド警告本文を組み立てる。
 *
 * @param deferredFiles - 処理時間の都合で未処理のまま残した旧ファイル一覧。
 * @returns Slack スレッドに投稿する警告本文。
 */
export const oldRevokeDeferredNoticeTextOf = (deferredFiles: readonly { fileName: string }[]): string =>
  summarizeFileListNotice(OLD_REVOKE_DEFERRED_TEXT, deferredFiles);

/**
 * 旧ファイルの共有解除中に競合（`stale`）が発生し、Drive の共有設定確認を促すスレッド警告本文（ファイル名のみ、{@link MAX_SUMMARY_FILES} 件まで）を組み立てる。
 *
 * @param staleFiles - `unpublish` 後に `file_states` が競合（`stale`）となったファイル一覧。
 * @returns Slack スレッドに投稿する警告本文。
 */
export const oldRevokeStaleNoticeTextOf = (staleFiles: readonly { fileName: string }[]): string =>
  summarizeFileListNotice(OLD_REVOKE_STALE_TEXT, staleFiles);

/**
 * 終わりの知らせの全文を組み立てる。照合で違いのあったファイル、および共有解除に失敗したファイルは、名前を 1 行ずつ添える（プレビューのときの名前）。
 *
 * @param request - 承認依頼。
 * @param ending - 終わりの状態の内容。
 * @returns Slack スレッドに投稿する本文。
 */
export const noticeTextOf = (request: ApprovalRequest, ending: Ending): string =>
  [
    failureTextOf(ending.reason),
    ...request.files.filter(file => ending.changedFileIds.includes(file.fileId)).map(file => bulletOf(file.fileName)),
    ...(ending.status === 'SEND_UNKNOWN' && ending.shareKeptOnUnknown ? [SHARE_KEPT_ON_UNKNOWN_TEXT] : []),
    ...(ending.draftLeft ? [DRAFT_LEFT_TEXT] : []),
    ...(ending.draftUnconfirmed ? [DRAFT_UNCONFIRMED_TEXT] : []),
    ...(ending.revokeFailedFileIds.length > 0
      ? [
          REVOKE_FAILED_TEXT,
          ...request.files
            .filter(file => ending.revokeFailedFileIds.includes(file.fileId))
            .map(file => bulletOf(file.fileName))
        ]
      : [])
  ].join('\n');

/**
 * 保存された `send` から、終わりの状態の内容を読む（知らせ・記録をやり直すとき）。
 *
 * @param request - 承認依頼。
 * @param status - 終わりの状態。
 * @returns {@link Ending}。
 */
export const endingOf = (request: ApprovalRequest, status: Ending['status']): Ending => {
  const reason = request.send?.failureReason ?? null;
  return {
    status,
    reason,
    changedFileIds: request.send?.changedFileIds ?? [],
    shareKeptOnUnknown: status === 'SEND_UNKNOWN' && (request.send?.files ?? null) !== null,
    draftLeft: status === 'FAILED' && (request.send?.draftId ?? null) !== null && request.send?.draftDeletedAt === null,
    draftUnconfirmed: isDraftUnconfirmed(request.send?.draftCreateAttempts ?? 0, request.send?.draftId ?? null),
    revokeFailedFileIds: request.send?.revokeFailedFileIds ?? []
  };
};

/**
 * 依頼のスレッドに通知するためのメンション一覧（依頼者と承認者、重複排除）とペイロードを作る。
 *
 * @param request - 承認依頼。
 * @param text - 本文。
 * @returns Slack スレッド投稿ペイロード。
 */
export const threadNoticeOf = (request: ApprovalRequest, text: string): SlackMessagePayload =>
  buildThreadNotice([request.requestedBy, ...(request.approvedBy === null ? [] : [request.approvedBy])], text);

/**
 * 元のプレビューメッセージ（`previewMessageTs`）を送信完了・中止・送信結果不明の要約（ボタンなし）へ書き換えるペイロードを組み立てる。
 * `previewMessageTs` が `null` のときは `undefined` を返す。
 *
 * @param request - 承認依頼。
 * @param kind - 更新先の結果種別。
 * @returns `chat.update` パラメータまたは `undefined`。
 */
export function previewUpdateOf(
  request: ApprovalRequest,
  kind: 'sent' | 'failed' | 'send_unknown'
): UpdateMessageParams | undefined {
  if (request.previewMessageTs === null) return undefined;
  const input = {
    decidedBy: request.approvedBy ?? request.requestedBy,
    companyName: request.customer.companyName,
    targetMonth: request.targetMonth,
    fileNames: request.files.map(file => file.fileName)
  };
  const payload =
    kind === 'sent'
      ? buildSentMessage(input)
      : kind === 'send_unknown'
        ? buildSendUnknownMessage(input)
        : buildFailedMessage(input);
  return {
    channelId: request.channelId,
    ts: request.previewMessageTs,
    ...payload
  };
}

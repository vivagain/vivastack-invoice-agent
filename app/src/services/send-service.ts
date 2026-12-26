/**
 * @module services/send-service
 * `/internal/tasks/send`（承認が確定した依頼の送信）。排他・再試行・終わらせ方と、宛先の確認、送信前の照合（送信の履歴の読み直しと、Drive の PDF の照合）、
 * Gmail の下書きの作成と、「戻す順番」のうち下書きを消すところを行う（Phase 5 のスライス 5・6・8）。
 *
 * 動く段階は `CHECKING` → `DRAFTED` → `ROLLING_BACK` → 終わりの状態（`FAILED`・`SEND_UNKNOWN`）。公開・送信（`PUBLISHING`・`SENDING`・`SENT_SAVED`）はまだ動かない
 * （スライス 9・10）ので、照合を通っても、下書きを消して理由 `send_not_ready` で `FAILED` にし、知らせる。
 * 終わりの状態は、知らせと `send_logs` への記録を、それぞれ行う。一方の失敗で、もう一方は止めず、判定も変えない（失敗した分だけを再試行する）。
 * Drive は照合の読み取りだけ（権限は変えない）、Gmail は下書きの作成と削除だけ。顧客マスタ（Sheets）は読まない。
 * メールに使う値は、プレビューのときに `approval_requests` に保存した値だけである（D15。会社名・担当者名・To・CC・対象月・ファイル名・リンク）。署名と期限の日数は、今の設定を使う。
 */
import type { ApproverPolicy, RecipientPolicy } from '../config/env.ts';
import { allRecipients, buildSendableEmail, collectRecipients, IncompleteEmailError } from '../domain/invoice-email.ts';
import { resolveSendHistory } from '../domain/invoice-history.ts';
import { buildThreadNotice, bulletOf, sanitizeDriveUrl } from '../domain/preview-formatter.ts';
import { addDays, jstDate } from '../utils/jst-date.ts';
import type { EventName, Logger } from '../utils/logger.ts';
import { buildRawMessage, isPlainAddress } from '../utils/mime.ts';
import { runWithTimeout } from '../utils/timeout.ts';
import type { DriveFileChecker } from './drive-files.ts';
import type { ApprovalRequest, ApprovalStore, SendPhase } from './firestore.ts';
import { GMAIL_CALL_TIMEOUT_MS, type GmailClient, GmailError } from './gmail-contract.ts';
import type { SendLogWriter } from './send-log.ts';
import type { LeaseGuard, SendClaim, SendFailureReason, SendPatch, SendStore } from './send-store.ts';
import type { SlackPoster } from './slack-poster.ts';

/** 排他を取れた回数の上限（`CHECKING`・`DRAFTED`）。この回の処理で一時的な失敗が続いたら、`FAILED`（`DRAFTED` は「戻す順番」）にする。 */
const MAX_ATTEMPTS = 4;
/**
 * 「戻す順番」（`ROLLING_BACK`）の上限。送信のキューは、最後の実行まで続く（最初の実行から 0・60・180・420・720・1020・1320 秒で 7 回。`infra/README.md`）。
 * 戻す途中でやめると、下書きやロックが残るので、7 回目まで続ける。
 */
const MAX_ROLLBACK_ATTEMPTS = 7;
/** 承認の確定から、この時間を過ぎた依頼は送らない（Cloud Tasks の再試行は、最長でも約 40 分で終わる）。 */
const STALE_AFTER_MS = 45 * 60_000;
/** 排他を取ってから、外に影響する操作をしてよい時間（排他は 330 秒。1 リクエストの上限は 300 秒）。 */
const PROCESSING_DEADLINE_MS = 240_000;
/** Firestore の 1 回の保存・確認の上限（`firestore.ts` の既定の 2 秒）。時間の配分に使う。 */
const FIRESTORE_CALL_LIMIT_MS = 2000;
/**
 * 外に影響する操作（下書きの作成・削除）を始めるときに、処理の期限まで残っていなければならない時間。続く Gmail の呼び出し 2 回（差出人と作成。1 回 15 秒）と、
 * 続く保存 3 回（作る回数・ID・失敗。1 回 2 秒の上限）と、余裕（4 秒）を足したもの（40 秒）。残りが足りなければ、始めずに 503 にして、排他を外す。
 * 確認（`hasLease`）から作成の呼び出しまでは最長 17 秒あくが、その直前に、回数の保存が排他と処理の期限をもう一度確かめる。
 */
const OUTWARD_RESERVE_MS = 2 * GMAIL_CALL_TIMEOUT_MS + 3 * FIRESTORE_CALL_LIMIT_MS + 4000;
/**
 * 送信前の照合（履歴の読み直しと Drive の確認）の全体の上限。処理の期限（240 秒）から、続く操作の分（{@link OUTWARD_RESERVE_MS}）と、
 * 確認・保存の Firestore の呼び出し（1 回 2 秒の上限が数回）の分（20 秒）を引く（180 秒）。4 回目の処理でも、照合に上限まで掛かった後の Gmail の呼び出しと保存が、
 * 期限（240 秒）の内に終わり、`FAILED` を保存できる（過ぎると `failAndUnlock` が `lease_lost` を返し、`PROCESSING` とロックが残る）。
 * 上限を過ぎても、始めた読み取りは裏で終わるまで続く（結果は捨てる）。照合に書き込みを足すときは、signal で止めること。
 */
const RECONCILE_LIMIT_MS = PROCESSING_DEADLINE_MS - OUTWARD_RESERVE_MS - 20_000;
const RECONCILE_TIMEOUT_MESSAGE = 'Send reconciliation timeout';
/** メールの差出人の表示名（PRD）。アドレスは `getProfile` で取る（D11）。 */
const SENDER_NAME = '株式会社VivaStack';

/**
 * 送信のタスクの結果。`busy`（ほかの実行が続いている）と `retryable_error`（続きが残っている）は、ハンドラが 503 にする。
 * それ以外は 200 で終える（`failed`: 中止して知らせた、`abandoned`: 直らない異常を記録した、`ignored`: することがない）。
 */
export type SendOutcome = 'failed' | 'busy' | 'retryable_error' | 'abandoned' | 'ignored';

/** 送信のサービス。 */
export type SendService = Readonly<{
  /**
   * 承認が確定した依頼の送信を進める。排他を取れなければ `busy`（`attempts` は増えない）。
   * 503 で終えるすべての道で、自分の排他を外す。直らない失敗は、記録して `abandoned`（200）で終える。
   *
   * @param requestId - 承認依頼の ID。
   * @returns {@link SendOutcome}。
   * @throws {Error} 排他を取る前の Firestore の読み書きに失敗したとき（Cloud Tasks が再試行する）。
   */
  handleSend: (requestId: string) => Promise<SendOutcome>;
}>;

/** {@link createSendService} の依存関係と設定。 */
export type SendServiceOptions = Readonly<{
  sendStore: SendStore;
  /** 送信の履歴（`file_states`）の読み直し。 */
  approvalStore: Pick<ApprovalStore, 'getFileStates' | 'findFileStatesByInvoiceKeys'>;
  /** Drive の PDF の照合（`files.get` の読み取りだけ）。 */
  driveFileChecker: DriveFileChecker;
  /** `send_logs` への記録。 */
  sendLog: Pick<SendLogWriter, 'record'>;
  slackPoster: Pick<SlackPoster, 'postThreadMessage'>;
  /** Gmail の下書き（作成・削除）と差出人のアドレス。 */
  gmail: GmailClient;
  appEnv: 'dev' | 'prod';
  /** 共有の有効日数。下書きの前に 1 回だけ、期限の日付にして保存する。 */
  shareTtlDays: number;
  /** メール末尾の署名（設定で必須）。 */
  mailSignature: string;
  /** 承認を許す人。承認の後に外れた人の依頼は送らない（D3）。 */
  approvers: ApproverPolicy;
  /** 宛先の許可リスト。 */
  recipients: RecipientPolicy;
  logger: Logger;
  /** 現在時刻（テスト差し替え用）。 */
  clock?: () => Date;
}>;

/** 中止の内容。`changedFileIds` は照合で違いのあったファイル、`problems` はログに残す固定の違いの種類。 */
type Stop = Readonly<{
  reason: SendFailureReason;
  changedFileIds?: readonly string[];
  problems?: readonly string[];
}>;

type Failure = Readonly<{ level: 'info' | 'warn' | 'error'; event: EventName; text: string }>;

/**
 * 中止の理由ごとの、ログの重大度と、スレッドに出す文。ERROR は警告が鳴るので、人の片付けか調査が要るものだけにする。
 * 文に、依頼の値（宛先・会社名・ファイル名）は入れない。
 */
const FAILURES: Readonly<Record<SendFailureReason, Failure>> = {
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
  email_incomplete: {
    level: 'warn',
    event: 'send.email_incomplete',
    text: 'メールに入れるファイルのリンクが取れなかったため、送信を中止しました。何も送られていません。もう一度依頼してください。'
  },
  draft_missing: {
    level: 'error',
    event: 'send.draft_missing',
    text: '下書きが見つからず、メールが送られたかどうかを確かめられません。送信元の Gmail の「送信済み」を確かめてください。届いていなければ、もう一度依頼してください。'
  }
};

/** 下書きを消せずに終えたときに、知らせに足す文（人が片付ける）。 */
const DRAFT_LEFT_TEXT =
  '送信元の Gmail の下書きに、送られていない下書きが残っています（削除できませんでした）。人が削除してください。';

/**
 * ID の分からない下書きが、送信元に残っている可能性があるときに、知らせに足す文（言い切らない。人が確かめる）。
 * 下書きを作る呼び出しが、応答の前に切れたか、ID を保存できなかったときに起きる。
 */
const DRAFT_UNCONFIRMED_TEXT =
  '下書きを作る処理の結果を確かめられなかったことがあり、送信元の Gmail の下書きに、この依頼の下書きが残っている可能性があります。確かめて、あれば送らずに削除してください。';

/** 理由が分からない（手で片付けた `manual_cleanup` など）ときの文。何も送られていないとは言い切らない。 */
const UNKNOWN_FAILURE_TEXT = '送信は中止されました。詳しくは管理者に確かめてください。';

const isFailureReason = (reason: string | null): reason is SendFailureReason =>
  reason !== null && Object.hasOwn(FAILURES, reason);

const failureTextOf = (reason: string | null): string =>
  isFailureReason(reason) ? FAILURES[reason].text : UNKNOWN_FAILURE_TEXT;

/** 終わりの状態（`FAILED`・`SEND_UNKNOWN`）の内容。知らせと `send_logs` の記録の両方を、これから作る。 */
type Ending = Readonly<{
  status: 'FAILED' | 'SEND_UNKNOWN';
  /** 固定の理由コード。手で片付けたものなど、分からないときは `null`。 */
  reason: string | null;
  changedFileIds: readonly string[];
  /** 下書きを消せずに残っている（人が片付ける）。 */
  draftLeft: boolean;
  /** ID の分からない下書きが残っている可能性がある（{@link isDraftUnconfirmed}）。 */
  draftUnconfirmed: boolean;
}>;

/** 下書きを作ろうとした回数が、保存できた ID の数（あれば 1、なければ 0）より多いか。多ければ、ID の分からない下書きが残っている可能性がある。 */
const isDraftUnconfirmed = (createAttempts: number, draftId: string | null): boolean =>
  createAttempts > (draftId === null ? 0 : 1);

/** 終わりの知らせの全文。照合で違いのあったファイルは、名前を 1 行ずつ添える（プレビューのときの名前）。 */
const noticeTextOf = (request: ApprovalRequest, ending: Ending): string =>
  [
    failureTextOf(ending.reason),
    ...request.files.filter(file => ending.changedFileIds.includes(file.fileId)).map(file => bulletOf(file.fileName)),
    ...(ending.draftLeft ? [DRAFT_LEFT_TEXT] : []),
    ...(ending.draftUnconfirmed ? [DRAFT_UNCONFIRMED_TEXT] : [])
  ].join('\n');

/** 保存された `send` から、終わりの状態の内容を読む（知らせ・記録をやり直すとき）。 */
const endingOf = (request: ApprovalRequest, status: Ending['status']): Ending => {
  const reason = request.send?.failureReason ?? null;
  return {
    status,
    reason,
    changedFileIds: request.send?.changedFileIds ?? [],
    draftLeft:
      (request.send?.draftId ?? null) !== null && request.send?.draftDeletedAt === null && reason !== 'draft_missing',
    draftUnconfirmed: isDraftUnconfirmed(request.send?.draftCreateAttempts ?? 0, request.send?.draftId ?? null)
  };
};

/** 排他・処理の期限が自分のものでなくなったことを表す（何も書かずに、503 で終える）。 */
class LeaseLostError extends Error {
  constructor() {
    super('The send lease is no longer held');
    this.name = 'LeaseLostError';
  }
}

/** Drive のリンクを、メールに書ける形にする。Drive の https のリンクだけを通す（Slack 用の `&amp;` は戻す）。 */
const mailUrlOf = (link: string | null): string | null =>
  sanitizeDriveUrl(link ?? undefined)?.replaceAll('&amp;', '&') ?? null;

/**
 * {@link SendService} を生成する。
 *
 * @param options - ストア・履歴・Drive の照合・Slack・承認者・宛先の許可リスト・ロガー。
 * @returns {@link SendService} 実装オブジェクト。
 */
export function createSendService(options: SendServiceOptions): SendService {
  const {
    sendStore,
    approvalStore,
    driveFileChecker,
    sendLog,
    slackPoster,
    gmail,
    appEnv,
    shareTtlDays,
    mailSignature,
    approvers,
    recipients,
    logger,
    clock = () => new Date()
  } = options;

  /** 中止の理由を決める。上から順に見る（承認者 → 宛先）。どれにも当たらなければ `undefined`。 */
  function failureReasonOf(request: ApprovalRequest): SendFailureReason | undefined {
    if (
      approvers.kind === 'users' &&
      (request.approvedBy === null || !approvers.userIds.includes(request.approvedBy))
    ) {
      return 'approver_removed';
    }
    const { to, cc } = collectRecipients(request.customer);
    const addresses = allRecipients({ to, cc });
    const allowed =
      recipients.kind === 'unrestricted' || addresses.every(address => recipients.emails.includes(address));
    return to.length === 0 || !addresses.every(isPlainAddress) || !allowed ? 'recipient_not_allowed' : undefined;
  }

  /**
   * 送信前の照合（送信の順番の 3・4）。履歴 → Drive の順に見て、違いがあれば中止の内容を返す。照合できなければ（Firestore・Drive の失敗）例外にして、再試行に任せる。
   * `file_states` は書かない（中止した依頼を、送信済みとして扱わない。TC-FR-08-11）。
   */
  async function reconcile(request: ApprovalRequest): Promise<Stop | undefined> {
    const [byId, byKey] = await Promise.all([
      approvalStore.getFileStates(request.files.map(file => file.fileId)),
      approvalStore.findFileStatesByInvoiceKeys(request.files.map(file => file.invoiceKey))
    ]);
    const records = [...byId.values(), ...byKey];
    // 最後の送信が、プレビューのときと別の依頼になっていれば、別の依頼が先に送った（送ろうとした）
    const historyChanged = request.files.some(
      ({ fileId, invoiceKey, lastRequestId }) =>
        (resolveSendHistory({ fileId, invoiceKey }, records).last?.lastRequestId ?? null) !== lastRequestId
    );
    if (historyChanged) return { reason: 'history_changed' };
    const mismatches = await driveFileChecker.checkFiles(
      request.files.map(({ fileId, fileName, sha256 }) => ({ fileId, fileName, sha256 })),
      request.requestId
    );
    if (mismatches.length === 0) return undefined;
    return {
      reason: 'files_changed',
      changedFileIds: mismatches.map(mismatch => mismatch.fileId),
      problems: [...new Set(mismatches.map(mismatch => mismatch.problem))]
    };
  }

  /**
   * 送るメールを、保存した値だけから組み立てる（D15）。ファイルのリンクが欠けている（Drive のリンクでない）ときは `undefined`。
   * 宛先は、許可リストの検査と同じ {@link collectRecipients} の値だけから作る。
   */
  function buildMail(request: ApprovalRequest, shareExpiresAt: string) {
    try {
      const { subject, body } = buildSendableEmail({
        appEnv,
        customer: request.customer,
        targetMonth: request.targetMonth,
        files: request.files.map(file => ({
          fileName: file.fileName,
          url: mailUrlOf(file.webViewLink),
          isCorrection: file.sendHistory === 'correction'
        })),
        expiresAt: shareExpiresAt,
        signature: mailSignature
      });
      return { ...collectRecipients(request.customer), subject, body };
    } catch (error) {
      if (error instanceof IncompleteEmailError) return undefined;
      throw error;
    }
  }

  /**
   * 終わりの知らせをスレッドに出し、`notifiedAt` を保存する。どちらの失敗も、再試行で、投稿と保存の両方をやり直す
   * （保存だけの失敗でも、投稿は 2 回になる。出ないよりよい）。
   */
  async function notifyEnding(request: ApprovalRequest, ending: Ending): Promise<SendOutcome> {
    const { requestId } = request;
    try {
      await slackPoster.postThreadMessage({
        channelId: request.channelId,
        threadTs: request.threadTs,
        ...buildThreadNotice(
          [request.requestedBy, ...(request.approvedBy === null ? [] : [request.approvedBy])],
          noticeTextOf(request, ending)
        )
      });
      await sendStore.markNotified(requestId);
    } catch (error) {
      logger.warn('send.notice_failed', { requestId, outcome: 'retryable_error', component: 'send', error });
      return 'retryable_error';
    }
    return 'failed';
  }

  /** `send_logs` に記録し、`logRecordedAt` を保存する。失敗しても、終わりの状態は変えない（再試行で、この分だけをやり直す）。 */
  async function recordEnding(request: ApprovalRequest, ending: Ending): Promise<SendOutcome> {
    const { requestId } = request;
    try {
      await sendLog.record(request, { status: ending.status, note: ending.reason ?? '' });
      await sendStore.markLogRecorded(requestId);
    } catch (error) {
      logger.warn('send.log_failed', { requestId, outcome: 'retryable_error', component: 'sheets', error });
      return 'retryable_error';
    }
    return 'failed';
  }

  /** 終わりの状態の、済んでいない分（知らせ・記録）をそれぞれ行う。一方の失敗で、もう一方を止めない。 */
  async function concludeEnding(request: ApprovalRequest, ending: Ending): Promise<SendOutcome> {
    const notified = request.notifiedAt === null ? await notifyEnding(request, ending) : ('failed' as const);
    const recorded = request.logRecordedAt === null ? await recordEnding(request, ending) : ('failed' as const);
    return notified === 'failed' && recorded === 'failed' ? 'failed' : 'retryable_error';
  }

  /** 排他を取れた回の処理。 */
  async function runClaimed(claim: Extract<SendClaim, { kind: 'claimed' }>): Promise<SendOutcome> {
    const { request, send, leaseToken } = claim;
    const { requestId } = request;
    const now = clock();
    const deadline = new Date(now.getTime() + PROCESSING_DEADLINE_MS);
    const guard: LeaseGuard = { requestId, leaseToken, deadline };
    let leaseHeld = true;
    // この回の保存を反映した今の状態（`send` は、この回の保存の前の値。「前の記録」の判定には、`send` のほうを使う）
    let phase: SendPhase = send.phase;
    let draftId = send.draftId;
    let draftDeleted = send.draftDeletedAt !== null;
    let draftCreateAttempts = send.draftCreateAttempts;
    // 保存した中止の理由。`draft_missing` を保存した後は、どの道でも、`SEND_UNKNOWN` で終える（下書きを消し直さない）
    let failureReason = send.failureReason;

    /** 排他と処理の期限を確かめて `send` を書く。自分の排他でなくなっていれば、何も書かずに例外にする。 */
    async function save(patch: SendPatch): Promise<void> {
      if ((await sendStore.patchSend(guard, patch)) === 'lease_lost') throw new LeaseLostError();
    }

    /** 外に影響する操作（下書きの作成・削除）の直前の確認。残りの時間が足りなければ、始めずに例外にする。 */
    async function ensureLease(): Promise<void> {
      if (!(await sendStore.hasLease(guard, OUTWARD_RESERVE_MS))) throw new LeaseLostError();
    }

    /** 終わりの状態（既定 `FAILED`）にして排他とロックを外し、知らせる。 */
    async function fail(
      { reason, changedFileIds = [], problems }: Stop,
      status: Ending['status'] = 'FAILED'
    ): Promise<SendOutcome> {
      const saved = await sendStore.failAndUnlock({
        requestId,
        leaseToken,
        reason,
        deadline,
        status,
        ...(changedFileIds.length > 0 && { changedFileIds })
      });
      if (saved === 'lease_lost') {
        logger.warn('send.lease_lost', { requestId, outcome: 'in_progress', component: 'send' });
        return 'retryable_error';
      }
      leaseHeld = false;
      const { level, event } = FAILURES[reason];
      logger[level](event, {
        requestId,
        retryCount: send.attempts,
        ...(problems !== undefined && { problems }),
        outcome: 'terminal_failed',
        component: 'send'
      });
      const draftUnconfirmed = isDraftUnconfirmed(draftCreateAttempts, draftId);
      if (draftUnconfirmed) {
        logger.warn('send.draft_unconfirmed', {
          requestId,
          retryCount: send.attempts,
          outcome: 'terminal_failed',
          component: 'send'
        });
      }
      return concludeEnding(request, {
        status,
        reason,
        changedFileIds,
        draftLeft: draftId !== null && !draftDeleted && reason !== 'draft_missing',
        draftUnconfirmed
      });
    }

    /** 下書きが見つからず、送られたかが分からない終わり方（`SEND_UNKNOWN`）。 */
    const endUnknown = (): Promise<SendOutcome> => fail({ reason: 'draft_missing' }, 'SEND_UNKNOWN');

    /**
     * 下書きを消す。直前に、排他と残りの時間を確かめ、「消そうとした」ことを保存する。404 のとき、前の回までに保存された記録（`send.draftDeleteAttemptedAt`）があれば、
     * 自分で消したとみなして進む。なければ人が送った可能性があるので、先に `draft_missing`（変わったファイルは空）を保存して `missing`
     * （終わりの保存が失敗しても、次の回が、この回の「消そうとした」記録を「前の記録」と読み違えて `FAILED` にしないため。`draft_missing` の保存そのものが失敗したときだけは、読み違えが残る）。
     * 認可が切れていて消せなければ `left`（消さずに戻す。残った下書きは人が片付ける）。それ以外の失敗は例外にして、再試行する。
     */
    async function deleteDraft(id: string): Promise<'deleted' | 'left' | 'missing'> {
      await ensureLease();
      await save({ draftDeleteAttempted: true });
      try {
        await gmail.deleteDraft(id);
      } catch (error) {
        if (!(error instanceof GmailError)) throw error;
        if (error.kind === 'auth_expired') {
          logger.error('send.draft_left', { requestId, outcome: 'error', component: 'send' });
          return 'left';
        }
        if (error.kind !== 'not_found') throw error;
        if (send.draftDeleteAttemptedAt === null) {
          await save({ failureReason: 'draft_missing', changedFileIds: [] });
          failureReason = 'draft_missing';
          return 'missing';
        }
      }
      await save({ draftDeleted: true });
      draftDeleted = true;
      return 'deleted';
    }

    /** 「戻す順番」：`ROLLING_BACK` を保存 → 下書きを消す →（スライス 9 が、ここで公開の解除を行う）→ 終わりの状態にしてロックを外す → 知らせて記録する。 */
    async function rollback(stop: Stop): Promise<SendOutcome> {
      if (phase !== 'ROLLING_BACK') {
        await save({ phase: 'ROLLING_BACK', failureReason: stop.reason, changedFileIds: stop.changedFileIds ?? [] });
        phase = 'ROLLING_BACK';
        failureReason = stop.reason;
      }
      if (draftId !== null && !draftDeleted && (await deleteDraft(draftId)) === 'missing') return endUnknown();
      return fail(stop);
    }

    /**
     * 期限（共有の有効期限）を 1 回だけ保存し、メールを組み立て、下書きを作って ID を保存する（送信の順番の 5）。
     * 作らずに中止するときは、その内容を返す（リンクが欠けている・Gmail の認可が切れている）。
     */
    async function createDraft(): Promise<Stop | undefined> {
      const shareExpiresAt = send.shareExpiresAt ?? addDays(jstDate(now), shareTtlDays);
      const mail = buildMail(request, shareExpiresAt);
      if (mail === undefined) return { reason: 'email_incomplete' };
      if (send.shareExpiresAt === null) await save({ shareExpiresAt });
      await ensureLease();
      try {
        const address = await gmail.getSenderAddress();
        // 作る呼び出しの前に、回数を保存する（保存は排他と処理の期限をもう一度確かめるので、作る直前の確認にもなる）。
        // 応答が失われて ID を保存できなかった下書きは、この回数が ID の数より多いことで分かる（終わりの知らせに出す）
        await save({ draftCreateAttempts: draftCreateAttempts + 1 });
        draftCreateAttempts += 1;
        const id = await gmail.createDraft(buildRawMessage({ from: { name: SENDER_NAME, address }, ...mail }));
        await save({ draftId: id, phase: 'DRAFTED' });
        draftId = id;
        phase = 'DRAFTED';
      } catch (error) {
        if (!(error instanceof GmailError) || error.kind !== 'auth_expired') throw error;
        // 認可切れの応答は、下書きができていない。作る呼び出しで数えていたら、数えた分を戻す
        if (draftCreateAttempts > send.draftCreateAttempts) {
          await save({ draftCreateAttempts: send.draftCreateAttempts });
          draftCreateAttempts = send.draftCreateAttempts;
        }
        return { reason: 'gmail_auth_expired' };
      }
      return undefined;
    }

    /** 上限の回数に達して失敗が続いたときの終わり方。上限に達していなければ `undefined`（503 で、次の回に任せる）。 */
    async function giveUp(): Promise<SendOutcome | undefined> {
      if (send.attempts < (phase === 'ROLLING_BACK' ? MAX_ROLLBACK_ATTEMPTS : MAX_ATTEMPTS)) return undefined;
      try {
        // `draft_missing` を保存した後は、`SEND_UNKNOWN` で終える
        if (failureReason === 'draft_missing') return await endUnknown();
        // 下書きがある（`DRAFTED`）ときは、「戻す順番」に入る。戻す途中（`ROLLING_BACK`）は、上限までに戻せなかったので、下書きを残して終える
        return phase === 'DRAFTED'
          ? await rollback({ reason: 'retries_exhausted' })
          : await fail({ reason: 'retries_exhausted' });
      } catch (failError) {
        // 保存できなければ、次の再試行（があれば）で、もう一度試す
        logger.warn('send.fail_unsaved', {
          requestId,
          retryCount: send.attempts,
          outcome: 'retryable_error',
          component: 'send',
          error: failError
        });
        return undefined;
      }
    }

    try {
      if (phase === 'PUBLISHING' || phase === 'SENDING' || phase === 'SENT_SAVED') {
        // この段階は、まだ動かない（スライス 9・10）。ここへ来る依頼は、手で片付ける
        logger.error('send.unsupported_phase', { requestId, outcome: 'invalid_request', component: 'send' });
        return 'abandoned';
      }
      if (phase === 'ROLLING_BACK' && failureReason === 'draft_missing') {
        // 前の回が、下書きが見つからないことを保存した後、終われなかった。下書きは消さず、45 分の規則にも関わらず、`SEND_UNKNOWN` で終える
        return await endUnknown();
      }
      const stale = now.getTime() - send.startedAt.toMillis() >= STALE_AFTER_MS;
      if (stale && draftId !== null) {
        // 下書きがあるのに 45 分を過ぎた。何もせず（下書きもロックも残す）、後始末か手での片付けに任せる
        logger.error('send.stale_abandoned', { requestId, outcome: 'error', component: 'send' });
        return 'abandoned';
      }
      if (phase === 'ROLLING_BACK') {
        const reason = send.failureReason;
        return await rollback({
          reason: reason !== null && isFailureReason(reason) ? reason : 'retries_exhausted',
          changedFileIds: send.changedFileIds
        });
      }
      // 上から順に見る（45 分 → 承認者 → 宛先 → 履歴・Drive）。どれにも当たらなければ `undefined`
      const reason = stale ? 'stale_request' : failureReasonOf(request);
      const stop: Stop | undefined =
        reason === undefined
          ? await runWithTimeout(RECONCILE_LIMIT_MS, RECONCILE_TIMEOUT_MESSAGE, () => reconcile(request))
          : { reason };
      if (stop !== undefined) return await (phase === 'CHECKING' ? fail(stop) : rollback(stop));
      if (phase === 'CHECKING') {
        const refused = await createDraft();
        if (refused !== undefined) return await fail(refused);
      }
      // 公開と送信は、まだない（スライス 9・10）。送らずに、下書きを消して「準備中」で終える
      return await rollback({ reason: 'send_not_ready' });
    } catch (error) {
      if (error instanceof LeaseLostError) {
        logger.warn('send.lease_lost', { requestId, outcome: 'in_progress', component: 'send' });
        return 'retryable_error';
      }
      logger.warn('send.attempt_failed', {
        requestId,
        retryCount: send.attempts,
        outcome: 'retryable_error',
        component: 'send',
        ...(error instanceof GmailError && { problems: [error.kind] }),
        error
      });
      return (leaseHeld ? await giveUp() : undefined) ?? 'retryable_error';
    } finally {
      if (leaseHeld) {
        await sendStore.release(requestId, leaseToken).catch((error: unknown) => {
          logger.warn('send.release_failed', { requestId, outcome: 'error', component: 'send', error });
        });
      }
    }
  }

  /** `PROCESSING` でない依頼。終わりの状態（`FAILED`・`SEND_UNKNOWN`）で、知らせか記録が済んでいなければ、その分だけをやり直す。ほかは何もしない。 */
  async function settle(request: ApprovalRequest): Promise<SendOutcome> {
    const { requestId } = request;
    if (
      (request.status === 'FAILED' || request.status === 'SEND_UNKNOWN') &&
      (request.notifiedAt === null || request.logRecordedAt === null)
    ) {
      logger.info('send.renotify', { requestId, outcome: 'in_progress', component: 'send' });
      return concludeEnding(request, endingOf(request, request.status));
    }
    // `PENDING`・`POSTING` の依頼に、送信のタスクが来るはずはない
    const unexpected = request.status === 'PENDING' || request.status === 'POSTING';
    logger[unexpected ? 'warn' : 'info']('send.not_processing', {
      requestId,
      problems: [request.status],
      outcome: unexpected ? 'invalid_request' : 'already_handled',
      component: 'send'
    });
    return 'ignored';
  }

  async function handleSend(requestId: string): Promise<SendOutcome> {
    const claim = await sendStore.claim(requestId);
    switch (claim.kind) {
      case 'claimed':
        return runClaimed(claim);
      case 'settled':
        return settle(claim.request);
      case 'busy':
        // 前の実行が落ちたときは、排他が切れる（330 秒）まで続く。503 で、再試行に任せる
        logger.warn('send.lease_busy', { requestId, outcome: 'in_progress', component: 'send' });
        return 'busy';
      case 'unusable':
        logger.error('send.invalid_request', {
          requestId,
          problems: claim.problems,
          outcome: 'invalid_request',
          component: 'send'
        });
        return 'abandoned';
    }
  }

  return { handleSend };
}

/**
 * @module tests/services/send-flow-setup
 * 送信のタスクのテスト（`send-flow.test.ts`・`send-reconcile.test.ts`）が共有する部品。実際の {@link createSendStore}・{@link createApprovalStore}
 * （メモリ上の Firestore）と {@link createSendService} を組み合わせ、Drive の照合・`send_logs` への記録・Slack は代役にする。
 */
import { Timestamp } from '@google-cloud/firestore';
import { vi } from 'vitest';
import type { ApproverPolicy, RecipientPolicy } from '../../src/config/env.ts';
import type { DriveFileMismatch, DriveFileTarget } from '../../src/services/drive-files.ts';
import type { DriveShareClient } from '../../src/services/drive-share-contract.ts';
import { type ApprovalRequest, createApprovalStore } from '../../src/services/firestore.ts';
import type { GmailClient } from '../../src/services/gmail.ts';
import type { SendLogEntry, SendLogShareUpdate } from '../../src/services/send-log.ts';
import { createSendService } from '../../src/services/send-service.ts';
import { createSendStore, type SendStore } from '../../src/services/send-store.ts';
import type { PostThreadMessageParams, UpdateMessageParams } from '../../src/services/slack-poster.ts';
import { processingRequest, REQUEST_ID } from '../approval-request-fixture.ts';
import { createFakeFirestore, type StoredDoc } from '../fake-firestore.ts';
import { createCapturingLogger } from '../helpers.ts';

export const PATH = `approval_requests/${REQUEST_ID}`;
export const STARTED = new Date('2026-10-15T02:00:00.000Z');
export const NOW = new Date(STARTED.getTime() + 60_000);
export const ALLOWED: RecipientPolicy = { kind: 'allowlist', emails: ['cls@example.com', 'cc@example.com'] };
export const LOCK_IDS = ['key_26-1031-1_cls', 'file_id-VS26-1031-01_CLS-pdf', 'file_id-VS26-1031-02_CLS-pdf'];
export const lockOf = (requestId: string): StoredDoc => ({ requestId, lockedAt: Timestamp.fromDate(STARTED) });
export const initialLocks = (requestId = REQUEST_ID): Record<string, StoredDoc> =>
  Object.fromEntries(LOCK_IDS.map(id => [`invoice_locks/${id}`, lockOf(requestId)]));

export type Wrap = (store: SendStore) => SendStore;

/** 下書きを作る・消す Gmail の代役の振る舞い。既定は、差出人 `sender@example.com`・下書き ID `draft-1`・どちらも成功。 */
export type GmailHooks = Partial<GmailClient>;

/** Drive 公開・解除の代役の振る舞い。既定は、公開なし・すべて成功。 */
export type DriveShareHooks = Partial<DriveShareClient>;

/**
 * 下書きの MIME メッセージ（base64url）を、ヘッダと本文に分けて戻す。ヘッダの折り返しは戻し、`=?UTF-8?B?…?=` は元の文字にする。
 *
 * @param raw - `createDraft` に渡された値。
 * @returns ヘッダ名（先頭が大文字の形のまま）→ 値、本文。
 */
export function decodeRawMessage(raw: string): { headers: Map<string, string>; body: string } {
  const [headerBlock = '', ...rest] = Buffer.from(raw, 'base64url').toString('utf8').split('\r\n\r\n');
  const headers = new Map<string, string>();
  for (const line of headerBlock.replaceAll('\r\n ', ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    const value = line
      .slice(colon + 1)
      .trim()
      .replace(/(\?=)\s+(=\?UTF-8)/g, '$1$2')
      .replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g, (_all, word: string) =>
        Buffer.from(word, 'base64').toString('utf8')
      );
    headers.set(line.slice(0, colon), value);
  }
  return { headers, body: Buffer.from(rest.join('').replaceAll('\r\n', ''), 'base64').toString('utf8') };
}

/** 送信のタスクのテスト用の組み立て。照合は既定で「違いなし」、記録は既定で成功。 */
export function setup(
  request: ApprovalRequest | StoredDoc | undefined = processingRequest(),
  options: {
    now?: Date | (() => Date);
    approvers?: ApproverPolicy;
    recipients?: RecipientPolicy;
    extraDocs?: Record<string, StoredDoc>;
    fake?: Parameters<typeof createFakeFirestore>[1];
    wrap?: Wrap;
    post?: (params: PostThreadMessageParams) => Promise<void>;
    updateMessage?: (params: UpdateMessageParams) => Promise<void>;
    checkFiles?: (targets: readonly DriveFileTarget[]) => Promise<readonly DriveFileMismatch[]>;
    record?: (request: ApprovalRequest, entry: SendLogEntry) => Promise<void>;
    updateShareStatuses?: (updates: readonly SendLogShareUpdate[]) => Promise<void>;
    gmail?: GmailHooks;
    driveShare?: DriveShareHooks;
    appEnv?: 'dev' | 'prod';
    shareTtlDays?: number;
  } = {}
) {
  const fake = createFakeFirestore(
    { ...(request === undefined ? {} : { [PATH]: request as StoredDoc }), ...initialLocks(), ...options.extraDocs },
    options.fake
  );
  const { logger, lines } = createCapturingLogger();
  const clock = () => (typeof options.now === 'function' ? options.now() : (options.now ?? NOW));
  const realStore = createSendStore(fake.db, clock);
  const postThreadMessage = vi.fn(async (params: PostThreadMessageParams) => {
    await options.post?.(params);
    return { ok: true, ts: '1700000009.000100' } as const;
  });
  const updateMessage = vi.fn(async (params: UpdateMessageParams) => {
    await options.updateMessage?.(params);
  });
  const checkFiles = vi.fn(async (targets: readonly DriveFileTarget[], _requestId: string) =>
    options.checkFiles === undefined ? [] : options.checkFiles(targets)
  );
  const record = vi.fn(async (request: ApprovalRequest, entry: SendLogEntry) => {
    await options.record?.(request, entry);
  });
  const updateShareStatuses = vi.fn(async (updates: readonly SendLogShareUpdate[]) => {
    await options.updateShareStatuses?.(updates);
  });
  const getSenderAddress = vi.fn(async () => (await options.gmail?.getSenderAddress?.()) ?? 'sender@example.com');
  const createDraft = vi.fn(async (raw: string) => (await options.gmail?.createDraft?.(raw)) ?? 'draft-1');
  const getDraft = vi.fn(async (draftId: string) => (await options.gmail?.getDraft?.(draftId)) ?? draftId);
  const sendDraft = vi.fn(async (draftId: string) => (await options.gmail?.sendDraft?.(draftId)) ?? 'msg-1');
  const deleteDraft = vi.fn(async (draftId: string) => {
    await options.gmail?.deleteDraft?.(draftId);
  });
  const listAnyone = vi.fn(async (fileId: string) => (await options.driveShare?.listAnyone?.(fileId)) ?? []);
  const publish = vi.fn(async (fileId: string) => {
    await options.driveShare?.publish?.(fileId);
  });
  const unpublish = vi.fn(async (fileId: string) => {
    await options.driveShare?.unpublish?.(fileId);
  });
  const service = createSendService({
    sendStore: options.wrap?.(realStore) ?? realStore,
    approvalStore: createApprovalStore(fake.db, clock),
    driveFileChecker: { checkFiles },
    driveShare: { listAnyone, publish, unpublish },
    sendLog: { record, updateShareStatuses },
    slackPoster: { postThreadMessage, updateMessage },
    gmail: { getSenderAddress, createDraft, getDraft, sendDraft, deleteDraft },
    appEnv: options.appEnv ?? 'dev',
    shareTtlDays: options.shareTtlDays ?? 30,
    mailSignature: 'Test Org\nSupport',
    approvers: options.approvers ?? { kind: 'users', userIds: ['U0000001'] },
    recipients: options.recipients ?? ALLOWED,
    logger,
    clock
  });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  const lockIds = () =>
    [...fake.docs.keys()].filter(path => path.startsWith('invoice_locks/')).map(path => path.slice(14));
  const noticeText = () => postThreadMessage.mock.calls.at(-1)?.[0].text;
  return {
    ...fake,
    realStore,
    service,
    postThreadMessage,
    updateMessage,
    checkFiles,
    record,
    updateShareStatuses,
    getSenderAddress,
    createDraft,
    getDraft,
    sendDraft,
    deleteDraft,
    listAnyone,
    publish,
    unpublish,
    logged,
    lines,
    lockIds,
    noticeText
  };
}

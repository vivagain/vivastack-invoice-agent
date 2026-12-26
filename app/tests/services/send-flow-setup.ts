/**
 * @module tests/services/send-flow-setup
 * 送信のタスクのテスト（`send-flow.test.ts`・`send-reconcile.test.ts`）が共有する部品。実際の {@link createSendStore}・{@link createApprovalStore}
 * （メモリ上の Firestore）と {@link createSendService} を組み合わせ、Drive の照合・`send_logs` への記録・Slack は代役にする。
 */
import { Timestamp } from '@google-cloud/firestore';
import { vi } from 'vitest';
import type { ApproverPolicy, RecipientPolicy } from '../../src/config/env.ts';
import type { DriveFileMismatch, DriveFileTarget } from '../../src/services/drive-files.ts';
import { type ApprovalRequest, createApprovalStore } from '../../src/services/firestore.ts';
import { createSendService } from '../../src/services/send-service.ts';
import { createSendStore, type SendStore } from '../../src/services/send-store.ts';
import type { PostThreadMessageParams } from '../../src/services/slack-poster.ts';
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
    checkFiles?: (targets: readonly DriveFileTarget[]) => Promise<readonly DriveFileMismatch[]>;
    record?: () => Promise<void>;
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
  const checkFiles = vi.fn(async (targets: readonly DriveFileTarget[], _requestId: string) =>
    options.checkFiles === undefined ? [] : options.checkFiles(targets)
  );
  const record = vi.fn(async (_request: ApprovalRequest, _entry: { status: string; note: string }) => {
    await options.record?.();
  });
  const service = createSendService({
    sendStore: options.wrap?.(realStore) ?? realStore,
    approvalStore: createApprovalStore(fake.db, clock),
    driveFileChecker: { checkFiles },
    sendLog: { record },
    slackPoster: { postThreadMessage },
    approvers: options.approvers ?? { kind: 'users', userIds: ['U0000001'] },
    recipients: options.recipients ?? ALLOWED,
    logger,
    clock
  });
  const logged = () => lines.map(line => JSON.parse(line) as Record<string, unknown>);
  const lockIds = () =>
    [...fake.docs.keys()].filter(path => path.startsWith('invoice_locks/')).map(path => path.slice(14));
  const noticeText = () => postThreadMessage.mock.calls[0]?.[0].text;
  return { ...fake, realStore, service, postThreadMessage, checkFiles, record, logged, lines, lockIds, noticeText };
}

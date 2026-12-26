/**
 * @module tests/approval-request-fixture
 * 承認・拒否の判定のテストで共有する、保存済みの `approval_requests` 文書。
 */
import { Timestamp } from '@google-cloud/firestore';
import { generateApprovalCode, hashApprovalCode } from '../src/domain/approval-code.ts';
import type { ApprovalRequest } from '../src/services/firestore.ts';

/** 承認用と拒否用の、別々の承認コード（平文）。 */
export const APPROVE_CODE = generateApprovalCode();
export const REJECT_CODE = generateApprovalCode();

export const REQUEST_ID = 'EvPrev001';
export const CHANNEL_ID = 'C0000001';
export const PREVIEW_TS = '1700000001.000100';
export const THREAD_TS = '1700000000.000100';
export const CREATED_AT = new Date('2026-10-15T01:00:00.000Z');
/** 作成から 72 時間後。 */
export const EXPIRES_AT = new Date('2026-10-18T01:00:00.000Z');

/**
 * 保存済みの承認依頼の `files[]` の 1 件（未送信。契約どおり）。
 *
 * @param fileName - ファイル名。
 * @returns {@link ApprovalRequest} の `files` の要素。
 */
export const approvalFile = (fileName: string): ApprovalRequest['files'][number] => ({
  fileId: `id-${fileName.replaceAll('.', '-')}`,
  fileName,
  webViewLink: null,
  invoiceKey: '26-1031-1_cls',
  sha256: 'a'.repeat(64),
  sendHistory: 'unsent',
  alreadySent: false,
  lastSentAt: null,
  lastSendStatus: null,
  lastFileId: null,
  lastRequestId: null,
  lastShareStatus: null,
  lastShareExpiresAt: null,
  shareStatus: 'PRIVATE',
  shareExpiresAt: null,
  otherRevokeFailed: false
});

/**
 * 保存済みの `PENDING` の承認依頼（契約どおり）。
 *
 * @param patch - 上書きする項目。
 * @returns {@link ApprovalRequest}。
 */
export const approvalRequest = (patch: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  requestId: REQUEST_ID,
  eventId: REQUEST_ID,
  channelId: CHANNEL_ID,
  threadTs: THREAD_TS,
  previewMessageTs: PREVIEW_TS,
  requestedBy: 'U0000002',
  approvedBy: null,
  notifiedAt: null,
  logRecordedAt: null,
  send: null,
  status: 'PENDING',
  customer: {
    customerId: 'CLS',
    companyName: 'Example CLS Co',
    contactName: 'Taro',
    toEmails: ['cls@example.com'],
    ccEmails: []
  },
  targetMonth: '2026-10',
  approveCodeHash: hashApprovalCode(APPROVE_CODE),
  rejectCodeHash: hashApprovalCode(REJECT_CODE),
  files: [approvalFile('VS26-1031-01_CLS.pdf')],
  previewEstimatedExpiresAt: '2026-11-14',
  createdAt: Timestamp.fromDate(CREATED_AT),
  expiresAt: Timestamp.fromDate(EXPIRES_AT),
  updatedAt: Timestamp.fromDate(CREATED_AT),
  ...patch
});

/** 承認の確定の直後の `send`（排他なし・排他を取れた回数 0）。 */
export const sendState = (
  patch: Partial<NonNullable<ApprovalRequest['send']>> = {}
): NonNullable<ApprovalRequest['send']> => ({
  phase: 'CHECKING',
  leaseToken: null,
  leaseUntil: null,
  attempts: 0,
  startedAt: Timestamp.fromDate(new Date('2026-10-15T02:00:00.000Z')),
  failureReason: null,
  changedFileIds: [],
  shareExpiresAt: null,
  draftId: null,
  draftCreateAttempts: 0,
  draftDeleteAttemptedAt: null,
  draftDeletedAt: null,
  files: null,
  revokeFailedFileIds: [],
  sendAttemptedAt: null,
  outcomeUnclear: false,
  gmailMessageId: null,
  sentAt: null,
  ...patch
});

/**
 * 承認が確定した（`PROCESSING`）依頼。ファイルは 2 件（請求書のキーは同じ、ファイル ID は別）。
 *
 * @param patch - 上書きする項目。
 * @returns {@link ApprovalRequest}。
 */
export const processingRequest = (patch: Partial<ApprovalRequest> = {}): ApprovalRequest =>
  approvalRequest({
    status: 'PROCESSING',
    approvedBy: 'U0000001',
    files: [approvalFile('VS26-1031-01_CLS.pdf'), approvalFile('VS26-1031-02_CLS.pdf')].map(file => ({
      ...file,
      webViewLink: `https://drive.google.com/file/d/${file.fileId}/view`
    })),
    send: sendState(),
    ...patch
  });

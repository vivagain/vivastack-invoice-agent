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
  fileId: `id-${fileName}`,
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
  files: [],
  previewEstimatedExpiresAt: '2026-11-14',
  createdAt: Timestamp.fromDate(CREATED_AT),
  expiresAt: Timestamp.fromDate(EXPIRES_AT),
  updatedAt: Timestamp.fromDate(CREATED_AT),
  ...patch
});

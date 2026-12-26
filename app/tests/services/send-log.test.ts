/**
 * @module tests/services/send-log
 * `send_logs` への記録（Phase 5 のスライス 6。TC-FR-12-02）。1 通分の行をまとめて 1 回で追記し、追記の前に `request_id`・`drive_file_id` の組を読み直して、
 * ない組だけを書く。書き込みは文字のまま（`RAW`）で、範囲はすべて `send_logs!` で始まる。
 */

import { readFile } from 'node:fs/promises';
import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, test } from 'vitest';
import {
  createSendLogWriter,
  SEND_LOG_HEADERS,
  SendLogSchemaError,
  type SendLogSheetsClient
} from '../../src/services/send-log.ts';
import { approvalFile, processingRequest, sendState } from '../approval-request-fixture.ts';
import { createCapturingLogger } from '../helpers.ts';

const COLUMN = (name: (typeof SEND_LOG_HEADERS)[number]) => SEND_LOG_HEADERS.indexOf(name);
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** 列の文字（A・Z・AA・AB など）を、0 始まりの番号にする。 */
const indexOfLetters = (letters: string): number =>
  [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;

/** メモリ上の `send_logs`。見出しの並びを変えられ、すべての呼び出しの範囲を残す。 */
function fakeSheet(header: readonly string[] = SEND_LOG_HEADERS, existing: string[][] = []) {
  const rows: string[][] = [[...header], ...existing];
  const ranges: string[] = [];
  const appends: { range: string; valueInputOption: string; values: string[][] }[] = [];
  const state = { failAppendAfterWriting: false };
  const client: SendLogSheetsClient = {
    spreadsheets: {
      values: {
        get: async ({ range }) => {
          ranges.push(range);
          return { data: { values: range === 'send_logs!1:1' ? [rows[0] ?? []] : [] } };
        },
        batchGet: async ({ ranges: wanted }) => {
          ranges.push(...wanted);
          return {
            data: {
              valueRanges: wanted.map(range => {
                const index = indexOfLetters(range.slice('send_logs!'.length).split(':')[0] ?? '');
                return { values: rows.map(row => (row[index] === undefined ? [] : [row[index]])) };
              })
            }
          };
        },
        append: async ({ range, valueInputOption, requestBody }) => {
          ranges.push(range);
          appends.push({ range, valueInputOption, values: requestBody.values });
          rows.push(...requestBody.values.map(row => [...row]));
          if (state.failAppendAfterWriting) throw new Error('Google Sheets request timeout');
          return {};
        }
      }
    }
  };
  return { client, rows, ranges, appends, state };
}

function setup(sheet = fakeSheet()) {
  const { logger, lines } = createCapturingLogger();
  const writer = createSendLogWriter({ spreadsheetId: 'sheet-1', logger, sheetsClient: sheet.client });
  return { ...sheet, writer, lines };
}

const FAILED = { status: 'FAILED', note: 'files_changed' } as const;
const request = processingRequest({
  requestedBy: 'U0000002',
  approvedBy: 'U0000001',
  send: sendState({ failureReason: 'files_changed' })
});
const rowOf = (row: string[] | undefined, name: (typeof SEND_LOG_HEADERS)[number]) => row?.[COLUMN(name)];

describe('what is recorded for a failure', () => {
  test('appends one row per file, in the order of the header, with the fixed reason as the note', async () => {
    const s = setup();

    await s.writer.record(request, FAILED);

    expect(s.appends).toHaveLength(1);
    expect(s.appends[0]?.values).toEqual([
      [
        'EvPrev001',
        '2026-10',
        'CLS',
        'Example CLS Co',
        'id-VS26-1031-01_CLS-pdf',
        'VS26-1031-01_CLS.pdf',
        'cls@example.com',
        '',
        'U0000002',
        'U0000001',
        'FAILED',
        '',
        'PRIVATE',
        '',
        '',
        '',
        'files_changed'
      ],
      [
        'EvPrev001',
        '2026-10',
        'CLS',
        'Example CLS Co',
        'id-VS26-1031-02_CLS-pdf',
        'VS26-1031-02_CLS.pdf',
        'cls@example.com',
        '',
        'U0000002',
        'U0000001',
        'FAILED',
        '',
        'PRIVATE',
        '',
        '',
        '',
        'files_changed'
      ]
    ]);
  });

  test('records a rejection with no approver (the person who rejected is not an approver of anything) and no note', async () => {
    const s = setup();

    await s.writer.record(processingRequest({ approvedBy: null }), { status: 'REJECTED', note: '' });

    const [row] = s.appends[0]?.values ?? [];
    expect(rowOf(row, 'send_status')).toBe('REJECTED');
    expect(rowOf(row, 'approved_by')).toBe('');
    expect(rowOf(row, 'note')).toBe('');
  });

  test('joins several addresses with commas, in To and CC', async () => {
    const s = setup();
    const customer = { ...request.customer, toEmails: ['a@example.com', 'b@example.com'], ccEmails: ['c@example.com'] };

    await s.writer.record({ ...request, customer }, FAILED);

    const [row] = s.appends[0]?.values ?? [];
    expect([rowOf(row, 'to_emails'), rowOf(row, 'cc_emails')]).toEqual([
      'a@example.com,b@example.com',
      'c@example.com'
    ]);
  });

  test.each([
    ['PUBLIC', '2026-11-14', 'PUBLIC', '2026-11-14'],
    ['REVOKE_FAILED', null, 'REVOKE_FAILED', ''],
    ['REVOKED', '2026-11-14', 'PRIVATE', ''],
    ['PRIVATE', null, 'PRIVATE', '']
  ] as const)('shows a file that is %s from before as %s', async (shareStatus, shareExpiresAt, status, expires) => {
    const s = setup();
    const files = [{ ...approvalFile('VS26-1031-01_CLS.pdf'), shareStatus, shareExpiresAt }];

    await s.writer.record({ ...request, files }, FAILED);

    const [row] = s.appends[0]?.values ?? [];
    expect([rowOf(row, 'share_status'), rowOf(row, 'share_expires_at')]).toEqual([status, expires]);
  });

  test('after PUBLISHING rollback, records PUBLIC when wasPublic=true, REVOKE_FAILED when revokeFailed, and PRIVATE otherwise', async () => {
    const s = setup();
    const files = [
      { ...approvalFile('VS26-1031-01_CLS.pdf'), fileId: 'f1', shareStatus: 'PRIVATE' as const, shareExpiresAt: null },
      { ...approvalFile('VS26-1031-02_CLS.pdf'), fileId: 'f2', shareStatus: 'PRIVATE' as const, shareExpiresAt: null },
      {
        ...approvalFile('VS26-1031-03_CLS.pdf'),
        fileId: 'f3',
        shareStatus: 'PUBLIC' as const,
        shareExpiresAt: '2026-11-14'
      },
      { ...approvalFile('VS26-1031-04_CLS.pdf'), fileId: 'f4', shareStatus: 'PRIVATE' as const, shareExpiresAt: null },
      {
        ...approvalFile('VS26-1031-05_CLS.pdf'),
        fileId: 'f5',
        shareStatus: 'REVOKE_FAILED' as const,
        shareExpiresAt: '2026-11-01'
      }
    ];
    const req = processingRequest({
      files,
      send: {
        ...sendState({ phase: 'ROLLING_BACK', failureReason: 'send_not_ready' }),
        files: [
          { fileId: 'f1', wasPublic: false },
          { fileId: 'f2', wasPublic: false },
          { fileId: 'f3', wasPublic: true },
          { fileId: 'f4', wasPublic: true },
          { fileId: 'f5', wasPublic: false }
        ],
        revokeFailedFileIds: ['f2']
      } as never
    });

    await s.writer.record(req, { status: 'FAILED', note: 'send_not_ready' });

    const rows = s.appends[0]?.values ?? [];
    expect(rows.map(r => [rowOf(r, 'drive_file_id'), rowOf(r, 'share_status'), rowOf(r, 'share_expires_at')])).toEqual([
      ['f1', 'PRIVATE', ''],
      ['f2', 'REVOKE_FAILED', ''],
      ['f3', 'PUBLIC', '2026-11-14'],
      ['f4', 'PUBLIC', ''],
      ['f5', 'PRIVATE', '']
    ]);
  });

  test('after PUBLISHING, SEND_UNKNOWN records PUBLIC with later active share_expires_at; before PUBLISHING keeps prior state', async () => {
    const s = setup();
    const files = [
      { ...approvalFile('VS26-1031-01_CLS.pdf'), fileId: 'f1', shareStatus: 'PRIVATE' as const, shareExpiresAt: null },
      {
        ...approvalFile('VS26-1031-02_CLS.pdf'),
        fileId: 'f2',
        shareStatus: 'PUBLIC' as const,
        shareExpiresAt: '2026-11-14'
      },
      {
        ...approvalFile('VS26-1031-03_CLS.pdf'),
        fileId: 'f3',
        shareStatus: 'REVOKE_FAILED' as const,
        shareExpiresAt: '2026-12-05'
      },
      {
        ...approvalFile('VS26-1031-04_CLS.pdf'),
        fileId: 'f4',
        shareStatus: 'REVOKED' as const,
        shareExpiresAt: '2026-12-25'
      }
    ];
    const reqAfterPublish = processingRequest({
      files,
      send: sendState({
        phase: 'ROLLING_BACK',
        failureReason: 'draft_missing',
        shareExpiresAt: '2026-11-20',
        files: [
          { fileId: 'f1', wasPublic: false },
          { fileId: 'f2', wasPublic: true },
          { fileId: 'f3', wasPublic: false },
          { fileId: 'f4', wasPublic: false }
        ]
      })
    });

    await s.writer.record(reqAfterPublish, { status: 'SEND_UNKNOWN', note: 'draft_missing' });

    const rowsAfter = s.appends[0]?.values ?? [];
    expect(
      rowsAfter.map(r => [
        rowOf(r, 'drive_file_id'),
        rowOf(r, 'send_status'),
        rowOf(r, 'share_status'),
        rowOf(r, 'share_expires_at')
      ])
    ).toEqual([
      ['f1', 'SEND_UNKNOWN', 'PUBLIC', '2026-11-20'],
      ['f2', 'SEND_UNKNOWN', 'PUBLIC', '2026-11-20'],
      ['f3', 'SEND_UNKNOWN', 'PUBLIC', '2026-12-05'],
      ['f4', 'SEND_UNKNOWN', 'PUBLIC', '2026-11-20']
    ]);

    const sBefore = setup();
    const reqBeforePublish = processingRequest({
      requestId: 'EvPrev002',
      files: [{ ...approvalFile('VS26-1031-01_CLS.pdf'), fileId: 'f1', shareStatus: 'PRIVATE' as const }],
      send: sendState({ phase: 'ROLLING_BACK', failureReason: 'draft_missing', files: null })
    });

    await sBefore.writer.record(reqBeforePublish, { status: 'SEND_UNKNOWN', note: 'draft_missing' });
    const [rowBefore] = sBefore.appends[0]?.values ?? [];
    expect([rowOf(rowBefore, 'share_status'), rowOf(rowBefore, 'share_expires_at')]).toEqual(['PRIVATE', '']);
  });

  test('TC-FR-12-01 / R1-4: records APPROVED_SENT using later active preview expiry and gmail_message_id', async () => {
    const s = setup();
    const sentAt = Timestamp.fromDate(new Date('2026-10-15T02:05:09.000Z'));
    const reqSent = processingRequest({
      approvedBy: 'U0000001',
      files: [
        {
          ...approvalFile('VS26-1031-01_CLS.pdf'),
          fileId: 'id-VS26-1031-01_CLS-pdf',
          shareStatus: 'REVOKED',
          shareExpiresAt: '2026-12-25'
        },
        {
          ...approvalFile('VS26-1031-02_CLS.pdf'),
          fileId: 'id-VS26-1031-02_CLS-pdf',
          shareStatus: 'PUBLIC',
          shareExpiresAt: '2026-12-05'
        }
      ],
      send: sendState({
        phase: 'SENT_SAVED',
        shareExpiresAt: '2026-11-14',
        draftId: 'draft-1',
        gmailMessageId: 'msg-999',
        sentAt
      })
    });

    await s.writer.record(reqSent, { status: 'APPROVED_SENT' });

    const rows = s.appends[0]?.values ?? [];
    expect(rows).toHaveLength(2);
    expect(
      rows.map(r => [
        rowOf(r, 'request_id'),
        rowOf(r, 'drive_file_id'),
        rowOf(r, 'approved_by'),
        rowOf(r, 'send_status'),
        rowOf(r, 'sent_at'),
        rowOf(r, 'share_status'),
        rowOf(r, 'share_expires_at'),
        rowOf(r, 'revoked_at'),
        rowOf(r, 'gmail_message_id'),
        rowOf(r, 'note')
      ])
    ).toEqual([
      [
        'EvPrev001',
        'id-VS26-1031-01_CLS-pdf',
        'U0000001',
        'APPROVED_SENT',
        '2026-10-15T11:05:09+09:00',
        'PUBLIC',
        '2026-11-14',
        '',
        'msg-999',
        ''
      ],
      [
        'EvPrev001',
        'id-VS26-1031-02_CLS-pdf',
        'U0000001',
        'APPROVED_SENT',
        '2026-10-15T11:05:09+09:00',
        'PUBLIC',
        '2026-12-05',
        '',
        'msg-999',
        ''
      ]
    ]);
  });
});

describe('writing as text, and only to the send_logs tab', () => {
  test('writes with RAW, so a company name that starts with "=" stays text', async () => {
    const s = setup();

    await s.writer.record(
      { ...request, customer: { ...request.customer, companyName: '=HYPERLINK("http://example.invalid")' } },
      FAILED
    );

    expect(s.appends[0]?.valueInputOption).toBe('RAW');
    expect(rowOf(s.appends[0]?.values[0], 'company_name')).toBe('=HYPERLINK("http://example.invalid")');
  });

  test('starts every range with send_logs!, and reads only the header and the two key columns', async () => {
    const s = setup();

    await s.writer.record(request, FAILED);

    expect(s.ranges).toEqual(['send_logs!1:1', 'send_logs!A:A', 'send_logs!E:E', expect.stringMatching(/^send_logs!/)]);
    expect(s.ranges.every(range => range.startsWith('send_logs!'))).toBe(true);
  });

  test('finds the columns by the header, wherever they are, and leaves unknown columns empty', async () => {
    const shuffled = ['memo', ...[...SEND_LOG_HEADERS].reverse()];
    const s = setup(fakeSheet(shuffled));

    await s.writer.record(request, FAILED);

    const [row] = s.appends[0]?.values ?? [];
    expect(row).toHaveLength(shuffled.length);
    expect(row?.[0]).toBe('');
    expect(row?.[shuffled.indexOf('request_id')]).toBe('EvPrev001');
    expect(row?.[shuffled.indexOf('note')]).toBe('files_changed');
    expect(s.ranges.slice(1, 3)).toEqual([
      `send_logs!${LETTERS[shuffled.indexOf('request_id')]}:${LETTERS[shuffled.indexOf('request_id')]}`,
      `send_logs!${LETTERS[shuffled.indexOf('drive_file_id')]}:${LETTERS[shuffled.indexOf('drive_file_id')]}`
    ]);
  });

  test('the source names no range that is not send_logs, and no value input but RAW', async () => {
    const source = await readFile(new URL('../../src/services/send-log.ts', import.meta.url), 'utf8');

    expect(source).not.toMatch(/USER_ENTERED|customers/);
    expect(source).toMatch(/valueInputOption: 'RAW'/);
  });
});

describe('a second record does not add rows (the pair of request_id and drive_file_id is read again first)', () => {
  test('adds nothing when both rows are already there', async () => {
    const s = setup();

    await s.writer.record(request, FAILED);
    await s.writer.record(request, FAILED);

    expect(s.appends).toHaveLength(1);
    expect(s.rows).toHaveLength(3);
  });

  test('adds only the pair that is missing', async () => {
    const first = new Array<string>(SEND_LOG_HEADERS.length).fill('');
    first[COLUMN('request_id')] = 'EvPrev001';
    first[COLUMN('drive_file_id')] = 'id-VS26-1031-01_CLS-pdf';
    const s = setup(fakeSheet(SEND_LOG_HEADERS, [first]));

    await s.writer.record(request, FAILED);

    expect(s.appends[0]?.values.map(row => rowOf(row, 'drive_file_id'))).toEqual(['id-VS26-1031-02_CLS-pdf']);
  });

  test('treats the same file of another request as a different pair', async () => {
    const other = new Array<string>(SEND_LOG_HEADERS.length).fill('');
    other[COLUMN('request_id')] = 'EvOther01';
    other[COLUMN('drive_file_id')] = 'id-VS26-1031-01_CLS-pdf';
    const s = setup(fakeSheet(SEND_LOG_HEADERS, [other]));

    await s.writer.record(request, FAILED);

    expect(s.appends[0]?.values).toHaveLength(2);
  });

  test('does not duplicate when the first append timed out after it had been written', async () => {
    const s = setup();
    s.state.failAppendAfterWriting = true;

    await expect(s.writer.record(request, FAILED)).rejects.toThrow('timeout');
    s.state.failAppendAfterWriting = false;
    await s.writer.record(request, FAILED);

    expect(s.rows).toHaveLength(3);
    expect(s.appends).toHaveLength(1);
  });
});

describe('key columns far to the right (A1 letters past Z)', () => {
  /** 先頭から詰め物の列を置き、鍵の 2 列を指定の番号に置く。残りの見出しは、そのあとに並べる。 */
  function headerWithKeys(requestIdAt: number, driveFileIdAt: number): string[] {
    const header = Array.from({ length: Math.max(requestIdAt, driveFileIdAt) + 1 }, (_unused, index) => `pad${index}`);
    header[requestIdAt] = 'request_id';
    header[driveFileIdAt] = 'drive_file_id';
    return [...header, ...SEND_LOG_HEADERS.filter(name => name !== 'request_id' && name !== 'drive_file_id')];
  }

  test.each([
    ['Z and AA (the border)', 25, 26, 'Z', 'AA'],
    ['AA and AB', 26, 27, 'AA', 'AB'],
    ['AZ and BA', 51, 52, 'AZ', 'BA']
  ])(
    'reads %s, and skips the pair that is already there',
    async (_name, requestIdAt, driveFileIdAt, requestLetters, fileLetters) => {
      const header = headerWithKeys(requestIdAt, driveFileIdAt);
      const existing = new Array<string>(header.length).fill('');
      existing[requestIdAt] = 'EvPrev001';
      existing[driveFileIdAt] = 'id-VS26-1031-01_CLS-pdf';
      const s = setup(fakeSheet(header, [existing]));

      await s.writer.record(request, FAILED);

      expect(s.ranges.slice(1, 3)).toEqual([
        `send_logs!${requestLetters}:${requestLetters}`,
        `send_logs!${fileLetters}:${fileLetters}`
      ]);
      expect(s.appends[0]?.values).toHaveLength(1);
      expect(s.appends[0]?.values[0]?.[driveFileIdAt]).toBe('id-VS26-1031-02_CLS-pdf');
      expect(s.appends[0]?.values[0]?.[requestIdAt]).toBe('EvPrev001');
    }
  );
});

describe('a sheet that returns no values', () => {
  /** 指定の呼び出しだけ、値のない応答（Sheets は空の範囲で `values` を返さない）にする。 */
  function withEmptyReplies(sheet: ReturnType<typeof fakeSheet>, empty: 'get' | 'batchGet'): ReturnType<typeof setup> {
    const { values } = sheet.client.spreadsheets;
    const client: SendLogSheetsClient = {
      spreadsheets: {
        values: {
          ...values,
          get: empty === 'get' ? async () => ({ data: {} }) : values.get,
          batchGet: empty === 'batchGet' ? async () => ({ data: {} }) : values.batchGet
        }
      }
    };
    const { logger, lines } = createCapturingLogger();
    return { ...sheet, writer: createSendLogWriter({ spreadsheetId: 'sheet-1', logger, sheetsClient: client }), lines };
  }

  test('writes nothing and logs an ERROR when the header row has no values at all', async () => {
    const s = withEmptyReplies(fakeSheet(), 'get');

    await expect(s.writer.record(request, FAILED)).rejects.toBeInstanceOf(SendLogSchemaError);

    expect(s.appends).toEqual([]);
    expect(JSON.parse(s.lines[0] ?? '{}')).toMatchObject({ severity: 'ERROR', message: 'send_log.header_invalid' });
  });

  test('writes every row when the key columns have no values (an empty tab)', async () => {
    const s = withEmptyReplies(fakeSheet(), 'batchGet');

    await s.writer.record(request, FAILED);

    expect(s.appends[0]?.values).toHaveLength(2);
  });
});

describe('a header that does not fit', () => {
  test.each([
    ['a column is missing', SEND_LOG_HEADERS.filter(name => name !== 'note')],
    ['a column is twice', [...SEND_LOG_HEADERS, 'note']],
    ['the header is empty', []]
  ])('writes nothing and logs an ERROR when %s', async (_name, header) => {
    const s = setup(fakeSheet(header));

    await expect(s.writer.record(request, FAILED)).rejects.toBeInstanceOf(SendLogSchemaError);

    expect(s.appends).toEqual([]);
    expect(s.ranges).toEqual(['send_logs!1:1']);
    expect(JSON.parse(s.lines[0] ?? '{}')).toMatchObject({ severity: 'ERROR', message: 'send_log.header_invalid' });
  });

  test('has neither the company, the files nor the addresses in the logs', async () => {
    const s = setup(fakeSheet([]));

    await expect(s.writer.record(request, FAILED)).rejects.toThrow();

    const output = s.lines.join('\n');
    for (const secret of ['Example CLS Co', 'VS26-1031-01_CLS.pdf', 'cls@example.com', 'sheet-1']) {
      expect(output).not.toContain(secret);
    }
  });
});

describe('time limit', () => {
  test('gives up on a read that takes too long', async () => {
    const hang = () => new Promise<never>(() => {});
    const { logger } = createCapturingLogger();
    const writer = createSendLogWriter({
      spreadsheetId: 'sheet-1',
      logger,
      timeoutMs: 10,
      sheetsClient: { spreadsheets: { values: { get: hang, batchGet: hang, append: hang } } }
    });

    await expect(writer.record(request, FAILED)).rejects.toThrow('timeout');
  });
});

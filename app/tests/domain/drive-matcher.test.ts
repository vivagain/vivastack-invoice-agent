/**
 * @module tests/domain/drive-matcher
 * Drive PDF フィルタリング・ソート・重複衝突検出・欠落検出をテストする。
 */
import { describe, expect, it } from 'vitest';
import { type DrivePdfFile, invoiceKeyOf, matchDriveFiles } from '../../src/domain/drive-matcher.ts';
import { parseInvoiceFilename } from '../../src/domain/invoice-request.ts';

const PREFIXES = ['VS', 'VG'] as const;

describe('matchDriveFiles', () => {
  it('TC-FR-05-01 & TC-FR-05-09: sorts matched files by date, seqNumber, prefix, name across VS and VG', () => {
    const files: readonly DrivePdfFile[] = [
      { id: 'f4', name: 'VS26-0731-10_CLS.pdf', webViewLink: 'https://drive.google.com/file/d/f4/view' },
      { id: 'f2', name: 'VG26-0731-02_CLS.pdf', webViewLink: 'https://drive.google.com/file/d/f2/view' },
      { id: 'f1', name: 'VS26-0715-01_CLS.pdf', webViewLink: 'https://drive.google.com/file/d/f1/view' },
      { id: 'f3', name: 'VS26-0731-01_CLS.pdf', webViewLink: 'https://drive.google.com/file/d/f3/view' },
      { id: 'other', name: 'メモ.pdf' }
    ];
    const result = matchDriveFiles(files, { kind: 'by_month', customerId: 'CLS', targetMonth: '2026-07' }, PREFIXES);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.files.map(f => f.fileName)).toEqual([
        'VS26-0715-01_CLS.pdf',
        'VS26-0731-01_CLS.pdf',
        'VG26-0731-02_CLS.pdf',
        'VS26-0731-10_CLS.pdf'
      ]);
    }
  });

  it('TC-FR-05-02 & TC-FR-05-10: isolates CLS from CLS2 and respects configured prefixes', () => {
    const files: readonly DrivePdfFile[] = [
      { id: 'f1', name: 'VS26-0731-01_CLS.pdf' },
      { id: 'f2', name: 'VG26-0731-02_CLS.pdf' },
      { id: 'f3', name: 'VS26-0731-01_CLS2.pdf' }
    ];
    const result = matchDriveFiles(files, { kind: 'by_month', customerId: 'CLS', targetMonth: '2026-07' }, ['VS']);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.files.map(f => f.fileName)).toEqual(['VS26-0731-01_CLS.pdf']);
    }
  });

  it('TC-FR-05-05 & TC-FR-05-07: selects only requested explicit files and reports missing files', () => {
    const files: readonly DrivePdfFile[] = [
      { id: 'f1', name: 'VS26-0731-01_CLS.pdf' },
      { id: 'f2', name: 'VS26-0731-02_CLS.pdf' },
      { id: 'f3', name: 'VS26-0731-03_CLS.pdf' }
    ];
    const ok = matchDriveFiles(
      files,
      { kind: 'explicit_files', filenames: ['VS26-0731-03_CLS.pdf', 'VS26-0731-01_CLS.pdf'] },
      PREFIXES
    );
    expect(ok.kind).toBe('matched');
    if (ok.kind === 'matched') {
      expect(ok.files.map(f => f.fileName)).toEqual(['VS26-0731-01_CLS.pdf', 'VS26-0731-03_CLS.pdf']);
    }

    const missing = matchDriveFiles(
      files,
      { kind: 'explicit_files', filenames: ['VS26-0731-01_CLS.pdf', 'VS26-0731-99_CLS.pdf'] },
      PREFIXES
    );
    expect(missing).toEqual({ kind: 'missing_files', missingFilenames: ['VS26-0731-99_CLS.pdf'] });
  });

  it('TC-FR-05-11 (P-5): fails closed on duplicate keys across prefixes, fileIds, case, and zero-padding in both modes', () => {
    const duplicateSets: readonly (readonly DrivePdfFile[])[] = [
      [
        { id: 'f1', name: 'VS26-0731-01_CLS.pdf' },
        { id: 'f2', name: 'VG26-0731-01_CLS.pdf' }
      ],
      [
        { id: 'f1', name: 'VS26-0731-01_CLS.pdf' },
        { id: 'f2', name: 'VS26-0731-01_CLS.pdf' }
      ],
      [
        { id: 'f1', name: 'VS26-0731-01_CLS.pdf' },
        { id: 'f2', name: 'VS26-0731-01_cls.pdf' }
      ],
      [
        { id: 'f1', name: 'VS26-0731-01_CLS.pdf' },
        { id: 'f2', name: 'VS26-0731-1_CLS.pdf' }
      ]
    ];

    for (const files of duplicateSets) {
      const byMonth = matchDriveFiles(files, { kind: 'by_month', customerId: 'CLS', targetMonth: '2026-07' }, PREFIXES);
      expect(byMonth.kind).toBe('duplicate_conflict');

      const explicit = matchDriveFiles(
        files,
        { kind: 'explicit_files', filenames: ['VS26-0731-01_CLS.pdf'] },
        PREFIXES
      );
      expect(explicit.kind).toBe('duplicate_conflict');
    }
  });

  it('returns not_found when by_month has zero matches', () => {
    const result = matchDriveFiles([], { kind: 'by_month', customerId: 'CLS', targetMonth: '2026-07' }, PREFIXES);
    expect(result).toEqual({ kind: 'not_found' });
  });

  it('deduplicates repeated explicit_files by fileId, handles invalid explicit names, and sorts tie-breakers', () => {
    const files: readonly DrivePdfFile[] = [
      { id: 'f1', name: 'VS26-0731-01_CLS.pdf' },
      { id: 'f2', name: 'VS26-0731-01_ABC.pdf' },
      { id: 'f3', name: 'VG26-0731-01_XYZ.pdf' }
    ];
    const deduped = matchDriveFiles(
      files,
      { kind: 'explicit_files', filenames: ['VS26-0731-01_CLS.pdf', 'vs26-0731-01_cls.pdf'] },
      PREFIXES
    );
    expect(deduped.kind).toBe('matched');
    if (deduped.kind === 'matched') {
      expect(deduped.files.map(f => f.fileId)).toEqual(['f1']);
    }

    const invalidExplicit = matchDriveFiles(files, { kind: 'explicit_files', filenames: ['invalid.pdf'] }, PREFIXES);
    expect(invalidExplicit).toEqual({ kind: 'missing_files', missingFilenames: ['invalid.pdf'] });

    const tieBreak = matchDriveFiles(
      files,
      {
        kind: 'explicit_files',
        filenames: ['VS26-0731-01_CLS.pdf', 'VS26-0731-01_ABC.pdf', 'VG26-0731-01_XYZ.pdf']
      },
      PREFIXES
    );
    expect(tieBreak.kind).toBe('matched');
    if (tieBreak.kind === 'matched') {
      expect(tieBreak.files.map(f => f.fileName)).toEqual([
        'VG26-0731-01_XYZ.pdf',
        'VS26-0731-01_ABC.pdf',
        'VS26-0731-01_CLS.pdf'
      ]);
    }
  });
});

describe('invoiceKeyOf (D4)', () => {
  const keyOf = (name: string, prefixes: readonly string[] = PREFIXES): string => {
    const parsed = parseInvoiceFilename(name, prefixes);
    if (!parsed) throw new Error(`not parsable: ${name}`);
    return invoiceKeyOf(parsed);
  };

  it('builds {yy}-{mmdd}-{seq number}_{lowercase customer code}', () => {
    expect(keyOf('VS26-0731-1_CLS.pdf')).toBe('26-0731-1_cls');
  });

  it.each([
    ['a zero-padded sequence number', 'VS26-0731-01_CLS.pdf'],
    ['another prefix', 'VG26-0731-1_CLS.pdf'],
    ['a lowercase customer code', 'vs26-0731-1_cls.pdf']
  ])('gives the same key for %s', (_name, name) => {
    expect(keyOf(name)).toBe(keyOf('VS26-0731-1_CLS.pdf'));
  });

  it('keeps CLS and CLS2 apart and a different sequence number apart', () => {
    expect(keyOf('VS26-0731-1_CLS2.pdf')).not.toBe(keyOf('VS26-0731-1_CLS.pdf'));
    expect(keyOf('VS26-0731-2_CLS.pdf')).not.toBe(keyOf('VS26-0731-1_CLS.pdf'));
  });

  it('writes a 15-digit sequence number without an exponent', () => {
    expect(keyOf('VS26-0731-999999999999999_CLS.pdf')).toBe('26-0731-999999999999999_cls');
  });

  it('puts invoiceKey and sha256 on matched files and leaves sha256 out when Drive had none', () => {
    const sha = 'b'.repeat(64);
    const result = matchDriveFiles(
      [
        { id: 'f1', name: 'VS26-0731-01_CLS.pdf', sha256: sha },
        { id: 'f2', name: 'VS26-0731-02_CLS.pdf' }
      ],
      { kind: 'by_month', customerId: 'CLS', targetMonth: '2026-07' },
      PREFIXES
    );
    expect(result.kind).toBe('matched');
    if (result.kind !== 'matched') return;
    expect(result.files[0]).toMatchObject({ fileId: 'f1', invoiceKey: '26-0731-1_cls', sha256: sha });
    expect(result.files[1]).toMatchObject({ fileId: 'f2', invoiceKey: '26-0731-2_cls' });
    expect(result.files[1]).not.toHaveProperty('sha256');
  });
});

import { describe, expect, test } from 'vitest';
import {
  addDays,
  jstDate,
  jstDateTime,
  jstIsoDateTime,
  jstYearMonth,
  laterShareExpiresAt
} from '../../src/utils/jst-date.ts';

describe('jstDate', () => {
  test.each([
    ['just before midnight in Japan', '2026-12-23T14:59:59.999Z', '2026-12-23'],
    ['just after midnight in Japan (the UTC date is still the day before)', '2026-12-23T15:00:00.000Z', '2026-12-24'],
    ['the last moment of a month in Japan', '2026-01-31T14:59:59.999Z', '2026-01-31'],
    ['the first moment of a month in Japan', '2026-01-31T15:00:00.000Z', '2026-02-01'],
    ['the first moment of a year in Japan', '2026-12-31T15:00:00.000Z', '2027-01-01'],
    ['a leap day', '2028-02-28T15:00:00.000Z', '2028-02-29']
  ])('returns the Japanese date at %s', (_name, instant, expected) => {
    expect(jstDate(new Date(instant))).toBe(expected);
  });

  test('throws a RangeError for an invalid date', () => {
    expect(() => jstDate(new Date('not a date'))).toThrow(RangeError);
  });
});

describe('jstYearMonth', () => {
  test.each([
    ['2026-01-31T14:59:59.999Z', { year: 2026, month: 1 }],
    ['2026-01-31T15:00:00.000Z', { year: 2026, month: 2 }],
    ['2026-12-31T15:00:00.000Z', { year: 2027, month: 1 }]
  ])('returns the Japanese year and month of %s', (instant, expected) => {
    expect(jstYearMonth(new Date(instant))).toEqual(expected);
  });

  test('throws a RangeError for an invalid date', () => {
    expect(() => jstYearMonth(new Date(Number.NaN))).toThrow(RangeError);
  });
});

describe('addDays', () => {
  test.each([
    ['within a month', '2026-12-23', 30, '2027-01-22'],
    ['across a year', '2026-12-31', 1, '2027-01-01'],
    ['across a leap day', '2028-02-28', 2, '2028-03-01'],
    ['across a non-leap February', '2026-02-28', 1, '2026-03-01'],
    ['zero days', '2026-12-23', 0, '2026-12-23'],
    ['a negative number of days', '2026-03-01', -1, '2026-02-28']
  ])('adds days %s', (_name, date, days, expected) => {
    expect(addDays(date, days)).toBe(expected);
  });

  test.each(['2026-02-30', '2026-13-01', 'tomorrow', ''])('throws a RangeError for the date %j', date => {
    expect(() => addDays(date, 1)).toThrow(RangeError);
  });

  test.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])('throws a RangeError for %s days', days => {
    expect(() => addDays('2026-12-23', days)).toThrow(RangeError);
  });
});

describe('jstDateTime', () => {
  test.each([
    ['midnight in Japan (the UTC date is still the day before)', '2026-12-23T15:00:00.000Z', '2026-12-24 00:00 JST'],
    ['a morning with a zero-padded hour and minute', '2026-10-01T00:05:59.999Z', '2026-10-01 09:05 JST'],
    ['the last minute of a day', '2026-12-31T14:59:59.999Z', '2026-12-31 23:59 JST'],
    ['a new year in Japan', '2026-12-31T15:00:00.000Z', '2027-01-01 00:00 JST']
  ])('returns the Japanese date and time at %s', (_name, instant, expected) => {
    expect(jstDateTime(new Date(instant))).toBe(expected);
  });

  test('throws a RangeError for an invalid date', () => {
    expect(() => jstDateTime(new Date('not a date'))).toThrow(RangeError);
  });
});

describe('jstIsoDateTime', () => {
  test.each([
    ['midnight in Japan', '2026-12-23T15:00:00.000Z', '2026-12-24T00:00:00+09:00'],
    ['morning with seconds', '2026-10-15T02:05:09.123Z', '2026-10-15T11:05:09+09:00']
  ])('returns ISO 8601 JST at %s', (_name, instant, expected) => {
    expect(jstIsoDateTime(new Date(instant))).toBe(expected);
  });

  test('throws a RangeError for an invalid date', () => {
    expect(() => jstIsoDateTime(new Date('not a date'))).toThrow(RangeError);
  });
});

describe('laterShareExpiresAt', () => {
  test.each([
    ['both null', null, null, null],
    ['existing null', null, '2026-11-14', '2026-11-14'],
    ['current null', '2026-12-01', null, '2026-12-01'],
    ['existing later', '2026-12-01', '2026-11-14', '2026-12-01'],
    ['current later', '2026-11-14', '2026-12-01', '2026-12-01'],
    ['equal dates', '2026-11-14', '2026-11-14', '2026-11-14']
  ])('returns the later date when %s', (_name, existing, current, expected) => {
    expect(laterShareExpiresAt(existing, current)).toBe(expected);
  });
});

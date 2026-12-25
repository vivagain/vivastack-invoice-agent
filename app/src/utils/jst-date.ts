/**
 * @module utils/jst-date
 * 日本標準時（Asia/Tokyo）基準の日付・年月変換および日付加算ユーティリティを提供する。
 */
const TIME_ZONE = 'Asia/Tokyo';

/** `YYYY-MM-DD` 形式の ISO 日付文字列。 */
export type IsoDate = string;

/** 西暦年と月（1〜12）を表す不変オブジェクト。 */
export type YearMonth = Readonly<{ year: number; month: number }>;

const jstPlainDate = (instant: Date): Temporal.PlainDate =>
  Temporal.Instant.fromEpochMilliseconds(instant.getTime()).toZonedDateTimeISO(TIME_ZONE).toPlainDate();

/**
 * 指定された時刻を日本標準時（Asia/Tokyo）の `YYYY-MM-DD` 形式へ変換する。
 *
 * @param instant - 変換対象の Date インスタンス。
 * @returns 日本時間での ISO 日付文字列。
 * @throws {RangeError} `instant` が無効な日付（NaN）の場合。
 */
export const jstDate = (instant: Date): IsoDate => jstPlainDate(instant).toString();

/**
 * 指定された時刻を日本標準時（Asia/Tokyo）の `YYYY-MM-DD HH:mm JST` 形式へ変換する（秒以下は切り捨て）。
 *
 * @param instant - 変換対象の Date インスタンス。
 * @returns 日本時間での日時の文字列。
 * @throws {RangeError} `instant` が無効な日付（NaN）の場合。
 */
export function jstDateTime(instant: Date): string {
  const zoned = Temporal.Instant.fromEpochMilliseconds(instant.getTime()).toZonedDateTimeISO(TIME_ZONE);
  const hhmm = [zoned.hour, zoned.minute].map(n => String(n).padStart(2, '0')).join(':');
  return `${zoned.toPlainDate().toString()} ${hhmm} JST`;
}

/**
 * 指定された時刻の日本標準時（Asia/Tokyo）における年月を返す。
 *
 * @param instant - 変換対象の Date インスタンス。
 * @returns 西暦年と月（1〜12）を持つ {@link YearMonth}。
 * @throws {RangeError} `instant` が無効な日付（NaN）の場合。
 */
export function jstYearMonth(instant: Date): YearMonth {
  const { year, month } = jstPlainDate(instant);
  return { year, month };
}

/**
 * ISO 日付文字列に指定日数を加算した新しい ISO 日付文字列を返す。
 *
 * @param date - 基準となる `YYYY-MM-DD` 形式の日付。
 * @param days - 加算する日数（負数も指定可能）。
 * @returns 加算後の `YYYY-MM-DD` 形式の日付。
 * @throws {RangeError} `date` が存在しない日付または不正な形式の場合。
 */
export const addDays = (date: IsoDate, days: number): IsoDate =>
  Temporal.PlainDate.from(date, { overflow: 'reject' }).add({ days }).toString();

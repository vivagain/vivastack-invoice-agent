const TIME_ZONE = 'Asia/Tokyo';

/** `YYYY-MM-DD` */
export type IsoDate = string;
export type YearMonth = Readonly<{ year: number; month: number }>;

const jstPlainDate = (instant: Date): Temporal.PlainDate =>
  Temporal.Instant.fromEpochMilliseconds(instant.getTime()).toZonedDateTimeISO(TIME_ZONE).toPlainDate();

/** その時刻の、日本時間での日付 */
export const jstDate = (instant: Date): IsoDate => jstPlainDate(instant).toString();

/** その時刻の、日本時間での年月 */
export function jstYearMonth(instant: Date): YearMonth {
  const { year, month } = jstPlainDate(instant);
  return { year, month };
}

/** 日付に日数を足す。存在しない日付には RangeError を投げる */
export const addDays = (date: IsoDate, days: number): IsoDate =>
  Temporal.PlainDate.from(date, { overflow: 'reject' }).add({ days }).toString();

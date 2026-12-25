import { clickHouseTimeZoneOffsetAt, dateTime64PrecisionOf, effectiveTimeZone, timeZoneOf, type DataType } from '../../storage/types.js';
import { isEnumDataType } from '../../storage/enums.js';

/** Days between 0000-01-01 and 1970-01-01. */
export const DAYS_BEFORE_EPOCH = 719_528;
export const MAX_DATE32_DAY = 2_932_896;

export interface CivilDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** Converts a day number since 1970-01-01 to the proleptic Gregorian calendar. */
export function civilFromDays(dayNumber: number): CivilDate {
  // Years start in March here, so a leap day is the last day of its year.
  const shifted = dayNumber + 719_468;
  const era = Math.floor(shifted / 146_097);
  const dayOfEra = shifted - era * 146_097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36_524) -
    Math.floor(dayOfEra / 146_096)) / 365);
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const shiftedMonth = Math.floor((5 * dayOfYear + 2) / 153);
  const month = shiftedMonth < 10 ? shiftedMonth + 3 : shiftedMonth - 9;
  return {
    year: yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month,
    day: dayOfYear - Math.floor((153 * shiftedMonth + 2) / 5) + 1,
  };
}

/** The day number of a calendar date. Days past the end of the month continue in the next month. */
export function daysFromCivil(year: number, month: number, day: number): number {
  const shiftedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(shiftedYear / 400);
  const yearOfEra = shiftedYear - era * 400;
  const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  return era * 146_097 + yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear - 719_468;
}

export function daysInMonth(year: number, month: number): number {
  return month === 12 ? 31 : daysFromCivil(year, month + 1, 1) - daysFromCivil(year, month, 1);
}

/** Monday is 1 and Sunday is 7. */
export function isoWeekday(dayNumber: number): number {
  return ((dayNumber + 3) % 7 + 7) % 7 + 1;
}

export function isoWeek(dayNumber: number): { readonly year: number; readonly week: number } {
  const thursday = dayNumber + 4 - isoWeekday(dayNumber);
  const { year } = civilFromDays(thursday);
  return { year, week: Math.floor((thursday - daysFromCivil(year, 1, 1)) / 7) + 1 };
}

export type DateKind = 'Date' | 'Date32' | 'DateTime' | 'DateTime64';

/** The kind of a date type without wrappers, or `undefined` for other types. */
export function dateKindOf(type: DataType): DateKind | undefined {
  if (type === 'Date') return 'Date';
  if (type === 'Date32') return 'Date32';
  if (isEnumDataType(type)) return undefined;
  if (type === 'DateTime' || type.startsWith('DateTime(')) return 'DateTime';
  return type.startsWith('DateTime64') ? 'DateTime64' : undefined;
}

export function defaultTimeZone(): string {
  return effectiveTimeZone() ?? 'UTC';
}

/** Finds the offset of a time zone. Rows that are close to each other share one lookup. */
export function offsetReader(zone: string): (seconds: number) => number {
  if (zone === 'UTC' || zone === 'Etc/UTC') return () => 0;
  let start = NaN;
  let end = NaN;
  let offset = 0;
  return (seconds) => {
    if (seconds >= start && seconds < end) return offset;
    const from = Math.floor(seconds / 900) * 900;
    offset = clickHouseTimeZoneOffsetAt(from, zone);
    if (clickHouseTimeZoneOffsetAt(from + 899, zone) === offset) {
      start = from;
      end = from + 900;
      return offset;
    }
    start = end = NaN;
    return clickHouseTimeZoneOffsetAt(seconds, zone);
  };
}

export function floorDivideTicks(ticks: bigint, scale: bigint): bigint {
  const quotient = ticks / scale;
  return ticks < 0n && ticks % scale !== 0n ? quotient - 1n : quotient;
}

/** Prepares the conversion of a date column to Unix seconds. Dates count as midnight UTC. */
export function unixSecondsReader(type: DataType): (value: unknown) => number {
  const kind = dateKindOf(type);
  if (kind === 'Date' || kind === 'Date32') return (value) => Number(value) * 86_400;
  if (kind === 'DateTime') return Number;
  const scale = 10n ** BigInt(dateTime64PrecisionOf(type) ?? 3);
  return (value) => Number(floorDivideTicks(value as bigint, scale));
}

/** Prepares the conversion of a date column to wall clock seconds in its time zone. */
export function wallSecondsReader(type: DataType, zone?: string): (value: unknown) => number {
  const seconds = unixSecondsReader(type);
  const kind = dateKindOf(type);
  if (kind === 'Date' || kind === 'Date32') return seconds;
  const offsetAt = offsetReader(zone ?? timeZoneOf(type) ?? defaultTimeZone());
  return (value) => {
    const instant = seconds(value);
    return instant + offsetAt(instant);
  };
}

export function dateTimeTypeName(zone: string | undefined): DataType {
  return (zone === undefined ? 'DateTime' : `DateTime('${zone}')`) as DataType;
}

export function dateTime64TypeName(precision: number, zone: string | undefined): DataType {
  return `DateTime64(${precision}${zone === undefined ? '' : `, '${zone}'`})` as DataType;
}

export function clampDateTime(seconds: number): number {
  return seconds < 0 ? 0 : seconds > 4_294_967_295 ? 4_294_967_295 : seconds;
}

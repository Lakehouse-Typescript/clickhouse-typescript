import { clickHouseDateTimeFromParts, dateToDayNumber32, effectiveTimeZone } from '../storage/types.js';

export type CalendarConstructor = 'makedate' | 'makedate32' | 'makedatetime' | 'makedatetime64';

export function isCalendarConstructor(name: string): name is CalendarConstructor {
  return name === 'makedate' || name === 'makedate32' || name === 'makedatetime' || name === 'makedatetime64';
}

function leapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function firstDay(year: number, month: number): number {
  return dateToDayNumber32(String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-01');
}

function makeDay(values: readonly number[], extended: boolean): number {
  const [year, monthOrDay, day] = values;
  if (year === undefined || monthOrDay === undefined || !Number.isFinite(year) ||
      year < (extended ? 0 : 1970) || year > (extended ? 9999 : 2149)) return 0;
  const y = Math.trunc(year);
  let result: number;
  if (day === undefined) {
    if (monthOrDay < 1 || monthOrDay > (leapYear(y) ? 366 : 365) || !Number.isFinite(monthOrDay)) return 0;
    result = firstDay(y, 1) + Math.trunc(monthOrDay) - 1;
  } else {
    if (monthOrDay < 1 || monthOrDay > 12 || day < 1 || day > 31 ||
        !Number.isFinite(monthOrDay) || !Number.isFinite(day)) return 0;
    result = firstDay(y, Math.trunc(monthOrDay)) + Math.trunc(day) - 1;
  }
  const max = extended ? dateToDayNumber32('9999-12-31') : dateToDayNumber32('2149-06-06');
  return result > max ? 0 : result;
}

export function evaluateCalendarConstructor(
  name: CalendarConstructor, values: readonly number[], precision = 3, zone?: string,
): number | bigint {
  const parts = values.slice(0, 6).map(Math.fround);
  if (name === 'makedate' || name === 'makedate32') return makeDay(parts, name === 'makedate32');
  const timeZone = zone || effectiveTimeZone() || 'UTC';
  const [year, month, day, hour, minute, second] = parts as [number, number, number, number, number, number];
  const minimum = (): number => clickHouseDateTimeFromParts(1900, 1, 1, 0, 0, 0, timeZone);
  const maximum = (): number => clickHouseDateTimeFromParts(2299, 12, 31, 23, 59, 59, timeZone);
  const invalid = parts.some(Number.isNaN) || year < 1900 || month < 1 || month > 12 ||
    day < 1 || day > 31 || hour < 0 || hour > 99 || minute < 0 || minute > 99 || second < 0 || second > 99;
  const seconds = invalid ? minimum() : year > 2299 ? maximum() :
    clickHouseDateTimeFromParts(Math.trunc(year), Math.trunc(month), Math.trunc(day),
      Math.trunc(hour), Math.trunc(minute), Math.trunc(second), timeZone);
  if (name === 'makedatetime') return Math.max(0, Math.min(4_294_967_295, seconds));
  const scale = 10n ** BigInt(precision);
  let fraction = values[6] ?? 0;
  if (seconds === minimum()) fraction = 0;
  else if (seconds === maximum()) fraction = Number(scale - 1n);
  else if (Number.isNaN(fraction)) return BigInt(minimum()) * scale;
  else fraction = Math.max(0, Math.min(Number(scale - 1n), fraction));
  const ticks = BigInt(seconds) * scale + BigInt(Math.trunc(fraction));
  if (BigInt.asIntN(64, ticks) !== ticks) throw new Error('DateTime64 decimal overflow');
  return ticks;
}

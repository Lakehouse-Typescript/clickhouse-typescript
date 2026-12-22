import {
  baseDataType, clickHouseDateTimeFromParts, dateTime64PrecisionOf, dateToDayNumber32,
  effectiveTimeZone, formatDateTime64Value, timeZoneOf, type DataType,
} from '../storage/types.js';
import { calendarParts } from './calendar-functions.js';

export type CalendarChange = 'changeyear' | 'changemonth' | 'changeday' |
  'changehour' | 'changeminute' | 'changesecond';

export function isCalendarChange(name: string): name is CalendarChange {
  return /^change(?:year|month|day|hour|minute|second)$/.test(name);
}

export function evaluateCalendarChange(
  name: CalendarChange, value: unknown, input: DataType, result: DataType, replacement: number,
): number | bigint {
  const kind = baseDataType(result);
  const zone = timeZoneOf(result) ?? effectiveTimeZone() ?? 'UTC';
  const parts = calendarParts(value, input);
  const precision = dateTime64PrecisionOf(result) ?? 0;
  const scale = 10n ** BigInt(precision);
  const minTicks = -(1n << 63n);
  const maxTicks = (1n << 63n) - 1n;
  let min: bigint;
  let max: bigint;
  let minYear: number;
  let maxYear: number;
  if (kind === 'Date') {
    min = 0n; max = 65535n; minYear = 1970; maxYear = 2149;
  } else if (kind === 'Date32') {
    min = BigInt(dateToDayNumber32('0000-01-01'));
    max = BigInt(dateToDayNumber32('9999-12-31'));
    minYear = 0; maxYear = 9999;
  } else if (kind === 'DateTime') {
    min = 0n; max = 4_294_967_295n; minYear = 1970; maxYear = 2106;
  } else {
    const first = BigInt(clickHouseDateTimeFromParts(0, 1, 1, 0, 0, 0, zone)) * scale;
    const last = BigInt(clickHouseDateTimeFromParts(9999, 12, 31, 23, 59, 59, zone)) * scale + scale - 1n;
    min = first < minTicks ? minTicks : first;
    max = last > maxTicks ? maxTicks : last;
    minYear = Number(formatDateTime64Value(min, precision, zone).slice(0, 4));
    maxYear = Number(formatDateTime64Value(max, precision, zone).slice(0, 4));
  }
  const finish = (ticks: bigint): number | bigint => {
    const bounded = ticks < min ? min : ticks > max ? max : ticks;
    return kind === 'DateTime64' ? bounded : Number(bounded);
  };
  let { year, month, day, hour, minute, second } = parts;
  switch (name) {
    case 'changeyear':
      if (replacement < minYear) return finish(min);
      if (replacement > maxYear) return finish(max);
      year = replacement;
      break;
    case 'changemonth':
      if (replacement < 1 || replacement > 12) return finish(min);
      month = replacement;
      break;
    case 'changeday':
      if (replacement < 1 || replacement > 31) return finish(min);
      day = replacement;
      break;
    case 'changehour':
      if (replacement < 0 || replacement > 23) return finish(min);
      hour = replacement;
      break;
    case 'changeminute':
      if (replacement < 0 || replacement > 59) return finish(min);
      minute = replacement;
      break;
    case 'changesecond':
      if (replacement < 0 || replacement > 59) return finish(min);
      second = replacement;
      break;
  }
  if (kind === 'Date' || kind === 'Date32') {
    const first = dateToDayNumber32(String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-01');
    return finish(BigInt(first + day - 1));
  }
  const seconds = BigInt(clickHouseDateTimeFromParts(year, month, day, hour, minute, second, zone));
  if (kind === 'DateTime') return finish(seconds);
  const fraction = typeof value === 'bigint' ? (value % scale + scale) % scale : 0n;
  const maxWhole = (max - (scale - 1n)) / scale;
  const minWhole = min / scale;
  if (seconds > maxWhole) return finish(max);
  if (seconds < minWhole) return finish(min);
  return finish(seconds * scale + fraction);
}

import { parseDateTimeString } from '../../../sql/date-time-conversion.js';
import type { DateTimeInputMode } from '../../../storage/date-time-conversion.js';
import { clickHouseDateTimeFromParts, type DateTime64Precision } from '../../../storage/types.js';
import { type ByteReader, fail, isDigit } from './byte-reader.js';

const MAX_SECONDS = 4_294_967_295;

/** Days since 1970-01-01 in the proleptic Gregorian calendar (algorithm of Howard Hinnant, public domain). */
function dayNumber(year: number, month: number, day: number): number {
  const shifted = month <= 2 ? year - 1 : year;
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  return era * 146_097 + yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear - 719_468;
}

/** Reads YYYY-MM-DD with any separators and one or two digits, or YYYYMMDD. */
export function readDate(reader: ByteReader, extended: boolean): number {
  const { data } = reader;
  const bad = (): never =>
    fail('CANNOT_PARSE_DATE', 'Cannot parse date: expected a date in the YYYY-MM-DD or YYYYMMDD format');
  const digit = (): number => isDigit(reader.peek()) ? data[reader.position++]! - 48 : bad();
  const year = digit() * 1000 + digit() * 100 + digit() * 10 + digit();
  let month: number;
  let day: number;
  if (isDigit(reader.peek())) {
    month = digit() * 10 + digit();
    day = digit() * 10 + digit();
  } else {
    const part = (): number => {
      if (reader.eof) bad();
      reader.position += 1;
      const first = digit();
      return isDigit(reader.peek()) ? first * 10 + digit() : first;
    };
    month = part();
    day = part();
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || year === 0) return 0;
  const result = dayNumber(year, month, day);
  return extended ? result : Math.max(0, Math.min(65_535, result));
}

function twoDigits(data: Buffer, index: number): number {
  const high = data[index]! - 48;
  const low = data[index + 1]! - 48;
  return high >= 0 && high <= 9 && low >= 0 && low <= 9 ? high * 10 + low : -1;
}

/** Converts date and time text. The common form `YYYY-MM-DD hh:mm:ss` does not go through the general parser. */
export class DateTimeReader {
  private cachedDay = -1;
  private cachedQuarter = -1;
  private cachedBase = 0;

  constructor(
    private readonly timeZone: string,
    private readonly mode: DateTimeInputMode, private readonly precision: DateTime64Precision | undefined,
  ) {}

  /** Seconds of the text at `start`, or undefined when it does not have the common form. */
  private canonical(data: Buffer, start: number): number | undefined {
    const century = twoDigits(data, start);
    const rest = twoDigits(data, start + 2);
    const month = twoDigits(data, start + 5);
    const day = twoDigits(data, start + 8);
    const hour = twoDigits(data, start + 11);
    const minute = twoDigits(data, start + 14);
    const second = twoDigits(data, start + 17);
    if (century < 0 || rest < 0 || month < 1 || month > 12 || day < 1 || day > 28 || hour < 0 || hour > 23 ||
        minute < 0 || minute > 59 || second < 0 || second > 59 || data[start + 4] !== 45 || data[start + 7] !== 45 ||
        (data[start + 10] !== 32 && data[start + 10] !== 84) || data[start + 13] !== 58 || data[start + 16] !== 58) return undefined;
    const year = century * 100 + rest;
    if (year < 1970) return undefined;
    const key = (year * 12 + month) * 31 + day;
    const quarter = hour * 4 + Math.floor(minute / 15);
    if (key !== this.cachedDay || quarter !== this.cachedQuarter) {
      this.cachedDay = key;
      this.cachedQuarter = quarter;
      this.cachedBase = clickHouseDateTimeFromParts(year, month, day, hour, Math.floor(minute / 15) * 15, 0, this.timeZone);
    }
    return this.cachedBase + (minute % 15) * 60 + second;
  }

  /** Converts the last field of the reader. */
  parse(reader: ByteReader): number | bigint {
    const { field, start, stop } = reader;
    const length = stop - start;
    if (length >= 19) {
      const seconds = this.canonical(field, start);
      if (seconds !== undefined) {
        if (length === 19) {
          return this.precision === undefined
            ? Math.max(0, Math.min(MAX_SECONDS, seconds)) : BigInt(seconds) * 10n ** BigInt(this.precision);
        }
        if (this.precision !== undefined && length <= 29 && field[start + 19] === 46) {
          let fraction = 0;
          let digits = 0;
          let index = start + 20;
          for (; index < stop && isDigit(field[index]!); index += 1) {
            if (digits >= this.precision) continue;
            fraction = fraction * 10 + field[index]! - 48;
            digits += 1;
          }
          if (index === stop) {
            return BigInt(seconds) * 10n ** BigInt(this.precision) + BigInt(fraction * 10 ** (this.precision - digits));
          }
        }
      }
    }
    const text = field.toString('utf8', start, stop);
    try {
      return parseDateTimeString(text, this.precision, this.mode, this.timeZone);
    } catch {
      if (/^\d{9,10}\.\d*$/.test(text)) {
        fail('CANNOT_PARSE_INPUT_ASSERTION_FAILED',
          `Cannot parse input: expected end of field before: '${text.slice(text.indexOf('.'))}'`);
      }
      return fail('CANNOT_PARSE_DATETIME', `Cannot parse ${this.precision === undefined ? 'DateTime' : 'DateTime64'}: '${text}'`);
    }
  }
}

import type { DateTime64Precision } from './types.js';

export interface DateTimeParsingOperations {
  readonly fromParts: (year: number, month: number, day: number, hour: number, minute: number, second: number, zone: string) => number;
  readonly offsetAt: (seconds: number, zone?: string) => number;
}

const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const fullNames = new Set([...months, ...weekdays].map((name) => name.toLowerCase()));
const monthPrefixes = new Map(months.map((name, index) => [name.slice(0, 3).toLowerCase(), index + 1]));
const weekdayPrefixes = new Set(weekdays.map((name) => name.slice(0, 3).toLowerCase()));

function utcSeconds(year: number, month: number, day: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getTime() / 1000;
}

function validDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const length = month === 2 ? leap ? 29 : 28 : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= length;
}

// Parsing follows ClickHouse's best-effort rules, including its compact and partial dates.
// https://github.com/ClickHouse/ClickHouse/blob/v26.10.2.103-stable/src/IO/parseDateTimeBestEffort.cpp
export function parseBestEffortDateTime(
  input: string, precision: DateTime64Precision | undefined, us: boolean, timeZone: string,
  operations: DateTimeParsingOperations, fixedString = false,
): number | bigint {
  const fail = (): never => { throw new Error('Cannot parse DateTime ' + JSON.stringify(input)); };
  let position = 0;
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let fraction = '';
  let hasTime = false;
  let hasFraction = false;
  let hasOffset = false;
  let offsetNegative = false;
  let offsetHour = 0;
  let offsetMinute = 0;
  let am = false;
  let pm = false;
  let comma = false;

  const peek = (): string => input[position] ?? '';
  const take = (character: string): boolean => {
    if (peek() !== character) return false;
    position++;
    return true;
  };
  const read = (pattern: RegExp, limit: number): string => {
    const start = position;
    while (position < input.length && position - start < limit && pattern.test(input[position]!)) position++;
    return input.slice(start, position);
  };
  const digits = (): string => read(/[0-9]/, 19);
  const alpha = (limit: number): string => read(/[A-Za-z]/, limit);
  const small = (value: string): number => value.length === 1 || value.length === 2 ? Number(value) : fail();
  const finish = (seconds: number): number | bigint => {
    if (fixedString) while (take('\0')) { /* FixedString padding */ }
    if (position !== input.length) return fail();
    if (precision === undefined) return Math.max(0, Math.min(4_294_967_295, seconds));
    const scale = 10n ** BigInt(precision);
    const fractional = BigInt((fraction + '0'.repeat(precision)).slice(0, precision) || '0');
    const whole = BigInt(seconds) * scale;
    const ticks = whole + fractional;
    const min = -(1n << 63n);
    const max = (1n << 63n) - 1n;
    if (whole < min || whole > max || ticks < min || ticks > max) throw new Error('DateTime64 overflow');
    return ticks;
  };

  const canonical = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2}))?/.exec(input);
  if (canonical !== null) {
    const next = input[canonical[0].length] ?? '';
    if (!/[0-9]/.test(next) && (canonical[4] !== undefined || next !== ' ' && next !== 'T')) {
      year = Number(canonical[1]);
      month = Number(canonical[2]);
      day = Number(canonical[3]);
      if (canonical[4] !== undefined) {
        hour = Number(canonical[4]);
        minute = Number(canonical[5]);
        second = Number(canonical[6]);
        hasTime = true;
      }
      position = canonical[0].length;
    }
  }

  while (position < input.length) {
    if ((year !== 0 && !hasTime || year === 0 && hasTime) && take(',')) comma = true;
    if (position === input.length) break;
    let number = '';
    if (year === 0 || !hasTime) {
      number = digits();
      const length = number.length;
      if (year === 0 && !hasTime && [9, 10, 13, 16, 19].includes(length)) {
        const seconds = Number(number.slice(0, length <= 10 ? length : 10));
        if (length > 10) fraction = number.slice(10);
        else if (precision !== undefined && take('.')) fraction = digits().slice(0, 18);
        return finish(seconds);
      }
      if (length === 14 && year === 0 && !hasTime) {
        year = Number(number.slice(0, 4));
        month = (month + Number(number.slice(4, 6))) & 255;
        day = (day + Number(number.slice(6, 8))) & 255;
        hour = (hour + Number(number.slice(8, 10))) & 255;
        minute = (minute + Number(number.slice(10, 12))) & 255;
        second = (second + Number(number.slice(12, 14))) & 255;
        hasTime = true;
      } else if (length === 8 && year === 0) {
        year = Number(number.slice(0, 4));
        month = (month + Number(number.slice(4, 6))) & 255;
        day = (day + Number(number.slice(6, 8))) & 255;
      } else if (length === 6) {
        if (year === 0 && month === 0) {
          year = Number(number.slice(0, 4));
          month = Number(number.slice(4));
        } else if (!hasTime) {
          hour = (hour + Number(number.slice(0, 2))) & 255;
          minute = (minute + Number(number.slice(2, 4))) & 255;
          second = (second + Number(number.slice(4))) & 255;
          hasTime = true;
        } else return fail();
      } else if (length === 4 && year === 0) {
        year = Number(number);
        if (position < input.length) {
          const delimiter = peek();
          if (delimiter.charCodeAt(0) < 32 || [',', ';', "'", '"'].includes(delimiter)) break;
          if (month !== 0) continue;
          position++;
          number = digits();
          if (number.length === 1 || number.length === 2) month = Number(number);
          else if (delimiter === ' ') continue;
          else return fail();
          if (day === 0 && take(delimiter)) {
            number = digits();
            if (number.length === 1 || number.length === 2) day = Number(number);
            else if (delimiter === ' ') continue;
            else return fail();
          }
        }
      } else if (length === 1 || length === 2) {
        const value = Number(number);
        if (take(':')) {
          if (hasTime) return fail();
          hour = value;
          hasTime = true;
          minute = (minute + small(digits())) & 255;
          if (take(':')) second = (second + small(digits())) & 255;
        } else if (take(',')) {
          if (month !== 0 && day === 0) day = value;
        } else if (['/', '.', '-'].includes(peek())) {
          position++;
          if (day !== 0 || month !== 0) return fail();
          number = digits();
          if (us) {
            month = value;
            day = small(number);
          } else {
            day = value;
            if (number.length === 1 || number.length === 2) month = Number(number);
            else if (number.length === 0) {
              const word = alpha(9);
              if (word.length < 3 || /[A-Za-z]/.test(peek()) || word.length > 3 && !fullNames.has(word.toLowerCase())) return fail();
              month = monthPrefixes.get(word.slice(0, 3).toLowerCase()) ?? fail();
            } else return fail();
          }
          if (month > 12) [month, day] = [day, month];
          if (['/', '.', '-'].includes(peek())) {
            position++;
            if (year !== 0) return fail();
            number = digits();
            if (number.length === 4) year = Number(number);
            else if (number.length === 2) {
              year = Number(number);
              year += year >= 70 ? 1900 : 2000;
            } else return fail();
          }
        } else if (day !== 0) hour = value;
        else day = value;
      } else if (length !== 0) return fail();
    }

    if (number.length === 0) {
      if (position === input.length) break;
      const character = peek();
      if (character === ' ' || character === 'T' && year !== 0 && !hasTime) position++;
      else if (take('Z')) hasOffset = true;
      else if (take('.')) {
        if (!hasTime || hasFraction) return fail();
        hasFraction = true;
        fraction = digits().slice(0, 18);
      } else if (character === '+' || character === '-') {
        position++;
        number = digits();
        if (number.length === 6 && !hasTime && year !== 0 && month !== 0 && day !== 0) {
          hour = (hour + Number(number.slice(0, 2))) & 255;
          minute = (minute + Number(number.slice(2, 4))) & 255;
          second = (second + Number(number.slice(4))) & 255;
          hasTime = true;
        } else {
          hasOffset = true;
          if (character === '-') offsetNegative = true;
          if (number.length < 1 || number.length > 4) return fail();
          if (number.length >= 3) {
            offsetHour = (offsetHour + Number(number.slice(0, -2))) & 255;
            offsetMinute = (offsetMinute + Number(number.slice(-2))) & 255;
          } else {
            offsetHour = (offsetHour + Number(number)) & 255;
            if (take(':')) offsetMinute = (offsetMinute + small(digits())) & 255;
          }
        }
      } else {
        const prefix = alpha(3).toLowerCase();
        if (prefix.length === 0) break;
        if (prefix.length === 1) return fail();
        if (prefix.length === 2) {
          if (prefix === 'am') am = true;
          else if (prefix === 'pm') pm = true;
          else return fail();
        } else {
          const namedMonth = monthPrefixes.get(prefix);
          const weekday = weekdayPrefixes.has(prefix);
          if (namedMonth !== undefined) month = namedMonth;
          else if (prefix === 'utc' || prefix === 'gmt') hasOffset = true;
          else if (prefix === 'msk' || prefix === 'msd') {
            hasOffset = true;
            offsetHour = prefix === 'msk' ? 3 : 4;
          } else if (!weekday) return fail();
          const rest = alpha(7).toLowerCase();
          if (/[A-Za-z]/.test(peek()) || rest.length > 0 && !fullNames.has(prefix + rest)) return fail();
          if (weekday) take(',');
        }
      }
    }
  }

  if (comma && (!hasTime || year === 0 || month === 0 || day === 0)) return fail();
  if (year === 0 && month === 0 && day === 0 && !hasTime) return fail();
  if (day === 0) day = 1;
  if (month === 0) month = 1;
  if (year === 0) {
    const now = Math.floor(Date.now() / 1000);
    const local = new Date((now + operations.offsetAt(now, timeZone)) * 1000);
    year = local.getUTCFullYear();
    if (Math.floor(utcSeconds(year, month, day) / 86400) > Math.floor(local.getTime() / 86_400_000)) year--;
  }
  if (!validDate(year, month, day)) return fail();
  if (am && hour === 12) hour = 0;
  if (pm && hour < 12) hour += 12;
  let seconds = operations.fromParts(year, month, day, hour, minute, second, hasOffset ? 'UTC' : timeZone);
  if (hasOffset) seconds += (offsetNegative ? 1 : -1) * (offsetHour * 3600 + offsetMinute * 60);
  return finish(seconds);
}

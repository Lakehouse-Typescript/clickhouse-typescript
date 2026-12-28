import { ClickHouseError } from '../../error-definitions.js';
import { dateTime64PrecisionOf, timeZoneOf, type DataType } from '../../storage/types.js';
import {
  civilFromDays, dateKindOf, dateTime64TypeName, dateTimeTypeName, daysFromCivil, daysInMonth, defaultTimeZone, floorDivideTicks,
  isoWeek, isoWeekday, offsetReader, wallSecondsReader,
} from './civil-time.js';
import { unixTimestampFormatter } from './date-functions.js';
import { nullable, type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';
import { bytesOf, isStringLike, textOf } from './support.js';
import {
  checkArguments, requireConstantArgument, requireTimeZone, TIME_ZONE_RULE, timeZoneArgument, wrongArgumentCount, type ArgumentRule,
} from './typed-arguments.js';

// The field rules follow ClickHouse's Joda support in formatDateTime.cpp and parseDateTime.cpp (Apache-2.0).

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

interface PatternPart {
  /** A field letter, or an empty string for literal text. */
  readonly field: string;
  readonly count: number;
  readonly literal: string;
}

function splitPattern(pattern: string): PatternPart[] {
  const parts: PatternPart[] = [];
  const literal = (text: string) => {
    if (text !== '') parts.push({ field: '', count: 0, literal: text });
  };
  let index = 0;
  while (index < pattern.length) {
    const character = pattern[index]!;
    if (character === '\'') {
      if (pattern[index + 1] === '\'') {
        literal('\'');
        index += 2;
        continue;
      }
      let end = index + 1;
      while (end < pattern.length && (pattern[end] !== '\'' || pattern[end + 1] === '\'')) end += pattern[end] === '\'' ? 2 : 1;
      if (end >= pattern.length) throw new ClickHouseError('BAD_ARGUMENTS', 'No closing single quote for literal');
      literal(pattern.slice(index + 1, end).replaceAll('\'\'', '\''));
      index = end + 1;
    } else if (/[A-Za-z]/.test(character)) {
      let end = index + 1;
      while (pattern[end] === character) end += 1;
      parts.push({ field: character, count: end - index, literal: '' });
      index = end;
    } else {
      let end = index + 1;
      while (end < pattern.length && !/[A-Za-z']/.test(pattern[end]!)) end += 1;
      literal(pattern.slice(index, end));
      index = end;
    }
  }
  return parts;
}

function unsupportedField(field: string): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', `format is not supported for ${field}`);
}

interface WallClock {
  readonly dayNumber: number;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  /** Nine digits. */
  readonly fraction: string;
}

type FieldFormatter = (time: WallClock) => string;

const padded = (value: number, width: number): string =>
  value < 0 ? `-${String(-value).padStart(width, '0')}` : String(value).padStart(width, '0');

function fieldFormatter({ field, count }: PatternPart, zone: () => string): FieldFormatter {
  const number = (read: FieldFormatter | ((time: WallClock) => number)): FieldFormatter => (time) => padded(Number(read(time)), count);
  const year = (read: (time: WallClock) => number): FieldFormatter => count !== 2 ? number(read) : ({ year: value }) => padded(value % 100, 2);
  switch (field) {
    case 'G': return ({ year: value }) => value > 0 ? count <= 3 ? 'AD' : 'Anno Domini' : count <= 3 ? 'BC' : 'Before Christ';
    case 'C': return number(({ year: value }) => Math.trunc(value / 100));
    case 'Y': return year(({ year: value }) => value <= 0 ? Math.abs(value - 1) : value);
    case 'y': return year(({ year: value }) => value);
    case 'x': return number(({ dayNumber }) => isoWeek(dayNumber).year);
    case 'w': return number(({ dayNumber }) => isoWeek(dayNumber).week);
    case 'e': return number(({ dayNumber }) => isoWeekday(dayNumber));
    case 'E': return ({ dayNumber }) => {
      const name = WEEKDAYS[isoWeekday(dayNumber) - 1]!;
      return count <= 3 ? name.slice(0, 3) : name;
    };
    case 'D': return number(({ dayNumber, year: value }) => dayNumber - daysFromCivil(value, 1, 1) + 1);
    case 'M':
      if (count <= 2) return number(({ month }) => month);
      return ({ month }) => count === 3 ? MONTHS[month - 1]!.slice(0, 3) : MONTHS[month - 1]!;
    case 'd': return number(({ day }) => day);
    case 'a': return ({ hour }) => hour < 12 ? 'AM' : 'PM';
    case 'K': return number(({ hour }) => hour % 12);
    case 'h': return number(({ hour }) => hour % 12 === 0 ? 12 : hour % 12);
    case 'H': return number(({ hour }) => hour);
    case 'k': return number(({ hour }) => hour === 0 ? 24 : hour);
    case 'm': return number(({ minute }) => minute);
    case 's': return number(({ second }) => second);
    case 'S': return ({ fraction }) => fraction.slice(0, count).padEnd(count, '0');
    case 'z': {
      if (count <= 3) throw new ClickHouseError('NOT_IMPLEMENTED', 'Short name time zone is not yet supported');
      const name = zone();
      return () => name;
    }
    case 'Z': throw new ClickHouseError('NOT_IMPLEMENTED', 'format is not supported for TIMEZONE_OFFSET_ID');
    default: throw unsupportedField(field);
  }
}

function jodaFormatter(type: DataType, pattern: string, zone: string | undefined): (value: unknown) => string {
  const formatters = splitPattern(pattern).map((part): FieldFormatter => part.field === ''
    ? () => part.literal : fieldFormatter(part, () => zone ?? timeZoneOf(type) ?? defaultTimeZone()));
  const wallSeconds = wallSecondsReader(type, zone);
  const precision = dateKindOf(type) === 'DateTime64' ? dateTime64PrecisionOf(type) ?? 3 : 0;
  const scale = 10n ** BigInt(precision);
  return (value) => {
    const seconds = wallSeconds(value);
    const dayNumber = Math.floor(seconds / 86_400);
    const time = seconds - dayNumber * 86_400;
    const ticks = precision === 0 ? 0n : (value as bigint) - floorDivideTicks(value as bigint, scale) * scale;
    const clock: WallClock = {
      dayNumber, ...civilFromDays(dayNumber), hour: Math.floor(time / 3600), minute: Math.floor(time / 60) % 60, second: time % 60,
      fraction: precision === 0 ? '000000000' : String(ticks).padStart(precision, '0').padEnd(9, '0'),
    };
    let text = '';
    for (const format of formatters) text += format(clock);
    return text;
  };
}

/** A failure that `OrNull` and `OrZero` functions turn into NULL or zero. */
class ParseFailure {
  constructor(readonly message: string, readonly code: 'CANNOT_PARSE_DATETIME' | 'VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE' = 'CANNOT_PARSE_DATETIME') {}
}

const isDigit = (byte: number | undefined): boolean => byte !== undefined && byte >= 48 && byte <= 57;
const MAX_INT32 = 2_147_483_647;

class ParsedTime {
  private year = 1970;
  private month = 1;
  private day = 1;
  private week = 1;
  private weekday = 1;
  private dayOfYear = 1;
  private layout: 'month' | 'week' | 'year' = 'month';
  private hasYear = false;
  private hour = 0;
  private halfDay = false;
  private afternoon = false;
  private minute = 0;
  private second = 0;
  private offset: number | undefined;
  fraction = 0;

  constructor(private readonly extended: boolean) {}

  setCentury(century: number): void {
    this.year = century * 100;
    this.hasYear = true;
  }

  setYear(year: number, weekYear: boolean): void {
    const [minimum, maximum] = this.extended ? [0, 9999] : [1970, 2106];
    this.checkRange('year', year, minimum, maximum);
    this.year = year;
    this.hasYear = true;
    if (weekYear) this.layout = 'week';
  }

  setMonth(month: number): void {
    this.checkRange('month of year', month, 1, 12);
    this.month = month;
    this.useLayout('month');
  }

  setWeek(week: number): void {
    this.checkRange('week of week year', week, 1, 53);
    this.week = week;
    this.useLayout('week');
  }

  setDayOfYear(day: number): void {
    this.checkRange('day of year', day, 1, 366);
    this.dayOfYear = day;
    this.useLayout('year');
  }

  setDay(day: number): void {
    this.checkRange('day of month', day, 1, 31);
    this.day = day;
    this.useLayout('month');
  }

  setWeekday(weekday: number): void {
    this.checkRange('day of week', weekday, 1, 7);
    this.weekday = weekday;
    this.useLayout('week');
  }

  setHalfDay(text: string): void {
    if (text !== 'am' && text !== 'pm') throw new ParseFailure(`Unknown half day of day: ${text}`);
    this.afternoon = text === 'pm';
  }

  setHour(hour: number, halfDay: boolean, startsAtOne: boolean): void {
    const maximum = halfDay ? startsAtOne ? 12 : 11 : startsAtOne ? 24 : 23;
    const minimum = startsAtOne ? 1 : 0;
    if (hour < minimum || hour > maximum) {
      // The real message has the bounds in this order and shows the hour from before this field.
      throw new ParseFailure(`Value ${this.hour} for hour must be in the range [${maximum}, ${minimum}] ` +
        `if_hour_of_half_day=${halfDay} and hour_starts_at_1=${startsAtOne}`);
    }
    this.hour = startsAtOne && hour === maximum ? 0 : hour;
    this.halfDay = halfDay;
  }

  setMinute(minute: number): void {
    this.checkRange('minute', minute, 0, 59);
    this.minute = minute;
  }

  setSecond(second: number): void {
    this.checkRange('second', second, 0, 59);
    this.second = second;
  }

  setMicrosecond(microsecond: number): void {
    this.checkRange('microsecond', microsecond, 0, 999_999);
    this.fraction = microsecond;
  }

  setOffset(offset: number): void {
    this.offset = offset;
  }

  setZone(zone: string): void {
    // A z field resolves the parsed timestamp once, then uses the offset at
    // that instant when the parser finishes the row. Both passes apply PM.
    const offsetAt = offsetReader(zone);
    try {
      this.offset = offsetAt(this.seconds(offsetAt));
      if (this.halfDay && this.afternoon) this.hour += 12;
    } catch (error) {
      if (error instanceof ParseFailure) throw new ParseFailure(`Unable to parse date time from timezone ${zone}`);
      throw error;
    }
  }

  seconds(offsetAt: (seconds: number) => number): number {
    const hour = this.hour + (this.halfDay && this.afternoon ? 12 : 0);
    const wall = this.dayNumber() * 86_400 + hour * 3600 + this.minute * 60 + this.second;
    const seconds = wall - (this.offset ?? offsetAt(wall));
    if (!this.extended && seconds < 0) {
      throw new ParseFailure('Seconds since epoch is negative', 'VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE');
    }
    return seconds;
  }

  private dayNumber(): number {
    const { year, month, day } = this;
    if (this.layout === 'week') {
      const fourth = daysFromCivil(year, 1, 4);
      return fourth - isoWeekday(fourth) + 1 + (this.week - 1) * 7 + this.weekday - 1;
    }
    const valid = this.extended || year >= 1970 && year <= 2106;
    if (this.layout === 'year') {
      if (!valid || this.dayOfYear > daysFromCivil(year + 1, 1, 1) - daysFromCivil(year, 1, 1)) {
        throw new ParseFailure(`Invalid day of year, out of range (year: ${year} day of year: ${this.dayOfYear})`);
      }
      return daysFromCivil(year, 1, 1) + this.dayOfYear - 1;
    }
    if (!valid || day > daysInMonth(year, month)) {
      throw new ParseFailure(`Invalid date, out of range (year: ${year} month: ${month} day_of_month: ${day})`);
    }
    return daysFromCivil(year, month, day);
  }

  private useLayout(layout: 'month' | 'week' | 'year'): void {
    this.layout = layout;
    if (this.hasYear) return;
    this.year = 2000;
    this.hasYear = true;
  }

  private checkRange(name: string, value: number, minimum: number, maximum: number): void {
    if (value < minimum || value > maximum) {
      throw new ParseFailure(`Value ${value} for ${name} must be in the range [${minimum}, ${maximum}]`);
    }
  }
}

/** Reads one field and returns the position after it. */
type FieldParser = (bytes: Buffer, start: number, time: ParsedTime) => number;

function fieldParser({ field, count, literal }: PatternPart): FieldParser {
  const fragment = field.repeat(count);
  const failed = (bytes: Buffer, position: number, reason: string, name = fragment) =>
    new ParseFailure(`Unable to parse fragment ${name} from ${bytes.toString('utf8', position)} because ${reason}`);
  const requireSpace = (bytes: Buffer, start: number, size: number, name: string) => {
    if (bytes.length - start < size) throw failed(bytes, start, `${name} requires size >= ${size}`);
  };

  const readNumber = (bytes: Buffer, start: number, digits: number, signed: boolean, shortYear: boolean): [number, number] => {
    let position = start;
    const negative = signed && bytes[position] === 45;
    if (negative || signed && bytes[position] === 43) position += 1;
    const first = position;
    if (digits >= 18) throw failed(bytes, bytes.length, 'max_digits_to_read is too big');
    let value = 0;
    while (position < first + digits && isDigit(bytes[position])) {
      value = value * 10 + bytes[position]! - 48;
      position += 1;
    }
    if (position === first) throw failed(bytes, position, 'read number failed');
    if (shortYear && position - first === 2) value += value >= 70 ? 1900 : 2000;
    if (value > MAX_INT32) throw failed(bytes, start, 'number is out of range of Int32');
    return [negative ? -value : value, position];
  };
  const number = (digits: number, store: (time: ParsedTime, value: number) => void, signed = false, year = false): FieldParser =>
    (bytes, start, time) => {
      const [value, end] = readNumber(bytes, start, digits, signed, year && count === 2);
      store(time, value);
      return end;
    };
  const atLeast = (digits: number) => Math.max(count, digits);
  const yearDigits = count === 3 ? 4 : count;
  const name = (names: readonly string[], rule: string, kind: string, store: (time: ParsedTime, value: number) => void): FieldParser => {
    const lower = names.map((text) => text.toLowerCase());
    return (bytes, start, time) => {
      requireSpace(bytes, start, 3, rule);
      const short = bytes.toString('latin1', start, start + 3).toLowerCase();
      const index = lower.findIndex((text) => text.startsWith(short));
      if (index < 0) throw failed(bytes, start, `of unknown ${kind} text: ${short}`);
      store(time, index + 1);
      const full = lower[index]!;
      return start + (bytes.toString('latin1', start, start + full.length).toLowerCase() === full ? full.length : 3);
    };
  };

  switch (field) {
    case '': {
      const expected = Buffer.from(literal, 'utf8');
      return (bytes, start) => {
        for (let index = 0; index < expected.length; index += 1) {
          if (start + index >= bytes.length) throw failed(bytes, start + index, 'insufficient space to parse literal', 'LITERAL');
          if (bytes[start + index] !== expected[index]) {
            throw failed(bytes, start + index, `literal ${expected.toString('utf8', index, index + 1)} is expected but ` +
              `${bytes.toString('utf8', start + index, start + index + 1)} provided`, 'LITERAL');
          }
        }
        return start + expected.length;
      };
    }
    case 'G': return (bytes, start) => {
      requireSpace(bytes, start, 2, 'jodaEra');
      const era = bytes.toString('latin1', start, start + 2).toLowerCase();
      if (era === 'bc') throw new ParseFailure('Era BC exceeds the range of DateTime');
      if (era !== 'ad') throw new ParseFailure(`Unknown era ${era} (expected 'ad' or 'bc')`);
      return start + 2;
    };
    case 'C': return number(count, (time, value) => time.setCentury(value));
    case 'Y': return number(yearDigits, (time, value) => time.setYear(value, false), false, true);
    case 'y': return number(yearDigits, (time, value) => time.setYear(value, false), true, true);
    case 'x': return number(yearDigits, (time, value) => time.setYear(value, true), true, true);
    case 'w': return number(atLeast(2), (time, value) => time.setWeek(value));
    case 'e': return number(count, (time, value) => time.setWeekday(value));
    case 'E': return name(WEEKDAYS, 'jodaDayOfWeekText', 'day of week', (time, value) => time.setWeekday(value));
    case 'D': return number(atLeast(3), (time, value) => time.setDayOfYear(value));
    case 'M':
      if (count <= 2) return number(2, (time, value) => time.setMonth(value));
      return name(MONTHS, 'jodaMonthOfYearText', 'month of year', (time, value) => time.setMonth(value));
    case 'd': return number(atLeast(2), (time, value) => time.setDay(value));
    case 'a': return (bytes, start, time) => {
      requireSpace(bytes, start, 2, 'jodaHalfDayOfDay');
      time.setHalfDay(bytes.toString('latin1', start, start + 2).toLowerCase());
      return start + 2;
    };
    case 'K': return number(atLeast(2), (time, value) => time.setHour(value, true, false));
    case 'h': return number(atLeast(2), (time, value) => time.setHour(value, true, true));
    case 'H': return number(atLeast(2), (time, value) => time.setHour(value, false, false));
    case 'k': return number(atLeast(2), (time, value) => time.setHour(value, false, true));
    case 'm': return number(atLeast(2), (time, value) => time.setMinute(value));
    case 's': return number(atLeast(2), (time, value) => time.setSecond(value));
    case 'S': return number(atLeast(2), (time, value) => time.setMicrosecond(value));
    case 'z': return (bytes, start, time) => {
      const zone = bytes.toString('utf8', start);
      time.setZone(zone === '' ? defaultTimeZone() : requireTimeZone(zone));
      return bytes.length;
    };
    case 'Z': return (bytes, start, time) => {
      requireSpace(bytes, start, 5, 'jodaTimezoneOffset');
      const sign = bytes[start];
      if (sign !== 43 && sign !== 45) {
        throw failed(bytes, start, `of unknown sign in time zone offset: ${String.fromCharCode(sign!)}`);
      }
      const [hours, middle] = readNumber(bytes, start + 1, 2, false, false);
      if (hours > 23) throw failed(bytes, middle, `the hour of datetime not in range [0, 23]: ${hours}`);
      const [minutes, end] = readNumber(bytes, middle, 2, false, false);
      if (minutes > 59) throw failed(bytes, end, `the minute of datetime not in range [0, 59]: ${minutes}`);
      time.setOffset((sign === 45 ? -1 : 1) * (hours * 3600 + minutes * 60));
      return end;
    };
    default: throw unsupportedField(field);
  }
}

const DEFAULT_PATTERN = 'yyyy-MM-dd HH:mm:ss';
const TIME_RULE: ArgumentRule = { name: 'time', expected: 'String', accepts: (type) => type === 'String' };
const FORMAT_RULE: ArgumentRule = { name: 'format', expected: 'String', accepts: isStringLike, constant: true };

type FailureMode = 'throw' | 'null' | 'zero';

function jodaParser(name: string, extended: boolean, mode: FailureMode): ScalarFunction {
  const patternOf = (args: readonly FunctionArgument[], context: FunctionContext) =>
    args[1] === undefined ? DEFAULT_PATTERN : textOf(requireConstantArgument(args, 1, context));
  const precisionOf = (parts: readonly PatternPart[]) => extended ? parts.find(({ field }) => field === 'S')?.count ?? 0 : 0;
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => {
      checkArguments(args, context, [TIME_RULE], [FORMAT_RULE, TIME_ZONE_RULE]);
      const zone = timeZoneArgument(args, 2, context) ?? defaultTimeZone();
      let type = dateTimeTypeName(zone);
      if (extended) {
        const parts = splitPattern(patternOf(args, context));
        parts.forEach(fieldParser);
        const precision = precisionOf(parts);
        if (precision > 9) {
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
            `Scale ${precision} is too large for DateTime64. Maximum is up to nanoseconds (9)`);
        }
        if (precision > 6) throw new ClickHouseError('CANNOT_PARSE_DATETIME', `Precision ${precision} is invalid (must be [0, 6])`);
        type = dateTime64TypeName(precision, zone);
      }
      return mode === 'null' ? nullable(type) : type;
    },
    prepare: (args, context) => {
      const parts = splitPattern(patternOf(args, context));
      const parsers = parts.map(fieldParser);
      const offsetAt = offsetReader(timeZoneArgument(args, 2, context) ?? defaultTimeZone());
      const scale = 10n ** BigInt(precisionOf(parts));
      return ([text]) => {
        const bytes = bytesOf(text);
        try {
          const time = new ParsedTime(extended);
          let position = 0;
          for (const parse of parsers) position = parse(bytes, position, time);
          if (position < bytes.length) {
            throw new ParseFailure(`Invalid format input ${bytes.toString('utf8')} is malformed at ${bytes.toString('utf8', position)}`);
          }
          const seconds = time.seconds(offsetAt);
          return extended ? BigInt(seconds) * scale + BigInt(time.fraction) : seconds % 4_294_967_296;
        } catch (error) {
          if (!(error instanceof ParseFailure)) throw error;
          if (mode === 'throw') throw new ClickHouseError(error.code, error.message);
          return mode === 'null' ? null : extended ? 0n : 0;
        }
      };
    },
  };
}

export const JODA_FUNCTIONS: readonly ScalarFunction[] = [
  {
    name: 'formatDateTimeInJodaSyntax', arguments: [0, Infinity],
    result: (args, context) => {
      if (args.length < 2 || args.length > 3) throw wrongArgumentCount(context, args.length, '2 or 3');
      if (dateKindOf(args[0]!.type) === undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${args[0]!.declaredType} of first argument of function ` +
          `${context.name}. Should be a date or a date with time`);
      }
      ['second', 'third'].forEach((position, index) => {
        const argument = args[index + 1];
        if (argument === undefined || isStringLike(argument.type)) return;
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal type ${argument.declaredType} of ${position} argument of function ${context.name}. Must be String`);
      });
      return 'String';
    },
    prepare: (args, context) => {
      const format = jodaFormatter(args[0]!.type, textOf(requireConstantArgument(args, 1, context)), timeZoneArgument(args, 2, context));
      return ([value]) => format(value);
    },
  },
  unixTimestampFormatter('fromUnixTimestampInJodaSyntax', jodaFormatter),
  jodaParser('parseDateTimeInJodaSyntax', false, 'throw'),
  jodaParser('parseDateTimeInJodaSyntaxOrNull', false, 'null'),
  jodaParser('parseDateTimeInJodaSyntaxOrZero', false, 'zero'),
  jodaParser('parseDateTime64InJodaSyntax', true, 'throw'),
  jodaParser('parseDateTime64InJodaSyntaxOrNull', true, 'null'),
  jodaParser('parseDateTime64InJodaSyntaxOrZero', true, 'zero'),
];

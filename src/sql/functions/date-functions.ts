import { ClickHouseError } from '../../error-definitions.js';
import { clickHouseDateTimeFromParts, dateTime64PrecisionOf, timeZoneOf, type DataType } from '../../storage/types.js';
import { evaluateCalendarConstructor } from '../calendar-constructors.js';
import { evaluateCalendarFunction } from '../calendar-functions.js';
import { monthNames, weekdayNames } from '../calendar-format.js';
import {
  civilFromDays, clampDateTime, dateKindOf, dateTime64TypeName, dateTimeTypeName, daysFromCivil, DAYS_BEFORE_EPOCH, defaultTimeZone,
  isoWeek, isoWeekday, MAX_DATE32_DAY, offsetReader, unixSecondsReader, wallSecondsReader,
} from './civil-time.js';
import { type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';
import {
  bytesOf, integerType, isDecimal, isNativeNumber, isStringLike, numberReader, plainBigInt, plainNumber, textOf,
} from './support.js';
import {
  checkArguments, requireConstantArgument, requireTimeZone, TIME_ZONE_RULE, timeZoneArgument, wrongArgumentCount, type ArgumentRule,
} from './typed-arguments.js';

const MAX_INT64 = (1n << 63n) - 1n;
const MIN_INT64 = -(1n << 63n);

const isNumber = (type: DataType) => isNativeNumber(type) || integerType(type) !== undefined || isDecimal(type);
const isNativeInteger = (type: DataType) => { const layout = integerType(type); return layout !== undefined && layout.bits <= 64; };

function dayFromNumber(number: number, extended: boolean): number {
  const year = Math.trunc(number / 10_000);
  const month = Math.trunc(number / 100) % 100;
  const day = number % 100;
  if (number < 0 || year < (extended ? 0 : 1970) || year > (extended ? 9999 : 2149) || month < 1 || month > 12 || day < 1 || day > 31) {
    return 0;
  }
  const result = daysFromCivil(year, month, day);
  return result > (extended ? MAX_DATE32_DAY : 65_535) ? 0 : result;
}

/** Reads a number that holds decimal digits of a date. Fractions round half away from zero. */
function digitReader(argument: FunctionArgument, context: FunctionContext): (value: unknown) => number {
  if (integerType(argument.type) !== undefined) return plainNumber;
  const read = numberReader(argument.type);
  return (value) => {
    const number = read(value);
    if (!Number.isFinite(number)) throw new ClickHouseError('BAD_ARGUMENTS', `Argument for function ${context.name} must be finite`);
    return number;
  };
}

function roundAway(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

function numberToDate(name: string, extended: boolean): ScalarFunction {
  const rule: ArgumentRule = { name: 'YYYYMMDD', expected: 'Number', accepts: isNumber };
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => { checkArguments(args, context, [rule]); return extended ? 'Date32' : 'Date'; },
    prepare: (args, context) => {
      const read = digitReader(args[0]!, context);
      return ([value]) => dayFromNumber(roundAway(read(value)), extended);
    },
  };
}

/** Seconds since the epoch for a number like 20230911131415, limited to the years 1900 to 2299. */
function secondsFromNumber(number: number, zone: string): number {
  const digits = Number.isSafeInteger(number) ? number : 0;
  return Number(evaluateCalendarConstructor('makedatetime64', [
    Math.trunc(digits / 1e10), Math.trunc(digits / 1e8) % 100, Math.trunc(digits / 1e6) % 100,
    Math.trunc(digits / 1e4) % 100, Math.trunc(digits / 100) % 100, digits % 100,
  ], 0, zone));
}

function fractionTicks(value: number, whole: number, scale: number): bigint {
  const limited = whole >= 2 ** 63 ? 2 ** 63 : whole < -(2 ** 63) ? -(2 ** 63) : whole;
  const ticks = (value - limited) * scale;
  const integer = ticks >= 2 ** 63 ? MAX_INT64 : ticks < -(2 ** 63) ? MIN_INT64 : BigInt(roundAway(ticks));
  return integer % BigInt(scale);
}

const dateTimeNumberRule: ArgumentRule = { name: 'YYYYMMDDhhmmss', expected: 'Number', accepts: isNumber };

function precisionArgument(args: readonly FunctionArgument[], context: FunctionContext): number {
  if (args[1] === undefined) return 3;
  const precision = Math.trunc(numberReader(args[1].type)(args[1].value));
  if (!(precision >= 0 && precision <= 9)) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Argument 'precision' for function ${context.name} must be in range [0, 9]`);
  }
  return precision;
}

const isDateType = (type: DataType) => dateKindOf(type) !== undefined;

function requireDateArgument(args: readonly FunctionArgument[], context: FunctionContext): void {
  if (args.length < 1 || args.length > 2) throw wrongArgumentCount(context, args.length, '1 or 2');
  if (!isDateType(args[0]!.type)) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${args[0]!.declaredType} of argument of function ` +
      `${context.name}. Should be Date, Date32, DateTime or DateTime64`);
  }
  if (args[1] !== undefined && !isStringLike(args[1].type)) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Function ${context.name} supports 1 or 2 arguments. ` +
      'The optional 2nd argument must be a constant string with a timezone name');
  }
}

/** A function from a date with an optional time zone to a number. */
function dateNumberFunction(
  name: string, type: DataType, evaluate: (args: readonly FunctionArgument[], zone: string | undefined) => (value: unknown) => unknown,
): ScalarFunction {
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => { requireDateArgument(args, context); return type; },
    prepare: (args, context) => {
      const read = evaluate(args, timeZoneArgument(args, 1, context));
      return ([value]) => read(value);
    },
  };
}

type DateParts = (dayNumber: number, wallSeconds: number) => string;

const TIME_PARTS = new Set(['hour', 'minute', 'second']);

const DATE_PARTS: Readonly<Record<string, DateParts>> = {
  year: (day) => String(civilFromDays(day).year),
  quarter: (day) => String(Math.ceil(civilFromDays(day).month / 3)),
  month: (day) => monthNames[civilFromDays(day).month - 1]!,
  dayofyear: (day) => String(day - daysFromCivil(civilFromDays(day).year, 1, 1) + 1),
  day: (day) => String(civilFromDays(day).day),
  week: (day) => String(isoWeek(day).week),
  weekday: (day) => weekdayNames[isoWeekday(day) % 7]!,
  hour: (_day, seconds) => String(Math.floor(seconds / 3600)),
  minute: (_day, seconds) => String(Math.floor(seconds / 60) % 60),
  second: (_day, seconds) => String(seconds % 60),
};

function daysSinceYearZero(name: string, extended: boolean): ScalarFunction {
  const rule: ArgumentRule = { name: 'days', expected: 'Integer', accepts: isNativeInteger };
  return {
    name, arguments: 1,
    result: (args, context) => { checkArguments(args, context, [rule]); return extended ? 'Date32' : 'Date'; },
    prepare: () => ([value]) => {
      if ((value as number | bigint) < 0) {
        throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Expected a non-negative integer, got: ${String(value)}`);
      }
      const days = typeof value === 'bigint' ? Number(value & 0xffff_ffffn) : Number(value);
      const result = (days - DAYS_BEFORE_EPOCH) | 0;
      return extended ? Math.max(-DAYS_BEFORE_EPOCH, Math.min(MAX_DATE32_DAY, result)) : result & 0xffff;
    },
  };
}

const JULIAN_EPOCH = -40_587;

function fromModifiedJulianDay(name: string, orNull: boolean): ScalarFunction {
  return {
    name, arguments: 1,
    result: (args, context) => {
      if (integerType(args[0]!.type) === undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `The argument of function ${context.name} must be integral`);
      }
      return orNull ? 'Nullable(String)' : 'String';
    },
    prepare: () => ([value]) => {
      const day = Number(BigInt.asIntN(64, plainBigInt(value))) + JULIAN_EPOCH;
      if (day < -DAYS_BEFORE_EPOCH || day > MAX_DATE32_DAY) {
        if (orNull) return null;
        throw new ClickHouseError('CANNOT_FORMAT_DATETIME', "Value cannot be represented as date because it's out of range");
      }
      return dateText(day);
    },
  };
}

function dateText(dayNumber: number): string {
  const { year, month, day } = civilFromDays(dayNumber);
  return `${String(year).padStart(4, '0')}-${month < 10 ? '0' : ''}${month}-${day < 10 ? '0' : ''}${day}`;
}

function escapedBytes(bytes: Buffer): string {
  return bytes.toString('latin1').replace(/\0/g, '\\0').replace(/\n/g, '\\n').replace(/\t/g, '\\t');
}

/** Reads YYYY-MM-DD and returns the Modified Julian Day. */
function parseJulianDay(bytes: Buffer): number {
  const fail = (message: string) => new ClickHouseError('CANNOT_PARSE_INPUT_ASSERTION_FAILED', message);
  let position = 0;
  const number = (width: number): number => {
    let result = 0;
    for (let index = 0; index < width; index += 1, position += 1) {
      const digit = bytes[position];
      if (digit === undefined) throw fail('Cannot parse input: expected a digit at the end of stream');
      if (digit < 48 || digit > 57) throw fail('Cannot read input: expected a digit but got something else');
      result = result * 10 + digit - 48;
    }
    return result;
  };
  const separator = (): void => {
    if (bytes[position] !== 45) {
      throw fail(position >= bytes.length ? "Cannot parse input: expected '-' at end of stream." :
        `Cannot parse input: expected '-' before: '${escapedBytes(bytes.subarray(position))}'`);
    }
    position += 1;
  };
  const year = number(4);
  separator();
  const month = number(2);
  separator();
  const day = number(2);
  if (position < bytes.length) {
    throw fail(`Cannot parse input: expected 'eof' before: '${escapedBytes(bytes.subarray(position))}'`);
  }
  const days = daysFromCivil(year, month, day);
  const back = civilFromDays(days);
  if (month < 1 || month > 12 || day < 1 || back.month !== month) {
    throw new ClickHouseError('CANNOT_PARSE_DATE', `Invalid date, out of range (year: ${year}, month: ${month}, day_of_month: ${day})`);
  }
  return days - JULIAN_EPOCH;
}

function toModifiedJulianDay(name: string, orNull: boolean): ScalarFunction {
  return {
    name, arguments: 1,
    result: (args, context) => {
      if (!isStringLike(args[0]!.type)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `The argument of function ${context.name} must be String or FixedString`);
      }
      return orNull ? 'Nullable(Int32)' : 'Int32';
    },
    prepare: () => ([value]) => {
      try { return parseJulianDay(bytesOf(value)); } catch (error) {
        if (orNull && error instanceof ClickHouseError) return null;
        throw error;
      }
    },
  };
}

/** Moves a wall clock time between UTC and another time zone. */
function shiftTimeZone(name: string, toUtc: boolean): ScalarFunction {
  const rules: readonly ArgumentRule[] = [
    { name: 'datetime', expected: 'DateTime or DateTime64', accepts: (type) => ['DateTime', 'DateTime64'].includes(dateKindOf(type) ?? '') },
    { name: 'timezone', expected: 'String', accepts: isStringLike },
  ];
  return {
    name, arguments: 2,
    result: (args, context) => {
      checkArguments(args, context, rules);
      if (timeZoneOf(args[0]!.type) !== undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Function ${context.name}'s 1st argument should not have explicit time zone`);
      }
      return args[0]!.type;
    },
    prepare: (args, context) => {
      const zone = timeZoneArgument(args, 1, context) ?? defaultTimeZone();
      const offsetAt = offsetReader(zone);
      const shift = (seconds: number): number => {
        if (!toUtc) return seconds + offsetAt(seconds);
        const day = Math.floor(seconds / 86_400);
        const { year, month, day: dayOfMonth } = civilFromDays(day);
        const time = seconds - day * 86_400;
        return clickHouseDateTimeFromParts(year, month, dayOfMonth, Math.floor(time / 3600), Math.floor(time / 60) % 60, time % 60, zone);
      };
      const type = args[0]!.type;
      if (dateKindOf(type) === 'DateTime') return ([value]) => clampDateTime(shift(value as number));
      const scale = 10n ** BigInt(dateTime64PrecisionOf(type) ?? 3);
      const seconds = unixSecondsReader(type);
      return ([value]) => {
        const whole = seconds(value);
        return (value as bigint) + BigInt(shift(whole) - whole) * scale;
      };
    },
  };
}

const timeZoneRules = [TIME_ZONE_RULE];

function fromUnixTimestampZone(args: readonly FunctionArgument[], context: FunctionContext): string | undefined {
  return args.length > 2 ? timeZoneArgument(args, 2, context) : undefined;
}

/** `fromUnixTimestamp` and its Joda variant differ only in the formatter for two or three arguments. */
export function unixTimestampFormatter(
  name: string, format: (type: DataType, pattern: string, zone: string | undefined) => (value: unknown) => unknown,
): ScalarFunction {
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => {
      if (args.length < 1 || args.length > 3) throw wrongArgumentCount(context, args.length, '1, 2 or 3');
      const type = args[0]!.type;
      const invalid = (position: string, expected: string, index: number) => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${args[index]!.declaredType} of ${position} argument of function ${context.name}${expected}`);
      if (args.length === 1) {
        if (integerType(type) === undefined) throw invalid('first', ' when arguments size is 1. Should be integer', 0);
        return 'DateTime';
      }
      if (integerType(type) === undefined && !isDateType(type)) {
        throw invalid('first', ' when arguments size is 2 or 3. Should be a integer or a date with time', 0);
      }
      if (!isStringLike(args[1]!.type)) throw invalid('second', '. Must be String', 1);
      if (args[2] !== undefined && !isStringLike(args[2].type)) throw invalid('third', '. Must be String', 2);
      return 'String';
    },
    prepare: (args, context) => {
      const type = args[0]!.type;
      const seconds = (value: unknown) => clampDateTime(Number(value));
      if (args.length === 1) return ([value]) => seconds(value);
      const pattern = textOf(requireConstantArgument(args, 1, context));
      const zone = fromUnixTimestampZone(args, context);
      if (isDateType(type)) {
        const print = format(type, pattern, zone);
        return ([value]) => print(value);
      }
      const print = format('DateTime', pattern, zone);
      return ([value]) => print(seconds(value));
    },
  };
}

export const DATE_FUNCTIONS: readonly ScalarFunction[] = [
  numberToDate('YYYYMMDDToDate', false),
  numberToDate('YYYYMMDDToDate32', true),
  {
    name: 'YYYYMMDDhhmmssToDateTime', arguments: [0, Infinity],
    result: (args, context) => {
      checkArguments(args, context, [dateTimeNumberRule], timeZoneRules);
      return dateTimeTypeName(timeZoneArgument(args, 1, context));
    },
    prepare: (args, context) => {
      const read = digitReader(args[0]!, context);
      const zone = timeZoneArgument(args, 1, context) ?? defaultTimeZone();
      return ([value]) => clampDateTime(secondsFromNumber(roundAway(read(value)), zone));
    },
  },
  {
    name: 'YYYYMMDDhhmmssToDateTime64', arguments: [0, Infinity],
    result: (args, context) => {
      checkArguments(args, context, [dateTimeNumberRule],
        [{ name: 'precision', expected: 'Number', accepts: isNumber, constant: true }, TIME_ZONE_RULE]);
      return dateTime64TypeName(precisionArgument(args, context), timeZoneArgument(args, 2, context));
    },
    prepare: (args, context) => {
      const read = digitReader(args[0]!, context);
      const zone = timeZoneArgument(args, 2, context) ?? defaultTimeZone();
      const scale = 10 ** precisionArgument(args, context);
      return ([value]) => {
        const number = read(value);
        const whole = roundAway(number);
        const ticks = BigInt(secondsFromNumber(whole, zone)) * BigInt(scale) + fractionTicks(number, whole, scale);
        if (BigInt.asIntN(64, ticks) !== ticks) throw new ClickHouseError('DECIMAL_OVERFLOW', 'Decimal math overflow');
        return ticks;
      };
    },
  },
  dateNumberFunction('toYYYYMMDDhhmmss', 'UInt64', (args, zone) => {
    const wall = wallSecondsReader(args[0]!.type, zone);
    return (value) => {
      const seconds = wall(value);
      const dayNumber = Math.floor(seconds / 86_400);
      const { year, month, day } = civilFromDays(dayNumber);
      const time = seconds - dayNumber * 86_400;
      return BigInt(year * 1e10 + month * 1e8 + day * 1e6 + Math.floor(time / 3600) * 1e4 +
        Math.floor(time / 60) % 60 * 100 + time % 60);
    };
  }),
  dateNumberFunction('toDaysSinceYearZero', 'UInt32', (args) => {
    // A DateTime counts days in UTC here, unlike a DateTime64.
    const kind = dateKindOf(args[0]!.type);
    if (kind === 'DateTime') return (value) => Math.floor((value as number) / 86_400) + DAYS_BEFORE_EPOCH;
    if (kind !== 'DateTime64') return (value) => (value as number) + DAYS_BEFORE_EPOCH;
    const wall = wallSecondsReader(args[0]!.type, args[1]?.constant ? textOf(args[1].value) || undefined : undefined);
    return (value) => Math.floor(wall(value) / 86_400) + DAYS_BEFORE_EPOCH;
  }),
  dateNumberFunction('toMonthNumSinceEpoch', 'UInt32', (args, zone) => {
    const wall = wallSecondsReader(args[0]!.type, zone);
    return (value) => {
      const { year, month } = civilFromDays(Math.floor(wall(value) / 86_400));
      return year < 1970 ? 0 : (year - 1970) * 12 + month - 1;
    };
  }),
  dateNumberFunction('toYearNumSinceEpoch', 'UInt16', (args, zone) => {
    const wall = wallSecondsReader(args[0]!.type, zone);
    return (value) => Math.max(0, civilFromDays(Math.floor(wall(value) / 86_400)).year - 1970);
  }),
  dateNumberFunction('__toYearCalendarOnly', 'UInt16', (args, zone) => {
    const wall = wallSecondsReader(args[0]!.type, zone);
    return (value) => civilFromDays(Math.floor(wall(value) / 86_400)).year;
  }),
  {
    name: 'toTimeWithFixedDate', arguments: [0, Infinity],
    result: (args, context) => {
      requireDateArgument(args, context);
      if (args[0]!.type === 'Date' || args[0]!.type === 'Date32') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal argument of type ${args[0]!.type} for function ${context.name}`);
      }
      return dateTimeTypeName(timeZoneArgument(args, 1, context) ?? timeZoneOf(args[0]!.type));
    },
    prepare: (args, context) => {
      const zone = timeZoneArgument(args, 1, context) ?? timeZoneOf(args[0]!.type) ?? defaultTimeZone();
      const wall = wallSecondsReader(args[0]!.type, zone);
      const start = 86_400 - offsetReader(zone)(0);
      return ([value]) => {
        const seconds = wall(value);
        return start + seconds - Math.floor(seconds / 86_400) * 86_400;
      };
    },
  },
  {
    name: 'dateName', arguments: [0, Infinity],
    result: (args, context) => {
      if (args.length !== 2 && args.length !== 3) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Number of arguments for function ${context.name} doesn't match: passed ${args.length}`);
      }
      const invalid = (index: number, expected: string) => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${args[index]!.declaredType} of ${index + 1} argument of function ${context.name}. Must be ${expected}`);
      if (!isStringLike(args[0]!.type)) throw invalid(0, 'string');
      if (!isDateType(args[1]!.type)) throw invalid(1, 'a date or a date with time');
      if (args[2] !== undefined && !isStringLike(args[2].type)) throw invalid(2, 'string');
      return 'String';
    },
    prepare: (args, context) => {
      const name = textOf(requireConstantArgument(args, 0, context));
      const zone = args[2] === undefined ? undefined : textOf(requireConstantArgument(args, 2, context)) || undefined;
      const part = Object.hasOwn(DATE_PARTS, name) ? DATE_PARTS[name] : undefined;
      if (part === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Invalid date part ${name} for function ${context.name}`);
      const type = args[1]!.type;
      const date = type === 'Date' || type === 'Date32';
      if (date && TIME_PARTS.has(name)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal argument of type ${type} for function to${name[0]!.toUpperCase()}${name.slice(1)}`);
      }
      const wall = wallSecondsReader(type, date || zone === undefined ? undefined : requireTimeZone(zone));
      return ([, value]) => {
        const seconds = wall(value);
        const day = Math.floor(seconds / 86_400);
        return part(day, seconds - day * 86_400);
      };
    },
  },
  {
    name: 'monthName', arguments: 1,
    result: (args, context) => {
      checkArguments(args, context, [{
        name: 'datetime', expected: 'Date or DateTime', accepts: (type) => isDateType(type) && type !== 'Date32',
      }]);
      return 'String';
    },
    prepare: (args) => {
      const wall = wallSecondsReader(args[0]!.type);
      return ([value]) => monthNames[civilFromDays(Math.floor(wall(value) / 86_400)).month - 1]!;
    },
  },
  daysSinceYearZero('fromDaysSinceYearZero', false),
  daysSinceYearZero('fromDaysSinceYearZero32', true),
  fromModifiedJulianDay('fromModifiedJulianDay', false),
  fromModifiedJulianDay('fromModifiedJulianDayOrNull', true),
  toModifiedJulianDay('toModifiedJulianDay', false),
  toModifiedJulianDay('toModifiedJulianDayOrNull', true),
  shiftTimeZone('toUTCTimestamp', true),
  shiftTimeZone('fromUTCTimestamp', false),
  unixTimestampFormatter('fromUnixTimestamp', (type, pattern, zone) => {
    const types = ['String', 'String', 'String'] as DataType[];
    types[0] = type;
    const rest = zone === undefined ? [pattern] : [pattern, zone];
    return (value) => evaluateCalendarFunction('formatdatetime', [value, ...rest], types.slice(0, rest.length + 1));
  }),
];

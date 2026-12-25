import { ClickHouseError } from '../../error-definitions.js';
import { enumCodeForValue, isEnumDataType } from '../../storage/enums.js';
import {
  convertInterval, INTERVAL_KINDS, intervalKindNamed, intervalKindOf, type IntervalDataType, type IntervalKind,
} from '../../storage/interval.js';
import { isTupleDataType, timeZoneOf, tupleFields, type DataType } from '../../storage/types.js';
import { evaluateCalendarBucket, type CalendarUnit } from '../calendar-functions.js';
import {
  appendedKinds, appendInterval, CALENDAR_SHIFT, intervalTuple, resolveIntervalArithmetic,
} from '../interval-arithmetic.js';
import { civilFromDays, dateKindOf, dateTimeTypeName, daysFromCivil, defaultTimeZone } from './civil-time.js';
import type { FunctionArgument, FunctionContext, FunctionEvaluator, ScalarFunction } from './registry.js';
import { bytesOf, integerType, isFloat, isStringLike, textOf } from './support.js';
import { checkArguments, requireConstantArgument, timeZoneArgument, wrongArgumentCount, type ArgumentRule } from './typed-arguments.js';

const DIGITS = /^[+-]?\d+/;

function parseIntervalText(text: string, type: IntervalDataType): bigint {
  if (text === '') {
    throw new ClickHouseError('ATTEMPT_TO_READ_AFTER_EOF',
      `Attempt to read after eof: Cannot parse ${type} from String, because value is too short`);
  }
  const digits = DIGITS.exec(text)?.[0];
  if (digits === undefined || digits.length < text.length) {
    throw new ClickHouseError('CANNOT_PARSE_TEXT', `Cannot parse string '${text}' as ${type}: syntax error at ` +
      (digits === undefined ? 'begin of string' : `position ${digits.length} (parsed just '${digits}')`));
  }
  return BigInt.asIntN(64, BigInt(digits));
}

/** Prepares the conversion of a value to an interval, or returns `undefined` for a type that cannot become one. */
function intervalReader(source: DataType, target: IntervalDataType): ((value: unknown) => bigint) | undefined {
  const kind = intervalKindOf(source);
  if (kind !== undefined) return (value) => convertInterval(value as bigint, kind, intervalKindOf(target)!);
  if (isStringLike(source)) {
    return (value) => parseIntervalText(source === 'String' ? textOf(value) : bytesOf(value).toString('utf8').replace(/\0+$/, ''), target);
  }
  if (isFloat(source)) {
    return (value) => {
      const number = Number(value);
      if (!Number.isFinite(number)) throw new ClickHouseError('CANNOT_CONVERT_TYPE', 'Unexpected inf or nan to integer conversion');
      // A CPU returns the smallest integer when a float is out of range.
      return Math.abs(number) < 2 ** 63 ? BigInt(Math.trunc(number)) : -(1n << 63n);
    };
  }
  if (isEnumDataType(source)) return (value) => BigInt(enumCodeForValue(source, value));
  const date = dateKindOf(source);
  if (integerType(source) !== undefined || date !== undefined && date !== 'DateTime64') {
    return (value) => BigInt.asIntN(64, BigInt(value as number | bigint | boolean));
  }
  return undefined;
}

/** Prepares a conversion for CAST. */
export function toIntervalConverter(source: DataType, target: IntervalDataType): (value: unknown) => bigint {
  const read = intervalReader(source, target);
  if (read === undefined) {
    throw new ClickHouseError('TYPE_MISMATCH', `Conversion from ${source} to ${target} is not supported`);
  }
  return read;
}

function requireIntervalSource(argument: FunctionArgument, kind: IntervalKind): void {
  if (dateKindOf(argument.type) === 'DateTime64') {
    throw new ClickHouseError('CANNOT_CONVERT_TYPE', 'Unsupported data type in conversion function');
  }
  if (argument.type === 'UUID') {
    throw new ClickHouseError('NOT_IMPLEMENTED',
      'Conversion between numeric types and UUID is not supported. Probably the passed UUID is unquoted');
  }
  if (argument.type === 'IPv4') throw new ClickHouseError('NOT_IMPLEMENTED', 'Conversion from IPv4 to Int64 is not supported');
  if (argument.type === 'IPv6') {
    throw new ClickHouseError('NOT_IMPLEMENTED',
      'Conversion between numeric types and IPv6 is not supported. Probably the passed IPv6 is unquoted');
  }
  if (intervalReader(argument.type, `Interval${kind}`) !== undefined) return;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal type ${argument.declaredType} of argument of function toInterval${kind}`);
}

function toIntervalFunction(kind: IntervalKind): ScalarFunction {
  return {
    name: `toInterval${kind}`, arguments: [0, Infinity],
    result: (args, context) => {
      checkArguments(args, context, [{ name: 'interval', expected: 'Number', accepts: () => true }]);
      requireIntervalSource(args[0]!, kind);
      return `Interval${kind}`;
    },
    prepare: ([argument]) => {
      const read = toIntervalConverter(argument!.type, `Interval${kind}`);
      if (!argument!.declaredType.includes('Nullable(') || !isStringLike(argument!.type)) return ([value]) => read(value);
      // Text that can be NULL gives NULL where it is not a number.
      return ([value]) => {
        try {
          return read(value);
        } catch (error) {
          if (error instanceof ClickHouseError) return null;
          throw error;
        }
      };
    },
  };
}

function namedKind(args: readonly FunctionArgument[], context: FunctionContext): IntervalKind {
  if (args.length !== 2) throw wrongArgumentCount(context, args.length, '2');
  const unit = args[1]!;
  if (!unit.constant || !isStringLike(unit.type)) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Second argument for function ${context.name} must be constant string: unit of interval`);
  }
  const kind = intervalKindNamed(textOf(unit.value));
  if (kind === undefined) {
    throw new ClickHouseError('BAD_ARGUMENTS', `${textOf(unit.value).toLowerCase()} doesn't look like an interval unit in ${context.name}`);
  }
  return kind;
}

/** The kinds in an interval or a tuple of intervals. */
function firstKinds(args: readonly FunctionArgument[], context: FunctionContext): readonly IntervalKind[] {
  const illegal = (type: DataType, what: string, expected: string) => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal type ${type} of ${what} argument of function ${context.name}, must be ${expected}`);
  if (args.length !== 2) throw wrongArgumentCount(context, args.length, '2');
  const [first, second] = [args[0]!.type, args[1]!.type];
  const kind = intervalKindOf(first);
  if (kind === undefined && !isTupleDataType(first)) throw illegal(args[0]!.declaredType, 'first', 'Tuple or Interval');
  if (intervalKindOf(second) === undefined) throw illegal(args[1]!.declaredType, 'second', 'Interval');
  if (!isTupleDataType(first)) return [kind!];
  return tupleFields(first).map((field) => {
    const element = intervalKindOf(field.type);
    if (element === undefined) throw illegal(field.type, 'Tuple element of first', 'Interval');
    return element;
  });
}

function appendFunction(name: string, sign: bigint): ScalarFunction {
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => {
      const kinds = firstKinds(args, context);
      return isTupleDataType(args[0]!.type) && kinds.length === 0 ? 'Tuple()' as DataType
        : intervalTuple(appendedKinds(kinds, intervalKindOf(args[1]!.type)!));
    },
    prepare: (args, context) => {
      const kinds = firstKinds(args, context);
      const kind = intervalKindOf(args[1]!.type)!;
      if (kinds.length === 0) return () => [];
      const tuple = isTupleDataType(args[0]!.type);
      return ([intervals, value]) =>
        appendInterval((tuple ? intervals : [intervals]) as readonly bigint[], kinds, sign * (value as bigint), kind);
    },
  };
}

const DATE_RULE: ArgumentRule = {
  name: 'date_or_datetime', expected: 'Date, Date32, DateTime or DateTime64', accepts: (type) => dateKindOf(type) !== undefined,
};
const TUPLE_RULE: ArgumentRule = { name: 'intervals_tuple', expected: 'Tuple', accepts: isTupleDataType };

function addTuple(name: string, operator: '+' | '-'): ScalarFunction {
  const resolve = (args: readonly FunctionArgument[]) =>
    resolveIntervalArithmetic(operator, args[0]!.type, args[1]!.type, CALENDAR_SHIFT);
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => {
      if (args.length !== 2) throw wrongArgumentCount(context, args.length, '2');
      checkArguments(args, context, [DATE_RULE, TUPLE_RULE]);
      return resolve(args).type;
    },
    prepare: (args) => {
      const { evaluate } = resolve(args);
      return ([date, intervals]) => evaluate(date, intervals);
    },
  };
}

// The window functions follow ClickHouse's FunctionsWindow.cpp (Apache-2.0).

const isInterval = (type: DataType) => intervalKindOf(type) !== undefined;
const TIME_RULE: ArgumentRule = { name: 'time_column', expected: 'DateTime', accepts: (type) => dateKindOf(type) === 'DateTime' };
const ZONE_RULE: ArgumentRule = { name: 'timezone', expected: 'String', accepts: isStringLike };
const isWindowBound = (type: DataType) => ['Date', 'DateTime'].includes(dateKindOf(type) ?? '');
const isWindow = (type: DataType) => isTupleDataType(type) && tupleFields(type).length === 2 &&
  tupleFields(type).every((field) => isWindowBound(field.type));
const WINDOW_RULE: ArgumentRule = { name: 'window_tuple', expected: 'Tuple(Date/DateTime, Date/DateTime)', accepts: isWindow };

interface TimeWindow {
  readonly name: 'tumble' | 'hop';
  readonly rules: readonly ArgumentRule[];
}

const TUMBLE: TimeWindow = { name: 'tumble', rules: [TIME_RULE, { name: 'interval', expected: 'Interval', accepts: isInterval }] };
const HOP: TimeWindow = {
  name: 'hop', rules: [TIME_RULE, { name: 'hop_interval', expected: 'Interval', accepts: isInterval },
    { name: 'window_interval', expected: 'Interval', accepts: isInterval }],
};
/** Windows of these kinds start at a date. */
const DATE_KINDS: readonly IntervalKind[] = ['Week', 'Month', 'Quarter', 'Year'];
const SECONDS: Partial<Record<IntervalKind, number>> = { Second: 1, Minute: 60, Hour: 3600, Day: 86_400, Week: 604_800 };
const MONTHS: Partial<Record<IntervalKind, number>> = { Month: 1, Quarter: 3, Year: 12 };

interface WindowOptions {
  readonly kind: IntervalKind;
  readonly amounts: readonly number[];
  readonly zone: string | undefined;
  readonly bound: DataType;
}

function windowOptions(window: TimeWindow, args: readonly FunctionArgument[], context: FunctionContext): WindowOptions {
  const intervals = args.slice(1, window.rules.length);
  const kinds = intervals.map((argument) => intervalKindOf(argument.type)!);
  if (kinds.some((kind) => INTERVAL_KINDS.indexOf(kind) < INTERVAL_KINDS.indexOf('Second'))) {
    throw new ClickHouseError('SYNTAX_ERROR', 'Fraction seconds are unsupported by windows yet');
  }
  if (kinds.some((kind) => kind !== kinds[0])) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal type of window and hop column of function ${context.name}, must be same`);
  }
  const amounts = intervals.map((_argument, index) => {
    const amount = requireConstantArgument(args, index + 1, context) as bigint;
    if (amount <= 0n) {
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
        `Value for column toInterval${kinds[0]!}(${amount}) of function ${context.name} must be positive`);
    }
    return Number(amount);
  });
  if (amounts.length === 2 && amounts[0]! > amounts[1]!) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
      `Value for hop interval of function ${context.name} must not larger than window interval`);
  }
  const zone = timeZoneArgument(args, window.rules.length, context);
  return {
    kind: kinds[0]!, amounts, zone,
    bound: DATE_KINDS.includes(kinds[0]!) ? 'Date' : dateTimeTypeName(zone ?? timeZoneOf(args[0]!.type)),
  };
}

function prepareWindow(window: TimeWindow, args: readonly FunctionArgument[], context: FunctionContext): (time: unknown) => number[] {
  const { kind, amounts, zone, bound } = windowOptions(window, args, context);
  const type = dateTimeTypeName(zone ?? timeZoneOf(args[0]!.type) ?? defaultTimeZone());
  const bucket = (time: unknown, count: number) =>
    evaluateCalendarBucket(time, type, kind.toLowerCase() as CalendarUnit, count, undefined, undefined) as number;
  const dates = bound === 'Date';
  const modulus = dates ? 65_536 : 4_294_967_296;
  // Days and shorter units have a fixed length here, even when the clocks change.
  const unit = (SECONDS[kind] ?? 0) / (dates ? 86_400 : 1);
  const months = MONTHS[kind] ?? 0;
  const shift = (value: number, count: number): number => {
    let moved = value + unit * count;
    if (months > 0) {
      const { year, month } = civilFromDays(value);
      const index = year * 12 + month - 1 + months * count;
      moved = daysFromCivil(Math.floor(index / 12), ((index % 12) + 12) % 12 + 1, 1);
    }
    return ((moved % modulus) + modulus) % modulus;
  };
  const [step, size] = amounts as [number, number | undefined];
  if (size === undefined) {
    return (time) => {
      const start = bucket(time, step);
      return [start, shift(start, step)];
    };
  }
  const zoneOffsetFree = (time: unknown) => dates ? bucket(time, 1) : Number(time);
  return (time) => {
    const limit = zoneOffsetFree(time);
    let end = shift(bucket(time, step), step);
    let latest: number;
    do {
      latest = end;
      end = shift(end, -step);
    } while (end > limit && end < latest);
    const start = shift(latest, -size);
    if (start > latest) throw new ClickHouseError('BAD_ARGUMENTS', `Time overflow in function ${context.name}`);
    return [start, latest];
  };
}

function windowFunctions(window: TimeWindow): ScalarFunction[] {
  const check = (args: readonly FunctionArgument[], context: FunctionContext) =>
    checkArguments(args, context, window.rules, [ZONE_RULE]);
  const boundFunction = (name: string, index: 0 | 1): ScalarFunction => ({
    name, arguments: [0, Infinity],
    result: (args, context) => {
      if (args.length === 1) {
        checkArguments(args, context, [WINDOW_RULE]);
        return tupleFields(args[0]!.type as `Tuple(${string})`)[index]!.type;
      }
      check(args, context);
      return windowOptions(window, args, context).bound;
    },
    prepare: (args, context): FunctionEvaluator => {
      if (args.length === 1) return ([bounds]) => (bounds as readonly unknown[])[index];
      const evaluate = prepareWindow(window, args, context);
      return ([time]) => evaluate(time)[index];
    },
  });
  const both: ScalarFunction = {
    name: window.name, arguments: [0, Infinity],
    result: (args, context) => {
      check(args, context);
      const bound: string = windowOptions(window, args, context).bound;
      return `Tuple(${bound}, ${bound})` as DataType;
    },
    prepare: (args, context) => {
      const evaluate = prepareWindow(window, args, context);
      return ([time]) => evaluate(time);
    },
  };
  return [
    both,
    boundFunction(`${window.name}Start`, 0),
    boundFunction(`${window.name}End`, 1),
  ];
}

export const INTERVAL_FUNCTIONS: readonly ScalarFunction[] = [
  ...INTERVAL_KINDS.map(toIntervalFunction),
  {
    name: 'toInterval', arguments: [0, Infinity],
    result: (args, context) => {
      const kind = namedKind(args, context);
      requireIntervalSource(args[0]!, kind);
      return `Interval${kind}`;
    },
    prepare: (args, context) => {
      const read = toIntervalConverter(args[0]!.type, `Interval${namedKind(args, context)}`);
      return ([value]) => read(value);
    },
  },
  appendFunction('addInterval', 1n),
  appendFunction('subtractInterval', -1n),
  addTuple('addTupleOfIntervals', '+'),
  addTuple('subtractTupleOfIntervals', '-'),
  ...windowFunctions(TUMBLE),
  ...windowFunctions(HOP),
];

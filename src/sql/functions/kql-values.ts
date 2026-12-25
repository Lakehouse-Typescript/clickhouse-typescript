import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { dateTime64PrecisionOf, timeZoneOf, type DataType } from '../../storage/types.js';
import type { Expression } from '../ast.js';
import type { FunctionContext } from './registry.js';
import { integerType, isFloat, plainBigInt, plainNumber } from './support.js';

const SECOND = 1_000_000_000n;
/** Nanoseconds of each interval kind. Months and longer kinds have the average length of a Gregorian year. */
const NANOSECONDS: Readonly<Record<string, bigint>> = {
  Nanosecond: 1n, Microsecond: 1000n, Millisecond: 1_000_000n, Second: SECOND, Minute: 60n * SECOND, Hour: 3600n * SECOND,
  Day: 86_400n * SECOND, Week: 604_800n * SECOND, Month: 2_629_746n * SECOND, Quarter: 7_889_238n * SECOND,
  Year: 31_556_952n * SECOND,
};
export const DAY_NANOSECONDS = NANOSECONDS['Day']!;
export const TIMESPAN = 'IntervalNanosecond' as DataType;

/** The kind of an interval type, for example `Hour`. */
export function intervalKind(type: DataType): string | undefined {
  const kind = type.startsWith('Interval') ? type.slice('Interval'.length) : '';
  return Object.hasOwn(NANOSECONDS, kind) ? kind : undefined;
}

export function hasFixedLength(kind: string): boolean {
  return kind !== 'Month' && kind !== 'Quarter' && kind !== 'Year';
}

export function intervalNanoseconds(value: unknown, kind: string): bigint {
  return BigInt.asIntN(64, plainBigInt(value) * NANOSECONDS[kind]!);
}

export function isNumber(type: DataType): boolean {
  return integerType(type) !== undefined || isFloat(type) || decimalTypeInfo(type) !== undefined;
}

export function isDateTime(type: DataType): boolean {
  return type === 'DateTime' || type.startsWith('DateTime(') || isDateTime64(type);
}

export function isDateTime64(type: DataType): boolean {
  return type.startsWith('DateTime64');
}

export function isDateOrDateTime(type: DataType): boolean {
  return type === 'Date' || type === 'Date32' || isDateTime(type);
}

export function divideDown(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return quotient * divisor !== value && value < 0n !== divisor < 0n ? quotient - 1n : quotient;
}

export function divisionByZero(): ClickHouseError {
  return new ClickHouseError('ILLEGAL_DIVISION', 'Division by zero');
}

export const column = (name: string): Expression => ({ kind: 'identifier', name });
export const operation = (left: Expression, operator: string, right: Expression): Expression =>
  ({ kind: 'binary', operator, left, right });
export const call = (name: string, ...args: Expression[]): Expression => ({ kind: 'function', name, arguments: args });

export interface TypedOperation {
  readonly type: DataType;
  readonly evaluate: (...values: unknown[]) => unknown;
}

/** Gives the engine's plain errors the codes of the real server. */
function operationError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { message } = error;
  const types = /^Cannot apply \* to (.+) and (.+)$/.exec(message);
  if (types !== null) {
    return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Illegal types ${types[1]} and ${types[2]} of arguments of function multiply`);
  }
  if (message.startsWith("Decimal result's scale is less")) return new ClickHouseError('ARGUMENT_OUT_OF_BOUND', message);
  return message.startsWith('Division of minimal signed number') ? new ClickHouseError('ILLEGAL_DIVISION', message) : error;
}

/** Prepares an expression over the columns `a`, `b` and `c`. */
export function prepareOperation(expression: Expression, types: readonly DataType[], context: FunctionContext): TypedOperation {
  const names = ['a', 'b', 'c'].slice(0, types.length);
  const checked = <T>(run: () => T): T => {
    try {
      return run();
    } catch (error) {
      throw operationError(error);
    }
  };
  const prepared = checked(() => context.expression(expression, new Map(names.map((name, index) => [name, types[index]!]))));
  return {
    type: prepared.type,
    evaluate: (...values) =>
      checked(() => prepared.evaluate([Object.fromEntries(names.map((name, index) => [name, values[index]]))])),
  };
}

/** Prepares the conversion of a date or datetime to nanoseconds since the epoch, and back to the type of the result. */
export function dateTimeNanoseconds(type: DataType, context: FunctionContext): {
  readonly type: DataType;
  readonly read: (value: unknown) => bigint;
  readonly write: (nanoseconds: bigint) => bigint;
} {
  const zone = timeZoneOf(type);
  const own = isDateTime64(type) ? dateTime64PrecisionOf(type) ?? 3 : 0;
  // A KQL datetime counts ticks of 100 nanoseconds.
  const scale = Math.max(7, own);
  const target = `DateTime64(${scale}${zone === undefined ? '' : `, '${zone}'`})` as DataType;
  const factor = 10n ** BigInt(9 - scale);
  const widen = 10n ** BigInt(9 - own);
  const convert = context.cast(type, target);
  return {
    type: target,
    read: isDateTime(type) ? (value) => plainBigInt(value) * widen : (value) => plainBigInt(convert(value)) * factor,
    write: (nanoseconds) => divideDown(nanoseconds, factor),
  };
}

/**
 * Multiplies an integer by a float like a CPU with 80-bit registers does, and cuts the fraction off.
 * Returns `undefined` when the result is not a 64-bit integer.
 */
function scaleByFloat(value: bigint, factor: number): bigint | undefined {
  if (!Number.isFinite(factor)) return undefined;
  let mantissa = Math.abs(factor);
  let exponent = 0;
  while (mantissa !== 0 && !Number.isInteger(mantissa)) { mantissa *= 2; exponent -= 1; }
  let product = (value < 0n ? -value : value) * BigInt(mantissa);
  const extra = product.toString(2).length - 64;
  if (extra > 0) {
    const unit = 1n << BigInt(extra);
    const rest = product & unit - 1n;
    product >>= BigInt(extra);
    if (rest * 2n > unit || rest * 2n === unit && (product & 1n) === 1n) product += 1n;
    exponent += extra;
  }
  const magnitude = exponent >= 0 ? product << BigInt(exponent) : product >> BigInt(-exponent);
  return value < 0n !== factor < 0 ? -magnitude : magnitude;
}

/** Prepares `interval * number`. */
export function intervalScaler(type: DataType, context: FunctionContext): (interval: bigint, factor: unknown) => bigint {
  const decimal = decimalTypeInfo(type);
  const divisor = 10n ** BigInt(decimal?.scale ?? 0);
  const multiply = isFloat(type)
    ? (interval: bigint, factor: unknown): bigint | undefined => scaleByFloat(interval, plainNumber(factor))
    : (interval: bigint, factor: unknown): bigint => interval * plainBigInt(factor) / divisor;
  return (interval, factor) => {
    const result = multiply(interval, factor);
    if (result === undefined || BigInt.asIntN(64, result) !== result) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Function ${context.name} result does not fit a timespan`);
    }
    return result;
  };
}

/** Reads `[-][d.]hh:mm:ss[.fffffff]`, or returns NULL. Each part can have any number of digits. */
export function parseTimespan(text: string): bigint | null {
  const match = /^([+-]?)(?:(\d+)\.)?(\d+):(\d+):(\d+)(?:\.(\d*))?$/.exec(text);
  const days = /^([+-]?)(\d+)\.?$/.exec(text);
  if (match === null && (days === null || !text.endsWith('.'))) return null;
  const ticks = match === null ? BigInt(days![2]!) * 864_000_000_000n :
    (((BigInt(match[2] ?? 0) * 24n + BigInt(match[3]!)) * 60n + BigInt(match[4]!)) * 60n + BigInt(match[5]!)) * 10_000_000n +
      BigInt((match[6] ?? '').slice(0, 7).padEnd(7, '0'));
  const nanoseconds = ticks * ((match ?? days!)[1] === '-' ? -100n : 100n);
  return BigInt.asIntN(64, nanoseconds) === nanoseconds ? nanoseconds : null;
}

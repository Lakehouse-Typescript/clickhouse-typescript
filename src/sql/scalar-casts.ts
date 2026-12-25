import { ClickHouseError } from '../error-definitions.js';
import { roundBFloat16 } from '../storage/bfloat16.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { enumCodeForValue, enumLabelForValue } from '../storage/enums.js';
import { quietFloatNaN } from '../storage/float-bits.js';
import { intervalKindOf } from '../storage/interval.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import { time64PrecisionOf } from '../storage/time-value.js';
import {
  dateTime64PrecisionOf, dateToDateTimeSeconds, timeZoneOf, timeZoneOffsetAt, type DataType,
} from '../storage/types.js';
import { decimalToDecimal, floatToDecimal, integerToDecimal, type FloatTypeName } from './decimal-casts.js';
import { floatToWideInteger } from './float-to-wide-integer.js';
import { integerToFloat32, wideIntegerToFloat64 } from '../storage/integer-to-float.js';

/** What an accurate conversion returns for a value that the target type cannot hold. */
export const CONVERSION_FAILED = Symbol('conversion failed');

const SECONDS_PER_DAY = 86_400;
const MAX_DAY = 65_535;
const MAX_SECONDS = 4_294_967_295;
const FIRST_EXTENDED_DAY = -719_528;
const LAST_EXTENDED_DAY = 2_932_896;
const FIRST_EXTENDED_SECOND = -62_167_219_200n;
const LAST_EXTENDED_SECOND = 253_402_300_799n;
const MAX_TIME_SECONDS = 3_599_999n;
const MAPPED_IPV4 = 0xffffn << 32n;

type AddressKind = 'uuid' | 'ipv4' | 'ipv6';

/** A type of a value that is neither text nor made of other values. */
type Scalar =
  | { readonly kind: 'integer'; readonly signed: boolean; readonly width: number; readonly special?: 'bool' | 'interval' | 'enum' }
  | { readonly kind: 'float'; readonly name: FloatTypeName }
  | { readonly kind: 'decimal'; readonly scale: number; readonly width: number }
  /** Days. */
  | { readonly kind: 'date'; readonly extended: boolean }
  /** Seconds since 1970 or, for `time`, since midnight, in units of 10^-scale. */
  | { readonly kind: 'datetime' | 'time'; readonly scale: number | undefined; readonly zone: string | undefined }
  | { readonly kind: AddressKind }
  | { readonly kind: 'fixed' };

function scalarOf(type: DataType): Scalar | undefined {
  const integer = /^(U?)Int(8|16|32|64|128|256|512)$/.exec(type);
  if (integer !== null) return { kind: 'integer', signed: integer[1] === '', width: Number(integer[2]) };
  switch (type) {
    case 'Bool': return { kind: 'integer', signed: false, width: 8, special: 'bool' };
    case 'Float32': return { kind: 'float', name: 'Float32' };
    case 'Float64': return { kind: 'float', name: 'Float64' };
    case 'BFloat16': return { kind: 'float', name: 'BFloat16' };
    case 'Date': return { kind: 'date', extended: false };
    case 'Date32': return { kind: 'date', extended: true };
    case 'Time': return { kind: 'time', scale: undefined, zone: undefined };
    case 'UUID': return { kind: 'uuid' };
    case 'IPv4': return { kind: 'ipv4' };
    case 'IPv6': return { kind: 'ipv6' };
  }
  if (intervalKindOf(type) !== undefined) return { kind: 'integer', signed: true, width: 64, special: 'interval' };
  if (/^Enum(?:8|16)\(/.test(type)) return { kind: 'integer', signed: true, width: type.startsWith('Enum8') ? 8 : 16, special: 'enum' };
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return { kind: 'decimal', scale: decimal.scale, width: decimal.width };
  const precision = dateTime64PrecisionOf(type);
  if (precision !== undefined) return { kind: 'datetime', scale: precision, zone: timeZoneOf(type) };
  if (type === 'DateTime' || type.startsWith('DateTime(')) return { kind: 'datetime', scale: undefined, zone: timeZoneOf(type) };
  const timePrecision = time64PrecisionOf(type);
  if (timePrecision !== undefined) return { kind: 'time', scale: timePrecision, zone: undefined };
  return isFixedStringDataType(type) ? { kind: 'fixed' } : undefined;
}

const isAddress = (scalar: Scalar): scalar is { kind: AddressKind } =>
  scalar.kind === 'uuid' || scalar.kind === 'ipv4' || scalar.kind === 'ipv6';
const isNumber = (scalar: Scalar): boolean =>
  scalar.kind === 'float' || scalar.kind === 'integer' && (scalar.special === undefined || scalar.special === 'bool');
/** DateTime64 and Time64, which are Decimals inside. */
const isPrecise = (scalar: Scalar): boolean => (scalar.kind === 'datetime' || scalar.kind === 'time') && scalar.scale !== undefined;

const notSupported = (source: DataType, target: DataType): ClickHouseError =>
  new ClickHouseError('NOT_IMPLEMENTED', `Conversion from ${source} to ${target} is not supported`);
const cannotConvert = (source: DataType, target: DataType): ClickHouseError =>
  new ClickHouseError('CANNOT_CONVERT_TYPE', `Conversion from ${source} to ${target} is not supported`);
const illegalColumn = (source: DataType, target: DataType): ClickHouseError =>
  new ClickHouseError('ILLEGAL_COLUMN', `Illegal column ${source} of first argument of function to${target}`);

/** Why no value of one type can become the other. `'failed'` means that an accurate conversion gives no value instead of an error. */
function refusal(source: DataType, target: DataType, from: Scalar, to: Scalar, accurate: boolean): ClickHouseError | 'failed' | undefined {
  const orFailed = (error: ClickHouseError): ClickHouseError | 'failed' => accurate ? 'failed' : error;
  switch (to.kind) {
    case 'integer':
      if (to.special === 'bool') return undefined;
      if (to.special === 'interval') {
        if (from.kind === 'decimal') {
          return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${source} of argument of function to${target}`);
        }
        if (isPrecise(from)) return new ClickHouseError('CANNOT_CONVERT_TYPE', 'Unsupported data type in conversion function');
        return isAddress(from) ? notSupported(source, target) : undefined;
      }
      if (to.special === 'enum') {
        const known = isNumber(from) && (from.kind === 'integer' ? from.width <= 64 : source !== 'BFloat16');
        return known ? undefined : orFailed(cannotConvert(source, target));
      }
      if (!isAddress(from)) return undefined;
      if (from.kind === 'ipv4') return to.signed || to.width < 32 ? notSupported(source, target) : undefined;
      return target === 'UInt128' ? undefined : notSupported(source, target);
    case 'float':
      return isAddress(from) ? notSupported(source, target) : undefined;
    case 'date': case 'datetime': case 'time':
      if (isPrecise(to)) {
        return isAddress(from) || from.kind === 'integer' && (from.special === 'interval' || from.special === 'enum')
          ? orFailed(cannotConvert(source, target)) : undefined;
      }
      if (from.kind === 'decimal') return illegalColumn(source, target);
      return isAddress(from) ? notSupported(source, target) : undefined;
    case 'decimal':
      if (source === 'BFloat16') return notSupported(source, target);
      if (from.kind === 'date' || (from.kind === 'datetime' || from.kind === 'time') && from.scale === undefined) {
        return illegalColumn(source, target);
      }
      return isAddress(from) || from.kind === 'integer' && (from.width > 64 || from.special === 'interval' || from.special === 'enum')
        ? orFailed(cannotConvert(source, target)) : undefined;
    case 'fixed':
      return from.kind === 'integer' && (from.special === 'bool' || from.special === 'enum') ? undefined
        : new ClickHouseError('NOT_IMPLEMENTED', 'CAST AS FixedString is only implemented for types String and FixedString');
    case 'uuid': case 'ipv4': case 'ipv6': {
      if (from.kind === 'decimal') return illegalColumn(source, target);
      if (accurate && isNumber(from)) return 'failed';
      if (isAddress(from)) return from.kind === to.kind || to.kind !== 'uuid' && from.kind !== 'uuid' ? undefined : notSupported(source, target);
      if (to.kind === 'ipv4' && isNumber(from) && from.kind === 'integer' && !from.signed && from.width <= 64) return undefined;
      return to.kind === 'ipv6' && source === 'UInt128' ? undefined : notSupported(source, target);
    }
  }
}

const floorDivide = (value: bigint, divisor: bigint): bigint =>
  value >= 0n ? value / divisor : -((-value + divisor - 1n) / divisor);
const wrapInteger = (value: bigint, signed: boolean, width: number): number | bigint => {
  const result = signed ? BigInt.asIntN(width, value) : BigInt.asUintN(width, value);
  return width >= 64 ? result : Number(result);
};
const fitsInteger = (value: bigint, signed: boolean, width: number): boolean =>
  (signed ? BigInt.asIntN(width, value) : BigInt.asUintN(width, value)) === value;
const localDay = (seconds: number, zone?: string): number =>
  Math.floor((seconds + timeZoneOffsetAt(seconds, zone)) / SECONDS_PER_DAY);
const localTimeOfDay = (seconds: number, zone?: string): number => {
  const time = (seconds + timeZoneOffsetAt(seconds, zone)) % SECONDS_PER_DAY;
  return time < 0 ? time + SECONDS_PER_DAY : time;
};

/** The start of a day. A Date has no moment before 1970, so its first day starts later in zones east of Greenwich. */
export function daySeconds(day: number, extended: boolean, zone?: string): number {
  const seconds = dateToDateTimeSeconds(day, zone);
  if (extended || seconds >= 0) return seconds;
  const first = dateToDateTimeSeconds(0, zone);
  return Math.max(seconds, first < 0 ? dateToDateTimeSeconds(1, zone) : first);
}

/** What a CPU makes of a float: the smallest integer when it is out of range. */
function floatToInteger(value: number, signed: boolean, width: number, source: FloatTypeName): bigint {
  if (width >= 128) return floatToWideInteger(value, source);
  const whole = Math.trunc(value);
  if (signed ? width <= 32 : width <= 16) return Math.abs(whole) <= 2 ** 31 && whole !== 2 ** 31 ? BigInt(whole) : -(1n << 31n);
  if (whole >= -(2 ** 63) && whole < 2 ** 63) return BigInt(whole);
  return !signed && width === 64 && whole > 0 && whole < 2 ** 64 ? BigInt(whole) : -(1n << 63n);
}

function notFinite(): ClickHouseError {
  return new ClickHouseError('CANNOT_CONVERT_TYPE', 'Unexpected inf or nan to integer conversion');
}

/** The limits of DateTime64 and Time64 in ticks. */
function tickLimits(kind: 'datetime' | 'time', scale: bigint): readonly [bigint, bigint] {
  if (kind === 'time') return [-(MAX_TIME_SECONDS * scale + scale - 1n), MAX_TIME_SECONDS * scale + scale - 1n];
  const [first, last] = [FIRST_EXTENDED_SECOND * scale, LAST_EXTENDED_SECOND * scale + scale - 1n];
  return [first < -(1n << 63n) ? -(1n << 63n) : first, last >= 1n << 63n ? (1n << 63n) - 1n : last];
}

type Convert = (value: unknown) => unknown;

/** The whole number that a source is for a target that counts: a day, a second or an integer. */
function integerReader(from: Scalar, source: DataType): (value: unknown) => bigint {
  if (from.kind === 'integer' && from.special === 'enum') return (value) => BigInt(enumCodeForValue(source, value));
  if (from.kind === 'ipv4') return (value) => (value as bigint) & 0xffff_ffffn;
  if ('scale' in from && from.scale !== undefined) {
    const divisor = 10n ** BigInt(from.scale);
    return (value) => (value as bigint) / divisor;
  }
  // The halves of a stored UUID are in the opposite order.
  if (from.kind === 'uuid') return (value) => BigInt.asUintN(64, value as bigint) << 64n | (value as bigint) >> 64n;
  return (value) => BigInt(value as number | bigint | boolean);
}

function toInteger(from: Scalar, to: Extract<Scalar, { kind: 'integer' }>, source: DataType, accurate: boolean): Convert {
  const { signed, width } = to;
  if (from.kind === 'float') {
    return (value) => {
      const number = value as number;
      if (!Number.isFinite(number)) {
        if (accurate && to.special === undefined) return CONVERSION_FAILED;
        throw notFinite();
      }
      if (accurate && to.special === undefined) {
        return Number.isInteger(number) && fitsInteger(BigInt(number), signed, width)
          ? wrapInteger(BigInt(number), signed, width) : CONVERSION_FAILED;
      }
      return wrapInteger(floatToInteger(number, signed, width, from.name), signed, width);
    };
  }
  const read = integerReader(from, source);
  const checked = from.kind === 'decimal' || isPrecise(from);
  const exact = accurate && isNumber(from) && to.special === undefined;
  return (value) => {
    const integer = read(value);
    if ((checked || exact) && !fitsInteger(integer, signed, width)) {
      if (exact) return CONVERSION_FAILED;
      throw new ClickHouseError('DECIMAL_OVERFLOW', 'Convert overflow');
    }
    return wrapInteger(integer, signed, width);
  };
}

function toFloat(from: Scalar, name: FloatTypeName, source: DataType, accurate: boolean): Convert {
  const round = name === 'Float32' ? Math.fround : name === 'BFloat16' ? roundBFloat16 : quietFloatNaN;
  const same = (number: number): number | typeof CONVERSION_FAILED => {
    const result = round(number);
    return accurate && result !== number && !Number.isNaN(number) ? CONVERSION_FAILED : result;
  };
  if (from.kind === 'float') return from.name === name ? (value) => value : (value) => same(value as number);
  if ('scale' in from && from.scale !== undefined) {
    const divisor = Number(10n ** BigInt(from.scale));
    const wide = from.kind === 'decimal' && from.width >= 128;
    return (value) => round((wide ? wideIntegerToFloat64(value as bigint) : Number(value)) / divisor);
  }
  const read = integerReader(from, source);
  const exact = accurate && isNumber(from);
  const wide = from.kind === 'integer' && from.width >= 128;
  return (value) => {
    const integer = read(value);
    let result = name === 'Float64' ? wide ? wideIntegerToFloat64(integer) : Number(integer) : integerToFloat32(integer, wide);
    if (name === 'BFloat16') result = roundBFloat16(result);
    return exact && (!Number.isFinite(result) || BigInt(result) !== integer) ? CONVERSION_FAILED : result;
  };
}

/** What `date_time_overflow_behavior` asks for. By default a number is limited, but a day or a moment loses its upper bits. */
export type DateTimeOverflow = 'ignore' | 'saturate' | 'throw';

export function outOfBounds(value: unknown, type: string): ClickHouseError {
  const name = type.endsWith('32') || type.endsWith('64') ? 'Timestamp value' : 'Value';
  return new ClickHouseError('VALUE_IS_OUT_OF_RANGE_OF_DATA_TYPE', `${name} ${String(value)} is out of bounds of type ${type}`);
}

/** Puts a day into the 16 bits of a Date. */
function limitedDay(day: number, value: unknown, overflow: DateTimeOverflow): number {
  if (day >= 0 && day <= MAX_DAY || overflow === 'ignore') return day & MAX_DAY;
  if (overflow === 'throw') throw outOfBounds(value, 'Date');
  return day < 0 ? 0 : MAX_DAY;
}

/** Puts seconds into the 32 bits of a DateTime. */
function limitedSeconds(seconds: number, value: unknown, overflow: DateTimeOverflow): number {
  if (seconds >= 0 && seconds <= MAX_SECONDS) return seconds;
  if (overflow === 'throw') throw outOfBounds(value, 'DateTime');
  return overflow === 'ignore' ? Number(BigInt.asUintN(32, BigInt(seconds))) : seconds < 0 ? 0 : MAX_SECONDS;
}

/** Reads a number as a day or, when it is too large for one, as a second. */
function toDate(from: Scalar, extended: boolean, source: DataType, accurate: boolean, overflow: DateTimeOverflow): Convert {
  if (from.kind === 'date') return extended ? (value) => value : (value) => limitedDay(value as number, value, overflow);
  if (from.kind === 'datetime' || from.kind === 'time') {
    const divisor = 10n ** BigInt(from.scale ?? 0);
    const { kind, zone } = from;
    return (value) => {
      const ticks = BigInt(value as number | bigint);
      if (accurate && kind === 'time' && (ticks % (divisor * BigInt(SECONDS_PER_DAY)) !== 0n || !extended && ticks < 0n)) return CONVERSION_FAILED;
      const seconds = Number(floorDivide(ticks, divisor));
      const day = kind === 'time' ? Math.floor(seconds / SECONDS_PER_DAY) : localDay(seconds, zone);
      return extended ? day : limitedDay(day, seconds, overflow);
    };
  }
  const [firstDay, lastDay] = extended ? [FIRST_EXTENDED_DAY, LAST_EXTENDED_DAY] : [0, MAX_DAY];
  const lastSecond = extended ? Number(LAST_EXTENDED_SECOND) : MAX_SECONDS;
  const exact = accurate && isNumber(from);
  const read = from.kind === 'float' ? undefined : integerReader(from, source);
  return (value) => {
    let number: number;
    if (read === undefined) {
      number = value as number;
      if (exact && !Number.isInteger(number)) return CONVERSION_FAILED;
      if (!extended && !Number.isFinite(number)) throw notFinite();
      if (Number.isNaN(number)) return firstDay;
      if (number === Infinity) return lastDay;
      // The fraction counts when the number is too large for a day.
      if (number > lastDay && number < lastDay + 1) return localDay(lastDay);
      number = Math.trunc(number);
    } else number = Number(read(value));
    if (exact && (number < firstDay || number > lastSecond)) return CONVERSION_FAILED;
    if (overflow === 'throw' && (number < firstDay || number > lastSecond)) throw outOfBounds(value, extended ? 'Date32' : 'Date');
    if (number < firstDay) return firstDay;
    return number <= lastDay ? number + 0 : Math.min(lastDay, localDay(Math.min(number, lastSecond)));
  };
}

/** Seconds of a day, a moment or a time as another moment or time. */
function toSeconds(
  from: Scalar, to: Extract<Scalar, { kind: 'datetime' | 'time' }>, source: DataType, accurate: boolean, overflow: DateTimeOverflow,
): Convert {
  const moment = to.kind === 'datetime';
  if (from.kind === 'date') {
    return moment ? (value) => limitedSeconds(daySeconds(value as number, from.extended, to.zone), value, overflow) : () => 0;
  }
  const [first, last] = moment ? [0, MAX_SECONDS] : [-Number(MAX_TIME_SECONDS), Number(MAX_TIME_SECONDS)];
  if (from.kind === 'datetime' || from.kind === 'time') {
    const divisor = 10n ** BigInt(from.scale ?? 0);
    const { kind, zone } = from;
    return (value) => {
      const ticks = BigInt(value as number | bigint);
      const seconds = Number(floorDivide(ticks, divisor));
      if (kind === 'datetime') return moment ? limitedSeconds(seconds, seconds, overflow) : localTimeOfDay(seconds, zone);
      if (accurate && (ticks % divisor !== 0n || seconds < first)) return CONVERSION_FAILED;
      return moment ? limitedSeconds(seconds, seconds, overflow) : seconds;
    };
  }
  const exact = accurate && isNumber(from);
  const read = from.kind === 'float' ? undefined : integerReader(from, source);
  return (value) => {
    const number = read === undefined ? value as number : Number(read(value));
    if (exact && (!Number.isInteger(number) || number < first || number > last)) return CONVERSION_FAILED;
    if (!Number.isFinite(number)) throw notFinite();
    if (overflow === 'throw' && moment && (number < first || number > last)) throw outOfBounds(value, 'DateTime');
    return Math.min(last, Math.max(first, Math.trunc(number))) + 0;
  };
}

function toTicks(
  from: Scalar, to: Extract<Scalar, { kind: 'datetime' | 'time' }>, scale: number, accurate: boolean, overflow: DateTimeOverflow,
): Convert {
  const unit = 10n ** BigInt(scale);
  const [first, last] = tickLimits(to.kind, unit);
  const limited = (ticks: bigint): bigint | typeof CONVERSION_FAILED => {
    if (ticks >= first && ticks <= last) return ticks;
    if (accurate) return CONVERSION_FAILED;
    if (overflow === 'throw' && to.kind === 'datetime') throw outOfBounds(ticks / unit, 'DateTime64');
    return ticks < first ? first : last;
  };
  const rescale = (ticks: bigint, sourceScale: number): bigint =>
    scale >= sourceScale ? ticks * 10n ** BigInt(scale - sourceScale) : ticks / 10n ** BigInt(sourceScale - scale);
  const moment = to.kind === 'datetime';
  switch (from.kind) {
    case 'date':
      return moment ? (value) => limited(BigInt(daySeconds(value as number, from.extended, to.zone)) * unit) : () => 0n;
    case 'datetime': case 'time': {
      const sourceScale = from.scale ?? 0;
      const sourceUnit = 10n ** BigInt(sourceScale);
      const lost = 10n ** BigInt(Math.max(0, sourceScale - scale));
      // Only a Time and the time of a moment have to be exact.
      const exact = accurate && (from.kind === 'time' || !moment);
      return (value) => {
        let ticks = BigInt(value as number | bigint);
        if (exact && ticks % lost !== 0n) return CONVERSION_FAILED;
        if (from.kind === 'datetime' && !moment) {
          const seconds = floorDivide(ticks, sourceUnit);
          ticks = BigInt(localTimeOfDay(Number(seconds), from.zone)) * sourceUnit + ticks - seconds * sourceUnit;
        }
        return limited(rescale(ticks, sourceScale));
      };
    }
    case 'decimal': return (value) => limited(rescale(value as bigint, from.scale));
    case 'float': {
      const multiplier = Number(unit);
      const single = from.name !== 'Float64';
      return (value) => {
        const number = value as number;
        if (accurate && !Number.isFinite(number)) return CONVERSION_FAILED;
        if (Number.isNaN(number)) {
          throw new ClickHouseError('DECIMAL_OVERFLOW',
            `${moment ? 'DateTime64' : 'Time64'} convert overflow. Cannot convert infinity or NaN to decimal`);
        }
        const ticks = single ? Math.fround(number * Math.fround(multiplier)) : number * multiplier;
        if (Number.isFinite(ticks)) return limited(BigInt(Math.trunc(ticks)));
        return accurate ? CONVERSION_FAILED : ticks > 0 ? last : first;
      };
    }
    default: return (value) => limited(BigInt(value as number | bigint | boolean) * unit);
  }
}

function toDecimal(from: Scalar, target: DataType, accurate: boolean): Convert {
  const info = decimalTypeInfo(target)!;
  const convert: Convert = from.kind === 'float' ? (value) => floatToDecimal(value as number, from.name, info)
    : 'scale' in from ? (value) => decimalToDecimal(value as bigint, from.scale ?? 0, info)
      : (value) => integerToDecimal(BigInt(value as number | bigint | boolean), info);
  if (!accurate) return convert;
  return (value) => {
    try {
      return convert(value);
    } catch (error) {
      if (error instanceof ClickHouseError && error.errorName === 'DECIMAL_OVERFLOW') return CONVERSION_FAILED;
      throw error;
    }
  };
}

function toAddress(from: Scalar, to: AddressKind, accurate: boolean): Convert {
  if (from.kind === to || to === 'ipv6') return (value) => typeof value === 'bigint' ? value : BigInt(value as number);
  if (from.kind === 'integer') return (value) => MAPPED_IPV4 | BigInt(value as number | bigint | boolean) & 0xffff_ffffn;
  return (value) => {
    if ((value as bigint) >> 32n === 0xffffn) return value;
    if (accurate) return CONVERSION_FAILED;
    throw new ClickHouseError('CANNOT_CONVERT_TYPE', 'The IPv6 address is not in IPv4 mapping block');
  };
}

/**
 * Prepares the conversion of a value that is not NULL to another type with the rules of CAST or, with `accurate`, of accurateCast.
 * Returns `undefined` when one of the types is text or is made of other values, or when both types are the same kind of Enum or interval.
 * An Enum becomes its code.
 */
export function scalarCast(
  source: DataType, target: DataType, accurate: boolean, overflow: DateTimeOverflow = 'ignore',
): Convert | undefined {
  const from = scalarOf(source);
  const to = scalarOf(target);
  if (from === undefined || to === undefined || from.kind === 'fixed') return undefined;
  if (from.kind === 'integer' && to.kind === 'integer' && from.special === to.special &&
      (from.special === 'enum' || from.special === 'interval')) return undefined;
  const refused = refusal(source, target, from, to, accurate);
  if (refused === 'failed') return () => CONVERSION_FAILED;
  if (refused !== undefined) throw refused;
  switch (to.kind) {
    case 'integer':
      if (to.special === 'bool') {
        if (from.kind === 'float') return (value) => value !== 0;
        if (from.kind === 'integer' && from.special === 'enum') return (value) => enumCodeForValue(source, value) !== 0;
        return from.kind === 'ipv4' ? (value) => ((value as bigint) & 0xffff_ffffn) !== 0n : (value) => Boolean(value);
      }
      if (to.special === 'enum') return (value) => enumCodeForValue(target, Number.isNaN(value) ? 0 : typeof value === 'boolean' ? Number(value) : value);
      return toInteger(from, to, source, accurate);
    case 'float': return toFloat(from, to.name, source, accurate);
    case 'decimal': return toDecimal(from, target, accurate);
    case 'date': return toDate(from, to.extended, source, accurate, overflow);
    case 'datetime': case 'time':
      return to.scale === undefined ? toSeconds(from, to, source, accurate, overflow) : toTicks(from, to, to.scale, accurate, overflow);
    case 'fixed':
      return from.kind === 'integer' && from.special === 'bool' ? (value) => Boolean(value) ? 'true' : 'false'
        : (value) => enumLabelForValue(source, value);
    default: return toAddress(from, to.kind, accurate);
  }
}

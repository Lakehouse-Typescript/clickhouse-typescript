import { ClickHouseError } from '../error-definitions.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { enumTypeInfo } from '../storage/enums.js';
import { fixedStringLength } from '../storage/fixed-string.js';
import { time64PrecisionOf } from '../storage/time-value.js';
import { memoizeByText } from '../storage/memoize.js';
import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, isArrayDataType, isDynamicValue, isMapDataType, isNullableDataType,
  isTupleDataType, mapKeyValueDataTypes, normalizeValue, tupleFields, type DataType,
} from '../storage/types.js';
import { comparisonKind, plainType, readConstantText, type ComparisonKind } from './comparison-types.js';

/** Marks a constant that no value of the type can equal, such as 1.5 for an integer. */
export const NEVER_EQUAL = Symbol('neverEqual');

export type CastValue = (value: unknown, source: DataType, target: DataType) => unknown;

const INTEGER_RANGE = /^(U?)Int(\d+)$/;

function mismatch(target: DataType, source: DataType): ClickHouseError {
  return new ClickHouseError('TYPE_MISMATCH', `Type mismatch in IN or VALUES section. Expected: ${target}. Got: ${source}`);
}

/** The number that ClickHouse stores for a value, for types that it stores as a plain number. */
function storedNumber(value: unknown, type: DataType, kind: ComparisonKind): number | bigint | undefined {
  switch (kind) {
    case 'unsigned': case 'signed': case 'Date': case 'DateTime': case 'interval': case 'Time':
      return typeof value === 'number' || typeof value === 'bigint' ? value : Number(value);
    case 'float': return Number(value);
    case 'Bool': return value === true || value === 1 || value === 1n ? 1 : 0;
    case 'enum': return typeof value === 'string' ? enumTypeInfo(type)?.byName.get(value) : Number(value);
    default: return undefined;
  }
}

/** A value with decimal places as an integer and its number of places. */
function scaledNumber(value: unknown, type: DataType, kind: ComparisonKind): { readonly value: bigint; readonly scale: number } | undefined {
  const scale = kind === 'decimal' ? decimalTypeInfo(type)?.scale
    : kind === 'DateTime64' ? dateTime64PrecisionOf(type) ?? 3 : kind === 'Time64' ? time64PrecisionOf(type) ?? 3 : undefined;
  return scale === undefined || typeof value !== 'bigint' ? undefined : { value, scale };
}

function wholeNumber(value: number | bigint): bigint | undefined {
  return typeof value === 'bigint' ? value : Number.isInteger(value) ? BigInt(value) : undefined;
}

function toInteger(value: number | bigint, type: DataType): number | bigint | typeof NEVER_EQUAL {
  const match = INTEGER_RANGE.exec(baseDataType(type));
  const whole = wholeNumber(value);
  if (match === null || whole === undefined) return NEVER_EQUAL;
  const bits = Number(match[2]);
  if ((match[1] === 'U' ? BigInt.asUintN(bits, whole) : BigInt.asIntN(bits, whole)) !== whole) return NEVER_EQUAL;
  return bits >= 64 ? whole : Number(whole);
}

function toFloat(value: number | bigint, type: DataType): number | typeof NEVER_EQUAL {
  const float = Number(value);
  if (typeof value === 'bigint' && BigInt(float) !== value) return NEVER_EQUAL;
  return baseDataType(type) === 'Float32' && !Number.isNaN(float) && Math.fround(float) !== float ? NEVER_EQUAL : float;
}

/** Gives a number the decimal places of the target type. A number that needs more places never matches. */
function toScaled(value: number | bigint, scale: number): bigint | typeof NEVER_EQUAL {
  if (typeof value === 'bigint') return value * 10n ** BigInt(scale);
  if (!Number.isFinite(value)) return NEVER_EQUAL;
  const scaled = Math.round(value * 10 ** scale);
  return scaled / 10 ** scale === value ? BigInt(scaled) : NEVER_EQUAL;
}

function rescale(value: bigint, from: number, to: number, exact: boolean): bigint | typeof NEVER_EQUAL {
  if (to >= from) return value * 10n ** BigInt(to - from);
  const divisor = 10n ** BigInt(from - to);
  return exact && value % divisor !== 0n ? NEVER_EQUAL : value / divisor;
}

function toText(value: unknown, source: DataType, kind: ComparisonKind): string | undefined {
  if (kind === 'Bool') return value === true || value === 1 ? 'true' : 'false';
  if (kind === 'enum') return typeof value === 'string' ? value : enumTypeInfo(source)?.byValue.get(Number(value));
  const number = storedNumber(value, source, kind);
  return number === undefined ? undefined : String(number);
}

function toFixedText(value: unknown, source: DataType, kind: ComparisonKind, target: DataType): unknown {
  const text = value instanceof Uint8Array ? Buffer.from(value) : Buffer.from(typeof value === 'string' ? value : toText(value, source, kind) ?? String(value));
  if (text.length > (fixedStringLength(target) ?? 0)) {
    throw new ClickHouseError('TOO_LARGE_STRING_SIZE', 'Too large string for FixedString column');
  }
  return normalizeValue(target, value instanceof Uint8Array ? value : text.toString('utf8'));
}

function toEnum(value: unknown, source: DataType, kind: ComparisonKind, target: DataType): unknown {
  const info = enumTypeInfo(target)!;
  if (kind === 'text') {
    const text = value instanceof Uint8Array ? Buffer.from(value).toString('utf8').replace(/\0+$/, '') : String(value);
    return info.byName.has(text) ? text : /^-?\d+$/.test(text) ? info.byValue.get(Number(text)) ?? NEVER_EQUAL : NEVER_EQUAL;
  }
  const code = storedNumber(value, source, kind);
  if (code === undefined || kind === 'float' || kind === 'Bool') throw mismatch(target, source);
  return info.byValue.get(Number(code)) ?? NEVER_EQUAL;
}

const DATE_KINDS: readonly ComparisonKind[] = ['Date', 'DateTime', 'DateTime64'];

function toDate(value: unknown, source: DataType, kind: ComparisonKind, target: DataType, targetKind: ComparisonKind, cast: CastValue): unknown {
  if (DATE_KINDS.includes(kind)) {
    if (targetKind === 'DateTime' && kind === 'DateTime64') {
      const scaled = scaledNumber(value, source, kind)!;
      if (scaled.value % 10n ** BigInt(scaled.scale) !== 0n) return NEVER_EQUAL;
    }
    if (targetKind === 'DateTime64' && kind === 'DateTime64') {
      const scaled = scaledNumber(value, source, kind)!;
      return rescale(scaled.value, scaled.scale, dateTime64PrecisionOf(target) ?? 3, true);
    }
    return cast(value, source, target);
  }
  const number = storedNumber(value, source, kind);
  if (targetKind === 'DateTime64') {
    if (kind === 'Bool') throw mismatch(target, source);
    const scale = dateTime64PrecisionOf(target) ?? 3;
    if (number !== undefined) return toScaled(number, scale);
    const scaled = scaledNumber(value, source, kind);
    if (scaled === undefined) throw mismatch(target, source);
    return rescale(scaled.value, scaled.scale, scale, true);
  }
  const allowed: readonly ComparisonKind[] = targetKind === 'Date' ? ['unsigned', 'signed', 'enum', 'interval', 'Time'] : ['unsigned', 'Time'];
  if (kind === 'Time64') return NEVER_EQUAL;
  if (number === undefined || !allowed.includes(kind)) throw mismatch(target, source);
  const [low, high] = targetKind === 'DateTime' ? [0, 0xffffffff] : baseDataType(target) === 'Date32' ? [-25567, 120529] : [0, 0xffff];
  const whole = Number(number);
  return whole >= low! && whole <= high! ? whole : NEVER_EQUAL;
}

function toDecimal(value: unknown, source: DataType, kind: ComparisonKind, target: DataType): unknown {
  const { precision, scale } = decimalTypeInfo(target)!;
  if (kind === 'Bool') throw mismatch(target, source);
  const number = storedNumber(value, source, kind);
  const scaled = number === undefined ? scaledNumber(value, source, kind) : undefined;
  if (number === undefined && scaled === undefined) throw mismatch(target, source);
  const result = number !== undefined ? toScaled(number, scale) : rescale(scaled!.value, scaled!.scale, scale, false);
  const limit = 10n ** BigInt(precision);
  if (typeof result === 'bigint' && (result >= limit || result <= -limit)) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Number is too big to place in ${target}`);
  }
  return result;
}

function fromText(value: string | Uint8Array, target: DataType, kind: ComparisonKind): unknown {
  if (kind === 'DateTime' && typeof value === 'string' && /^\d{1,4}$/.test(value)) {
    throw new ClickHouseError('CANNOT_PARSE_DATETIME', `Cannot parse DateTime: while converting '${value}' to ${target}`);
  }
  return readConstantText(value, target, 'basic');
}

const isContainer = (type: DataType): boolean => isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type);

function convertTuple(
  value: unknown, source: DataType, target: DataType, cast: CastValue, nullsMatch: boolean, top: boolean,
): unknown {
  const fields = tupleFields(target);
  if (!isTupleDataType(source)) {
    if (top) {
      if (Array.isArray(value) && value.every((item) => item === null)) return NEVER_EQUAL;
      throw new ClickHouseError('INCORRECT_ELEMENT_OF_SET', `Invalid element type in set. Expected Tuple, got ${source}`);
    }
    throw mismatch(target, source);
  }
  const sources = tupleFields(source);
  if (sources.length !== fields.length) {
    if (top) throw new ClickHouseError('INCORRECT_ELEMENT_OF_SET', `Incorrect size of tuple in set: ${sources.length} instead of ${fields.length}`);
    throw new ClickHouseError('TYPE_MISMATCH',
      `Bad size of tuple in IN or VALUES section. Expected size: ${fields.length}, actual size: ${sources.length}`);
  }
  let matches = true;
  const items = (value as readonly unknown[]).map((item, index) => {
    const converted = convertPart(item, sources[index]!.type, fields[index]!.type, cast, nullsMatch);
    if (converted === NEVER_EQUAL || converted === null && !nullsMatch && top) matches = false;
    return converted;
  });
  return matches ? items : NEVER_EQUAL;
}

/** Converts a value inside an array, tuple or map. */
function convertPart(value: unknown, source: DataType, target: DataType, cast: CastValue, nullsMatch: boolean): unknown {
  if (isDynamicValue(value)) return convertPart(value.value, value.type as DataType, target, cast, nullsMatch);
  return value === null ? isNullableDataType(target) || target.startsWith('LowCardinality(Nullable(') ? null : NEVER_EQUAL : constantForSet(value, source, target, cast, nullsMatch, false);
}

function convertContainer(
  value: unknown, source: DataType, target: DataType, cast: CastValue, nullsMatch: boolean, top: boolean,
): unknown {
  if (typeof value === 'string' && plainType(source) === 'String' && !(top && isTupleDataType(target))) return readConstantText(value, target, 'basic');
  if (isTupleDataType(target)) return convertTuple(value, source, target, cast, nullsMatch, top);
  if (isArrayDataType(target)) {
    if (!isArrayDataType(source)) throw mismatch(target, isTupleDataType(source) ? 'Tuple' as DataType : source);
    const items = (value as readonly unknown[]).map((item) =>
      convertPart(item, arrayElementDataType(source), arrayElementDataType(target), cast, nullsMatch));
    return items.includes(NEVER_EQUAL) ? NEVER_EQUAL : items;
  }
  if (!isMapDataType(target) || !isMapDataType(source)) throw mismatch(target, source);
  const from = mapKeyValueDataTypes(source);
  const to = mapKeyValueDataTypes(target);
  const entries = (value as readonly (readonly unknown[])[]).map((entry) =>
    entry.map((item, index) => convertPart(item, from[index]!, to[index]!, cast, nullsMatch)));
  return entries.some((entry) => entry.includes(NEVER_EQUAL)) ? NEVER_EQUAL : entries;
}

/** How deep arrays and tuples are nested, following the first element of tuples as ClickHouse does. */
function containerDepth(type: DataType): number {
  const plain = plainType(type);
  if (isArrayDataType(plain)) return 1 + containerDepth(arrayElementDataType(plain));
  if (!isTupleDataType(plain)) return 0;
  const first = plain === 'Tuple()' ? undefined : tupleFields(plain)[0];
  return first === undefined ? 1 : 1 + containerDepth(first.type);
}

export interface TypedConstant {
  readonly value: unknown;
  readonly type: DataType;
}

/** Splits the right side of a constant IN into the values of its set. */
export function constantSetRows(
  values: readonly unknown[], types: readonly DataType[], target: DataType, declared = target,
): readonly TypedConstant[] {
  const depth = containerDepth(target);
  const sole = values.length === 1;
  const type = sole ? types[0]! : `Tuple(${types.join(', ')})` as DataType;
  if (sole && values[0] === null && depth <= 1) return [{ value: null, type }];
  const listDepth = sole ? containerDepth(type) : 1 + (types[0] === undefined ? 0 : containerDepth(types[0]));
  if (!sole && depth === 1 && types[0] === 'Nullable(Nothing)' && isTupleDataType(target)) {
    return values.map((value, index) => ({ value, type: types[index]! }));
  }
  const typed = (value: unknown, valueType: DataType): TypedConstant =>
    isDynamicValue(value) ? { value: value.value, type: value.type as DataType } : { value, type: valueType };
  if (listDepth === depth) {
    if (values.length === 0) {
      throw new ClickHouseError('INCORRECT_ELEMENT_OF_SET', `Incorrect size of tuple in set: 0 instead of ${isTupleDataType(target) ? tupleFields(target).length : 1}`);
    }
    return [typed(sole ? values[0] : values, type)];
  }
  if (listDepth !== depth + 1) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Unsupported types for IN. First argument type ${declared}. Second argument type ${type}`);
  }
  if (!sole) return values.map((value, index) => typed(value, types[index]!));
  const list = values[0] as readonly unknown[];
  const plain = plainType(type);
  if (isArrayDataType(plain)) return list.map((value) => typed(value, arrayElementDataType(plain)));
  const fields = tupleFields(plain);
  return list.map((value, index) => typed(value, fields[index]!.type));
}

const KEY_KINDS: ReadonlySet<ComparisonKind> = new Set(['text', 'unsigned', 'signed', 'float', 'Bool', 'decimal', 'Date',
  'DateTime', 'DateTime64', 'UUID', 'IPv4', 'IPv6', 'enum', 'interval', 'Time', 'Time64']);

/** Whether values of the type can be found in a set by their key. */
export const hasConstantSetKey = memoizeByText((type: DataType): boolean => {
  const plain = plainType(type);
  if (isArrayDataType(plain)) return arrayElementDataType(plain) === 'Nothing' || hasConstantSetKey(arrayElementDataType(plain));
  if (isTupleDataType(plain)) return tupleFields(plain).every((field) => hasConstantSetKey(field.type));
  if (isMapDataType(plain)) return mapKeyValueDataTypes(plain).every((part) => hasConstantSetKey(part));
  return KEY_KINDS.has(comparisonKind(plain));
});

/**
 * Converts a constant of an IN list to the type of the left side, as ClickHouse does when it builds the set.
 * Constants of a type that cannot be converted are an error, and constants that do not fit exactly are NEVER_EQUAL.
 */
export function constantForSet(
  value: unknown, sourceType: DataType, targetType: DataType, cast: CastValue, nullsMatch = false, top = true,
): unknown {
  const source = plainType(sourceType);
  const target = plainType(targetType);
  if (isContainer(target)) return convertContainer(value, source, target, cast, nullsMatch, top);
  if (source === target) return value;
  if (isContainer(source)) throw mismatch(target, isTupleDataType(source) ? 'Tuple' as DataType : source);
  const kind = comparisonKind(source);
  const targetKind = comparisonKind(target);
  if (targetKind === 'enum') return toEnum(value, source, kind, target);
  if (targetKind === 'text') {
    if (baseDataType(target) !== 'String') return toFixedText(value, source, kind, target);
    return kind === 'text' ? value : toText(value, source, kind) ?? NEVER_EQUAL;
  }
  if (kind === 'text') return fromText(value as string | Uint8Array, target, targetKind);
  const number = storedNumber(value, source, kind);
  switch (targetKind) {
    case 'unsigned': case 'signed':
      if (number === undefined) throw mismatch(target, source);
      return toInteger(number, target);
    case 'float':
      if (number === undefined) throw mismatch(target, source);
      return toFloat(number, target);
    case 'Bool':
      if (number === undefined) throw mismatch(target, source);
      return Number(number) === 0 ? false : Number(number) === 1 ? true : NEVER_EQUAL;
    case 'decimal': return toDecimal(value, source, kind, target);
    case 'Date': case 'DateTime': case 'DateTime64': return toDate(value, source, kind, target, targetKind, cast);
    case 'IPv4':
      if (!['unsigned', 'Date', 'DateTime'].includes(kind)) throw mismatch(target, source);
      return normalizeValue(target, Number(number));
    case 'Time':
      if (kind === 'Time64') {
        const scaled = scaledNumber(value, source, kind)!;
        const seconds = rescale(scaled.value, scaled.scale, 0, true);
        return seconds === NEVER_EQUAL ? seconds : Number(seconds);
      }
      if (number === undefined || kind === 'float' || kind === 'Bool') throw mismatch(target, source);
      return Number(number);
    case 'Time64': {
      const scale = time64PrecisionOf(target) ?? 3;
      const scaled = scaledNumber(value, source, kind);
      if (kind === 'Bool' || number === undefined && scaled === undefined) throw mismatch(target, source);
      return number !== undefined ? toScaled(number, scale) : rescale(scaled!.value, scaled!.scale, scale, true);
    }
    default: throw mismatch(target, source);
  }
}

function partKey(value: unknown, type: DataType): string {
  if (value === null) return 'n;';
  const text = String(setKey(value, type));
  return `${text.length}:${text};`;
}

function containerKey(value: readonly unknown[], type: DataType): string {
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    return value.map((item, index) => partKey(item, fields[index]!.type)).join('');
  }
  if (isArrayDataType(type)) return value.map((item) => partKey(item, arrayElementDataType(type))).join('');
  const parts = mapKeyValueDataTypes(type);
  return (value as readonly (readonly unknown[])[]).map((entry) => entry.map((item, index) => partKey(item, parts[index]!)).join('')).join('');
}

/** A key that is equal for equal values of one type. NaN equals NaN, and 0 does not equal -0, as in ClickHouse sets. */
export function setKey(value: unknown, type: DataType): unknown {
  if (type === 'String' && typeof value === 'string') return value;
  if (Array.isArray(value)) return containerKey(value, plainType(type));
  if (typeof value === 'string' && comparisonKind(type) === 'enum') return enumTypeInfo(plainType(type))?.byName.get(value) ?? value;
  if (typeof value === 'bigint') return value >= -9007199254740991n && value <= 9007199254740991n ? Number(value) : value;
  if (typeof value === 'number') return Object.is(value, -0) && comparisonKind(type) === 'float' ? '-0' : value;
  if (typeof value === 'boolean') return Number(value);
  if (value instanceof Uint8Array) {
    const text = Buffer.from(value).toString('latin1');
    return baseDataType(type) === 'String' ? `\0bytes:${text}` : text.replace(/\0+$/, '');
  }
  return typeof value === 'string' && comparisonKind(type) === 'text' && baseDataType(type) !== 'String'
    ? Buffer.from(value).toString('latin1').replace(/\0+$/, '') : value;
}

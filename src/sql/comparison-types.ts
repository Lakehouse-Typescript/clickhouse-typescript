import { ClickHouseError } from '../error-definitions.js';
import { describeError } from '../error-classification.js';
import { ByteReader } from '../protocol/formats/input/byte-reader.js';
import { plainInputSettings } from '../protocol/formats/input/input-settings.js';
import { createTypeReader } from '../protocol/formats/input/type-input.js';
import type { DateTimeInputMode } from '../storage/date-time-conversion.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { enumTypeInfo } from '../storage/enums.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import { intervalKindOf } from '../storage/interval.js';
import { memoizeByText } from '../storage/memoize.js';
import { time64PrecisionOf } from '../storage/time-value.js';
import {
  arrayElementDataType, baseDataType, effectiveTimeZone, isArrayDataType, isJsonDataType, isLowCardinalityDataType,
  isMapDataType, isNullableDataType, isTupleDataType, isVariantDataType, lowCardinalityElementDataType,
  mapKeyValueDataTypes, simpleAggregateFunctionInfo, tupleFields, type DataType,
} from '../storage/types.js';
import { stringLiteralName } from './column-names.js';
import { noSupertypeError } from './supertype.js';

/** One side of a comparison. Text can become a value of the other type only if it is constant. */
export interface ComparisonSide {
  readonly type: DataType;
  readonly constant: boolean;
  /** The sides of the elements, if the side is a tuple of separate expressions. */
  readonly elements?: readonly ComparisonSide[];
}

export type ValueConversion = (value: unknown) => unknown;

/** How to prepare the values of both sides. A side without a conversion stays as it is. */
export interface ComparisonPlan {
  readonly left?: ValueConversion;
  readonly right?: ValueConversion;
  readonly leftType: DataType;
  readonly rightType: DataType;
}

export type ComparisonKind = 'text' | 'unsigned' | 'signed' | 'float' | 'Bool' | 'decimal' | 'Date' | 'DateTime' | 'DateTime64' | 'UUID' | 'IPv4' |
  'IPv6' | 'enum' | 'interval' | 'Time' | 'Time64' | 'array' | 'tuple' | 'map' | 'json' | 'open';

const FUNCTION_NAMES: Readonly<Record<string, string>> = {
  '=': 'equals', '==': 'equals', '!=': 'notEquals', '<>': 'notEquals',
  '<': 'less', '<=': 'lessOrEquals', '>': 'greater', '>=': 'greaterOrEquals',
};

function computePlainType(type: string): DataType {
  let plain = (simpleAggregateFunctionInfo(type)?.argumentType ?? type) as DataType;
  if (isLowCardinalityDataType(plain)) plain = lowCardinalityElementDataType(plain);
  return isNullableDataType(plain) ? plain.slice('Nullable('.length, -1) as DataType : plain;
}

/** A type without LowCardinality, Nullable and SimpleAggregateFunction around it. */
export const plainType = memoizeByText(computePlainType);

export const comparisonKind = memoizeByText((type: string): ComparisonKind => {
  const plain = type as DataType;
  if (isArrayDataType(plain)) return 'array';
  if (isTupleDataType(plain)) return 'tuple';
  if (isMapDataType(plain)) return 'map';
  if (isJsonDataType(plain)) return 'json';
  if (isVariantDataType(plain)) return 'open';
  if (intervalKindOf(plain) !== undefined) return 'interval';
  if (enumTypeInfo(plain) !== undefined) return 'enum';
  if (decimalTypeInfo(plain) !== undefined) return 'decimal';
  const base = baseDataType(plain);
  if (base === 'String' || isFixedStringDataType(base)) return 'text';
  if (base === 'Date32') return 'Date';
  if (/^UInt/.test(base)) return 'unsigned';
  if (/^Int/.test(base)) return 'signed';
  if (/^B?Float/.test(base)) return 'float';
  return ['Bool', 'Date', 'DateTime', 'DateTime64', 'UUID', 'IPv4', 'IPv6', 'Time', 'Time64'].includes(base) ? base as ComparisonKind : 'open';
});

const NUMBERS: readonly ComparisonKind[] = ['unsigned', 'signed', 'float', 'Bool'];

/** Kinds that can be compared with each other. Each pair is listed once. */
const COMPARABLE: Readonly<Partial<Record<ComparisonKind, readonly ComparisonKind[]>>> = {
  ...Object.fromEntries(NUMBERS.map((kind) => [kind, [...NUMBERS, 'decimal', 'DateTime', 'DateTime64', 'enum', 'interval', 'Time', 'Time64']])),
  decimal: ['decimal', 'DateTime64', 'Time64'],
  Date: ['Date', 'DateTime', 'DateTime64'],
  DateTime: ['DateTime', 'DateTime64', 'enum', 'interval', 'Time', 'Time64'],
  DateTime64: ['DateTime64', 'Time', 'Time64'],
  UUID: ['UUID'],
  IPv4: ['IPv4', 'IPv6', 'unsigned', 'Bool'],
  IPv6: ['IPv6'],
  enum: ['enum', 'interval', 'Time'],
  interval: ['interval', 'Time'],
  Time: ['Time', 'Time64'],
  Time64: ['Time64'],
  json: ['json'],
};

/** Pairs whose error is not ILLEGAL_TYPE_OF_ARGUMENT, because ClickHouse finds it later. */
const NOT_CONVERTIBLE = new Set<string>(['IPv4,signed', 'IPv4,float', 'IPv4,enum', 'UUID,interval', 'IPv6,interval']);
const NO_SUPERTYPE = new Set<string>(['IPv4,DateTime', 'IPv4,interval', 'IPv4,Time']);

function pairs(set: ReadonlySet<string>, left: ComparisonKind, right: ComparisonKind): boolean {
  return set.has(`${left},${right}`) || set.has(`${right},${left}`);
}

function illegalTypes(operator: string, left: DataType, right: DataType): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal types of arguments (\`${left}\`, \`${right}\`) of function \`${FUNCTION_NAMES[operator] ?? operator}\``);
}

const constantTextValue = memoizeByText((key: string): { readonly value: unknown } => {
  const typeStart = key.indexOf(':') + 1;
  const typeEnd = typeStart + Number(key.slice(1, typeStart - 1));
  const text = Buffer.from(key.slice(key.indexOf('\n', typeEnd) + 1), 'latin1');
  return { value: parseConstantText(text, key.slice(typeStart, typeEnd) as DataType, key[0] === 'b' ? 'basic' : 'best_effort') };
});

function parseConstantText(text: Buffer, type: DataType, mode: DateTimeInputMode): unknown {
  const reader = new ByteReader(text);
  const mismatch = () => new ClickHouseError('TYPE_MISMATCH',
    `Cannot convert string ${stringLiteralName(text.toString('utf8'))} to type ${type}`);
  const kind = comparisonKind(type);
  if (kind === 'interval') throw mismatch();
  if (kind === 'Time' || kind === 'Time64') {
    const characters = text.toString('latin1');
    if (/^\d{1,3}$/.test(characters)) return kind === 'Time' ? Number(characters) : BigInt(characters) * 10n ** BigInt(time64PrecisionOf(type) ?? 3);
    if (/^-?\d/.test(characters) && !/^-?\d{1,3}:\d\d:\d\d(?:\.\d*)?$/.test(characters)) throw mismatch();
    if (!/^-?\d/.test(characters)) {
      throw new ClickHouseError('CANNOT_PARSE_DATETIME',
        `Cannot parse time: invalid first character: while converting ${stringLiteralName(text.toString('utf8'))} to ${type}`);
    }
  }
  let value: unknown;
  try {
    value = createTypeReader(type, plainInputSettings(mode), true).whole(reader);
  } catch (error) {
    if (['unsigned', 'signed', 'decimal'].includes(kind)) throw mismatch();
    const { name, message } = describeError(error);
    throw new ClickHouseError(name === 'ATTEMPT_TO_READ_AFTER_EOF' && kind === 'float' ? 'CANNOT_PARSE_NUMBER' : name, `${message}: while converting ${stringLiteralName(text.toString('utf8'))} to ${type}`);
  }
  if (!reader.eof) throw mismatch();
  return value;
}

/** Reads a string constant as a value of the type that it is compared with. */
export function readConstantText(value: string | Uint8Array, type: DataType, mode: 'basic' | 'best_effort' = 'best_effort'): unknown {
  const text = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return constantTextValue(`${mode === 'basic' ? 'b' : 'e'}${type.length}:${type}${effectiveTimeZone() ?? ''}\n${text.toString('latin1')}`).value;
}

function conversionTo(type: DataType): ValueConversion {
  return (value) => typeof value === 'string' || value instanceof Uint8Array ? readConstantText(value, type) : value;
}

function plan(leftType: DataType, rightType: DataType, left?: ValueConversion, right?: ValueConversion): ComparisonPlan {
  return { leftType, rightType, ...(left === undefined ? {} : { left }), ...(right === undefined ? {} : { right }) };
}

function convertElements(conversions: readonly (ValueConversion | undefined)[]): ValueConversion | undefined {
  if (conversions.every((conversion) => conversion === undefined)) return undefined;
  return (value) => Array.isArray(value) ? value.map((item: unknown, index) => conversions[index]?.(item) ?? item) : value;
}

function planTuples(operator: string, left: ComparisonSide, right: ComparisonSide, leftType: DataType, rightType: DataType): ComparisonPlan {
  const leftFields = tupleFields(leftType as Extract<DataType, `Tuple(${string})`>);
  const rightFields = tupleFields(rightType as Extract<DataType, `Tuple(${string})`>);
  if (leftFields.length !== rightFields.length) throw illegalTypes(operator, leftType, rightType);
  const plans = leftFields.map((field, index) => planComparison(operator,
    left.elements?.[index] ?? { type: field.type, constant: left.constant },
    right.elements?.[index] ?? { type: rightFields[index]!.type, constant: right.constant }));
  const typeOf = (types: readonly DataType[]) => `Tuple(${types.join(', ')})` as DataType;
  return plan(typeOf(plans.map((item) => item.leftType)), typeOf(plans.map((item) => item.rightType)),
    convertElements(plans.map((item) => item.left)), convertElements(plans.map((item) => item.right)));
}

/** Array elements and Map entries get no text conversion. */
function checkElements(operator: string, left: DataType, right: DataType, whole: readonly [DataType, DataType]): void {
  const leftElement = plainType(left);
  const rightElement = plainType(right);
  if (leftElement === rightElement || leftElement === 'Nothing' || rightElement === 'Nothing') return;
  if (comparisonKind(leftElement) === 'open' || comparisonKind(rightElement) === 'open') return;
  if ((comparisonKind(leftElement) === 'text') !== (comparisonKind(rightElement) === 'text')) throw illegalTypes(operator, ...whole);
  planComparison(operator, { type: left, constant: false }, { type: right, constant: false });
}

/** Checks that two types can be compared, and tells how string constants have to be read for it. */
export function planComparison(operator: string, left: ComparisonSide, right: ComparisonSide): ComparisonPlan {
  const leftType = plainType(left.type);
  const rightType = plainType(right.type);
  const unchanged = plan(left.type, right.type);
  if (leftType === 'Nothing' || rightType === 'Nothing') return unchanged;
  const leftKind = comparisonKind(leftType);
  const rightKind = comparisonKind(rightType);
  if (leftKind === 'open' || rightKind === 'open') return unchanged;
  if (leftKind === 'text' && rightKind === 'text') return unchanged;
  if (leftKind === 'text' || rightKind === 'text') {
    const text = leftKind === 'text' ? left : right;
    const other = leftKind === 'text' ? rightType : leftType;
    const otherKind = leftKind === 'text' ? rightKind : leftKind;
    if (otherKind === 'enum') return unchanged;
    if (!text.constant) {
      throw otherKind === 'decimal' || otherKind === 'DateTime64' || otherKind === 'Time64'
        ? illegalTypes(operator, leftType, rightType) : noSupertypeError([leftType, rightType], () => false);
    }
    const conversion = conversionTo(other);
    return leftKind === 'text' ? plan(other, right.type, conversion) : plan(left.type, other, undefined, conversion);
  }
  if (leftKind === 'array' && rightKind === 'array') {
    checkElements(operator, arrayElementDataType(leftType as `Array(${string})`), arrayElementDataType(rightType as `Array(${string})`),
      [leftType, rightType]);
    return unchanged;
  }
  if (leftKind === 'tuple' && rightKind === 'tuple') return planTuples(operator, left, right, leftType, rightType);
  if (leftKind === 'map' && rightKind === 'map') {
    const leftEntry = mapKeyValueDataTypes(leftType as `Map(${string})`);
    const rightEntry = mapKeyValueDataTypes(rightType as `Map(${string})`);
    for (const index of [0, 1] as const) checkElements(operator, leftEntry[index], rightEntry[index], [leftType, rightType]);
    return unchanged;
  }
  if (COMPARABLE[leftKind]?.includes(rightKind) || COMPARABLE[rightKind]?.includes(leftKind)) return unchanged;
  if (pairs(NOT_CONVERTIBLE, leftKind, rightKind)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Conversion from ${leftType} to ${rightType} is not supported`);
  }
  if (pairs(NO_SUPERTYPE, leftKind, rightKind)) throw noSupertypeError([leftType, rightType], () => false);
  throw illegalTypes(operator, leftType, rightType);
}

import { ClickHouseError } from '../error-definitions.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { isDataType, isNullableDataType, isVariantDataType, type DataType } from '../storage/types.js';
import type { EnumValueDefinition } from '../storage/enums.js';
import { requireTimeZone } from './functions/typed-arguments.js';

/** How many arguments a data type takes, and what ClickHouse says about another number. */
const ARGUMENT_COUNTS: Readonly<Record<string, readonly [least: number, most: number, message: string]>> = {
  Array: [1, 1, 'Array data type family must have exactly one argument - type of elements'],
  Nullable: [1, 1, 'Nullable data type family must have exactly one argument - nested type'],
  LowCardinality: [1, 1, 'LowCardinality data type family must have single argument - type of elements'],
  Map: [2, 2, 'Map data type family must have two arguments: key and value types'],
  FixedString: [1, 1, 'FixedString data type family must have exactly one argument - size in bytes'],
  Decimal: [0, 2, 'Decimal data type family must have precision and optional scale arguments'],
  DateTime64: [0, 2, 'DateTime64 data type can optionally have two argument - scale and time zone name'],
  AggregateFunction: [1, Infinity,
    'Data type AggregateFunction requires parameters: version(optionally), name of aggregate function and list of data types for arguments'],
  SimpleAggregateFunction: [2, Infinity,
    'Data type SimpleAggregateFunction requires parameters: name of aggregate function and list of data types for arguments'],
};

const LARGEST_FIXED_STRING = 0xFF_FFFF;

export function checkTypeArgumentCount(name: string, count: number): void {
  const [least, most, message] = ARGUMENT_COUNTS[name] ?? [0, Infinity, ''];
  if (count < least || count > most) throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', message);
}

/** Reports an argument of a data type that is not a number. */
export function wrongTypeArgument(name: string, index: number): ClickHouseError {
  if (name === 'FixedString') {
    return new ClickHouseError('UNEXPECTED_AST_STRUCTURE', 'FixedString data type family must have a number (positive integer) as its argument');
  }
  if (name === 'Decimal') return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Decimal argument ${index === 0 ? 'precision' : 'scale'} is invalid`);
  if (name.startsWith('Decimal')) {
    return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      'Decimal32 | Decimal64 | Decimal128 | Decimal256 data type family must have a one number as its argument');
  }
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Parameter #${index} 'scale' for ${name} has wrong type, expected UInt64 literal`);
}

/** Returns a type that ClickHouse has too, and says for others what is wrong with them. */
export function checkedDataType(name: string, type: string, nested?: DataType): DataType {
  const zone = /^DateTime(?:64)?\((?:\d, )?'(.*)'\)$/s.exec(type);
  if (zone !== null) requireTimeZone(zone[1]!);
  if (name === 'FixedString') {
    const length = Number(type.slice('FixedString('.length, -1));
    if (!(length > 0)) throw wrongTypeArgument(name, 0);
    if (length > LARGEST_FIXED_STRING) throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', 'FixedString size is too large');
  }
  if (isDataType(type)) return type;
  if (nested !== undefined && name === 'Nullable') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Nested type ${nested} cannot be inside Nullable type`);
  }
  if (nested !== undefined && name === 'LowCardinality') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `DataTypeLowCardinality is supported only for numbers, strings, Date or DateTime, but got ${nested}`);
  }
  const scale = Number(/^Time64\((\d+)\)$/.exec(type)?.[1]);
  if (scale > 9) throw new ClickHouseError('BAD_ARGUMENTS', `DataTypeTime64 scale ${scale} is too large, maximum is 9`);
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Unsupported column type ${type}`);
}

export function checkedDecimalType(type: string | undefined): DataType {
  if (type !== undefined && decimalTypeInfo(type) !== undefined) return type as DataType;
  throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', 'Negative scales and scales larger than precision are not supported');
}

export function checkVariantTypes(types: readonly DataType[]): void {
  const refuse = (message: string): never => { throw new ClickHouseError('BAD_ARGUMENTS', message); };
  if (types.length === 0) refuse('Variant type should have at least one nested type');
  if (types.some(isVariantDataType)) refuse('Nested Variant types are not allowed');
  if (types.some((type) => type.startsWith('Dynamic'))) refuse('Dynamic type is not allowed inside Variant type');
  if (types.some((type) => isNullableDataType(type) || type.startsWith('LowCardinality(Nullable('))) {
    refuse('Nullable/LowCardinality(Nullable) types are not allowed inside Variant type');
  }
}

export function checkEnumRange(type: 'Enum8' | 'Enum16', values: readonly EnumValueDefinition[]): void {
  const limit = type === 'Enum8' ? 128 : 32_768;
  const wrong = values.find(({ value }) => value < -limit || value >= limit);
  if (wrong !== undefined) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Value ${wrong.value} for element '${wrong.name}' exceeds range of ${type}`);
  }
}

export function checkTupleNames(names: readonly (string | undefined)[]): void {
  const named = names.filter((name) => name !== undefined);
  if (named.length === 0) return;
  if (named.length < names.length) throw new ClickHouseError('BAD_ARGUMENTS', 'Names are specified not for all elements of Tuple type');
  const repeated = named.find((name, index) => named.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new ClickHouseError('DUPLICATE_COLUMN', `Names of tuple elements must be unique. Duplicate name: ${repeated}`);
  }
}

import { ClickHouseError } from '../../error-definitions.js';
import { normalizeAddressValue } from '../address-types.js';
import { createEmptyAggregateFunctionState } from '../aggregate-state.js';
import { decimalTypeInfo } from '../decimal.js';
import { enumCodeForValue, enumDefaultValue } from '../enums.js';
import { fixedStringLength, isFixedStringDataType } from '../fixed-string.js';
import {
  DynamicValue, isAggregateFunctionDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType,
  isTupleDataType, isVariantDataType, lowCardinalityElementDataType, simpleAggregateFunctionInfo, tupleFields,
  type AggregateFunctionParameter, type DataType,
} from '../types.js';
import type { AggregateCall } from './registry.js';

const INTEGER_TYPE = /^(U?)Int(8|16|32|64|128|256)$/;

export interface IntegerLayout {
  readonly signed: boolean;
  readonly bits: number;
}

/** Removes SimpleAggregateFunction, LowCardinality and Nullable. */
export function plainType(type: DataType): DataType {
  let plain: DataType = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  if (isLowCardinalityDataType(plain)) plain = lowCardinalityElementDataType(plain) as DataType;
  return isNullableDataType(plain) ? plain.slice(9, -1) as DataType : plain;
}

/** Layout of a native or big integer. Bool counts as UInt8. */
export function integerLayout(type: DataType): IntegerLayout | undefined {
  const plain = plainType(type);
  if (plain === 'Bool') return { signed: false, bits: 8 };
  const match = INTEGER_TYPE.exec(plain);
  return match === null ? undefined : { signed: match[1] === '', bits: Number(match[2]) };
}

export function isNativeInteger(type: DataType): boolean {
  const layout = integerLayout(type);
  return layout !== undefined && layout.bits <= 64;
}

export function isFloatType(type: DataType): boolean {
  return /^(?:Float(?:32|64)|BFloat16)$/.test(plainType(type));
}

/** ClickHouse's isNumber: integers of any width, floats and Decimals. */
export function isNumberType(type: DataType): boolean {
  return integerLayout(type) !== undefined || isFloatType(type) || decimalTypeInfo(plainType(type)) !== undefined;
}

export function isNativeNumberType(type: DataType): boolean {
  return isNativeInteger(type) || isFloatType(type);
}

export function isStringType(type: DataType): boolean {
  const plain = plainType(type);
  return plain === 'String' || isFixedStringDataType(plain);
}

export function toNumber(value: unknown): number {
  return typeof value === 'number' ? value : Number(value as bigint | boolean);
}

/** Prepares the conversion of a numeric column to a float, with Decimal scales applied. */
export function floatReader(type: DataType): (value: unknown) => number {
  const plain = plainType(type);
  if (plain.startsWith('Enum')) return (value) => enumCodeForValue(plain, value);
  const decimal = decimalTypeInfo(plain);
  if (decimal === undefined || decimal.scale === 0) return toNumber;
  const divisor = 10 ** decimal.scale;
  return (value) => Number(value as bigint) / divisor;
}

/** The engine's value of an integer or date type: a number up to 32 bits and a bigint above. */
export function integerOf(value: bigint, layout: IntegerLayout): number | bigint {
  const wrapped = layout.signed ? BigInt.asIntN(layout.bits, value) : BigInt.asUintN(layout.bits, value);
  return layout.bits > 32 ? wrapped : Number(wrapped);
}

/** What a column holds where nothing was written, in the form that the engine uses. */
export function defaultValueOf(type: DataType): unknown {
  if (isNullableDataType(type) || isVariantDataType(type)) return null;
  if (isLowCardinalityDataType(type)) return defaultValueOf(lowCardinalityElementDataType(type) as DataType);
  if (type === 'Dynamic') return new DynamicValue('Nothing', null);
  if (isAggregateFunctionDataType(type)) return createEmptyAggregateFunctionState(type);
  if (isArrayDataType(type) || isMapDataType(type)) return [];
  if (isTupleDataType(type)) return tupleFields(type).map((field) => defaultValueOf(field.type));
  const plain = plainType(type);
  if (plain === 'String') return '';
  if (plain === 'Bool') return false;
  if (plain === 'IPv4') return normalizeAddressValue('IPv4', '0.0.0.0');
  if (plain.startsWith('Enum')) return enumDefaultValue(plain);
  if (isFixedStringDataType(plain)) return Buffer.alloc(fixedStringLength(plain));
  const integer = integerLayout(plain);
  if (integer !== undefined) return integer.bits > 32 ? 0n : 0;
  return /^(?:DateTime64|Time64|UUID|IPv[46])/.test(plain) || decimalTypeInfo(plain) !== undefined ? 0n : 0;
}

export function wrongArgumentCount(message: string): ClickHouseError {
  return new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', message);
}

export function badArguments(message: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS', message);
}

export function illegalArgument(message: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
}

/** The message that most ClickHouse functions share. */
export function illegalType(call: AggregateCall, type: DataType): ClickHouseError {
  return illegalArgument(`Illegal type ${type} of argument for aggregate function ${call.name}`);
}

/** The message of the functions with two numeric arguments. */
export function illegalTypes(call: AggregateCall): ClickHouseError {
  return illegalArgument(`Illegal types ${call.types.join(' and ')} of arguments for aggregate function ${call.name}`);
}

const COUNT_WORDS = ['zero', 'single', 'two', 'three'];

export function requireArguments(call: AggregateCall, count: number): void {
  if (call.types.length === count) return;
  if (count > 3) {
    throw wrongArgumentCount(`Incorrect number of arguments for aggregate function ${call.name}, should be ${count}`);
  }
  throw wrongArgumentCount(`Aggregate function ${call.name} requires ${COUNT_WORDS[count]} argument${count === 1 ? '' : 's'}`);
}

export function requireNoParameters(call: AggregateCall): void {
  if (call.parameters.length === 0) return;
  throw new ClickHouseError('AGGREGATE_FUNCTION_DOESNT_ALLOW_PARAMETERS', `Aggregate function ${call.name} cannot have parameters`);
}

/** Checks a function with a fixed argument count and no parameters. */
export function requirePlainCall(call: AggregateCall, count: number): void {
  requireNoParameters(call);
  requireArguments(call, count);
}

export function floatParameter(value: AggregateFunctionParameter | undefined, message: string): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint' || typeof value === 'boolean') return Number(value);
  if (typeof value === 'object' && value !== null && 'decimal' in value) return Number(value.decimal);
  throw new ClickHouseError('BAD_ARGUMENTS', message);
}

/** The types that ClickHouse's numeric dispatch accepts: numbers and enums, but no dates. */
export function isNumericInput(type: DataType): boolean {
  return isNumberType(type) || plainType(type).startsWith('Enum');
}

/** The bytes of a String value. */
export function stringBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? Buffer.from(value) : value;
}

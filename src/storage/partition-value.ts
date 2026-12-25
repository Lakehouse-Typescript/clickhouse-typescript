import { ClickHouseError } from '../error-definitions.js';
import {
  baseDataType, isExactNumericLiteral, isLowCardinalityDataType, isNullableValueType, type ColumnValue, type DataType, type PartitionValue,
} from './types.js';

type Normalize = (type: DataType, value: unknown) => ColumnValue;

/** The size of a number type. Dates are numbers of days. */
function integerRange(type: string): { readonly bits: number; readonly signed: boolean } | undefined {
  if (type === 'Date') return { bits: 16, signed: false };
  const match = /^(U?)Int(8|16|32|64|128|256)$/.exec(type);
  return match === null ? undefined : { bits: Number(match[2]), signed: match[1] === '' };
}

const mismatch = (message: string) => new ClickHouseError('TYPE_MISMATCH', message);

function fieldValue(type: DataType, input: PartitionValue, normalize: Normalize): ColumnValue {
  if (input === null) {
    if (isNullableValueType(type)) return null;
    throw mismatch(`Cannot convert NULL to ${type}.`);
  }
  const value = isExactNumericLiteral(input) ? input.text : input;
  const isNumber = value !== input || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean';
  const plain = (isLowCardinalityDataType(type) ? type.slice('LowCardinality('.length, -1) : type).replace(/^Nullable\((.*)\)$/, '$1');
  const range = integerRange(plain);
  if (range !== undefined && (isNumber || plain !== 'Date')) {
    const text = typeof value === 'boolean' ? String(Number(value)) : String(value);
    if (!/^[+-]?\d+$/.test(text)) {
      if (!isNumber) throw mismatch(`Cannot convert string '${text}' to type ${plain}.`);
      if (!Number.isInteger(Number(text))) throw unrepresentable(text, plain);
    }
    const integer = /^[+-]?\d+$/.test(text) ? BigInt(text) : BigInt(Number(text));
    const size = 1n << BigInt(range.bits - (range.signed ? 1 : 0));
    if (integer >= size || integer < (range.signed ? -size : 0n)) throw unrepresentable(text, plain);
    return normalize(type, range.bits > 32 ? integer : Number(integer));
  }
  if (isNumber && (plain === 'String' || plain.startsWith('FixedString'))) return normalize(type, String(value));
  try {
    return normalize(type, value);
  } catch (error) {
    if (error instanceof ClickHouseError) throw error;
    if (/^Enum(?:8|16)\(/.test(plain)) throw new ClickHouseError('UNKNOWN_ELEMENT_OF_ENUM', `Unknown element '${String(value)}' for enum ${plain}`);
    const base = baseDataType(plain as DataType);
    const name = base.startsWith('DateTime') ? 'CANNOT_PARSE_DATETIME' : base.startsWith('Date') ? 'CANNOT_PARSE_DATE' : 'TYPE_MISMATCH';
    throw new ClickHouseError(name, `Cannot convert '${String(value)}' to ${plain}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function unrepresentable(text: string, type: string): ClickHouseError {
  return new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Cannot convert value '${text}': it cannot be represented as ${type}.`);
}

/** Converts the value after PARTITION to the values of the partition key. */
export function partitionFieldValues(types: readonly DataType[], value: PartitionValue, normalize: Normalize): readonly ColumnValue[] {
  const fields = Array.isArray(value) ? value as readonly PartitionValue[] : [value as PartitionValue];
  if (fields.length !== types.length) {
    throw new ClickHouseError('INVALID_PARTITION_VALUE',
      `Wrong number of fields in the partition expression: ${fields.length}, must be: ${types.length}.`);
  }
  return fields.map((field, index) => fieldValue(types[index]!, field, normalize));
}

import { decodeByteString } from '../storage/byte-string.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

export function isStringRepeatFunction(name: string): boolean {
  return name === 'repeat' || name === 'space';
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringRepeatFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!isStringRepeatFunction(name)) return undefined;
  if (hasParameters || types.length !== (name === 'space' ? 1 : 2)) throw new Error(`Invalid arguments for ${name}`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (name === 'repeat' && scalar(known[0]!) !== 'String' ||
      !/^(?:Bool|U?Int(?:8|16|32|64|128|256))$/.test(scalar(known.at(-1)!))) {
    throw new Error(`${name} expects an integer count${name === 'repeat' ? ' and a String' : ''}`);
  }
  let result: DataType = known.some((type) => isNullableDataType(element(type))) ? 'Nullable(String)' : 'String';
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})`;
  }
  return result;
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

export function evaluateStringRepeatFunction(name: string, values: readonly unknown[], types: readonly DataType[]): unknown {
  if (values.includes(null)) return null;
  const countType = scalar(types.at(-1)!);
  if (name === 'space' && /(?:128|256)$/.test(countType)) throw new Error('space requires a native integer column');
  const value = values.at(-1);
  let count = typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint);
  count = count < 0n ? 0n : BigInt.asUintN(64, count);
  if (count > 1_000_000n) throw new Error('Too many times to repeat');
  const input = name === 'space' ? Buffer.from(' ') : bytes(values[0]);
  const size = BigInt(input.length) * count;
  if (size > (1n << 30n)) throw new Error('Repeated string is too large');
  if (size === 0n) return '';
  return decodeByteString(Buffer.alloc(Number(size), input));
}

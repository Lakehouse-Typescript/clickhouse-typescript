import { decodeByteString } from '../storage/byte-string.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

export function isStringOverlayFunction(name: string): boolean {
  return name === 'overlay' || name === 'overlayutf8';
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringOverlayFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!isStringOverlayFunction(name)) return undefined;
  if (hasParameters || types.length < 3 || types.length > 4) throw new Error(`Invalid arguments for ${name}`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (scalar(known[0]!) !== 'String' || scalar(known[1]!) !== 'String' ||
      known.slice(2).some((type) => !/^(?:Bool|U?Int(?:8|16|32|64))$/.test(scalar(type)))) {
    throw new Error(`${name} expects two strings and integer offsets`);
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

function integer(value: unknown): bigint {
  return BigInt.asIntN(64, typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint));
}

function continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function length(input: Buffer, utf8: boolean): number {
  if (!utf8) return input.length;
  let count = 0;
  for (const byte of input) if (!continuation(byte)) count++;
  return count;
}

function forward(input: Buffer, count: number): number {
  let offset = 0;
  while (offset < input.length && count-- > 0) {
    const first = input[offset]!;
    const width = first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    offset = Math.min(input.length, offset + width);
  }
  return offset;
}

function backward(input: Buffer, count: number): number {
  let offset = input.length;
  while (offset > 0 && count-- > 0) {
    offset--;
    while (offset > 0 && continuation(input[offset]!)) offset--;
  }
  return offset;
}

export function evaluateStringOverlayFunction(name: string, values: readonly unknown[]): unknown {
  if (values.includes(null)) return null;
  const input = bytes(values[0]);
  const replacement = bytes(values[1]);
  const utf8 = name === 'overlayutf8';
  const inputSize = length(input, utf8);
  const offset = integer(values[2]);
  const size = BigInt(inputSize);
  const prefix = offset > 0n ? Number(offset > size + 1n ? size : offset - 1n) :
    Number(offset < -size ? 0n : size + offset);
  const requested = values.length === 4 ? integer(values[3]) : -1n;
  const removed = requested < 0n ? BigInt(length(replacement, utf8)) : requested;
  const suffix = removed >= size - BigInt(prefix) ? 0 : inputSize - prefix - Number(removed);
  const start = utf8 ? forward(input, prefix) : prefix;
  const end = utf8 ? backward(input, suffix) : input.length - suffix;
  return decodeByteString(Buffer.concat([input.subarray(0, start), replacement, input.subarray(end)]));
}

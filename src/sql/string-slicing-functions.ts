import { decodeByteString } from '../storage/byte-string.js';
import { isEnumDataType, enumLabelForValue } from '../storage/enums.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const names = new Set(['firstline', 'left', 'right', 'leftutf8', 'rightutf8', 'substringindex', 'substringindexutf8']);

export function isStringSlicingFunction(name: string): boolean {
  return names.has(name);
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringSlicingFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!names.has(name)) return undefined;
  const index = name.startsWith('substringindex');
  const line = name === 'firstline';
  if (hasParameters || types.length !== (line ? 1 : index ? 3 : 2)) throw new Error(`Invalid arguments for ${name}`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  const input = scalar(known[0]!);
  const fixed = /^FixedString\(\d+\)$/.test(input);
  if (input !== 'String' && !(fixed && (name === 'left' || name === 'right'))) {
    throw new Error(`${name} expects a String`);
  }
  if (index) {
    if (scalar(known[1]!) !== 'String' || !constants[1]) throw new Error(`${name} expects a constant String delimiter`);
    if (!/^(?:Bool|U?Int(?:8|16|32|64))$/.test(scalar(known[2]!))) throw new Error(`${name} expects an integer count`);
  } else if (!line && !/^(?:Bool|U?Int(?:8|16|32|64)|Float(?:32|64))$/.test(scalar(known[1]!))) {
    throw new Error(`${name} expects a numeric offset`);
  }
  let result: DataType = known.some((type) => isNullableDataType(element(type))) ? 'Nullable(String)' : 'String';
  const variable = known.filter((_type, i) => !constants[i]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})`;
  }
  return result;
}

function bytes(value: unknown, type: DataType): Buffer {
  if (isEnumDataType(scalar(type))) return Buffer.from(enumLabelForValue(scalar(type), value));
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

function continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function forward(input: Buffer, count: bigint, offset = 0): number {
  while (offset < input.length && count > 0n) {
    const first = input[offset]!;
    const width = first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    offset = Math.min(input.length, offset + width);
    count--;
  }
  return offset;
}

function backward(input: Buffer, count: bigint): { offset: number; skipped: bigint } {
  let offset = input.length;
  let skipped = 0n;
  while (offset > 0 && count > 0n) {
    offset--;
    while (offset > 0 && continuation(input[offset]!)) offset--;
    count--;
    skipped++;
  }
  return { offset, skipped };
}

function countCodePoints(input: Buffer): number {
  let count = 0;
  for (const byte of input) if (!continuation(byte)) count++;
  return count;
}

function integer(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < -(2 ** 63) || value >= 2 ** 63) throw new Error('Offset is out of range');
    return BigInt(Math.trunc(value));
  }
  throw new Error('Expected a numeric offset');
}

function substringIndex(input: Buffer, delimiter: Buffer, count: bigint, utf8: boolean): Buffer {
  if (utf8 ? countCodePoints(delimiter) !== 1 : delimiter.length !== 1) throw new Error('Invalid delimiter');
  if (count < -(1n << 63n) || count >= 1n << 63n) throw new Error('Count is out of range');
  if (count === 0n) return Buffer.alloc(0);
  if (count > 0n) {
    let position = 0;
    while (count-- > 0n) {
      const found = input.indexOf(delimiter, position);
      if (found < 0) return input;
      if (count === 0n) return input.subarray(0, found);
      position = found + delimiter.length;
    }
  } else if (!utf8) {
    let position = input.length - 1;
    while (position >= 0) {
      if (input[position] === delimiter[0] && ++count === 0n) return input.subarray(position + 1);
      position--;
    }
  } else {
    const ends: number[] = [];
    for (let position = 0;;) {
      const found = input.indexOf(delimiter, position);
      if (found < 0) break;
      position = found + delimiter.length;
      ends.push(position);
    }
    const index = BigInt(ends.length) + count;
    if (index >= 0n) return input.subarray(ends[Number(index)]!);
  }
  return input;
}

export function evaluateStringSlicingFunction(
  name: string, values: readonly unknown[], types: readonly DataType[], constants: readonly boolean[],
): unknown {
  if (values.includes(null)) return null;
  const input = bytes(values[0], types[0]!);
  if (name === 'firstline') {
    const cr = input.indexOf(13);
    const lf = input.indexOf(10);
    const end = cr < 0 ? lf : lf < 0 ? cr : Math.min(cr, lf);
    return decodeByteString(end < 0 ? input : input.subarray(0, end));
  }
  const utf8 = name.endsWith('utf8');
  if (name.startsWith('substringindex')) {
    return decodeByteString(substringIndex(input, bytes(values[1], types[1]!), integer(values[2]), utf8));
  }
  // Native numeric columns expose their low 64 bits through a signed integer.
  const offset = BigInt.asIntN(64, integer(values[1]));
  const right = name.startsWith('right');
  if (offset === 0n) return '';
  if (utf8) {
    if (right) {
      if (offset < 0n) return decodeByteString(input.subarray(forward(input, -offset)));
      const { offset: start, skipped } = backward(input, offset);
      const end = !constants[0] && constants[1] ? input.length : forward(input, skipped, start);
      return decodeByteString(input.subarray(start, end));
    }
    const length = offset > 0n ? offset : BigInt(countCodePoints(input)) + offset;
    return decodeByteString(length <= 0n ? Buffer.alloc(0) : input.subarray(0, forward(input, length)));
  }
  const size = BigInt(input.length);
  const clamp = (n: bigint): number => n <= 0n ? 0 : n >= size ? input.length : Number(n);
  if (right) return decodeByteString(offset > 0n ? input.subarray(clamp(size - offset)) : input.subarray(clamp(-offset)));
  return decodeByteString(input.subarray(0, clamp(offset > 0n ? offset : size + offset)));
}

import { decodeByteString } from '../storage/byte-string.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const names = new Set(['leftpad', 'rightpad', 'leftpadutf8', 'rightpadutf8', 'lpad', 'rpad']);

export function isStringPaddingFunction(name: string): boolean {
  return names.has(name);
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringPaddingFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!names.has(name)) return undefined;
  if (hasParameters || types.length < 2 || types.length > 3) throw new Error(`Invalid arguments for ${name}`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  const input = scalar(known[0]!);
  if (input !== 'String' && !/^FixedString\(\d+\)$/.test(input)) throw new Error(`${name} expects a String or FixedString`);
  if (!/^(?:Bool|U?Int(?:8|16|32|64|128|256))$/.test(scalar(known[1]!))) throw new Error(`${name} expects an integer length`);
  if (known.length === 3 && (scalar(known[2]!) !== 'String' || !constants[2])) {
    throw new Error(`${name} expects a constant String padding`);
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

function continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function sequenceLength(first: number): number {
  return first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
}

function codePoints(input: Buffer): number {
  let count = 0;
  for (const byte of input) if (!continuation(byte)) count++;
  return count;
}

function truncate(input: Buffer, remove: number, utf8: boolean): Buffer {
  let end = input.length;
  if (!utf8) return input.subarray(0, end - remove);
  while (end > 0 && remove-- > 0) {
    end--;
    while (end > 0 && continuation(input[end]!)) end--;
  }
  return input.subarray(0, end);
}

function padding(pad: Buffer, count: number, utf8: boolean): Buffer {
  if (!utf8) return Buffer.alloc(count, pad);
  const offsets = [0];
  let offset = 0;
  while (offset < pad.length && offsets.length <= count) {
    offset = Math.min(pad.length, offset + sequenceLength(pad[offset]!));
    offsets.push(offset);
  }
  const size = offsets.length - 1;
  if (size === count) return pad.subarray(0, offset);
  const repeats = Math.floor(count / size);
  const tail = offsets[count % size]!;
  const result = Buffer.allocUnsafe(repeats * pad.length + tail);
  pad.copy(result);
  let written = pad.length;
  const full = repeats * pad.length;
  while (written < full) {
    const length = Math.min(written, full - written);
    result.copy(result, written, 0, length);
    written += length;
  }
  if (tail > 0) pad.copy(result, full, 0, tail);
  return result;
}

export function evaluateStringPaddingFunction(name: string, values: readonly unknown[]): unknown {
  if (values.includes(null)) return null;
  const input = bytes(values[0]);
  const value = values[1];
  const length = BigInt.asIntN(64, typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint));
  if (length < 0n || length > 1_000_000n) throw new Error('New padded length is out of range');
  let pad = values.length === 3 ? bytes(values[2]) : Buffer.from(' ');
  if (pad.length === 0) pad = Buffer.from(' ');
  const utf8 = name.endsWith('utf8');
  const current = utf8 ? codePoints(input) : input.length;
  const target = Number(length);
  if (target <= current) return decodeByteString(truncate(input, current - target, utf8));
  const extra = padding(pad, target - current, utf8);
  return decodeByteString(name.startsWith('right') || name === 'rpad' ? Buffer.concat([input, extra]) : Buffer.concat([extra, input]));
}

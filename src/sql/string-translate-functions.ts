import { isUtf8 } from 'node:buffer';
import { decodeByteString } from '../storage/byte-string.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

export function isStringTranslateFunction(name: string): boolean {
  return name === 'translate' || name === 'translateutf8';
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringTranslateFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!isStringTranslateFunction(name)) return undefined;
  if (hasParameters || types.length !== 3 || !constants[1] || !constants[2]) throw new Error(`Invalid arguments for ${name}`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (known.some((type) => !/^(?:String|FixedString\(\d+\))$/.test(scalar(type)))) throw new Error(`${name} expects strings`);
  let result = scalar(known[0]!) as DataType;
  if (known.some((type) => isNullableDataType(element(type)))) result = `Nullable(${result})` as DataType;
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})` as DataType;
  }
  return result;
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

function sequenceLength(first: number): number {
  return first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
}

function codePoints(input: Buffer): number {
  let count = 0;
  for (const byte of input) if ((byte & 0xc0) !== 0x80) count++;
  return count;
}

function point(input: Buffer, offset: number): { value: number; size: number } | undefined {
  if (offset >= input.length) return undefined;
  const size = sequenceLength(input[offset]!);
  if (offset + size > input.length) return undefined;
  const slice = input.subarray(offset, offset + size);
  if (!isUtf8(slice)) return undefined;
  return { value: size === 1 ? slice[0]! : slice.toString('utf8').codePointAt(0)!, size };
}

function translateBytes(input: Buffer, from: Buffer, to: Buffer, fixed: boolean): Buffer {
  if (fixed && from.length !== to.length) throw new Error('FixedString translation requires equal mapping lengths');
  const map = new Int16Array(128);
  for (let index = 0; index < map.length; index++) map[index] = index;
  for (let index = 0; index < from.length; index++) {
    const source = from[index]!;
    const target = index < to.length ? to[index]! : -1;
    if (source > 127 || target > 127) throw new Error('Translation mappings must be ASCII');
    map[source] = target;
  }
  const result = Buffer.allocUnsafe(input.length);
  let size = 0;
  for (const byte of input) {
    const value = byte < 128 ? map[byte]! : byte;
    if (value >= 0) result[size++] = value;
  }
  return result.subarray(0, size);
}

function translateUtf8(input: Buffer, from: Buffer, to: Buffer): Buffer {
  const map = new Map<number, Buffer | null>();
  let source = 0;
  let target = 0;
  while (source < from.length) {
    const key = point(from, source);
    if (key === undefined) throw new Error('The second argument must be valid UTF-8');
    if (target < to.length) {
      const value = point(to, target);
      if (value === undefined) throw new Error('The third argument must be valid UTF-8');
      map.set(key.value, to.subarray(target, target + value.size));
      target += value.size;
    } else map.set(key.value, null);
    source += key.size;
  }

  let result = Buffer.allocUnsafe(Math.max(16, input.length));
  let written = 0;
  const append = (part: Buffer): void => {
    if (written + part.length > result.length) {
      const grown = Buffer.allocUnsafe(Math.max(result.length * 2, written + part.length));
      result.copy(grown, 0, 0, written);
      result = grown;
    }
    part.copy(result, written);
    written += part.length;
  };
  for (let offset = 0; offset < input.length;) {
    const width = Math.min(sequenceLength(input[offset]!), input.length - offset);
    const character = point(input, offset);
    if (character === undefined) append(input.subarray(offset, offset + width));
    else {
      const replacement = map.get(character.value);
      if (replacement === undefined) append(input.subarray(offset, offset + width));
      else if (replacement !== null) append(replacement);
    }
    offset += width;
  }
  return result.subarray(0, written);
}

export function evaluateStringTranslateFunction(name: string, values: readonly unknown[], types: readonly DataType[]): unknown {
  if (values.includes(null)) return null;
  const input = bytes(values[0]);
  const from = bytes(values[1]);
  const to = bytes(values[2]);
  const utf8 = name === 'translateutf8';
  if ((utf8 ? codePoints(from) : from.length) < (utf8 ? codePoints(to) : to.length)) {
    throw new Error('The source mapping must be at least as long as the target mapping');
  }
  const fixed = /^FixedString\(\d+\)$/.test(scalar(types[0]!));
  if (utf8 && fixed) throw new Error('translateUTF8 does not support FixedString input');
  return decodeByteString(utf8 ? translateUtf8(input, from, to) : translateBytes(input, from, to, fixed));
}

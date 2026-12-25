import { ClickHouseError } from '../error-definitions.js';
import { decodeByteString } from '../storage/byte-string.js';
import { combineCityHash64 } from '../storage/cityhash.js';
import { crc32cByte } from '../storage/crc32c.js';
import { plainType } from './comparison-types.js';
import {
  baseDataType, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const pattern = /^(ngram|wordshingle)(simhash|minhash|minhasharg)(caseinsensitive)?(utf8)?$/;
const allBits = 0xffff_ffff_ffff_ffffn;

export function isStringShingleHash(name: string): boolean {
  return pattern.test(name);
}

function optionValue(value: unknown): bigint {
  if (value === null) return 0n;
  if (typeof value === 'boolean') return BigInt(Number(value));
  if (typeof value === 'bigint' || typeof value === 'number' && Number.isSafeInteger(value)) {
    return BigInt.asUintN(64, BigInt(value));
  }
  throw new Error('Expected an unsigned integer option');
}

export function stringShingleHashType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[],
  options: readonly unknown[], hasParameters: boolean,
): DataType | undefined {
  const match = pattern.exec(name);
  if (match === null) return undefined;
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  const sim = match[2] === 'simhash';
  const [first] = types;
  if (first !== undefined && plainType(first) !== 'String') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `First argument of function ${name} must be String, got ${first}`);
  }
  if (hasParameters || types.length < 1) throw new Error(name + ' received an invalid number of arguments');
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  for (let index = 1; index < Math.min(known.length, sim ? 2 : 3); index++) {
    const base = baseDataType(known[index]!);
    if (base !== 'Bool' && !/^UInt(?:8|16|32|64|128|256)$/.test(base)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `${index === 1 ? 'Second argument (shingle size)' : 'Third argument (hash count)'} ` +
        `of function ${name} must be unsigned integer, got ${known[index]}`);
    }
    if (!constants[index]) throw new Error(name + ' expects constant options');
    const value = optionValue(options[index]);
    if (value < 1n || value > 25n) throw new Error(name + ' options must be between 1 and 25');
  }
  if (types.length > (sim ? 2 : 3)) {
    throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION', `Function ${name} expect no more than ` +
      `${sim ? 'two arguments (text, shingle size)' : 'three arguments (text, shingle size, hash count)'}, got ${types.length}`);
  }
  const count = known.length > 2 ? Number(optionValue(options[2])) : 6;
  const strings = Array.from({ length: count }, () => 'String').join(', ');
  const tuple = 'Tuple(' + strings + ')';
  let result: DataType = sim ? 'UInt64' : match[2] === 'minhasharg'
    ? `Tuple(${tuple}, ${tuple})` : 'Tuple(UInt64, UInt64)';
  const element = (type: DataType): DataType => isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  if (known.some((type) => isNullableDataType(element(type)))) result = `Nullable(${result})`;
  const variable = known.filter((_type, index) => !constants[index]);
  if (sim && known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})` as DataType;
  }
  return result;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

function hashRanges(input: Buffer, ranges: readonly Range[], insensitive: boolean): bigint {
  let crc = 0xffffffff;
  let size = 0;
  for (const range of ranges) {
    for (let index = range.start; index < range.end; index++) {
      const byte = input[index]!;
      crc = crc32cByte(crc, insensitive ? byte | 0x20 : byte);
      size++;
    }
  }
  return size === 0 ? allBits : BigInt(crc);
}

function utf8Boundaries(input: Buffer): number[] {
  const offsets = [0];
  for (let index = 0; index < input.length;) {
    const first = input[index]!;
    const width = first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    index += Math.min(width, input.length - index);
    offsets.push(index);
  }
  return offsets;
}

function wordRanges(input: Buffer): Range[] {
  const wordByte = (byte: number): boolean => byte >= 128 || byte >= 48 && byte <= 57 ||
    byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122;
  const words: Range[] = [];
  for (let index = 0; index < input.length;) {
    while (index < input.length && !wordByte(input[index]!)) index++;
    const start = index;
    while (index < input.length && wordByte(input[index]!)) index++;
    if (index - start >= 4) words.push({ start, end: index });
  }
  return words;
}

function shingles(
  input: Buffer, size: number, word: boolean, utf8: boolean, insensitive: boolean,
  emit: (hash: bigint, reference: Range) => void,
): void {
  const single = (start: number, end: number): void => {
    const range = { start, end };
    emit(hashRanges(input, [range], insensitive), range);
  };
  if (word) {
    const words = wordRanges(input);
    if (words.length === 0) return;
    const count = Math.min(size, words.length);
    for (let index = 0; index + count <= words.length; index++) {
      const group = words.slice(index, index + count);
      emit(hashRanges(input, group, insensitive), { start: group[0]!.start, end: group.at(-1)!.end });
    }
  } else if (utf8) {
    const offsets = utf8Boundaries(input);
    const count = offsets.length - 1;
    if (count < size) { single(0, input.length); return; }
    // The reference UTF-8 iterator advances before emitting its first window.
    for (let index = 1; index + size <= count; index++) single(offsets[index]!, offsets[index + size]!);
  } else {
    if (input.length < size) { single(0, input.length); return; }
    for (let index = 0; index + size <= input.length; index++) single(index, index + size);
  }
}

interface HashEntry {
  readonly hash: bigint;
  readonly reference: Range;
}

function updateHeap(heap: Map<bigint, Range>, entry: HashEntry, limit: number, minimum: boolean): void {
  if (heap.has(entry.hash)) return;
  heap.set(entry.hash, entry.reference);
  if (heap.size <= limit) return;
  let worst: bigint | undefined;
  for (const hash of heap.keys()) {
    if (worst === undefined || (minimum ? hash > worst : hash < worst)) worst = hash;
  }
  heap.delete(worst!);
}

export function evaluateStringShingleHash(name: string, values: readonly unknown[]): unknown {
  if (values.some((value) => value === null)) return null;
  const input = typeof values[0] === 'string' ? Buffer.from(values[0], 'utf8') :
    values[0] instanceof Uint8Array ? Buffer.from(values[0]) : undefined;
  if (input === undefined) throw new Error(name + ' expects a String');
  const match = pattern.exec(name);
  if (match === null) throw new Error('Unknown string shingle hash function');
  const size = values.length > 1 ? Number(optionValue(values[1])) : 3;
  const limit = values.length > 2 ? Number(optionValue(values[2])) : 6;
  const word = match[1] === 'wordshingle';
  const utf8 = match[4] !== undefined;
  const insensitive = match[3] !== undefined;
  if (match[2] === 'simhash') {
    const ones = new Float64Array(32);
    let total = 0;
    let wide = 0;
    shingles(input, size, word, utf8, insensitive, (hash) => {
      total++;
      if (hash === allBits) wide++;
      const low = hash === allBits ? 0xffffffff : Number(hash);
      for (let bit = 0; bit < 32; bit++) if ((low >>> bit) & 1) ones[bit] = ones[bit]! + 1;
    });
    let low = 0;
    for (let bit = 0; bit < 32; bit++) if (ones[bit]! * 2 > total) low |= 1 << bit;
    return BigInt(low >>> 0) | (wide * 2 > total ? 0xffffffff00000000n : 0n);
  }
  const minimum = new Map<bigint, Range>();
  const maximum = new Map<bigint, Range>();
  shingles(input, size, word, utf8, insensitive, (hash, reference) => {
    const entry = { hash, reference };
    updateHeap(minimum, entry, limit, true);
    updateHeap(maximum, entry, limit, false);
  });
  const ordered = (heap: Map<bigint, Range>, descending: boolean): HashEntry[] =>
    Array.from(heap, ([hash, reference]) => ({ hash, reference })).sort((a, b) =>
      a.hash === b.hash ? 0 : (a.hash < b.hash ? -1 : 1) * (descending ? -1 : 1));
  const low = ordered(minimum, true);
  const high = ordered(maximum, false);
  if (match[2] === 'minhasharg') {
    const refs = (entries: readonly HashEntry[]): unknown[] => Array.from({ length: limit }, (_, index) => {
      const range = entries[index]?.reference;
      return range === undefined ? '' : decodeByteString(input.subarray(range.start, range.end));
    });
    return [refs(low), refs(high)];
  }
  const fold = (entries: readonly HashEntry[]): bigint =>
    entries.reduce((hash, entry) => combineCityHash64(hash, entry.hash), 0n);
  return [fold(low), fold(high)];
}

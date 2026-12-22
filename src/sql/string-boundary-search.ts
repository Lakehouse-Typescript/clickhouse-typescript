import { simpleLowerPoint, simpleUpperPoint } from '../storage/clickhouse-simple-case.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import {
  isArrayDataType, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const names = new Set([
  'startswith', 'endswith', 'starts_with', 'ends_with', 'startswithutf8', 'endswithutf8',
  'startswithcaseinsensitive', 'endswithcaseinsensitive', 'startswithcaseinsensitiveutf8', 'endswithcaseinsensitiveutf8',
  'hassubsequence', 'hassubsequencecaseinsensitive', 'hassubsequenceutf8', 'hassubsequencecaseinsensitiveutf8',
]);

export function isStringBoundarySearch(name: string): boolean {
  return names.has(name);
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringBoundarySearchType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (hasParameters || types.length !== 2) throw new Error(`${name} expects two arguments`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  const [left, right] = known.map(scalar) as [DataType, DataType];
  const subsequence = name.startsWith('hassubsequence');
  const utf8 = name.endsWith('utf8');
  const arrays = !subsequence && isArrayDataType(left) && isArrayDataType(right);
  const strings = (type: DataType): boolean => type === 'String' ||
    !subsequence && !utf8 && isFixedStringDataType(type);
  if (!arrays && (!strings(left) || !strings(right))) throw new Error(`Invalid arguments for ${name}`);
  let result: DataType = known.some((type) => isNullableDataType(element(type))) ? 'Nullable(UInt8)' : 'UInt8';
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})` as DataType;
  }
  return result;
}

function asciiLower(byte: number): number {
  return byte >= 65 && byte <= 90 ? byte + 32 : byte;
}

function continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function sequenceLength(first: number): number {
  return first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
}

function pointAt(bytes: Buffer, offset: number): { point: number; length: number } | undefined {
  if (offset >= bytes.length) return undefined;
  const first = bytes[offset]!;
  if (first < 0x80) return { point: first, length: 1 };
  if (first < 0xc2 || first > 0xf4) return undefined;
  const length = sequenceLength(first);
  if (offset + length > bytes.length) return undefined;
  const second = bytes[offset + 1]!;
  if (!continuation(second) || first === 0xe0 && second < 0xa0 || first === 0xed && second >= 0xa0 ||
      first === 0xf0 && second < 0x90 || first === 0xf4 && second >= 0x90) return undefined;
  let point = first & (length === 2 ? 0x1f : length === 3 ? 0x0f : 0x07);
  for (let index = 1; index < length; index++) {
    const byte = bytes[offset + index]!;
    if (!continuation(byte)) return undefined;
    point = (point << 6) | (byte & 0x3f);
  }
  return { point, length };
}

function byteCaseEqual(left: Buffer, a: number, right: Buffer, b: number, length: number): boolean {
  for (let index = 0; index < length; index++) {
    if (asciiLower(left[a + index]!) !== asciiLower(right[b + index]!)) return false;
  }
  return true;
}

function utf8CasePrefix(haystack: Buffer, start: number, needle: Buffer): boolean {
  if (needle.length === 0) return true;
  const first = pointAt(needle, 0);
  if (first === undefined) return false;
  const low = Buffer.from(String.fromCodePoint(simpleLowerPoint(first.point)))[0]!;
  const high = Buffer.from(String.fromCodePoint(simpleUpperPoint(first.point)))[0]!;
  if (haystack[start] !== low && haystack[start] !== high) return false;
  let a = start, b = 0;
  while (b < needle.length && a < haystack.length) {
    const x = pointAt(haystack, a), y = pointAt(needle, b);
    if (x === undefined || y === undefined || simpleLowerPoint(x.point) !== simpleLowerPoint(y.point)) return false;
    a += x.length;
    b += y.length;
  }
  return b === needle.length;
}

function utf8Boundary(haystack: Buffer, needle: Buffer, starts: boolean): boolean {
  let count = 0;
  for (const byte of needle) if (!continuation(byte)) count++;
  let boundary = starts ? 0 : haystack.length;
  for (let index = 0; index < count; index++) {
    if (starts) {
      if (boundary >= haystack.length) break;
      boundary = Math.min(haystack.length, boundary + sequenceLength(haystack[boundary]!));
    } else {
      if (boundary === 0) break;
      boundary--;
      while (boundary > 0 && continuation(haystack[boundary]!)) boundary--;
    }
  }
  return (starts ? haystack.subarray(0, boundary) : haystack.subarray(boundary)).equals(needle);
}

function subsequence(haystack: Buffer, needle: Buffer, utf8: boolean, insensitive: boolean): boolean {
  if (needle.length === 0) return true;
  let a = 0, b = 0;
  while (a < haystack.length && b < needle.length) {
    if (utf8) {
      const x = pointAt(haystack, a), y = pointAt(needle, b);
      if (x === undefined || y === undefined) return false;
      if ((insensitive ? simpleLowerPoint(x.point) : x.point) === (insensitive ? simpleLowerPoint(y.point) : y.point)) {
        b += y.length;
      }
      a += x.length;
    } else {
      const x = haystack[a++]!, y = needle[b]!;
      if ((insensitive ? asciiLower(x) : x) === (insensitive ? asciiLower(y) : y)) b++;
    }
  }
  return b === needle.length;
}

export function evaluateStringBoundarySearch(name: string, haystack: unknown, needle: unknown): number | null {
  if (haystack === null || needle === null) return null;
  const bytes = (value: unknown): Buffer => {
    if (typeof value === 'string') return Buffer.from(value, 'utf8');
    if (value instanceof Uint8Array) return Buffer.from(value);
    throw new Error(`${name} expects strings`);
  };
  const input = bytes(haystack), match = bytes(needle);
  const utf8 = name.endsWith('utf8'), insensitive = name.includes('caseinsensitive');
  if (name.startsWith('hassubsequence')) return Number(subsequence(input, match, utf8, insensitive));
  if (match.length > input.length) return 0;
  const starts = name.startsWith('starts');
  const offset = starts ? 0 : input.length - match.length;
  if (insensitive) {
    return Number(utf8 ? utf8CasePrefix(input, offset, match) : byteCaseEqual(input, offset, match, 0, match.length));
  }
  if (utf8) return Number(utf8Boundary(input, match, starts));
  return Number(input.subarray(offset, offset + match.length).equals(match));
}

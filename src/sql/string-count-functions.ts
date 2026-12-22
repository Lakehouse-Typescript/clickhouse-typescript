import { isAscii, isUtf8 } from 'node:buffer';
import { simpleLowerPoint as lowerPoint, simpleUpperPoint as upperPoint } from '../storage/clickhouse-simple-case.js';
import { enumLabelForValue, isEnumDataType } from '../storage/enums.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';
import { regexFor } from './string-pattern-functions.js';

const names = new Set(['countsubstrings', 'countsubstringscaseinsensitive', 'countsubstringscaseinsensitiveutf8',
  'countmatches', 'countmatchescaseinsensitive']);

export function isStringCountingFunction(name: string): boolean {
  return names.has(name);
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringCountingFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!names.has(name)) return undefined;
  const regex = name.startsWith('countmatches');
  if (hasParameters || (regex ? types.length !== 2 : types.length < 2 || types.length > 3)) {
    throw new Error(`Invalid arguments for ${name}`);
  }
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  if (!regex && types.length === 3 && constants[0] && constants[1] && !constants[2]) {
    throw new Error(`${name} cannot use a varying start position with two constant strings`);
  }
  const known = types as readonly DataType[];
  const input = scalar(known[0]!);
  if (input !== 'String' && !(regex ? /^FixedString\(\d+\)$/.test(input) : isEnumDataType(input)) ||
      scalar(known[1]!) !== 'String' || regex && !constants[1] ||
      known.length === 3 && !/^(?:Bool|UInt(?:8|16|32|64|128|256))$/.test(scalar(known[2]!))) {
    throw new Error(`Invalid arguments for ${name}`);
  }
  let result: DataType = known.some((type) => isNullableDataType(element(type))) ? 'Nullable(UInt64)' : 'UInt64';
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

function asciiLower(input: Buffer): Buffer {
  const result = Buffer.from(input);
  for (let index = 0; index < result.length; index++) {
    const byte = result[index]!;
    if (byte >= 65 && byte <= 90) result[index] = byte + 32;
  }
  return result;
}

function continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function advance(input: Buffer, count: bigint): number {
  if (count <= 0n) return 0;
  for (let index = 0; index < input.length; index++) {
    if (!continuation(input[index]!)) {
      if (count === 0n) return index;
      count--;
    }
  }
  return input.length;
}

function utf8Width(input: Buffer, index: number, strict: boolean): number {
  const first = input[index]!;
  if (first < 0x80) return 1;
  const width = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 :
    first >= 0xf0 && first <= 0xf4 ? 4 : 0;
  if (width === 0 || index + width > input.length) return 0;
  for (let i = 1; i < width; i++) if (!continuation(input[index + i]!)) return 0;
  const second = input[index + 1]!;
  if (strict && (first === 0xe0 && second < 0xa0 || first === 0xed && second >= 0xa0 ||
      first === 0xf0 && second < 0x90 || first === 0xf4 && second >= 0x90)) return 0;
  return width;
}

function pointAt(input: Buffer, index: number): { point: number; width: number } | undefined {
  if (index >= input.length) return undefined;
  const width = utf8Width(input, index, true);
  if (width === 0) return undefined;
  return { point: width === 1 ? input[index]! : input.subarray(index, index + width).toString('utf8').codePointAt(0)!, width };
}

function searchWidth(first: number): number {
  return first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
}

function countUtf8Insensitive(haystack: Buffer, needle: Buffer, start: number): number {
  if (!isUtf8(needle)) return 0;
  const first = pointAt(needle, 0);
  if (first === undefined) return 0;
  const lower = Buffer.from(String.fromCodePoint(lowerPoint(first.point)))[0]!;
  const upper = Buffer.from(String.fromCodePoint(upperPoint(first.point)))[0]!;
  const needlePoints: number[] = [];
  for (let index = 0; index < needle.length;) {
    const item = pointAt(needle, index)!;
    needlePoints.push(lowerPoint(item.point));
    index += item.width;
  }
  let count = 0;
  for (let index = start; index < haystack.length;) {
    const byte = haystack[index]!;
    if (byte === lower || byte === upper) {
      let position = index + (first.point < 128 ? 1 : 0);
      let matched = first.point < 128 ? 1 : 0;
      while (matched < needlePoints.length) {
        const item = pointAt(haystack, position);
        if (item === undefined || lowerPoint(item.point) !== needlePoints[matched]) break;
        position += item.width;
        matched++;
      }
      if (matched === needlePoints.length) {
        count++;
        // The reference advances by the needle's byte length after each match.
        index += needle.length;
        continue;
      }
    }
    index += searchWidth(byte);
  }
  return count;
}

function countSubstrings(name: string, haystack: Buffer, needle: Buffer, start: bigint): number {
  if (needle.length === 0) return 0;
  if (name.endsWith('utf8')) {
    const from = start <= 1n ? 0 : advance(haystack, start - 1n);
    return countUtf8Insensitive(haystack, needle, from);
  }
  const insensitive = name.endsWith('caseinsensitive');
  const input = insensitive ? asciiLower(haystack) : haystack;
  const search = insensitive ? asciiLower(needle) : needle;
  if (start > BigInt(input.length) + 1n) return 0;
  let position = start <= 1n ? 0 : Number(start - 1n);
  let count = 0;
  while ((position = input.indexOf(search, position)) >= 0) { count++; position += search.length; }
  return count;
}

interface RegexSegment {
  readonly text: string;
  readonly start: number;
  readonly startsAtBeginning: boolean;
  readonly endsAtEnd: boolean;
}

function regexSegments(input: Buffer): RegexSegment[] {
  if (isUtf8(input)) return [{ text: input.toString('utf8'), start: 0, startsAtBeginning: true, endsAtEnd: true }];
  const segments: RegexSegment[] = [];
  for (let index = 0; index < input.length;) {
    const start = index;
    let text = '';
    while (index < input.length) {
      const width = utf8Width(input, index, false);
      if (width === 0) break;
      const part = input.subarray(index, index + width);
      text += isUtf8(part) ? part.toString('utf8') : '\u{10fffd}';
      index += width;
    }
    if (text !== '') segments.push({ text, start, startsAtBeginning: start === 0, endsAtEnd: index === input.length });
    index++;
  }
  return segments;
}

function countMatches(input: Buffer, pattern: Buffer, insensitive: boolean, stopAtEmpty: boolean): number {
  if (!isUtf8(pattern)) throw new Error('Invalid UTF-8 regular expression');
  const source = pattern.toString('utf8');
  const regex = regexFor(source, insensitive);
  if (source === '' || input.length === 0) return 0;
  if (source === '\\C') return input.length;
  if (source === '.') {
    return regexSegments(input).reduce((count, segment) => count + Array.from(segment.text).length, 0);
  }
  if ((!insensitive || isAscii(input)) && /^[A-Za-z0-9_ ,:;/\-]+$/.test(source)) {
    return countSubstrings(insensitive ? 'countsubstringscaseinsensitive' : 'countsubstrings', input, pattern, 0n);
  }
  let count = 0;
  for (const segment of regexSegments(input)) {
    if (stopAtEmpty && !segment.startsAtBeginning) {
      // An invalid byte can itself produce an empty match before the next UTF-8 segment.
      const previous = segment.start < 2 ? '' : String.fromCharCode(input[segment.start - 2]!);
      const context = previous === '' ? '' : /[A-Za-z0-9_]/.test(previous) ? 'a' : previous === '\n' ? '\n' : '!';
      regex.lastIndex = context.length;
      const gap = regex.exec(source.includes('$') || source.includes('\\z') ? context + '!' : context);
      if (gap?.index === context.length && gap[0] === '') return count;
    }
    // A nonword prefix preserves boundary and start-anchor context after an invalid byte.
    const prefix = segment.startsAtBeginning ? '' : '!';
    const text = prefix + segment.text;
    const length = Array.from(text).length;
    for (let position = prefix.length; position < length;) {
      regex.lastIndex = position;
      const match = regex.exec(text);
      if (match === null || match.index >= length) break;
      const size = Array.from(match[0] ?? '').length;
      if (size === 0) {
        if (stopAtEmpty) return count;
        position = match.index + 1;
      } else {
        // A segment ending at an invalid byte is not the end of the input.
        if (!segment.endsAtEnd && source.includes('$') && match.index + size === length) {
          position = match.index + Math.max(1, size);
          continue;
        }
        count++;
        position = match.index + size;
      }
    }
  }
  return count;
}

export function evaluateStringCountingFunction(
  name: string, values: readonly unknown[], types: readonly DataType[], stopAtEmpty: boolean,
): unknown {
  if (values.includes(null)) return null;
  const haystack = bytes(values[0], types[0]!);
  const needle = bytes(values[1], types[1]!);
  if (name.startsWith('countmatches')) return countMatches(haystack, needle, name.endsWith('caseinsensitive'), stopAtEmpty);
  const value = values[2];
  const start = value === undefined ? 0n : typeof value === 'boolean' ? BigInt(Number(value)) : BigInt(value as number | bigint);
  return countSubstrings(name, haystack, needle, BigInt.asUintN(64, start));
}

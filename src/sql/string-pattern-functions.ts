import { isUtf8 } from 'node:buffer';
import { matchesOf, RegularExpression } from '../regular-expression.js';
import { decodeByteString } from '../storage/byte-string.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isNullableDataType,
  lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';
import { isAsciiText, plainRegExp } from './plain-regexp.js';

const patternNames = new Set(['match', 'extract', 'extractall', 'replaceregexpone', 'replaceregexpall', 'splitbyregexp']);
const multiPattern = /^multisearch(any|firstindex|firstposition|allpositions)(caseinsensitive)?(utf8)?$/;
const cache = new Map<string, RegularExpression>();

export function isStringPatternFunction(name: string): boolean {
  return patternNames.has(name) || multiPattern.test(name);
}

function unwrap(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) type = lowCardinalityElementDataType(type);
  return isNullableDataType(type) ? type.slice(9, -1) as DataType : type;
}

function stringType(type: DataType | undefined): boolean {
  if (type === undefined) return false;
  const base = unwrap(type);
  return base === 'String' || base === 'Nothing' || isFixedStringDataType(base);
}

export function stringPatternFunctionType(
  name: string, types: readonly (DataType | undefined)[], hasParameters: boolean,
): DataType | undefined {
  if (!isStringPatternFunction(name)) return undefined;
  if (hasParameters) throw new Error(`${name} does not accept parameters`);
  const multi = multiPattern.exec(name);
  if (multi !== null) {
    const needles = types[1];
    if (types.length !== 2 || !stringType(types[0]) || needles === undefined || !isArrayDataType(needles) ||
        !stringType(arrayElementDataType(needles))) throw new Error(`${name} expects a String and an Array of Strings`);
    if (multi[1] === 'allpositions') return 'Array(UInt64)';
  } else {
    const count = name === 'splitbyregexp' ? [2, 3] : name.startsWith('replaceregexp') ? [3] : [2];
    if (!count.includes(types.length) || !stringType(types[0]) || !stringType(types[1]) ||
        name.startsWith('replaceregexp') && !stringType(types[2]) ||
        name === 'splitbyregexp' && types.length === 3 && !/^(?:Nullable\()?U?Int(?:8|16|32|64|128|256)\)?$/.test(types[2] ?? '')) {
      throw new Error(`Invalid arguments for ${name}`);
    }
    if (name === 'splitbyregexp' || name === 'extractall') {
      return types.includes('Nullable(Nothing)') && name === 'splitbyregexp' && types[0] === 'Nullable(Nothing)'
        ? 'Nullable(Nothing)' : 'Array(String)';
    }
  }
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  let result: DataType = name === 'match' || multi?.[1] === 'any' ? 'UInt8' :
    multi !== null ? 'UInt64' : 'String';
  if (types.some((type) => type !== undefined && isNullableDataType(
    isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type,
  ))) result = `Nullable(${result})`;
  if (types[0] !== undefined && isLowCardinalityDataType(types[0])) result = `LowCardinality(${result})`;
  return result;
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

export function regexFor(pattern: string, caseInsensitive = false): RegularExpression {
  const key = (caseInsensitive ? 'i:' : 's:') + pattern;
  let regex = cache.get(key);
  if (regex === undefined) {
    regex = new RegularExpression(pattern, { dotAll: true, ignoreCase: caseInsensitive });
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(key, regex);
  }
  return regex;
}

function inputText(input: Buffer): { text: string; encoding: 'utf8' | 'latin1' } {
  const encoding = isUtf8(input) ? 'utf8' : 'latin1';
  return { text: input.toString(encoding), encoding };
}

function patternText(input: Buffer): string {
  if (!isUtf8(input)) throw new Error('Invalid UTF-8 regular expression');
  return input.toString('utf8');
}

function captureCount(pattern: string): number {
  let count = 0;
  let inClass = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '\\') { index++; continue; }
    if (char === '[' && !inClass) { inClass = true; continue; }
    if (char === ']' && inClass) { inClass = false; continue; }
    if (char === '(' && !inClass && (pattern[index + 1] !== '?' || pattern.startsWith('(?P<', index) ||
        pattern.startsWith('(?<', index))) count++;
  }
  return count;
}

function replacementParts(replacement: string, groups: number): (string | number)[] {
  const parts: (string | number)[] = [];
  let literal = '';
  for (let index = 0; index < replacement.length; index++) {
    const char = replacement[index]!;
    if (char !== '\\' || index + 1 === replacement.length) { literal += char; continue; }
    const next = replacement[++index]!;
    if (next >= '0' && next <= '9') {
      const group = Number(next);
      if (group > groups) throw new Error(`Invalid substitution \\${group} for ${groups} capturing groups`);
      if (literal !== '') { parts.push(literal); literal = ''; }
      parts.push(group);
    } else literal += next;
  }
  if (literal !== '') parts.push(literal);
  return parts;
}

function splitRegexp(input: Buffer, pattern: string, maximum: number | undefined, includeRemainder: boolean): unknown[] {
  if (pattern === '') {
    if (maximum === undefined) return Array.from(input, (byte) => decodeByteString(Buffer.from([byte])));
    const result: unknown[] = [];
    for (let index = 0; index < input.length && result.length < maximum; index++) {
      if (includeRemainder && result.length === maximum - 1) { result.push(decodeByteString(input.subarray(index))); break; }
      result.push(decodeByteString(input.subarray(index, index + 1)));
    }
    return result;
  }
  if (includeRemainder && maximum === 1) return [decodeByteString(input)];
  const { text, encoding } = inputText(input);
  const result: unknown[] = [];
  let start = 0;
  for (const part of matchesOf(regexFor(pattern), text)) {
    if (part.start === part.end) break;
    result.push(decodeByteString(Buffer.from(text.slice(start, part.start), encoding)));
    start = part.end;
    if (maximum !== undefined && result.length === maximum) return result;
    if (includeRemainder && maximum !== undefined && result.length === maximum - 1) break;
  }
  result.push(decodeByteString(Buffer.from(text.slice(start), encoding)));
  return result;
}

function asciiLower(input: Buffer): Buffer {
  const result = Buffer.from(input);
  for (let index = 0; index < result.length; index++) {
    const byte = result[index]!;
    if (byte >= 65 && byte <= 90) result[index] = byte + 32;
  }
  return result;
}

function multiSearch(name: string, haystack: Buffer, needles: readonly unknown[]): unknown {
  const options = multiPattern.exec(name)!;
  const utf8 = options[3] !== undefined;
  const insensitive = options[2] !== undefined;
  const hay = utf8 ? Array.from(haystack.toString('utf8'), (c) => insensitive ? c.toLowerCase() : c) : undefined;
  const raw = !utf8 && insensitive ? asciiLower(haystack) : haystack;
  const positions = needles.map((value) => {
    if (value === null || haystack.length === 0) return 0;
    const needle = bytes(value);
    if (utf8) {
      const part = Array.from(needle.toString('utf8'), (c) => insensitive ? c.toLowerCase() : c);
      if (part.length === 0) return 1;
      for (let index = 0; index + part.length <= hay!.length; index++) {
        if (part.every((character, i) => character === hay![index + i])) return index + 1;
      }
      return 0;
    }
    const index = raw.indexOf(insensitive ? asciiLower(needle) : needle);
    return index < 0 ? 0 : index + 1;
  });
  if (options[1] === 'allpositions') return positions;
  if (options[1] === 'any') return Number(positions.some((position) => position !== 0));
  if (options[1] === 'firstindex') return positions.findIndex((position) => position !== 0) + 1;
  return positions.reduce((minimum, position) => position === 0 ? minimum : Math.min(minimum || Infinity, position), 0);
}

/** The result for ASCII text and a pattern that JavaScript can match. Every offset is then the same in bytes and in characters. */
function evaluatePlainPattern(name: string, [input, pattern, replacement]: readonly unknown[]): unknown {
  if (typeof input !== 'string' || typeof pattern !== 'string' || !isAsciiText(input)) return undefined;
  const regex = plainRegExp(pattern, input);
  if (regex === undefined) return undefined;
  if (name === 'match') return Number(regex.test(input));
  if (name === 'extract' || name === 'extractall') {
    const result: string[] = [];
    for (let match = regex.exec(input); match !== null && match[0] !== ''; match = regex.exec(input)) {
      const token = match.length > 1 ? match[1] ?? '' : match[0];
      if (name === 'extract') return token;
      result.push(token);
    }
    return name === 'extract' ? '' : result;
  }
  if (typeof replacement !== 'string') return undefined;
  const parts = knownReplacement(replacement, pattern);
  let result = '';
  let previous = 0;
  for (let match = regex.exec(input); match !== null; match = regex.exec(input)) {
    result += input.slice(previous, match.index);
    for (const part of parts) result += typeof part === 'number' ? match[part] ?? '' : part;
    previous = match.index + match[0].length;
    if (name === 'replaceregexpone') break;
    if (match[0] === '') regex.lastIndex = match.index + 1;
  }
  return result + input.slice(previous);
}

let lastReplacement: { readonly text: string; readonly pattern: string; readonly parts: readonly (string | number)[] } | undefined;

function knownReplacement(text: string, pattern: string): readonly (string | number)[] {
  if (lastReplacement === undefined || lastReplacement.text !== text || lastReplacement.pattern !== pattern) {
    lastReplacement = { text, pattern, parts: replacementParts(text, captureCount(pattern)) };
  }
  return lastReplacement.parts;
}

export function evaluateStringPatternFunction(name: string, values: readonly unknown[], includeRemainder: boolean): unknown {
  const multi = multiPattern.test(name);
  if (multi) {
    if (!Array.isArray(values[1])) throw new Error(`${name} expects an Array of Strings`);
    if (values[0] === null) return name.includes('allpositions') ? values[1].map(() => 0) : null;
    return multiSearch(name, bytes(values[0]), values[1]);
  }
  if (name === 'splitbyregexp') {
    if (values[0] === null) return null;
    const maximum = values[2] === undefined || values[2] === null || Number(values[2]) <= 0 ? undefined :
      Math.min(Number(values[2]), Number.MAX_SAFE_INTEGER);
    return splitRegexp(values[1] === null ? Buffer.alloc(0) : bytes(values[1]), patternText(bytes(values[0])), maximum, includeRemainder);
  }
  if (values.some((value) => value === null)) return name === 'extractall' ? [] : null;
  const plain = evaluatePlainPattern(name, values);
  if (plain !== undefined) return plain;
  const { text, encoding } = inputText(bytes(values[0]));
  const pattern = patternText(bytes(values[1]));
  const regex = regexFor(pattern);
  if (name === 'match') return Number(regex.test(text));
  if (name === 'extract' || name === 'extractall') {
    if (pattern === '') return name === 'extract' ? '' : [];
    const result: unknown[] = [];
    for (const { match } of matchesOf(regex, text)) {
      if (match[0] === '') break;
      const token = match.length > 1 ? match[1] ?? '' : match[0] ?? '';
      result.push(decodeByteString(Buffer.from(token, encoding)));
      if (name === 'extract') return result[0];
    }
    return name === 'extract' ? '' : result;
  }
  if (pattern === '') return decodeByteString(bytes(values[0]));
  const replacement = patternText(bytes(values[2]));
  const parts = replacementParts(replacement, captureCount(pattern));
  // ClickHouse advances one byte after an empty replacement match.
  const interior = regex.exec('\ufffd\ufffd\ufffd', 2);
  const emptyInsideUtf8 = interior?.index === 2 && interior.groups[0] === '';
  const result: Buffer[] = [];
  let previous = 0;
  for (const { match, start, end } of matchesOf(regex, text)) {
    result.push(Buffer.from(text.slice(previous, start), encoding));
    let replacementText = '';
    for (const part of parts) replacementText += typeof part === 'number' ? match[part] ?? '' : part;
    const replacementBytes = Buffer.from(replacementText, encoding);
    result.push(replacementBytes);
    previous = end;
    if (name === 'replaceregexpone') break;
    if (start === end && encoding === 'utf8' && emptyInsideUtf8 && start < text.length) {
      const character = String.fromCodePoint(text.codePointAt(start)!);
      const encoded = Buffer.from(character);
      if (encoded.length > 1) {
        for (let index = 0; index < encoded.length; index++) {
          result.push(encoded.subarray(index, index + 1));
          if (index + 1 < encoded.length) result.push(replacementBytes);
        }
        previous += character.length;
      }
    }
  }
  result.push(Buffer.from(text.slice(previous), encoding));
  return decodeByteString(Buffer.concat(result));
}

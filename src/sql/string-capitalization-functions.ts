import { isUtf8 } from 'node:buffer';
import { decodeByteString } from '../storage/byte-string.js';
import { isReferenceLetter, isReferenceNumber, simpleLowerPoint, simpleUpperPoint } from '../storage/clickhouse-simple-case.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const names = new Set(['initcap', 'initcaputf8', 'soundex']);

export function isStringCapitalizationFunction(name: string): boolean {
  return names.has(name);
}

export function stringCapitalizationFunctionType(
  name: string, types: readonly (DataType | undefined)[], hasParameters: boolean,
): DataType | undefined {
  if (!names.has(name)) return undefined;
  if (hasParameters || types.length !== 1) throw new Error(`Invalid arguments for ${name}`);
  const type = types[0];
  if (type === undefined || type === 'Nullable(Nothing)') return type;
  const nested = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  const scalar = isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
  if (!/^(?:String|FixedString\(\d+\))$/.test(scalar)) throw new Error(`${name} expects a String or FixedString`);
  return type;
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

function asciiLetter(byte: number): boolean {
  return byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122;
}

function asciiInitcap(input: Buffer): Buffer {
  const result = Buffer.allocUnsafe(input.length);
  let previous = false;
  for (let index = 0; index < input.length; index++) {
    const byte = input[index]!;
    const letter = asciiLetter(byte);
    result[index] = letter ? previous ? byte | 32 : byte & ~32 : byte;
    previous = letter || byte >= 48 && byte <= 57;
  }
  return result;
}

function utf8Initcap(input: Buffer): Buffer {
  const result = Buffer.from(input);
  let previous = false;
  for (let offset = 0; offset < input.length;) {
    const first = input[offset]!;
    if (first < 128) {
      const letter = asciiLetter(first);
      result[offset] = letter ? previous ? first | 32 : first & ~32 : first;
      previous = letter || first >= 48 && first <= 57;
      offset++;
      continue;
    }
    const width = first < 0xc0 || first >= 0xf8 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    const part = input.subarray(offset, Math.min(input.length, offset + width));
    if (part.length !== width || !isUtf8(part)) {
      offset++;
      previous = false;
      continue;
    }
    const point = width === 1 ? first : part.toString('utf8').codePointAt(0)!;
    const letter = isReferenceLetter(point);
    const alphanumeric = letter || isReferenceNumber(point);
    const mapped = letter ? previous ? simpleLowerPoint(point) : simpleUpperPoint(point) : point;
    const encoded = mapped === point ? undefined : Buffer.from(String.fromCodePoint(mapped));
    if (encoded === undefined || encoded.length === width) {
      encoded?.copy(result, offset);
      offset += width;
      previous = alphanumeric;
    } else {
      offset++;
      previous = false;
    }
  }
  return result;
}

function soundex(input: Buffer): string {
  const codes = '01230120022455012623010202';
  let result = '';
  let previous = '0';
  for (const byte of input) {
    if (!asciiLetter(byte)) continue;
    const letter = byte & ~32;
    const code = codes[letter - 65]!;
    if (result === '') result = String.fromCharCode(letter);
    else if (code !== '0' && code !== previous) result += code;
    previous = code;
    if (result.length === 4) break;
  }
  return result.padEnd(4, '0');
}

export function evaluateStringCapitalizationFunction(name: string, value: unknown, type: DataType): unknown {
  if (value === null) return null;
  const nested = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  const scalar = isNullableDataType(nested) ? nested.slice(9, -1) : nested;
  if (scalar.startsWith('FixedString(') && name !== 'initcap') throw new Error(`${name} does not support FixedString input`);
  const input = bytes(value);
  if (name === 'soundex') return soundex(input);
  return decodeByteString(name === 'initcap' ? asciiInitcap(input) : utf8Initcap(input));
}

import { isAscii, isUtf8 } from 'node:buffer';
import { decodeByteString } from '../storage/byte-string.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const names = new Set(['ascii', 'isascii', 'isvalidascii', 'isvalidutf8', 'tovalidutf8']);
const replacement = Buffer.from('\ufffd');

export function isStringValidityFunction(name: string): boolean {
  return names.has(name);
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringValidityFunctionType(
  name: string, types: readonly (DataType | undefined)[], hasParameters: boolean,
): DataType | undefined {
  if (hasParameters || types.length !== 1) throw new Error(`${name} expects one argument`);
  const type = types[0];
  if (type === 'Nullable(Nothing)') return type;
  if (type === undefined) return undefined;
  const nested = scalar(type);
  if (nested !== 'String' && !isFixedStringDataType(nested)) throw new Error(`${name} expects a String or FixedString`);
  let result: DataType = name === 'tovalidutf8' ? nested : name === 'ascii' ? 'Int32' : 'UInt8';
  if (isNullableDataType(element(type))) result = `Nullable(${result})` as DataType;
  if (isLowCardinalityDataType(type)) result = `LowCardinality(${result})` as DataType;
  return result;
}

function legalSequence(bytes: Buffer, offset: number, length: number): boolean {
  const first = bytes[offset]!;
  const second = bytes[offset + 1]!;
  if (length === 2) return first >= 0xc2 && first <= 0xdf && (second & 0xc0) === 0x80;
  const third = bytes[offset + 2]!;
  if ((second & 0xc0) !== 0x80 || (third & 0xc0) !== 0x80) return false;
  if (length === 3) {
    return first >= 0xe0 && first <= 0xef && !(first === 0xe0 && second < 0xa0) &&
      !(first === 0xed && second >= 0xa0);
  }
  return first >= 0xf0 && first <= 0xf4 && (bytes[offset + 3]! & 0xc0) === 0x80 &&
    !(first === 0xf0 && second < 0x90) && !(first === 0xf4 && second >= 0x90);
}

function repairUtf8(bytes: Buffer): Buffer {
  if (isUtf8(bytes)) return bytes;
  const parts: Buffer[] = [];
  let validStart = 0;
  let offset = 0;
  let replaced = false;
  const flush = (): void => {
    if (offset > validStart) {
      parts.push(bytes.subarray(validStart, offset));
      replaced = false;
    }
  };
  const replace = (): void => {
    if (!replaced) { parts.push(replacement); replaced = true; }
  };
  while (offset < bytes.length) {
    const first = bytes[offset]!;
    if (first < 0x80) { offset++; continue; }
    const length = first >= 0xc0 && first < 0xe0 ? 2 : first >= 0xe0 && first < 0xf0 ? 3 :
      first >= 0xf0 && first < 0xf8 ? 4 : 5;
    if (length <= 4 && offset + length > bytes.length) break;
    if (length <= 4 && legalSequence(bytes, offset, length)) { offset += length; continue; }
    flush();
    replace();
    offset++;
    validStart = offset;
  }
  flush();
  if (offset < bytes.length) replace();
  return Buffer.concat(parts);
}

export function evaluateStringValidityFunction(name: string, value: unknown, type: DataType): unknown {
  if (value === null) return null;
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') :
    value instanceof Uint8Array ? Buffer.from(value) : undefined;
  if (bytes === undefined) throw new Error(`${name} expects a String`);
  if (name === 'ascii') return bytes[0] ?? 0;
  if (name === 'isascii' || name === 'isvalidascii') return Number(isAscii(bytes));
  if (name === 'isvalidutf8') return Number(isUtf8(bytes));
  if (isFixedStringDataType(scalar(type))) throw new Error('FixedString is not supported by toValidUTF8');
  return decodeByteString(repairUtf8(bytes));
}

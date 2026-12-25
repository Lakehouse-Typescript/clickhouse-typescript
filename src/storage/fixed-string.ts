import { ClickHouseError } from '../error-definitions.js';
export type FixedStringDataType = `FixedString(${number})`;

export function isFixedStringDataType(type: string): type is FixedStringDataType {
  const match = /^FixedString\((\d+)\)$/.exec(type);
  if (match === null) return false;
  const length = Number(match[1]);
  return Number.isSafeInteger(length) && length > 0;
}

export function fixedStringLength(type: string): number {
  if (!isFixedStringDataType(type)) throw new Error(`Invalid FixedString data type ${type}`);
  return Number(/^FixedString\((\d+)\)$/.exec(type)?.[1]);
}

export function trimFixedStringPadding(value: Uint8Array): Buffer {
  let end = value.length;
  while (end > 0 && value[end - 1] === 0) end -= 1;
  return Buffer.from(value.subarray(0, end));
}

export function normalizeFixedStringValue(type: string, value: unknown): Buffer {
  const length = fixedStringLength(type);
  const bytes = typeof value === 'string'
    ? Buffer.from(value, 'utf8')
    : value instanceof Uint8Array
      ? Buffer.from(value)
      : undefined;
  if (bytes === undefined) throw new Error(`Expected bytes or a string for ${type}`);
  if (bytes.byteLength > length) {
    throw new ClickHouseError('TOO_LARGE_STRING_SIZE', `String too long for type ${type}`);
  }
  if (bytes.byteLength === length) return bytes;
  const padded = Buffer.alloc(length);
  bytes.copy(padded);
  return padded;
}

export function encodeFixedStringValue(type: string, value: unknown): Buffer {
  return normalizeFixedStringValue(type, value);
}

export function decodeFixedStringValue(
  type: string,
  data: Buffer,
  offset = 0,
): { readonly value: Buffer; readonly nextOffset: number } {
  const length = fixedStringLength(type);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + length > data.byteLength) {
    throw new Error(`Not enough bytes to decode ${type}`);
  }
  return {
    value: Buffer.from(data.subarray(offset, offset + length)),
    nextOffset: offset + length,
  };
}

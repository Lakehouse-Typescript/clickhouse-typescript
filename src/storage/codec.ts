import { isAscii, isUtf8 } from 'node:buffer';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { bfloat16Bits, bfloat16Value } from './bfloat16.js';
import { cityHash128 } from './cityhash.js';
import { decodeBoolByte, encodeBoolByte } from './bool-byte.js';
import { createFloatBitArray, floatBitsKey, pairPreservingFloatBits, readFloat32LE, writeFloat32LE } from './float-bits.js';
import { decodeSignedBigIntLE, encodeSignedBigIntLE } from './decimal.js';
import {
  decodeAddressValue,
  encodeAddressValue,
  isAddressDataType,
  normalizeAddressValue,
} from './address-types.js';
import {
  decodeFixedStringValue,
  encodeFixedStringValue,
  fixedStringLength,
  isFixedStringDataType,
} from './fixed-string.js';
import { enumCodeForValue, enumDefaultValue } from './enums.js';
import {
  aggregateFunctionStateUsesClickHouseSerialization,
  aggregateFunctionStateBinaryLength,
  createEmptyAggregateFunctionState,
  validateAggregateFunctionState,
} from './aggregate-state.js';
import {
  isAggregateFunctionDataType,
  arrayElementDataType,
  baseDataType,
  isDataType,
  isArrayDataType,
  isLowCardinalityDataType,
  isMapDataType,
  isJsonDataType,
  isNullableDataType,
  isNullableValueType,
  isTupleDataType,
  isVariantDataType,
  DynamicValue,
  isDynamicIntegerType,
  isDynamicValue,
  lowCardinalityElementDataType,
  mapKeyValueDataTypes,
  normalizeValue,
  restoreStoredJsonValue,
  simpleAggregateFunctionInfo,
  tupleFields,
  variantDataTypes,
  type BaseDataType,
  type ColumnValue,
  type DataType,
  type DynamicIntegerType,
} from './types.js';
import type { CompressionCodec } from './types.js';
import { parseStoredJson, serializeStoredJson } from './json-data.js';
import type { JsonValue } from './json-data.js';

export type ColumnStorageFormat = 'legacy' | 'clickhouse' | 'native';
const MAX_DECOMPRESSED_GRANULE_BYTES = 256 * 1024 * 1024;

export interface ColumnMark {
  readonly row: number;
  readonly offset: number;
}

export interface EncodedColumn {
  readonly data: Buffer;
  readonly marks: readonly ColumnMark[];
  readonly nullMap?: Buffer;
  /** The column before compression, only when the caller asked for it. */
  readonly uncompressedData?: Buffer;
}

const FIXED_WIDTH: Partial<Record<BaseDataType, number>> = {
  UInt8: 1,
  UInt16: 2,
  UInt32: 4,
  UInt64: 8,
  UInt128: 16,
  UInt256: 32,
  UInt512: 64,
  Int8: 1,
  Int16: 2,
  Int32: 4,
  Int64: 8,
  Int128: 16,
  Int256: 32,
  Int512: 64,
  Float32: 4,
  Float64: 8,
  BFloat16: 2,
  Enum8: 1,
  Enum16: 2,
  Date: 2,
  Date32: 4,
  DateTime: 4,
  DateTime64: 8,
  Time: 4,
  Time64: 8,
  Decimal32: 4,
  Decimal64: 8,
  Decimal128: 16,
  Decimal256: 32,
  Decimal512: 64,
  Bool: 1,
  UUID: 16,
  IPv4: 4,
  IPv6: 16,
};

export function encodeColumn(
  type: DataType,
  values: readonly ColumnValue[],
  indexGranularity: number,
  compression: CompressionCodec = { method: 'NONE' },
  storageFormat: ColumnStorageFormat = 'clickhouse',
  keepUncompressed = false,
): EncodedColumn {
  const storedType = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  const chunks: Buffer[] = [];
  const marks: ColumnMark[] = [];
  const nullable = isNullableDataType(storedType);
  const lowCardinality = isLowCardinalityDataType(storedType);
  const nullMap = nullable ? Buffer.alloc(values.length) : undefined;
  const valueType = nullable ? storedType.slice('Nullable('.length, -1) as DataType : storedType;
  const storedDefault = nullable ? defaultValue(valueType) : undefined;
  const native = storageFormat === 'native';
  const uncompressed: Buffer[] = [];
  let byteOffset = 0;

  for (let start = 0; start < values.length; start += indexGranularity) {
    const end = Math.min(start + indexGranularity, values.length);
    marks.push({ row: start, offset: byteOffset });
    const granule: ColumnValue[] = createFloatBitArray<ColumnValue>();
    for (let row = start; row < end; row += 1) {
      const value = values[row];
      if (value === undefined) {
        throw new Error(`Missing value at row ${row} while encoding ${type}`);
      }
      if (value === null) {
        if (nullMap === undefined && valueType !== 'Nothing' && !isVariantDataType(valueType) &&
            !(lowCardinality && isNullableValueType(type))) {
          throw new Error(`NULL value in non-nullable ${type} column at row ${row}`);
        }
        if (nullMap !== undefined) nullMap[row] = 1;
        granule.push(storedDefault ?? null);
      } else {
        granule.push(value);
      }
    }
    const granuleData = lowCardinality
      ? encodeLowCardinalityGranule(lowCardinalityElementDataType(storedType), granule)
      : encodeValues(valueType, granule, native);
    if (keepUncompressed) uncompressed.push(granuleData);
    const encodedGranule = compressGranule(granuleData, compression, storageFormat);
    chunks.push(encodedGranule);
    byteOffset += encodedGranule.byteLength;
  }

  return {
    data: Buffer.concat(chunks, byteOffset),
    marks,
    ...(nullMap === undefined ? {} : { nullMap }),
    ...(keepUncompressed ? { uncompressedData: Buffer.concat(uncompressed) } : {}),
  };
}

/** Encodes the values of one granule. Common types are written into one buffer instead of one buffer per value. */
function encodeValues(type: DataType, values: readonly ColumnValue[], native: boolean): Buffer {
  const base = isScalarDataType(type) ? baseDataType(type) : undefined;
  if (base === 'String') return encodeStrings(values, native);
  const width = base === undefined ? undefined : FIXED_WIDTH[base];
  const write = base === undefined ? undefined : NUMBER_WRITERS[base];
  if (base !== undefined && width !== undefined && write !== undefined) {
    const data = Buffer.allocUnsafe(values.length * width);
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index]!;
      if (typeof value !== 'number') throw new Error(`Invalid value for ${base}: ${String(value)}`);
      write(data, value, index * width);
    }
    return data;
  }
  const writeBig = base === undefined ? undefined : BIGINT_WRITERS[base];
  if (base !== undefined && width !== undefined && writeBig !== undefined) {
    const data = Buffer.allocUnsafe(values.length * width);
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index]!;
      if (typeof value !== 'bigint') throw new Error(`Invalid value for ${base}: ${String(value)}`);
      writeBig(data, value, index * width);
    }
    return data;
  }
  return Buffer.concat(values.map((value) => encodeValue(type, value, native)));
}

function isScalarDataType(type: DataType): boolean {
  return !isVariantDataType(type) && !isAggregateFunctionDataType(type) && !isLowCardinalityDataType(type) &&
    !isNullableDataType(type) && !isArrayDataType(type) && !isTupleDataType(type) && !isMapDataType(type);
}

const NUMBER_WRITERS: Partial<Record<BaseDataType, (data: Buffer, value: number, offset: number) => void>> = {
  UInt8: (data, value, offset) => { data.writeUInt8(value, offset); },
  UInt16: (data, value, offset) => { data.writeUInt16LE(value, offset); },
  UInt32: (data, value, offset) => { data.writeUInt32LE(value, offset); },
  Int8: (data, value, offset) => { data.writeInt8(value, offset); },
  Int16: (data, value, offset) => { data.writeInt16LE(value, offset); },
  Int32: (data, value, offset) => { data.writeInt32LE(value, offset); },
  Date: (data, value, offset) => { data.writeUInt16LE(value, offset); },
  Date32: (data, value, offset) => { data.writeInt32LE(value, offset); },
  DateTime: (data, value, offset) => { data.writeUInt32LE(value, offset); },
  Time: (data, value, offset) => { data.writeInt32LE(value, offset); },
  Float64: (data, value, offset) => { data.writeDoubleLE(value, offset); },
};

const BIGINT_WRITERS: Partial<Record<BaseDataType, (data: Buffer, value: bigint, offset: number) => void>> = {
  UInt64: (data, value, offset) => { data.writeBigUInt64LE(value, offset); },
  Int64: (data, value, offset) => { data.writeBigInt64LE(value, offset); },
  DateTime64: (data, value, offset) => { data.writeBigInt64LE(value, offset); },
  Time64: (data, value, offset) => { data.writeBigInt64LE(value, offset); },
};

const NUMBER_READERS: Partial<Record<BaseDataType, (data: Buffer, offset: number) => number>> = {
  UInt8: (data, offset) => data.readUInt8(offset),
  UInt16: (data, offset) => data.readUInt16LE(offset),
  Int8: (data, offset) => data.readInt8(offset),
  Int16: (data, offset) => data.readInt16LE(offset),
  Date: (data, offset) => data.readUInt16LE(offset),
  Float64: (data, offset) => data.readDoubleLE(offset),
};

function encodeStrings(values: readonly ColumnValue[], native: boolean): Buffer {
  const lengths = new Array<number>(values.length);
  let size = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    const length = typeof value === 'string' ? Buffer.byteLength(value, 'utf8') :
      value instanceof Uint8Array ? value.byteLength : -1;
    if (length < 0) throw new Error(`Invalid value for String: ${String(value)}`);
    if (length > 0xffff_ffff) throw new Error('String value exceeds the current part format limit');
    lengths[index] = length;
    size += (native ? varUIntLength(length) : 4) + length;
  }
  const data = Buffer.allocUnsafe(size);
  let offset = 0;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]!;
    const length = lengths[index]!;
    if (native) {
      let remaining = length;
      while (remaining >= 0x80) {
        data[offset++] = remaining % 0x80 + 0x80;
        remaining = Math.floor(remaining / 0x80);
      }
      data[offset++] = remaining;
    } else {
      offset = data.writeUInt32LE(length, offset);
    }
    if (typeof value === 'string') data.write(value, offset, length, 'utf8');
    else data.set(value as Uint8Array, offset);
    offset += length;
  }
  return data;
}

function varUIntLength(value: number): number {
  let length = 1;
  for (let remaining = value; remaining >= 0x80; remaining = Math.floor(remaining / 0x80)) length += 1;
  return length;
}

export function decodeColumn(
  type: DataType,
  data: Buffer,
  rows: number,
  nullMap?: Buffer,
  compression: CompressionCodec = { method: 'NONE' },
  storageFormat: ColumnStorageFormat = 'clickhouse',
): ColumnValue[] {
  const storedType = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  const nullable = isNullableDataType(storedType);
  if (nullable && (nullMap === undefined || nullMap.byteLength !== rows)) {
    throw new Error(`Nullable ${type} column requires a ${rows}-byte null map`);
  }
  if (!nullable && nullMap !== undefined) {
    throw new Error(`Unexpected null map for non-nullable ${type} column`);
  }
  if (rows === 0) {
    if (data.byteLength !== 0) throw new Error('Empty column has trailing data');
    return [];
  }
  const decodedData = decompressGranule(data, compression, storageFormat);
  if (isLowCardinalityDataType(storedType)) {
    return decodeLowCardinalityGranule(lowCardinalityElementDataType(storedType), decodedData, rows);
  }
  const valueType = nullable ? storedType.slice('Nullable('.length, -1) as DataType : storedType;
  const base = isScalarDataType(valueType) ? baseDataType(valueType) : undefined;
  const width = base === undefined ? undefined : FIXED_WIDTH[base];
  const read = base === undefined ? undefined : NUMBER_READERS[base];
  const unsigned32 = base === 'UInt32' || base === 'DateTime';
  const integer32 = unsigned32 || base === 'Int32' || base === 'Date32' || base === 'Time';
  const bigint = base === 'UInt64' || base === 'Int64' || base === 'DateTime64' || base === 'Time64';
  if (width !== undefined && (read !== undefined || integer32 || bigint)) {
    if (decodedData.byteLength < rows * width) throw new Error('Column data ended before the value was complete');
    if (decodedData.byteLength > rows * width) {
      throw new Error(`Column data has ${decodedData.byteLength - rows * width} trailing bytes`);
    }
    // Arrays of doubles lose the payload bits of NaN, so the array starts out with generic elements.
    const result = new Array<ColumnValue>(rows).fill(null);
    if (read === undefined) {
      // Native granules need not be aligned. Keep the buffer's byte offset and explicit little-endian order.
      const view = new DataView(decodedData.buffer, decodedData.byteOffset, decodedData.byteLength);
      if (integer32) {
        for (let row = 0; row < rows; row += 1) {
          if (nullMap !== undefined && nullMap[row] !== 0) continue;
          result[row] = unsigned32 ? view.getUint32(row * 4, true) : view.getInt32(row * 4, true);
        }
        return result;
      }
      for (let row = 0; row < rows; row += 1) {
        if (nullMap !== undefined && nullMap[row] !== 0) continue;
        result[row] = base === 'UInt64' ? view.getBigUint64(row * 8, true) : view.getBigInt64(row * 8, true);
      }
      return result;
    }
    for (let row = 0; row < rows; row += 1) {
      if (nullMap === undefined || nullMap[row] === 0) result[row] = read(decodedData, row * width);
    }
    return result;
  }
  const values = createFloatBitArray<ColumnValue>();
  const native = storageFormat === 'native';
  let offset = 0;
  // ASCII stays valid at every byte boundary. A high bit in a length prefix
  // simply sends the granule through the usual per-value UTF-8 checks.
  if (base === 'String' && isAscii(decodedData)) {
    for (let row = 0; row < rows; row += 1) {
      const { value: length, nextOffset: start } = native
        ? decodeVarUInt(decodedData, offset)
        : { value: readUInt32(decodedData, offset), nextOffset: offset + 4 };
      assertAvailable(decodedData, start, length);
      offset = start + length;
      values.push(nullMap !== undefined && nullMap[row] !== 0 ? null : decodedData.toString('ascii', start, offset));
    }
  } else {
    for (let row = 0; row < rows; row += 1) {
      const decoded = base === 'String'
        ? decodeString(decodedData, offset, native)
        : decodeValue(valueType, decodedData, offset, native);
      values.push(nullMap !== undefined && nullMap[row] !== 0 ? null : decoded.value);
      offset = decoded.nextOffset;
    }
  }

  if (offset !== decodedData.byteLength) {
    throw new Error(`Column data has ${decodedData.byteLength - offset} trailing bytes`);
  }

  return values;
}

export function encodeNativeValue(type: DataType, value: ColumnValue): Buffer {
  return encodeValue(type, value, true);
}

export function decodeNativeValue(
  type: DataType,
  data: Buffer,
  offset = 0,
): { readonly value: ColumnValue; readonly nextOffset: number } {
  return decodeValue(type, data, offset, true);
}

export function uncompressedColumnBlockBytes(
  data: Buffer,
  compression: CompressionCodec,
  storageFormat: ColumnStorageFormat,
): bigint {
  return BigInt(decompressGranule(data, compression, storageFormat).byteLength);
}

function compressGranule(
  data: Buffer,
  compression: CompressionCodec,
  storageFormat: ColumnStorageFormat,
): Buffer {
  if (data.byteLength > MAX_DECOMPRESSED_GRANULE_BYTES) {
    throw new Error('Column granule exceeds the supported size');
  }
  if (storageFormat === 'legacy') {
    if (compression.method === 'NONE') return data;
    return zstdCompressSync(data, {
      pledgedSrcSize: data.byteLength,
      params: { [constants.ZSTD_c_compressionLevel]: compression.level },
    });
  }

  const payload = compression.method === 'NONE'
    ? data
    : zstdCompressSync(data, {
        pledgedSrcSize: data.byteLength,
        params: { [constants.ZSTD_c_compressionLevel]: compression.level },
      });
  const compressedSize = payload.byteLength + 9;
  if (compressedSize > 0xffff_ffff || data.byteLength > 0xffff_ffff) {
    throw new Error('Column granule exceeds the ClickHouse compressed block size limit');
  }

  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(compression.method === 'NONE' ? 0x02 : 0x90, 0);
  header.writeUInt32LE(compressedSize, 1);
  header.writeUInt32LE(data.byteLength, 5);
  const block = Buffer.concat([header, payload], compressedSize);
  return Buffer.concat([cityHash128(block), block]);
}

function decompressGranule(
  data: Buffer,
  compression: CompressionCodec,
  storageFormat: ColumnStorageFormat,
): Buffer {
  if (storageFormat === 'legacy') {
    return compression.method === 'NONE' ? data : zstdDecompressSync(data, {
      maxOutputLength: MAX_DECOMPRESSED_GRANULE_BYTES,
      params: { [constants.ZSTD_d_windowLogMax]: 28 },
    });
  }
  if (data.byteLength < 25) throw new Error('ClickHouse compressed block is shorter than its header');

  const block = data.subarray(16);
  const expectedChecksum = cityHash128(block);
  if (!data.subarray(0, 16).equals(expectedChecksum)) {
    throw new Error('ClickHouse compressed block checksum does not match');
  }

  const method = block.readUInt8(0);
  const compressedSize = block.readUInt32LE(1);
  const uncompressedSize = block.readUInt32LE(5);
  if (uncompressedSize > MAX_DECOMPRESSED_GRANULE_BYTES) {
    throw new Error('ClickHouse compressed block exceeds the supported size');
  }
  if (compressedSize < 9 || compressedSize !== block.byteLength) {
    throw new Error('ClickHouse compressed block has an invalid compressed size');
  }
  // ALTER TABLE can change the codec of a column, so older blocks can have another one than the column has now.
  if (method !== 0x02 && method !== 0x90) throw new Error(`Unknown ClickHouse compressed block method ${method}`);

  const payload = block.subarray(9);
  const decoded = method === 0x02 ? payload : zstdDecompressSync(payload, {
    maxOutputLength: Math.max(1, uncompressedSize),
    params: { [constants.ZSTD_d_windowLogMax]: 28 },
  });
  if (decoded.byteLength !== uncompressedSize) {
    throw new Error(`ClickHouse compressed block expected ${uncompressedSize} decoded bytes, got ${decoded.byteLength}`);
  }
  return decoded;
}

function defaultValue(type: DataType): ColumnValue {
  if (isNullableDataType(type) || isVariantDataType(type)) return null;
  if (isAggregateFunctionDataType(type)) return createEmptyAggregateFunctionState(type);
  if (isLowCardinalityDataType(type)) return defaultValue(lowCardinalityElementDataType(type));
  if (isArrayDataType(type)) return [];
  if (isMapDataType(type)) return [];
  if (isTupleDataType(type)) return tupleFields(type).map((field) => defaultValue(field.type));
  const baseType = baseDataType(type);
  if (baseType === 'JSON') return normalizeValue(type, Object.create(null) as Record<string, unknown>);
  if (baseType === 'Dynamic') return normalizeValue(type, null);
  if (isFixedStringDataType(baseType)) return Buffer.alloc(fixedStringLength(baseType));
  if (baseType === 'Nothing') return null;
  if (baseType === 'String') return '';
  if (baseType === 'Bool') return false;
  if (baseType === 'Enum8' || baseType === 'Enum16') return enumDefaultValue(type);
  if (baseType === 'IPv4') return normalizeAddressValue('IPv4', '0.0.0.0');
  if (baseType === 'IPv6' || baseType === 'UUID') return 0n;
  if (isDynamicIntegerType(baseType)) return 0n;
  if (
    baseType === 'UInt64' || baseType === 'Int64' || baseType === 'DateTime64' || baseType === 'Time64' ||
    baseType.startsWith('Decimal')
  ) return 0n;
  return 0;
}

function encodeValue(type: DataType, value: ColumnValue, native = false): Buffer {
  if (isVariantDataType(type)) {
    if (value === null) return Buffer.from([255]);
    if (!isDynamicValue(value)) throw new Error(`Expected a typed value for ${type}`);
    const variants = variantDataTypes(type);
    const index = variants.indexOf(value.type as DataType);
    if (index < 0) throw new Error(`Type ${value.type} is not a variant of ${type}`);
    return Buffer.concat([Buffer.from([index]), encodeValue(variants[index]!, value.value as ColumnValue, native)]);
  }
  if (isAggregateFunctionDataType(type)) {
    const state = validateAggregateFunctionState(type, value);
    if (aggregateFunctionStateUsesClickHouseSerialization(type)) return Buffer.from(state);
    if (state.byteLength > 0xffff_ffff) throw new Error('AggregateFunction state exceeds the current part format limit');
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(state.byteLength);
    return Buffer.concat([header, state]);
  }
  if (isLowCardinalityDataType(type)) {
    return encodeValue(lowCardinalityElementDataType(type), value);
  }
  if (isNullableDataType(type)) {
    if (value === null) return Buffer.from([1]);
    const nestedType = type.slice('Nullable('.length, -1) as DataType;
    return Buffer.concat([Buffer.from([0]), encodeValue(nestedType, value)]);
  }
  if (isArrayDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Invalid value for ${type}: expected an array`);
    if (value.length > 0xffff_ffff) throw new Error('Array value exceeds the current part format limit');
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(value.length);
    const elementType = arrayElementDataType(type);
    return Buffer.concat([header, ...value.map((element) => encodeValue(elementType, element))]);
  }
  if (isTupleDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Invalid value for ${type}: expected a tuple`);
    const fields = tupleFields(type);
    if (value.length !== fields.length) {
      throw new Error(`Invalid value for ${type}: expected ${fields.length} tuple elements`);
    }
    return Buffer.concat(fields.map((field, index) => {
      const element = value[index];
      if (element === undefined) throw new Error(`Missing tuple element ${index + 1} for ${type}`);
      return encodeValue(field.type, element);
    }));
  }
  if (isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Invalid value for ${type}: expected key/value pairs`);
    if (value.length > 0xffff_ffff) throw new Error('Map value exceeds the current part format limit');
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(value.length);
    const entries = value.map((entry, index) => {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new Error(`Invalid key/value pair ${index + 1} for ${type}`);
      }
      const [key, item] = entry;
      if (key === undefined || item === undefined) throw new Error(`Missing key/value pair element for ${type}`);
      return Buffer.concat([encodeValue(keyType, key), encodeValue(valueType, item)]);
    });
    return Buffer.concat([header, ...entries]);
  }

  const baseType = baseDataType(type);
  if (baseType === 'Nothing') {
    if (value !== null) throw new Error('Invalid value for Nothing: only NULL is accepted');
    return Buffer.alloc(0);
  }
  if (baseType === 'JSON') {
    if (!isJsonDataType(type)) throw new Error(`Invalid JSON data type ${type}`);
    return encodeValue('String', serializeStoredJson(value as JsonValue), native);
  }
  if (baseType === 'Dynamic') {
    const normalized = normalizeValue('Dynamic', value);
    if (!isDynamicValue(normalized)) throw new Error(`Invalid value for Dynamic: expected a typed Dynamic value`);
    return Buffer.concat([
      encodeValue('String', normalized.type, native),
      isDynamicIntegerType(normalized.type)
        ? encodeDynamicIntegerValue(normalized.type, normalized.value as bigint)
        : encodeValue(normalized.type as DataType, normalized.value as ColumnValue, native),
    ]);
  }
  if (baseType === 'String') {
    const bytes = typeof value === 'string'
      ? Buffer.from(value, 'utf8')
      : value instanceof Uint8Array ? Buffer.from(value) : undefined;
    if (bytes === undefined) throw new Error(`Invalid value for String: ${String(value)}`);
    if (bytes.byteLength > 0xffff_ffff) {
      throw new Error('String value exceeds the current part format limit');
    }
    if (native) return Buffer.concat([encodeVarUInt(bytes.byteLength), bytes]);
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(bytes.byteLength);
    return Buffer.concat([header, bytes]);
  }
  if (isFixedStringDataType(baseType)) return encodeFixedStringValue(baseType, value);
  if (isAddressDataType(baseType)) return encodeAddressValue(baseType, value);

  const width = FIXED_WIDTH[baseType];
  if (width === undefined) {
    throw new Error(`No storage encoding is defined for ${baseType}`);
  }
  if (baseType.startsWith('Decimal')) {
    return encodeSignedBigIntLE(requireBigInt(baseType, value), width);
  }
  if (isDynamicIntegerType(baseType)) return encodeDynamicIntegerValue(baseType, requireBigInt(baseType, value));
  if (baseType === 'Enum8' || baseType === 'Enum16') {
    const code = enumCodeForValue(type, value);
    const buffer = Buffer.allocUnsafe(width);
    if (baseType === 'Enum8') buffer.writeInt8(code);
    else buffer.writeInt16LE(code);
    return buffer;
  }
  const buffer = Buffer.allocUnsafe(width);

  switch (baseType) {
    case 'Date':
      buffer.writeUInt16LE(requireNumber(baseType, value));
      break;
    case 'Date32':
    case 'Time':
      buffer.writeInt32LE(requireNumber(baseType, value));
      break;
    case 'DateTime':
      buffer.writeUInt32LE(requireNumber(baseType, value));
      break;
    case 'DateTime64':
    case 'Time64':
      buffer.writeBigInt64LE(requireBigInt(baseType, value));
      break;
    case 'UInt8':
      buffer.writeUInt8(requireNumber(baseType, value));
      break;
    case 'UInt16':
      buffer.writeUInt16LE(requireNumber(baseType, value));
      break;
    case 'UInt32':
      buffer.writeUInt32LE(requireNumber(baseType, value));
      break;
    case 'UInt64':
      buffer.writeBigUInt64LE(requireBigInt(baseType, value));
      break;
    case 'Int8':
      buffer.writeInt8(requireNumber(baseType, value));
      break;
    case 'Int16':
      buffer.writeInt16LE(requireNumber(baseType, value));
      break;
    case 'Int32':
      buffer.writeInt32LE(requireNumber(baseType, value));
      break;
    case 'Int64':
      buffer.writeBigInt64LE(requireBigInt(baseType, value));
      break;
    case 'BFloat16':
      buffer.writeUInt16LE(bfloat16Bits(requireNumber(baseType, value)));
      break;
    case 'Float32':
      writeFloat32LE(buffer, requireNumber(baseType, value));
      break;
    case 'Float64':
      buffer.writeDoubleLE(requireNumber(baseType, value));
      break;
    case 'Bool':
      buffer.writeUInt8(encodeBoolByte(value));
      break;
    default:
      throw new Error(`No storage encoding is defined for ${type}`);
  }

  return buffer;
}

function decodeString(data: Buffer, offset: number, native: boolean): { value: string | Buffer; nextOffset: number } {
  const { value: length, nextOffset: start } = native
    ? decodeVarUInt(data, offset)
    : { value: readUInt32(data, offset), nextOffset: offset + 4 };
  assertAvailable(data, start, length);
  const nextOffset = start + length;
  if (length === 0) return { value: '', nextOffset };
  const bytes = data.subarray(start, nextOffset);
  return { value: isUtf8(bytes) ? bytes.toString('utf8') : Buffer.from(bytes), nextOffset };
}

function decodeValue(
  type: DataType,
  data: Buffer,
  offset: number,
  native = false,
): { readonly value: ColumnValue; readonly nextOffset: number } {
  if (isVariantDataType(type)) {
    assertAvailable(data, offset, 1);
    const index = data.readUInt8(offset);
    if (index === 255) return { value: null, nextOffset: offset + 1 };
    const variant = variantDataTypes(type)[index];
    if (variant === undefined) throw new Error(`Invalid ${type} discriminator ${index}`);
    const decoded = decodeValue(variant, data, offset + 1, native);
    return { value: new DynamicValue(variant, decoded.value), nextOffset: decoded.nextOffset };
  }
  if (isAggregateFunctionDataType(type)) {
    if (aggregateFunctionStateUsesClickHouseSerialization(type)) {
      const stateLength = aggregateFunctionStateBinaryLength(type, data, offset);
      if (stateLength === undefined) throw new Error(`AggregateFunction ${type} has no binary state layout`);
      const nextOffset = offset + stateLength;
      return { value: Buffer.from(data.subarray(offset, nextOffset)), nextOffset };
    }
    assertAvailable(data, offset, 4);
    const length = data.readUInt32LE(offset);
    const start = offset + 4;
    assertAvailable(data, start, length);
    return { value: Buffer.from(data.subarray(start, start + length)), nextOffset: start + length };
  }
  if (isLowCardinalityDataType(type)) {
    return decodeValue(lowCardinalityElementDataType(type), data, offset, native);
  }
  if (isNullableDataType(type)) {
    assertAvailable(data, offset, 1);
    const isNull = data.readUInt8(offset);
    if (isNull > 1) throw new Error(`Invalid Nullable marker ${isNull} in part data`);
    if (isNull === 1) return { value: null, nextOffset: offset + 1 };
    return decodeValue(type.slice('Nullable('.length, -1) as DataType, data, offset + 1, native);
  }
  if (isArrayDataType(type)) {
    assertAvailable(data, offset, 4);
    const length = data.readUInt32LE(offset);
    const elementType = arrayElementDataType(type);
    const values: ColumnValue[] = [null];
    let nextOffset = offset + 4;
    for (let index = 0; index < length; index += 1) {
      const decoded = decodeValue(elementType, data, nextOffset, native);
      values.push(decoded.value);
      nextOffset = decoded.nextOffset;
    }
    return { value: values.slice(1), nextOffset };
  }
  if (isTupleDataType(type)) {
    const values: ColumnValue[] = [null];
    let nextOffset = offset;
    for (const field of tupleFields(type)) {
      const decoded = decodeValue(field.type, data, nextOffset, native);
      values.push(decoded.value);
      nextOffset = decoded.nextOffset;
    }
    return { value: values.slice(1), nextOffset };
  }
  if (isMapDataType(type)) {
    assertAvailable(data, offset, 4);
    const length = data.readUInt32LE(offset);
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    const entries: ColumnValue[] = [];
    let nextOffset = offset + 4;
    for (let index = 0; index < length; index += 1) {
      const key = decodeValue(keyType, data, nextOffset, native);
      const item = decodeValue(valueType, data, key.nextOffset, native);
      entries.push(pairPreservingFloatBits(key.value, item.value));
      nextOffset = item.nextOffset;
    }
    return { value: entries, nextOffset };
  }

  const baseType = baseDataType(type);
  if (baseType === 'Nothing') return { value: null, nextOffset: offset };
  if (isAddressDataType(baseType)) return decodeAddressValue(baseType, data, offset);
  if (isFixedStringDataType(baseType)) return decodeFixedStringValue(baseType, data, offset);
  if (baseType === 'JSON') {
    if (!isJsonDataType(type)) throw new Error(`Invalid JSON data type ${type}`);
    const decoded = decodeValue('String', data, offset, native);
    if (typeof decoded.value !== 'string') throw new Error(`Invalid JSON column value for ${type}`);
    return { value: restoreStoredJsonValue(type, parseStoredJson(decoded.value)), nextOffset: decoded.nextOffset };
  }
  if (baseType === 'Dynamic') {
    const typeName = decodeValue('String', data, offset, native);
    if (typeof typeName.value !== 'string' ||
        (!isDataType(typeName.value) && !isDynamicIntegerType(typeName.value)) || typeName.value === 'Dynamic') {
      throw new Error(`Invalid stored Dynamic type ${String(typeName.value)}`);
    }
    const dynamicType = typeName.value;
    const decoded = isDynamicIntegerType(dynamicType)
      ? { value: decodeDynamicIntegerValue(dynamicType, data, typeName.nextOffset), nextOffset: typeName.nextOffset + Number(dynamicType.match(/[0-9]+/)?.[0]) / 8 }
      : decodeValue(dynamicType as DataType, data, typeName.nextOffset, native);
    return {
      value: new DynamicValue(dynamicType as DataType | DynamicIntegerType, decoded.value),
      nextOffset: decoded.nextOffset,
    };
  }
  if (baseType === 'String') return decodeString(data, offset, native);

  const width = FIXED_WIDTH[baseType];
  if (width === undefined) {
    throw new Error(`No storage encoding is defined for ${baseType}`);
  }
  assertAvailable(data, offset, width);
  if (baseType.startsWith('Decimal')) {
    return {
      value: decodeSignedBigIntLE(data, offset, width),
      nextOffset: offset + width,
    };
  }
  if (isDynamicIntegerType(baseType)) {
    return { value: decodeDynamicIntegerValue(baseType, data, offset), nextOffset: offset + width };
  }

  switch (baseType) {
    case 'Date':
      return { value: data.readUInt16LE(offset), nextOffset: offset + width };
    case 'Date32':
    case 'Time':
      return { value: data.readInt32LE(offset), nextOffset: offset + width };
    case 'DateTime':
      return { value: data.readUInt32LE(offset), nextOffset: offset + width };
    case 'DateTime64':
    case 'Time64':
      return { value: data.readBigInt64LE(offset), nextOffset: offset + width };
    case 'UInt8':
      return { value: data.readUInt8(offset), nextOffset: offset + width };
    case 'UInt16':
      return { value: data.readUInt16LE(offset), nextOffset: offset + width };
    case 'UInt32':
      return { value: data.readUInt32LE(offset), nextOffset: offset + width };
    case 'UInt64':
      return { value: data.readBigUInt64LE(offset), nextOffset: offset + width };
    case 'Int8':
      return { value: data.readInt8(offset), nextOffset: offset + width };
    case 'Enum8': {
      const value = data.readInt8(offset);
      enumCodeForValue(type, value);
      return { value, nextOffset: offset + width };
    }
    case 'Enum16': {
      const value = data.readInt16LE(offset);
      enumCodeForValue(type, value);
      return { value, nextOffset: offset + width };
    }
    case 'Int16':
      return { value: data.readInt16LE(offset), nextOffset: offset + width };
    case 'Int32':
      return { value: data.readInt32LE(offset), nextOffset: offset + width };
    case 'Int64':
      return { value: data.readBigInt64LE(offset), nextOffset: offset + width };
    case 'BFloat16':
      return { value: bfloat16Value(data.readUInt16LE(offset)), nextOffset: offset + width };
    case 'Float32':
      return { value: readFloat32LE(data, offset), nextOffset: offset + width };
    case 'Float64':
      return { value: data.readDoubleLE(offset), nextOffset: offset + width };
    case 'Bool': {
      const value = data.readUInt8(offset);
      return { value: decodeBoolByte(value), nextOffset: offset + width };
    }
    default:
      throw new Error(`No storage encoding is defined for ${type}`);
  }
}

function encodeDynamicIntegerValue(type: string, value: bigint): Buffer {
  const width = Number(type.match(/[0-9]+/)?.[0]) / 8;
  const bits = BigInt(width * 8);
  const signed = type.startsWith('Int');
  const minimum = signed ? -(1n << (bits - 1n)) : 0n;
  const maximum = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
  if (value < minimum || value > maximum) throw new Error(`${value} is outside the range of ${type}`);
  let remaining = value < 0n ? (1n << bits) + value : value;
  const bytes = Buffer.alloc(width);
  for (let index = 0; index < width; index += 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

function decodeDynamicIntegerValue(type: string, data: Buffer, offset: number): bigint {
  const width = Number(type.match(/[0-9]+/)?.[0]) / 8;
  assertAvailable(data, offset, width);
  if (type.startsWith('Int')) return decodeSignedBigIntLE(data, offset, width);
  let value = 0n;
  for (let index = width - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(data[offset + index] ?? 0);
  }
  return value;
}

function encodeVarUInt(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid variable integer ${value}`);
  const bytes: number[] = [];
  let remaining = BigInt(value);
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function decodeVarUInt(data: Buffer, offset: number): { readonly value: number; readonly nextOffset: number } {
  const first = data[offset];
  if (first !== undefined && first < 0x80) return { value: first, nextOffset: offset + 1 };
  let value = 0n;
  let shift = 0n;
  let nextOffset = offset;
  while (nextOffset < data.byteLength && shift <= 56n) {
    const byte = data[nextOffset]!;
    value |= BigInt(byte & 0x7f) << shift;
    nextOffset += 1;
    if ((byte & 0x80) === 0) {
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Variable integer exceeds the safe integer range');
      return { value: Number(value), nextOffset };
    }
    shift += 7n;
  }
  throw new Error('Invalid variable integer in part data');
}

function readUInt32(data: Buffer, offset: number): number {
  assertAvailable(data, offset, 4);
  return data.readUInt32LE(offset);
}

function encodeLowCardinalityGranule(type: DataType, values: readonly ColumnValue[]): Buffer {
  if (values.length > 0xffff_ffff) throw new Error('LowCardinality granule exceeds the current part format limit');
  const dictionary: ColumnValue[] = [null];
  dictionary.shift();
  const positions = new Map<string, number>();
  const indexes: number[] = [];
  for (const value of values) {
    const key = lowCardinalityValueKey(type, value);
    let index = positions.get(key);
    if (index === undefined) {
      index = dictionary.length;
      positions.set(key, index);
      dictionary.push(value);
    }
    indexes.push(index);
  }

  const indexWidth = dictionary.length <= 0x100 ? 1 : dictionary.length <= 0x1_0000 ? 2 : 4;
  const header = Buffer.allocUnsafe(10);
  header.writeUInt8(1, 0);
  header.writeUInt8(indexWidth, 1);
  header.writeUInt32LE(dictionary.length, 2);
  header.writeUInt32LE(values.length, 6);
  const encodedDictionary = dictionary.map((value) => encodeValue(type, value));
  const encodedIndexes = Buffer.allocUnsafe(indexWidth * indexes.length);
  indexes.forEach((index, row) => {
    const offset = row * indexWidth;
    if (indexWidth === 1) encodedIndexes.writeUInt8(index, offset);
    else if (indexWidth === 2) encodedIndexes.writeUInt16LE(index, offset);
    else encodedIndexes.writeUInt32LE(index, offset);
  });
  return Buffer.concat([header, ...encodedDictionary, encodedIndexes]);
}

function lowCardinalityValueKey(type: DataType, value: ColumnValue): string {
  if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`;
  if (value === null) return 'null:';
  const base = baseDataType(type);
  if (typeof value === 'number' && (base === 'Float32' || base === 'Float64' || base === 'BFloat16')) {
    return `float:${floatBitsKey(value, base === 'Float64' ? 64 : 32)}`;
  }
  return `${typeof value}:${String(value)}`;
}

function decodeLowCardinalityGranule(type: DataType, data: Buffer, rows: number): ColumnValue[] {
  assertAvailable(data, 0, 10);
  const version = data.readUInt8(0);
  if (version !== 1) throw new Error(`Unsupported LowCardinality part encoding version ${version}`);
  const indexWidth = data.readUInt8(1);
  if (indexWidth !== 1 && indexWidth !== 2 && indexWidth !== 4) {
    throw new Error(`Invalid LowCardinality index width ${indexWidth}`);
  }
  const dictionarySize = data.readUInt32LE(2);
  const rowCount = data.readUInt32LE(6);
  if (rowCount !== rows) throw new Error(`LowCardinality granule expected ${rows} rows, got ${rowCount}`);
  if ((rows === 0 && dictionarySize !== 0) || (rows > 0 && (dictionarySize === 0 || dictionarySize > rows))) {
    throw new Error(`Invalid LowCardinality dictionary size ${dictionarySize} for ${rows} rows`);
  }

  const dictionary: ColumnValue[] = [null];
  let offset = 10;
  for (let index = 0; index < dictionarySize; index += 1) {
    const decoded = decodeValue(type, data, offset);
    dictionary.push(decoded.value);
    offset = decoded.nextOffset;
  }
  assertAvailable(data, offset, indexWidth * rows);
  const values: ColumnValue[] = [null];
  for (let row = 0; row < rows; row += 1) {
    const indexOffset = offset + row * indexWidth;
    const index = indexWidth === 1
      ? data.readUInt8(indexOffset)
      : indexWidth === 2
        ? data.readUInt16LE(indexOffset)
        : data.readUInt32LE(indexOffset);
    const value = dictionary[index + 1];
    if (value === undefined) throw new Error(`LowCardinality index ${index} exceeds dictionary size ${dictionarySize}`);
    values.push(value);
  }
  offset += indexWidth * rows;
  if (offset !== data.byteLength) throw new Error(`LowCardinality data has ${data.byteLength - offset} trailing bytes`);
  return values.slice(1);
}

function assertAvailable(data: Buffer, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > data.byteLength) {
    throw new Error('Column data ended before the value was complete');
  }
}

function requireNumber(type: BaseDataType, value: ColumnValue): number {
  if (typeof value !== 'number') {
    throw new Error(`Invalid value for ${type}: ${String(value)}`);
  }
  return value;
}

function requireBigInt(type: BaseDataType, value: ColumnValue): bigint {
  if (typeof value !== 'bigint') {
    throw new Error(`Invalid value for ${type}: ${String(value)}`);
  }
  return value;
}

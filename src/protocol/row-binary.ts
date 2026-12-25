import { HLL12_LARGE_BYTES } from '../storage/uniq-hll.js';
import { decodeByteString } from '../storage/byte-string.js';
import { combinedLargeLength } from '../storage/uniq-combined.js';
import { reservoirSampleCount } from '../storage/quantile-reservoir.js';
import { deterministicPairWidth, deterministicSampleCount } from '../storage/quantile-deterministic.js';
import { QUANTILE_TIMING_BINS, QUANTILE_TIMING_HISTOGRAM_BYTES, quantileTimingIsDense } from '../storage/quantile-timing.js';
import { readQuantileDDWire } from '../storage/quantile-dd.js';
import { quantileGKSampleCount } from '../storage/quantile-gk.js';
import { spaceSavingAlphaSize } from '../storage/space-saving.js';
import { encodeNativeValue } from '../storage/codec.js';
import { bfloat16Bits, bfloat16Value } from '../storage/bfloat16.js';
import { decodeBoolByte, encodeBoolByte } from '../storage/bool-byte.js';
import { mapPreservingFloatBits, pairPreservingFloatBits, readFloat32LE, writeFloat32LE } from '../storage/float-bits.js';
import { time64PrecisionOf } from '../storage/time-value.js';
import { windowFunnelPayloadLength } from '../storage/window-funnel.js';
import { sequencePayloadLength } from '../storage/sequence-match.js';
import { timeSeriesSamplesPayloadLength } from '../storage/time-series-samples.js';
import { hasTimeSeriesGridExtraState, timeSeriesGridBucketCount, timeSeriesGridEntryLength, timeSeriesGridEntryPrefixSize,
  timeSeriesGridExtraPayloadLength, timeSeriesGridPayloadLength } from '../storage/time-series-grid.js';
import { bitmapWirePayloadLength } from '../storage/bitmap.js';
import { vectorBitmapCount } from '../storage/numeric-indexed-vector.js';
import { masksByteLength } from '../storage/time-series-masks.js';
import {
  aggregateFunctionDataType, aggregateFunctionInfo,
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, dayNumberToDate, dayNumberToDate32, formatDateTime64Value,
  isAggregateFunctionDataType, isArrayDataType, isDataType, isGeoDataType,
  isLowCardinalityDataType, isNullableDataType,
  isJsonDataType, isMapDataType, isNullableValueType, isTupleDataType, jsonPathDefaultValue,
  isVariantDataType, variantDataTypes,
  isDynamicIntegerType, isDynamicValue, lowCardinalityElementDataType, mapKeyValueDataTypes,
  normalizeDynamicValue, normalizeValue, secondNumberToDateTime, simpleAggregateFunctionInfo, timeZoneOf, tupleDataType, tupleFields,
  DynamicValue,
  type DataType,
} from '../storage/types.js';
import {
  decodeSignedBigIntLE, decimalToScaledInteger, decimalTypeForPrecision, decimalTypeInfo, encodeSignedBigIntLE, formatDecimalValue,
} from '../storage/decimal.js';
import {
  addressValueWidth,
  decodeAddressValue,
  encodeAddressValue,
  isAddressDataType,
} from '../storage/address-types.js';
import {
  decodeFixedStringValue,
  encodeFixedStringValue,
  fixedStringLength,
  isFixedStringDataType,
} from '../storage/fixed-string.js';
import { enumCodeForValue, enumDataType, enumTypeInfo } from '../storage/enums.js';
import {
  DEFAULT_JSON_DATA_TYPE_OPTIONS,
  isJsonFloatField,
  jsonFieldType,
  jsonObjectScalar,
  jsonPathNode,
  jsonPathValue,
  markJsonFloatField,
  setJsonFieldType,
  setJsonPathValue,
  parseJsonDataTypeOptions,
  parseJsonDocument,
  type JsonDataTypeOptions,
  type JsonObject,
  type JsonPathTypeHint,
  type JsonValue,
} from '../storage/json-data.js';
import { registeredStateSize } from './registered-states.js';
import { inferJsonDynamicValue, jsonDynamicValueForType, jsonTypedDynamicValue } from '../sql/json-functions.js';
import {
  aggregateFunctionStateBinaryEncoding,
  aggregateFunctionStateUsesClickHouseSerialization,
  decodeAggregateFunctionForEachSize,
  encodeAggregateFunctionVarUInt,
  encodeMapStateKey,
  encodeSortedArrayField,
  mapStateKeyWireKind,
  validateAggregateFunctionState,
} from '../storage/aggregate-state.js';
import type { QueryResult } from '../sql/engine.js';
import { queryResultColumnValue } from '../sql/result-columns.js';
import { RowBinaryIncompleteError } from '../error-definitions.js';


export type RowBinaryFormat = 'ROWBINARY' | 'ROWBINARYWITHNAMES' | 'ROWBINARYWITHNAMESANDTYPES';
export interface RowBinaryInsertSchema {
  readonly columns: readonly string[];
  readonly columnTypes: readonly string[];
}

const MAX_COLLECTION_LENGTH = 10_000_000;

export function normalizeRowBinaryFormat(format: string): RowBinaryFormat {
  const normalized = format.toUpperCase();
  if (normalized === 'ROWBINARY' || normalized === 'ROWBINARYWITHNAMES' ||
      normalized === 'ROWBINARYWITHNAMESANDTYPES') return normalized;
  throw new Error('Unsupported RowBinary format ' + format);
}

export function isRowBinaryFormat(format: string): boolean {
  const normalized = format.toUpperCase();
  return normalized === 'ROWBINARY' || normalized === 'ROWBINARYWITHNAMES' ||
    normalized === 'ROWBINARYWITHNAMESANDTYPES';
}

export function encodeRowBinary(result: QueryResult, format: string): Buffer {
  const normalized = normalizeRowBinaryFormat(format);
  const types = result.columns.map((name, index) =>
    result.columnTypes?.[index] ?? inferValuesType(result.rows.map((_row, rowIndex) =>
      queryResultColumnValue(result, rowIndex, index))),
  );
  const chunks: Buffer[] = [];
  if (normalized !== 'ROWBINARY') {
    chunks.push(encodeVarUInt(result.columns.length));
    chunks.push(...result.columns.map(encodeString));
    if (normalized === 'ROWBINARYWITHNAMESANDTYPES') chunks.push(...types.map(encodeString));
  }
  result.rows.forEach((_row, rowIndex) => result.columns.forEach((name, columnIndex) => {
    const value = queryResultColumnValue(result, rowIndex, columnIndex);
    const type = types[columnIndex];
    if (value === undefined) throw new Error('RowBinary output row ' + rowIndex + ' is missing column ' + name);
    if (type === undefined) throw new Error('RowBinary output is missing a type for column ' + name);
    chunks.push(encodeValue(type, value, name + ' at row ' + rowIndex));
  }));
  return Buffer.concat(chunks);
}

export function encodeRowBinaryDynamicValue(value: unknown): Buffer {
  return encodeDynamicColumnValue(value, 'Dynamic value');
}

export function decodeRowBinaryDynamicValue(data: Buffer): DynamicValue {
  const reader = new RowBinaryReader(data);
  const value = decodeDynamicColumnValue(reader);
  if (reader.remaining !== 0) throw new Error('RowBinary Dynamic value has trailing bytes');
  return value;
}

export function encodeRowBinaryValue(type: DataType, value: unknown): Buffer {
  return encodeValue(type, value, 'aggregate field');
}

export function decodeRowBinaryValue(type: DataType, data: Buffer, offset = 0): { value: unknown; nextOffset: number } {
  const reader = new RowBinaryReader(data.subarray(offset));
  const value = decodeValue(reader, type);
  return { value, nextOffset: data.length - reader.remaining };
}

export function decodeRowBinaryDynamicType(data: Buffer): { type: string; byteLength: number } {
  const reader = new RowBinaryReader(data);
  const type = readDynamicType(reader);
  return { type: type.type, byteLength: data.length - reader.remaining };
}

export { RowBinaryIncompleteError } from '../error-definitions.js';

export function decodeRowBinary(
  data: Buffer,
  format: string,
  schema: RowBinaryInsertSchema,
): readonly Readonly<Record<string, unknown>>[] {
  const normalized = normalizeRowBinaryFormat(format);
  if (schema.columns.length !== schema.columnTypes.length) {
    throw new Error('RowBinary insert schema has a different number of columns and types');
  }
  const reader = new RowBinaryReader(data);
  let columns = [...schema.columns];
  let types = [...schema.columnTypes];
  if (normalized !== 'ROWBINARY') {
    const count = reader.readCount('column', 65_536);
    if (count !== schema.columns.length) {
      throw new Error('RowBinary header has ' + count + ' columns; expected ' + schema.columns.length);
    }
    columns = Array.from({ length: count }, () => reader.readString());
    const expected = new Map(schema.columns.map((name, index) => [name, schema.columnTypes[index] ?? '']));
    const seen = new Set<string>();
    types = columns.map((name) => {
      const type = expected.get(name);
      if (type === undefined) throw new Error('Unexpected RowBinary insert column ' + name);
      if (seen.has(name)) throw new Error('RowBinary insert repeats column ' + name);
      seen.add(name);
      return type;
    });
    if (normalized === 'ROWBINARYWITHNAMESANDTYPES') {
      const headerTypes = Array.from({ length: count }, () => reader.readString());
      headerTypes.forEach((headerType, index) => {
        const name = columns[index];
        const expectedType = types[index];
        if (name === undefined || expectedType === undefined) throw new Error('RowBinary header is incomplete');
        if (!isDataType(headerType)) throw new Error('Unsupported RowBinary header type ' + headerType);
        if (comparableType(headerType) !== comparableType(expectedType)) {
          throw new Error(
            'RowBinary insert column ' + name + ' has type ' + headerType + '; expected ' + expectedType,
          );
        }
      });
    }
  }

  if (reader.remaining === 0 && !types.some(typeHasBytes)) {
    throw new Error('RowBinary cannot determine row boundaries for this schema');
  }
  const rows: Readonly<Record<string, unknown>>[] = [];
  while (reader.remaining > 0) {
    const bytesBeforeRow = reader.remaining;
    const row: Record<string, unknown> = {};
    columns.forEach((name, index) => {
      const type = types[index];
      if (type === undefined) throw new Error('RowBinary insert is missing a type for column ' + name);
      row[name] = decodeValue(reader, type);
    });
    if (reader.remaining === bytesBeforeRow) throw new Error('RowBinary row has no encoded values for this schema');
    rows.push(row);
  }
  return rows;
}

function encodeValue(type: string, value: unknown, where: string): Buffer {
  if (isAggregateFunctionDataType(type)) {
    if (!(value instanceof Uint8Array)) throw new Error('Expected AggregateFunction state bytes at ' + where);
    const state = validateAggregateFunctionState(type, value);
    return aggregateFunctionStateUsesClickHouseSerialization(type)
      ? Buffer.from(state)
      : Buffer.concat([encodeVarUInt(state.byteLength), state]);
  }
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return encodeValue(simpleAggregate.argumentType, value, where);
  if (isLowCardinalityDataType(type)) return encodeValue(lowCardinalityElementDataType(type), value, where);
  if (isNullable(type)) {
    if (value === null) return Buffer.from([1]);
    return Buffer.concat([Buffer.from([0]), encodeValue(type.slice(9, -1), value, where)]);
  }
  if (type === 'Nothing') {
    if (value !== null) throw new Error('Nothing only accepts NULL at ' + where);
    return Buffer.alloc(0);
  }
  if (type === 'Dynamic') return encodeDynamicColumnValue(value, where);
  if (isVariantDataType(type)) {
    if (value === null) return Buffer.from([255]);
    if (!isDynamicValue(value)) throw new Error('Expected a typed ' + type + ' at ' + where);
    const variants = variantDataTypes(type);
    const index = variants.indexOf(value.type as DataType);
    if (index < 0) throw new Error('Invalid ' + type + ' value at ' + where);
    return Buffer.concat([Buffer.from([index]), encodeValue(variants[index]!, value.value, where)]);
  }
  if (value === null) throw new Error('NULL is not valid for RowBinary ' + type + ' at ' + where);
  if (isJsonDataType(type)) return encodeJsonValue(type, value, where);
  if (isArrayDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Expected an array for RowBinary ' + type + ' at ' + where);
    const itemType = arrayElementDataType(type);
    return Buffer.concat([
      encodeVarUInt(value.length),
      ...value.map((item, index) => encodeValue(itemType, item, where + ' element ' + index)),
    ]);
  }
  if (isTupleDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Expected a tuple for RowBinary ' + type + ' at ' + where);
    const fields = tupleFields(type);
    if (value.length !== fields.length) throw new Error('Tuple length mismatch at ' + where);
    return Buffer.concat(fields.map((field, index) => {
      const item = value[index];
      if (item === undefined) throw new Error('Tuple value is missing at ' + where);
      return encodeValue(field.type, item, where + ' field ' + (index + 1));
    }));
  }
  if (isMapDataType(type)) {
    const entries = mapEntries(type, value, where);
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    const chunks: Buffer[] = [encodeVarUInt(entries.length)];
    entries.forEach(([key, item], index) => {
      chunks.push(encodeValue(keyType, key, where + ' key ' + index));
      chunks.push(encodeValue(valueType, item, where + ' value ' + index));
    });
    return Buffer.concat(chunks);
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    const scaled = typeof value === 'bigint'
      ? value
      : decimalToScaledInteger(value, decimal.scale, decimal.maxPrecision, type);
    return encodeSignedBigIntLE(scaled, decimal.width / 8);
  }
  const base = baseDataType(type as DataType);
  if (base === 'Enum8' || base === 'Enum16') {
    const code = enumCodeForValue(type, value);
    const output = Buffer.allocUnsafe(scalarWidth(base));
    if (base === 'Enum8') output.writeInt8(code, 0);
    else output.writeInt16LE(code, 0);
    return output;
  }
  if (base === 'String') {
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new Error('Expected String at ' + where);
    return encodeString(value);
  }
  if (isFixedStringDataType(base)) return encodeFixedStringValue(base, value);
  if (isAddressDataType(base)) return encodeAddressValue(base, value);
  if (isDynamicIntegerType(base)) {
    const integer = bigInteger(value, type, where);
    return encodeBigIntLE(integer, Number(base.match(/[0-9]+/)?.[0]) / 8, base.startsWith('Int'), base, where);
  }
  const output = Buffer.allocUnsafe(scalarWidth(base));
  switch (base) {
    case 'UInt8': output.writeUInt8(integer(value, type, where), 0); break;
    case 'Int8': output.writeInt8(integer(value, type, where), 0); break;
    case 'UInt16': case 'Date': output.writeUInt16LE(integer(value, type, where), 0); break;
    case 'Date32': output.writeInt32LE(integer(value, type, where), 0); break;
    case 'Int16': output.writeInt16LE(integer(value, type, where), 0); break;
    case 'UInt32': case 'DateTime': output.writeUInt32LE(integer(value, type, where), 0); break;
    case 'Int32': case 'Time': output.writeInt32LE(integer(value, type, where), 0); break;
    case 'UInt64': output.writeBigUInt64LE(bigInteger(value, type, where), 0); break;
    case 'Int64': case 'DateTime64': case 'Time64': output.writeBigInt64LE(bigInteger(value, type, where), 0); break;
    case 'BFloat16': output.writeUInt16LE(bfloat16Bits(numberValue(value, type, where)), 0); break;
    case 'Float32': writeFloat32LE(output, numberValue(value, type, where)); break;
    case 'Float64': output.writeDoubleLE(numberValue(value, type, where), 0); break;
    case 'Bool':
      output.writeUInt8(encodeBoolByte(value), 0);
      break;
    default: throw new Error('Unsupported RowBinary output type ' + type + ' at ' + where);
  }
  return output;
}

function decodeValue(reader: RowBinaryReader, type: string): unknown {
  if (isAggregateFunctionDataType(type)) {
    if (aggregateFunctionStateUsesClickHouseSerialization(type)) {
      const encoding = aggregateFunctionStateBinaryEncoding(type);
      if (encoding === undefined) throw new Error('AggregateFunction ' + type + ' has no binary state layout');
      if (encoding.registeredState === true) return reader.readRegisteredState(type);
      const prefix = encoding.nullableState === true ? reader.readBytes(1) : Buffer.alloc(0);
      if (prefix.length !== 0 && prefix[0] !== 0 && prefix[0] !== 1) {
        throw new Error('RowBinary ' + type + ' state has an invalid nullable flag');
      }
      if (prefix[0] === 0) return Buffer.from(prefix);
      const finish = (state: Buffer): Buffer => prefix.length === 0 ? state : Buffer.concat([prefix, state]);
      if (encoding.bitmapState !== undefined) {
        const { width, initialized } = encoding.bitmapState;
        const flag = initialized ? reader.readBytes(1) : Buffer.alloc(0);
        if (initialized && flag[0] !== 48 && flag[0] !== 49) throw new Error('Invalid RowBinary groupBitmap state flag');
        const kind = reader.readBytes(1);
        const length = reader.readVarUInt();
        return finish(Buffer.concat([flag, kind, encodeAggregateFunctionVarUInt(length),
          reader.readBytes(bitmapWirePayloadLength(kind[0]!, length, width))]));
      }
      if (encoding.timeSeriesMasksState === true) {
        const parts = [reader.readBytes(2)];
        if (parts[0]![1] !== 0) {
          const steps = reader.readVarUInt();
          parts.push(encodeAggregateFunctionVarUInt(steps), reader.readBytes(masksByteLength(steps, 8)));
          for (let step = 0n; step < steps; step++) {
            const count = reader.readVarUInt();
            parts.push(encodeAggregateFunctionVarUInt(count), reader.readBytes(masksByteLength(count, 16)));
          }
        }
        return finish(Buffer.concat(parts));
      }
      if (encoding.numericIndexedVectorState !== undefined) {
        const parts = [reader.readBytes(8)];
        for (let bitmaps = vectorBitmapCount(parts[0]!); bitmaps > 0; bitmaps--) {
          const flag = reader.readBytes(1);
          parts.push(flag);
          if (flag[0] === 1) continue;
          const kind = reader.readBytes(1);
          const length = reader.readVarUInt();
          parts.push(kind, encodeAggregateFunctionVarUInt(length),
            reader.readBytes(bitmapWirePayloadLength(kind[0]!, length, encoding.numericIndexedVectorState.width)));
        }
        return finish(Buffer.concat(parts));
      }
      if (encoding.sequenceState !== undefined) {
        const header = reader.readBytes(9);
        return finish(Buffer.concat([header, reader.readBytes(sequencePayloadLength(header, encoding.sequenceState.width))]));
      }
      if (encoding.timeSeriesGridState !== undefined) {
        const header = reader.readBytes(18);
        const layout = encoding.timeSeriesGridState;
        const prefixSize = timeSeriesGridEntryPrefixSize(layout);
        const chunks = [header];
        if (prefixSize !== 0) {
          const count = timeSeriesGridBucketCount(header, layout);
          for (let index = 0; index < count; index++) {
            const prefix = reader.readBytes(prefixSize);
            chunks.push(prefix, reader.readBytes(timeSeriesGridEntryLength(prefix, layout)));
          }
        } else chunks.push(reader.readBytes(timeSeriesGridPayloadLength(header, layout)));
        if (hasTimeSeriesGridExtraState(layout)) {
          const extra = reader.readBytes(8);
          chunks.push(extra, reader.readBytes(timeSeriesGridExtraPayloadLength(extra, layout)));
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.timeSeriesSamplesState !== undefined) {
        const layout = encoding.timeSeriesSamplesState;
        const header = reader.readBytes(layout.lastTwo ? 4 : 10);
        return finish(Buffer.concat([header, reader.readBytes(timeSeriesSamplesPayloadLength(header, layout))]));
      }
      if (encoding.windowFunnelState !== undefined) {
        const header = reader.readBytes(9);
        const { width, once } = encoding.windowFunnelState;
        return finish(Buffer.concat([header, reader.readBytes(windowFunnelPayloadLength(header, width, once))]));
      }
      if (encoding.forEachState !== undefined) {
        const size = reader.readBytes(8), count = decodeAggregateFunctionForEachSize(size);
        const chunks = [size];
        for (let index = 0; index < count; index++) {
          const nested = decodeValue(reader, encoding.forEachState.nestedType);
          if (!(nested instanceof Uint8Array)) throw new Error('Invalid ForEach nested state');
          chunks.push(Buffer.from(nested));
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.distinctState !== undefined) {
        const count = reader.readVarUInt();
        if (count > 0x00ff_ffffn) throw new Error('Oversized RowBinary distinct aggregate state');
        const chunks = [encodeAggregateFunctionVarUInt(count)];
        for (let index = 0; index < Number(count); index++) {
          let size = encoding.distinctState.numericWidth;
          if (size === undefined) {
            const length = reader.readVarUInt();
            if (length > 0x00ff_ffffn) throw new Error('Oversized RowBinary distinct aggregate key');
            chunks.push(encodeAggregateFunctionVarUInt(length));
            size = Number(length);
          }
          chunks.push(reader.readBytes(size));
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.nestedState !== undefined) {
        const nested = decodeValue(reader, encoding.nestedState.nestedType);
        if (!(nested instanceof Uint8Array)) throw new Error('Invalid nested aggregate state');
        const suffix = encoding.nestedState.suffix ? reader.readBytes(1) : Buffer.alloc(0);
        if (suffix.length !== 0 && suffix[0] !== 0 && suffix[0] !== 1) throw new Error('Invalid aggregate fill flag');
        return finish(Buffer.concat([nested, suffix]));
      }
      if (encoding.groupConcatState !== undefined) {
        const size = reader.readVarUInt();
        if (size > (1n << 48n)) throw new Error('Oversized RowBinary groupConcat state');
        const chunks = [encodeAggregateFunctionVarUInt(size), reader.readBytes(Number(size))];
        if (encoding.groupConcatState.limited) {
          const count = reader.readVarUInt();
          if (count > 0x00ff_ffffn) throw new Error('Oversized RowBinary groupConcat row count');
          chunks.push(encodeAggregateFunctionVarUInt(count));
          let previous = 0n;
          for (let index = 0; index < Number(count) * 2; index++) {
            const offset = reader.readVarUInt();
            if (offset < previous || offset > size) throw new Error('Invalid groupConcat state offset');
            chunks.push(encodeAggregateFunctionVarUInt(offset));
            previous = offset;
          }
          if (count !== 0n && previous !== size) throw new Error('Invalid groupConcat state end offset');
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.insertArrayState !== undefined) {
        const { elementType } = encoding.insertArrayState;
        const count = reader.readVarUInt();
        if (count > 0x00ff_ffffn) throw new Error('Oversized RowBinary groupArrayInsertAt state');
        const chunks = [encodeAggregateFunctionVarUInt(count)];
        for (let index = 0; index < Number(count); index++) {
          const flag = reader.readBytes(1);
          if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid groupArrayInsertAt field flag');
          chunks.push(flag);
          if (flag[0] === 0) chunks.push(encodeSortedArrayField(elementType,
            decodeValue(reader, elementType) as Parameters<typeof encodeSortedArrayField>[1]));
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.sortedArrayState !== undefined) {
        const { elementType, width, limit } = encoding.sortedArrayState;
        const count = reader.readVarUInt();
        if (count > BigInt(limit)) throw new Error('Oversized RowBinary groupArraySorted state');
        const chunks = [encodeAggregateFunctionVarUInt(count)];
        for (let index = 0; index < Number(count); index += 1) {
          if (width !== undefined) chunks.push(reader.readBytes(width));
          else {
            const flag = reader.readBytes(1);
            if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid groupArraySorted field flag');
            chunks.push(flag);
            if (flag[0] === 1) chunks.push(encodeSortedArrayField(elementType,
              decodeValue(reader, elementType) as Parameters<typeof encodeSortedArrayField>[1]));
          }
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.legacyMapState !== undefined) {
        const { keyType, valueTypes } = encoding.legacyMapState;
        const count = reader.readVarUInt();
        if (count > 0x00ff_ffffn) throw new Error('Oversized RowBinary map aggregate state');
        const chunks = [encodeAggregateFunctionVarUInt(count)];
        for (let index = 0; index < Number(count); index += 1) {
          for (const type of [keyType, ...valueTypes]) {
            chunks.push(encodeNativeValue(type, decodeValue(reader, type) as Parameters<typeof encodeNativeValue>[1]));
          }
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.mapState !== undefined) {
        const { keyType, nestedType } = encoding.mapState;
        const count = reader.readVarUInt();
        if (count > 0x00ff_ffffn) throw new Error('Oversized RowBinary map aggregate state');
        const chunks = [encodeAggregateFunctionVarUInt(count)];
        for (let index = 0; index < Number(count); index += 1) {
          const kind = mapStateKeyWireKind(keyType);
          if (kind === 'bytes') {
            const size = reader.readVarUInt();
            if (size > 0x00ff_ffffn) throw new Error('Oversized RowBinary map aggregate key');
            chunks.push(encodeAggregateFunctionVarUInt(size), reader.readBytes(Number(size)));
          } else if (kind === 'uuid') chunks.push(reader.readBytes(16));
          else chunks.push(encodeMapStateKey(keyType, decodeValue(reader, keyType) as Parameters<typeof encodeNativeValue>[1]));
          const state = decodeValue(reader, nestedType);
          if (!(state instanceof Uint8Array)) throw new Error('Invalid RowBinary map aggregate state');
          chunks.push(Buffer.from(state));
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.spaceSaving !== undefined) {
        const config = encoding.spaceSaving;
        const count = reader.readVarUInt();
        if (count > BigInt(config.capacity)) throw new Error('Invalid RowBinary topK counter count');
        const chunks = [encodeAggregateFunctionVarUInt(count)];
        for (let index = 0; index < Number(count); index += 1) {
          let width = config.keyWidth;
          if (width === undefined) {
            const size = reader.readVarUInt();
            if (size > 0x00ff_ffffn) throw new Error('Oversized RowBinary topK key');
            chunks.push(encodeAggregateFunctionVarUInt(size));
            width = Number(size);
          }
          chunks.push(reader.readBytes(width), encodeAggregateFunctionVarUInt(reader.readVarUInt()),
            encodeAggregateFunctionVarUInt(reader.readVarUInt()));
        }
        const alpha = reader.readVarUInt();
        if (alpha > BigInt(spaceSavingAlphaSize(config.capacity)) * 2n) throw new Error('Oversized RowBinary topK alpha map');
        chunks.push(encodeAggregateFunctionVarUInt(alpha));
        for (let index = 0; index < Number(alpha); index += 1) chunks.push(encodeAggregateFunctionVarUInt(reader.readVarUInt()));
        return finish(Buffer.concat(chunks));
      }
      if (encoding.uniqUpTo !== undefined) {
        const count = reader.readBytes(1);
        if (count[0]! > encoding.uniqUpTo.threshold + 1) throw new Error('Invalid RowBinary uniqUpTo state count');
        const length = count[0]! > encoding.uniqUpTo.threshold ? 0 : count[0]! * encoding.uniqUpTo.keyWidth;
        return finish(Buffer.concat([count, reader.readBytes(length)]));
      }
      if (encoding.combinedConfig !== undefined) {
        const flag = reader.readBytes(1);
        if (flag[0] === 3) return finish(Buffer.concat([flag, reader.readBytes(combinedLargeLength(encoding.combinedConfig) - 1)]));
        if (flag[0] !== 1 && flag[0] !== 2) throw new Error('Invalid RowBinary combined state flag');
        const count = reader.readVarUInt();
        if (count > 1_048_576n) throw new Error('Invalid RowBinary combined state size');
        return finish(Buffer.concat([flag, encodeAggregateFunctionVarUInt(count),
          reader.readBytes(Number(count) * encoding.combinedConfig.keyBytes)]));
      }
      if (encoding.uniqHllKeyByteLength !== undefined) {
        const flag = reader.readBytes(1);
        if (flag[0] === 1) return finish(Buffer.concat([flag, reader.readBytes(HLL12_LARGE_BYTES - 1)]));
        if (flag[0] !== 0) throw new Error('Invalid RowBinary HLL flag');
        const count = reader.readBytes(1);
        if (count[0]! > 16) throw new Error('Invalid RowBinary HLL small state size');
        return finish(Buffer.concat([flag, count, reader.readBytes(count[0]! * encoding.uniqHllKeyByteLength)]));
      }
      if (encoding.uniqSketchVersion !== undefined) {
        const flags = encoding.uniqSketchVersion === 1 ? reader.readBytes(1) : Buffer.alloc(0);
        if (flags.length && flags[0]! > 2) throw new Error('RowBinary ' + type + ' state has invalid flags');
        const skip = reader.readBytes(1);
        const count = reader.readVarUInt();
        if (count > 65536n) throw new Error('RowBinary ' + type + ' state exceeds the supported size');
        const chunks = [flags, skip, encodeAggregateFunctionVarUInt(count), reader.readBytes(Number(count) * 4)];
        if (flags[0] === 1) {
          const wideSkip = reader.readBytes(1);
          const wideCount = reader.readVarUInt();
          if (wideCount > 16384n) throw new Error('RowBinary ' + type + ' wide state exceeds the supported size');
          chunks.push(wideSkip, encodeAggregateFunctionVarUInt(wideCount), reader.readBytes(Number(wideCount) * 8));
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.reservoirElementByteLength !== undefined) {
        const header = reader.readBytes(16);
        const count = reservoirSampleCount(header);
        const rngLength = reader.readVarUInt();
        if (rngLength > 128n) throw new Error('RowBinary ' + type + ' state has an invalid random state length');
        return finish(Buffer.concat([header, encodeAggregateFunctionVarUInt(rngLength),
          reader.readBytes(Number(rngLength)), reader.readBytes(count * encoding.reservoirElementByteLength)]));
      }
      if (encoding.ddSketchState === true) {
        const stream = readQuantileDDWire();
        let step = stream.next();
        while (!step.done) {
          const value = step.value === 'var' ? encodeAggregateFunctionVarUInt(reader.readVarUInt()) : reader.readBytes(step.value);
          step = stream.next(value);
        }
        return finish(step.value);
      }
      if (encoding.gkState !== undefined) {
        const header = reader.readBytes(32);
        const count = quantileGKSampleCount(header);
        return finish(Buffer.concat([header, reader.readBytes(count * (encoding.gkState.valueWidth + 16))]));
      }
      if (encoding.deterministicState !== undefined) {
        const { valueWidth, version } = encoding.deterministicState;
        const header = reader.readBytes(16);
        const count = deterministicSampleCount(header);
        return finish(Buffer.concat([header, reader.readBytes(count * deterministicPairWidth(valueWidth)), reader.readBytes(version)]));
      }
      if (encoding.timingState === true) {
        const kind = reader.readBytes(1);
        if (kind[0] === 1) {
          const count = reader.readBytes(2);
          if (count.readUInt16LE() > 31) throw new Error('Invalid quantileTiming tiny state');
          return finish(Buffer.concat([kind, count, reader.readBytes(count.readUInt16LE() * 2)]));
        }
        if (kind[0] === 2) {
          const count = reader.readBytes(8), size = count.readBigUInt64LE();
          if (size > 10000n) throw new Error('Invalid quantileTiming medium state');
          return finish(Buffer.concat([kind, count, reader.readBytes(Number(size) * 2)]));
        }
        if (kind[0] !== 3) throw new Error('Invalid quantileTiming state kind');
        const count = reader.readBytes(8);
        if (quantileTimingIsDense(count.readBigUInt64LE())) {
          return finish(Buffer.concat([kind, count, reader.readBytes(QUANTILE_TIMING_HISTOGRAM_BYTES)]));
        }
        const chunks = [kind, count];
        for (let i = 0; i <= QUANTILE_TIMING_BINS; i++) {
          const index = reader.readBytes(2);
          chunks.push(index);
          const key = index.readUInt16LE();
          if (key === 30000) return finish(Buffer.concat(chunks));
          if (key >= QUANTILE_TIMING_BINS) throw new Error('Invalid quantileTiming histogram index');
          chunks.push(reader.readBytes(8));
        }
        throw new Error('Oversized quantileTiming histogram');
      }
      if (encoding.componentEncodings !== undefined) {
        const chunks: Buffer[] = [];
        for (const component of encoding.componentEncodings) {
          if (component.genericValueType !== undefined) {
            const flag = reader.readBytes(1);
            if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid AggregateFunction presence flag');
            chunks.push(flag);
            if (flag[0] === 1) chunks.push(reader.readEncodedValue(component.genericValueType));
          } else if (component.signedInt32LengthPrefix === true) {
            const length = reader.readBytes(4);
            const valueLength = length.readInt32LE(0);
            const value = valueLength > 0 ? reader.readBytes(valueLength) : Buffer.alloc(0);
            chunks.push(length, value);
          } else {
            const flag = reader.readBytes(1);
            const hasValue = flag.readUInt8(0);
            if (hasValue > 1) throw new Error('RowBinary ' + type + ' state has an invalid presence flag');
            const value = hasValue === 1
              ? reader.readBytes(component.valueByteLength ?? 0)
              : Buffer.alloc(0);
            chunks.push(flag, value);
          }
        }
        return finish(Buffer.concat(chunks));
      }
      if (encoding.genericValueType !== undefined) {
        const flag = reader.readBytes(1);
        if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid AggregateFunction presence flag');
        const value = flag[0] === 1 ? reader.readEncodedValue(encoding.genericValueType) : Buffer.alloc(0);
        return finish(Buffer.concat([flag, value, reader.readBytes(encoding.trailingFixedByteLength ?? 0)]));
      }
      if (encoding.signedInt32LengthPrefix === true) {
        const length = reader.readBytes(4);
        const valueLength = length.readInt32LE(0);
        const value = valueLength > 0 ? reader.readBytes(valueLength) : Buffer.alloc(0);
        return finish(Buffer.concat([length, value, reader.readBytes(encoding.trailingFixedByteLength ?? 0)]));
      }
      if (encoding.hasValueBytePrefix === true) {
        const flag = reader.readBytes(1);
        const hasValue = flag.readUInt8(0);
        if (hasValue > 1) throw new Error('RowBinary ' + type + ' state has an invalid presence flag');
        const value = hasValue === 1 ? reader.readBytes(encoding.valueByteLength ?? 0) : Buffer.alloc(0);
        return finish(Buffer.concat([flag, value, reader.readBytes(encoding.trailingFixedByteLength ?? 0)]));
      }
      if (encoding.leadingVarUInt === true) {
        const count = reader.readVarUInt();
        const maximum = BigInt(encoding.maximumElementCount ?? Number.MAX_SAFE_INTEGER);
        if (encoding.maximumElementCount !== undefined && count > maximum) throw new Error('RowBinary ' + type + ' state exceeds the supported element count');
        if (encoding.fixedByteLength > 0) {
          return finish(Buffer.concat([encodeAggregateFunctionVarUInt(count), reader.readBytes(encoding.fixedByteLength)]));
        }
        if (encoding.arrayElementString === true) {
          const chunks: Buffer[] = [encodeAggregateFunctionVarUInt(count)];
          const maximumLength = BigInt(encoding.maximumArrayElementByteLength ?? Number.MAX_SAFE_INTEGER);
          for (let index = 0; index < Number(count); index += 1) {
            const length = reader.readVarUInt();
            if (length > maximumLength || length > BigInt(Number.MAX_SAFE_INTEGER)) {
              throw new Error('RowBinary ' + type + ' state has an oversized string element');
            }
            chunks.push(encodeAggregateFunctionVarUInt(length));
            chunks.push(reader.readBytes(Number(length)));
          }
          if (encoding.trailingFixedByteLength !== undefined) chunks.push(reader.readBytes(encoding.trailingFixedByteLength));
          return finish(Buffer.concat(chunks));
        }
        const itemBytes = Number(count) * (encoding.arrayElementByteLength ?? 0);
        return finish(Buffer.concat([
          encodeAggregateFunctionVarUInt(count),
          reader.readBytes(itemBytes),
          ...(encoding.trailingFixedByteLength === undefined ? [] : [reader.readBytes(encoding.trailingFixedByteLength)]),
        ]));
      }
      const fixedBytes = reader.readBytes(encoding.fixedByteLength);
      const suffix = encoding.trailingVarUInt
        ? encodeAggregateFunctionVarUInt(reader.readVarUInt())
        : Buffer.alloc(0);
      return finish(Buffer.concat([fixedBytes, suffix]));
    }
    const length = reader.readCount('aggregate state byte', reader.remaining);
    return Buffer.from(reader.readBytes(length));
  }
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return decodeValue(reader, simpleAggregate.argumentType);
  if (isLowCardinalityDataType(type)) return decodeValue(reader, lowCardinalityElementDataType(type));
  if (isNullable(type)) {
    const flag = reader.readBytes(1).readUInt8(0);
    if (flag === 1) return null;
    if (flag !== 0) throw new Error('Invalid RowBinary Nullable flag ' + flag);
    return decodeValue(reader, type.slice(9, -1));
  }
  if (type === 'Nothing') return null;
  if (type === 'Dynamic') return decodeDynamicColumnValue(reader);
  if (isVariantDataType(type)) {
    const index = reader.readBytes(1).readUInt8(0);
    if (index === 255) return null;
    const variant = variantDataTypes(type)[index];
    if (variant === undefined) throw new Error('Invalid ' + type + ' discriminator ' + index);
    return new DynamicValue(variant, decodeValue(reader, variant));
  }
  if (isJsonDataType(type)) {
    const options = parseJsonDataTypeOptions(type);
    if (options === undefined) throw new Error('Invalid RowBinary JSON type ' + type);
    return decodeJsonRow(reader, options);
  }
  if (isArrayDataType(type)) {
    const count = reader.readCount('array element', MAX_COLLECTION_LENGTH);
    const itemType = arrayElementDataType(type);
    const result: unknown[] = [null];
    for (let index = 0; index < count; index += 1) result.push(decodeValue(reader, itemType));
    return result.slice(1);
  }
  if (isTupleDataType(type)) return mapPreservingFloatBits(tupleFields(type), (field) => decodeValue(reader, field.type));
  if (isMapDataType(type)) {
    const count = reader.readCount('map entry', MAX_COLLECTION_LENGTH);
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    const result: unknown[][] = [];
    for (let index = 0; index < count; index += 1) {
      result.push(pairPreservingFloatBits(decodeValue(reader, keyType), decodeValue(reader, valueType)));
    }
    return result;
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    const width = decimal.width / 8;
    return formatDecimalValue(decodeSignedBigIntLE(reader.readBytes(width), 0, width), decimal.scale);
  }
  const base = baseDataType(type as DataType);
  if (base === 'String') return reader.readStringValue();
  if (isFixedStringDataType(base)) {
    return decodeFixedStringValue(base, reader.readBytes(fixedStringLength(base))).value;
  }
  if (isAddressDataType(base)) {
    return decodeAddressValue(base, reader.readBytes(addressValueWidth(base))).value;
  }
  const data = reader.readBytes(scalarWidth(base));
  if (isDynamicIntegerType(base)) return decodeBigIntLE(data, base.startsWith('Int'));
  switch (base) {
    case 'UInt8': return data.readUInt8(0);
    case 'Int8': return data.readInt8(0);
    case 'Enum8': {
      const value = data.readInt8(0);
      enumCodeForValue(type, value);
      return value;
    }
    case 'Enum16': {
      const value = data.readInt16LE(0);
      enumCodeForValue(type, value);
      return value;
    }
    case 'UInt16': case 'Date': return data.readUInt16LE(0);
    case 'Date32': return data.readInt32LE(0);
    case 'Int16': return data.readInt16LE(0);
    case 'UInt32': case 'DateTime': return data.readUInt32LE(0);
    case 'Int32': case 'Time': return data.readInt32LE(0);
    case 'UInt64': return data.readBigUInt64LE(0);
    case 'Int64': case 'DateTime64': case 'Time64': return data.readBigInt64LE(0);
    case 'BFloat16': return bfloat16Value(data.readUInt16LE(0));
    case 'Float32': return readFloat32LE(data);
    case 'Float64': return data.readDoubleLE(0);
    case 'Bool': {
      const value = data.readUInt8(0);
      return decodeBoolByte(value);
    }
    default: throw new Error('Unsupported RowBinary input type ' + type);
  }
}

function encodeJsonValue(type: string, value: unknown, where: string): Buffer {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error('Invalid RowBinary JSON type ' + type + ' at ' + where);
  const document = typeof value === 'string' ? parseJsonDocument(value) : value;
  if (!isPlainJsonObject(document)) throw new Error('Expected a JSON object for RowBinary ' + type + ' at ' + where);

  const typedPaths = [...options.typedPaths].sort((left, right) => left.path.localeCompare(right.path));
  const typedPathNames = new Set(typedPaths.map((hint) => hint.path));
  const dynamicPaths = new Map<string, JsonValue>();
  collectDynamicJsonPaths(document as JsonObject, '', typedPathNames, dynamicPaths);
  const dynamicEntries = [...dynamicPaths.entries()].sort(([left], [right]) => left.localeCompare(right));
  const chunks: Buffer[] = [encodeVarUInt(typedPaths.length + dynamicEntries.length)];

  for (const hint of typedPaths) {
    const pathValue = jsonPathValue(document, hint.path);
    const normalizedValue = pathValue === undefined ||
      (pathValue === null && !isNullableValueType(hint.type))
      ? jsonPathDefaultValue(hint.type)
      : pathValue;
    chunks.push(encodeString(hint.path));
    if (hint.type === 'Dynamic') {
      const segments = hint.path.split('.');
      const parent = segments.length === 1 ? document : jsonPathNode(document, segments.slice(0, -1).join('.'));
      const key = segments.at(-1)!;
      const isFloat = typeof parent === 'object' && parent !== null && isJsonFloatField(parent, key);
      const fieldType = typeof parent === 'object' && parent !== null ? jsonFieldType(parent, key) : undefined;
      chunks.push(encodeDynamicColumnValue(jsonTypedDynamicValue(normalizedValue as JsonValue, isFloat, fieldType),
        where + ' path ' + hint.path));
    } else {
      chunks.push(encodeValue(hint.type, normalizedValue, where + ' path ' + hint.path));
    }
  }
  for (const [path, pathValue] of dynamicEntries) {
    chunks.push(encodeString(path));
    const segments = path.split('.');
    const parent = segments.length === 1 ? document : jsonPathNode(document, segments.slice(0, -1).join('.'));
    const isFloat = typeof parent === 'object' && parent !== null && isJsonFloatField(parent, segments.at(-1)!);
    const fieldType = typeof parent === 'object' && parent !== null ? jsonFieldType(parent, segments.at(-1)!) : undefined;
    const dynamic = fieldType === undefined ? inferJsonDynamicValue(pathValue, isFloat) :
      jsonDynamicValueForType(pathValue, fieldType, isFloat);
    chunks.push(encodeDynamicColumnValue(dynamic, where + ' path ' + path));
  }
  return Buffer.concat(chunks);
}

function collectDynamicJsonPaths(
  value: JsonValue,
  prefix: string,
  typedPaths: ReadonlySet<string>,
  paths: Map<string, JsonValue>,
): void {
  if (!isPlainJsonObject(value)) {
    if (prefix !== '' && value !== null) paths.set(prefix, value);
    return;
  }
  const entries = Object.entries(value);
  if (prefix !== '' && entries.length === 0) return;
  for (const [key, item] of entries) {
    const path = prefix === '' ? key : prefix + '.' + key;
    const scalar = jsonObjectScalar(item);
    if (scalar !== undefined && !typedPaths.has(path)) paths.set(path, scalar);
    if (typedPaths.has(path) && scalar === undefined) continue;
    const hasTypedDescendant = [...typedPaths].some((typedPath) => typedPath.startsWith(path + '.'));
    if (isPlainJsonObject(item) && (Object.keys(item).length > 0 || hasTypedDescendant)) {
      collectDynamicJsonPaths(item, path, typedPaths, paths);
    } else if (item !== null && scalar === undefined && !typedPaths.has(path)) {
      paths.set(path, item);
    }
  }
}

function encodeDynamicColumnValue(value: unknown, where: string): Buffer {
  const normalized = normalizeValue('Dynamic', value);
  if (!isDynamicValue(normalized)) throw new Error('Expected a typed Dynamic value at ' + where);
  const typeTag = encodeDynamicTypeTag(normalized.type);
  if (isDynamicIntegerType(normalized.type)) {
    const width = Number(normalized.type.match(/[0-9]+/)?.[0]) / 8;
    return Buffer.concat([
      typeTag,
      encodeBigIntLE(
        normalized.value as bigint,
        width,
        normalized.type.startsWith('Int'),
        normalized.type,
        where,
      ),
    ]);
  }
  return Buffer.concat([typeTag, encodeValue(normalized.type, normalized.value, where)]);
}

export function encodeDynamicTypeTag(type: string, forHash = false): Buffer {
  const integerTypeCodes: Readonly<Record<string, number>> = {
    UInt128: 0x05, UInt256: 0x06, Int128: 0x0b, Int256: 0x0c,
    UInt512: 0x38, Int512: 0x39,
  };
  const wideIntegerCode = integerTypeCodes[type];
  if (wideIntegerCode !== undefined) return Buffer.from([wideIntegerCode]);
  if (!isDataType(type)) throw new Error('Unsupported RowBinary Dynamic type ' + type);
  if (isGeoDataType(type)) return Buffer.concat([Buffer.from([0x2c]), encodeString(type)]);
  if (isNullable(type)) {
    return Buffer.concat([Buffer.from([0x23]), encodeDynamicTypeTag(type.slice(9, -1), forHash)]);
  }
  if (isLowCardinalityDataType(type)) {
    return Buffer.concat([Buffer.from([0x26]), encodeDynamicTypeTag(lowCardinalityElementDataType(type), forHash)]);
  }
  if (isArrayDataType(type)) {
    return Buffer.concat([Buffer.from([0x1e]), encodeDynamicTypeTag(arrayElementDataType(type), forHash)]);
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    const named = fields[0]?.name !== undefined;
    return Buffer.concat([
      Buffer.from([named ? 0x20 : 0x1f]),
      encodeVarUInt(fields.length),
      ...fields.flatMap((field) => [
        ...(named ? [encodeString(field.name ?? '')] : []),
        encodeDynamicTypeTag(field.type, forHash),
      ]),
    ]);
  }
  if (isMapDataType(type)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return Buffer.concat([
      Buffer.from([0x27]),
      encodeDynamicTypeTag(keyType, forHash),
      encodeDynamicTypeTag(valueType, forHash),
    ]);
  }
  if (isVariantDataType(type)) {
    const variants = variantDataTypes(type);
    return Buffer.concat([Buffer.from([0x2a]), encodeVarUInt(variants.length),
      ...variants.map((variant) => encodeDynamicTypeTag(variant, forHash))]);
  }
  const enumInfo = enumTypeInfo(type);
  if (enumInfo !== undefined) {
    return Buffer.concat([
      Buffer.from([enumInfo.width === 8 ? 0x17 : 0x18]),
      encodeVarUInt(enumInfo.values.length),
      ...enumInfo.values.flatMap((entry) => {
        const code = Buffer.allocUnsafe(enumInfo.width / 8);
        if (enumInfo.width === 8) code.writeInt8(entry.value, 0);
        else code.writeInt16LE(entry.value, 0);
        return [encodeString(entry.name), code];
      }),
    ]);
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    const code = decimal.width === 32 ? 0x19
      : decimal.width === 64 ? 0x1a
        : decimal.width === 128 ? 0x1b
          : decimal.width === 256 ? 0x1c : 0x3a;
    return Buffer.from([code, decimal.precision, decimal.scale]);
  }
  if (isJsonDataType(type)) return forHash ? Buffer.from([0x30]) : encodeJsonBinaryType(type);
  const base = baseDataType(type);
  if (base === 'Time64') return Buffer.from([0x34, time64PrecisionOf(type) ?? 3]);
  if (base === 'DateTime') {
    const zone = timeZoneOf(type);
    return zone === undefined
      ? Buffer.from([0x11])
      : Buffer.concat([Buffer.from([0x12]), encodeString(zone)]);
  }
  if (base === 'DateTime64') {
    const precision = dateTime64PrecisionOf(type) ?? 3;
    const zone = timeZoneOf(type);
    return zone === undefined
      ? Buffer.from([0x13, precision])
      : Buffer.concat([Buffer.from([0x14, precision]), encodeString(zone)]);
  }
  switch (type) {
    case 'Nothing': return Buffer.from([0x00]);
    case 'UInt8': return Buffer.from([0x01]);
    case 'UInt16': return Buffer.from([0x02]);
    case 'UInt32': return Buffer.from([0x03]);
    case 'UInt64': return Buffer.from([0x04]);
    case 'Int8': return Buffer.from([0x07]);
    case 'Int16': return Buffer.from([0x08]);
    case 'Int32': return Buffer.from([0x09]);
    case 'Int64': return Buffer.from([0x0a]);
    case 'Float32': return Buffer.from([0x0d]);
    case 'Float64': return Buffer.from([0x0e]);
    case 'BFloat16': return Buffer.from([0x31]);
    case 'Date': return Buffer.from([0x0f]);
    case 'Date32': return Buffer.from([0x10]);
    case 'String': return Buffer.from([0x15]);
    case 'Dynamic': return forHash ? Buffer.from([0x2b]) : Buffer.from([0x2b, DEFAULT_JSON_DATA_TYPE_OPTIONS.maxDynamicTypes]);
    case 'Bool': return Buffer.from([0x2d]);
    case 'Time': return Buffer.from([0x32]);
    case 'UUID': return Buffer.from([0x1d]);
    case 'IPv4': return Buffer.from([0x28]);
    case 'IPv6': return Buffer.from([0x29]);
  }
  if (isFixedStringDataType(type)) return Buffer.concat([Buffer.from([0x16]), encodeVarUInt(fixedStringLength(type))]);
  throw new Error('Unsupported RowBinary Dynamic type ' + type);
}

function encodeJsonBinaryType(type: string): Buffer {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error('Invalid RowBinary JSON type ' + type);
  const typedPaths = [...options.typedPaths].sort((left, right) => left.path.localeCompare(right.path));
  const hasSharedPaths = typedPaths.some((hint) => hint.shared);
  return Buffer.concat([
    Buffer.from([0x30, hasSharedPaths ? 1 : 0]),
    encodeVarUInt(options.maxDynamicPaths),
    Buffer.from([options.maxDynamicTypes]),
    encodeVarUInt(typedPaths.length),
    ...typedPaths.flatMap((hint) => [
      encodeString(hint.path),
      ...(hasSharedPaths ? [Buffer.from([hint.shared ? 1 : 0])] : []),
      encodeDynamicTypeTag(hint.type),
    ]),
    encodeVarUInt(options.skippedPaths.length),
    ...options.skippedPaths.map(encodeString),
    encodeVarUInt(options.skippedPathRegexps.length),
    ...options.skippedPathRegexps.map(encodeString),
  ]);
}

function encodeBigIntLE(value: bigint, width: number, signed: boolean, type: string, where: string): Buffer {
  const bits = BigInt(width * 8);
  const minimum = signed ? -(1n << (bits - 1n)) : 0n;
  const maximum = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
  if (value < minimum || value > maximum) throw new Error(value + ' is outside RowBinary ' + type + ' at ' + where);
  let remaining = value < 0n ? (1n << bits) + value : value;
  const bytes = Buffer.alloc(width);
  for (let index = 0; index < width; index += 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

interface BinaryJsonOptions extends JsonDataTypeOptions {
  readonly typedPathTypes: ReadonlyMap<string, BinaryTypeDescriptor>;
}

type BinaryTypeDescriptor =
  | { readonly kind: 'scalar'; readonly type: string }
  | { readonly kind: 'bigint'; readonly type: string; readonly width: number; readonly signed: boolean }
  | { readonly kind: 'decimal'; readonly type: string; readonly width: number; readonly scale: number }
  | { readonly kind: 'array'; readonly type: string; readonly item: BinaryTypeDescriptor }
  | { readonly kind: 'tuple'; readonly type: string; readonly items: readonly BinaryTypeDescriptor[] }
  | { readonly kind: 'map'; readonly type: string; readonly key: BinaryTypeDescriptor; readonly value: BinaryTypeDescriptor }
  | { readonly kind: 'nullable'; readonly type: string; readonly item: BinaryTypeDescriptor }
  | { readonly kind: 'lowCardinality'; readonly type: string; readonly item: BinaryTypeDescriptor }
  | { readonly kind: 'dynamic'; readonly type: 'Dynamic' }
  | { readonly kind: 'json'; readonly type: string; readonly options: BinaryJsonOptions };

function decodeDynamicColumnValue(reader: RowBinaryReader): DynamicValue {
  const type = readDynamicType(reader);
  if (type.type === 'Nothing') return new DynamicValue('Nothing', null);
  const value = decodeBinaryTypeValue(reader, type);
  if (isDynamicIntegerType(type.type)) return new DynamicValue(type.type, value);
  if (!isDataType(type.type) || type.type === 'Dynamic') {
    throw new Error('Unsupported RowBinary Dynamic column value type ' + type.type);
  }
  const normalized = normalizeValue('Dynamic', new DynamicValue(type.type, value));
  if (!isDynamicValue(normalized)) throw new Error('Invalid decoded RowBinary Dynamic value');
  return normalized;
}

function readDynamicType(reader: RowBinaryReader): BinaryTypeDescriptor {
  const code = reader.readBytes(1).readUInt8(0);
  const scalarTypes: Readonly<Record<number, string>> = {
    0x00: 'Nothing', 0x01: 'UInt8', 0x02: 'UInt16', 0x03: 'UInt32', 0x04: 'UInt64',
    0x07: 'Int8', 0x08: 'Int16', 0x09: 'Int32', 0x0a: 'Int64',
    0x0d: 'Float32', 0x0e: 'Float64', 0x0f: 'Date', 0x10: 'Date32', 0x11: 'DateTime',
    0x15: 'String', 0x1d: 'UUID', 0x28: 'IPv4', 0x29: 'IPv6', 0x2d: 'Bool', 0x31: 'BFloat16', 0x32: 'Time',
  };
  const scalar = scalarTypes[code];
  if (scalar !== undefined) return { kind: 'scalar', type: scalar };
  if (code === 0x34) {
    const precision = reader.readBytes(1).readUInt8(0);
    if (precision > 9) throw new Error('Invalid binary Time64 precision');
    return { kind: 'scalar', type: 'Time64(' + precision + ')' };
  }
  if (code === 0x05 || code === 0x06 || code === 0x0b || code === 0x0c || code === 0x38 || code === 0x39) {
    const width = code === 0x05 || code === 0x0b ? 16
      : code === 0x06 || code === 0x0c ? 32 : 64;
    const signed = code === 0x0b || code === 0x0c || code === 0x39;
    const type = (signed ? 'Int' : 'UInt') + width * 8;
    return { kind: 'bigint', type, width, signed };
  }
  if (code >= 0x19 && code <= 0x1c || code === 0x3a) {
    const width = code === 0x19 ? 4 : code === 0x1a ? 8 : code === 0x1b ? 16 : code === 0x1c ? 32 : 64;
    const precision = reader.readBytes(1).readUInt8(0);
    const scale = reader.readBytes(1).readUInt8(0);
    const type = decimalTypeForPrecision(precision, scale);
    if (type === undefined || decimalTypeInfo(type)?.width !== width * 8) {
      throw new Error('Invalid binary Decimal type');
    }
    return { kind: 'decimal', type, width, scale };
  }
  if (code === 0x12) {
    return { kind: 'scalar', type: `DateTime('${reader.readString()}')` };
  }
  if (code === 0x13 || code === 0x14) {
    const precision = reader.readBytes(1).readUInt8(0);
    const zone = code === 0x14 ? reader.readString() : undefined;
    return {
      kind: 'scalar',
      type: zone === undefined ? 'DateTime64(' + precision + ')' : `DateTime64(${precision}, '${zone}')`,
    };
  }
  if (code === 0x16) {
    const length = reader.readCount('FixedString byte', MAX_COLLECTION_LENGTH);
    return { kind: 'scalar', type: 'FixedString(' + length + ')' };
  }
  if (code === 0x1e) {
    const item = readDynamicType(reader);
    return { kind: 'array', type: 'Array(' + binaryTypeName(item) + ')', item };
  }
  if (code === 0x1f || code === 0x20) {
    const count = reader.readCount('Tuple field', 65_536);
    const items: BinaryTypeDescriptor[] = [];
    const fields: { readonly name?: string; readonly type: DataType }[] = [];
    for (let index = 0; index < count; index += 1) {
      const name = code === 0x20 ? reader.readString() : undefined;
      const item = readDynamicType(reader);
      items.push(item);
      if (!isDataType(item.type)) throw new Error('Unsupported RowBinary tuple field type ' + item.type);
      fields.push(name === undefined ? { type: item.type } : { name, type: item.type });
    }
    const type = tupleDataType(fields);
    return { kind: 'tuple', type, items };
  }
  if (code === 0x23) {
    const item = readDynamicType(reader);
    return { kind: 'nullable', type: 'Nullable(' + binaryTypeName(item) + ')', item };
  }
  if (code === 0x26) {
    const item = readDynamicType(reader);
    return { kind: 'lowCardinality', type: 'LowCardinality(' + binaryTypeName(item) + ')', item };
  }
  if (code === 0x27) {
    const key = readDynamicType(reader);
    const value = readDynamicType(reader);
    return { kind: 'map', type: 'Map(' + binaryTypeName(key) + ', ' + binaryTypeName(value) + ')', key, value };
  }
  if (code === 0x2b) {
    reader.readBytes(1);
    return { kind: 'dynamic', type: 'Dynamic' };
  }
  if (code === 0x2c) {
    const type = reader.readString();
    if (!isGeoDataType(type)) throw new Error('Unsupported RowBinary custom type ' + type);
    return { kind: 'scalar', type };
  }
  if (code === 0x30) return readJsonBinaryType(reader);
  if (code === 0x17 || code === 0x18) {
    const count = reader.readCount('Enum value', 65_536);
    const values: { readonly name: string; readonly value: number }[] = [];
    for (let index = 0; index < count; index += 1) {
      const name = reader.readString();
      const bytes = reader.readBytes(code === 0x17 ? 1 : 2);
      values.push({ name, value: code === 0x17 ? bytes.readInt8(0) : bytes.readInt16LE(0) });
    }
    const type = enumDataType(code === 0x17 ? 'Enum8' : 'Enum16', values);
    return { kind: 'scalar', type };
  }
  throw new Error('Unsupported RowBinary Dynamic binary type 0x' + code.toString(16).padStart(2, '0'));
}

function readJsonBinaryType(reader: RowBinaryReader): BinaryTypeDescriptor {
  const version = reader.readBytes(1).readUInt8(0);
  if (version !== 0 && version !== 1) throw new Error('Unsupported RowBinary JSON serialization version ' + version);
  const maxDynamicPaths = reader.readCount('JSON dynamic path', MAX_COLLECTION_LENGTH);
  const maxDynamicTypes = reader.readBytes(1).readUInt8(0);
  const typedPathCount = reader.readCount('JSON typed path', MAX_COLLECTION_LENGTH);
  const typedPaths: JsonPathTypeHint[] = [];
  const typedPathTypes = new Map<string, BinaryTypeDescriptor>();
  for (let index = 0; index < typedPathCount; index += 1) {
    const path = reader.readString();
    const flags = version === 1 ? reader.readBytes(1).readUInt8(0) : 0;
    if ((flags & 0xfe) !== 0) throw new Error('RowBinary JSON path has unsupported flags ' + flags);
    const type = readDynamicType(reader);
    typedPaths.push({ path, type: binaryTypeName(type), shared: (flags & 1) !== 0 });
    typedPathTypes.set(path, type);
  }
  const skippedPaths = Array.from(
    { length: reader.readCount('JSON skipped path', MAX_COLLECTION_LENGTH) },
    () => reader.readString(),
  );
  const skippedPathRegexps = Array.from(
    { length: reader.readCount('JSON skipped path regexp', MAX_COLLECTION_LENGTH) },
    () => reader.readString(),
  );
  const options: BinaryJsonOptions = {
    maxDynamicPaths,
    maxDynamicTypes,
    typedPaths,
    skippedPaths,
    skippedPathRegexps,
    typedPathTypes,
  };
  return { kind: 'json', type: jsonDataTypeName(options), options };
}

function jsonDataTypeName(options: JsonDataTypeOptions): string {
  const arguments_: string[] = [];
  if (options.maxDynamicTypes !== DEFAULT_JSON_DATA_TYPE_OPTIONS.maxDynamicTypes) {
    arguments_.push('max_dynamic_types=' + options.maxDynamicTypes);
  }
  if (options.maxDynamicPaths !== DEFAULT_JSON_DATA_TYPE_OPTIONS.maxDynamicPaths) {
    arguments_.push('max_dynamic_paths=' + options.maxDynamicPaths);
  }
  for (const hint of options.typedPaths) {
    arguments_.push((hint.shared ? 'SHARED ' : '') + quoteJsonPath(hint.path) + ' ' + hint.type);
  }
  for (const path of options.skippedPaths) arguments_.push('SKIP ' + quoteJsonPath(path));
  for (const pattern of options.skippedPathRegexps) {
    const escaped = pattern.replaceAll('\\', '\\\\').replaceAll("'", "''");
    arguments_.push("SKIP REGEXP '" + escaped + "'");
  }
  return arguments_.length === 0 ? 'JSON' : 'JSON(' + arguments_.join(', ') + ')';
}

function quoteJsonPath(path: string): string {
  return path.split('.').map((segment) => /^[A-Za-z_][A-Za-z0-9_$]*$/.test(segment)
    ? segment
    : '`' + segment.replaceAll('`', '``') + '`',
  ).join('.');
}

function binaryTypeName(type: BinaryTypeDescriptor): string {
  return type.type;
}

function decodeBinaryTypeValue(reader: RowBinaryReader, type: BinaryTypeDescriptor): unknown {
  switch (type.kind) {
    case 'scalar': return decodeValue(reader, type.type);
    case 'bigint': return decodeBigIntLE(reader.readBytes(type.width), type.signed);
    case 'decimal': return formatDecimalValue(decodeSignedBigIntLE(reader.readBytes(type.width), 0, type.width), type.scale);
    case 'array': {
      const count = reader.readCount('array element', MAX_COLLECTION_LENGTH);
      return Array.from({ length: count }, () => decodeBinaryTypeValue(reader, type.item));
    }
    case 'tuple': return type.items.map((item) => decodeBinaryTypeValue(reader, item));
    case 'map': {
      const count = reader.readCount('map entry', MAX_COLLECTION_LENGTH);
      return Array.from({ length: count }, () => [
        decodeBinaryTypeValue(reader, type.key),
        decodeBinaryTypeValue(reader, type.value),
      ]);
    }
    case 'nullable': {
      const flag = reader.readBytes(1).readUInt8(0);
      if (flag === 1) return null;
      if (flag !== 0) throw new Error('Invalid RowBinary Nullable flag ' + flag);
      return decodeBinaryTypeValue(reader, type.item);
    }
    case 'lowCardinality': return decodeBinaryTypeValue(reader, type.item);
    case 'dynamic': return decodeDynamicColumnValue(reader);
    case 'json': return decodeJsonRow(reader, type.options, type.options.typedPathTypes);
  }
}

function decodeJsonRow(
  reader: RowBinaryReader,
  options: JsonDataTypeOptions,
  binaryTypedPathTypes: ReadonlyMap<string, BinaryTypeDescriptor> = new Map(),
): JsonObject {
  const typedPaths = new Map(options.typedPaths.map((hint) => [hint.path, hint]));
  const seenPaths = new Set<string>();
  const root: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
  const count = reader.readCount('JSON path', MAX_COLLECTION_LENGTH);
  for (let index = 0; index < count; index += 1) {
    const path = reader.readString();
    if (seenPaths.has(path)) throw new Error('RowBinary JSON row repeats path ' + path);
    seenPaths.add(path);
    const hint = typedPaths.get(path);
    const binaryType = binaryTypedPathTypes.get(path);
    if (hint === undefined) {
      const value = decodeDynamicColumnValue(reader);
      if (value.type !== 'Nothing') {
        const item = jsonValueFromTyped(value.value, value.type);
        setJsonBinaryPath(root, path, item, isJsonFloatType(value.type), value.type);
      }
    } else {
      const value = binaryType === undefined ? decodeValue(reader, hint.type) : decodeBinaryTypeValue(reader, binaryType);
      if (hint.type === 'Dynamic' && isDynamicValue(value)) {
        setJsonBinaryPath(root, path, jsonValueFromTyped(value.value, value.type), isJsonFloatType(value.type),
          value.type === 'Nothing' ? undefined : value.type);
      } else {
        setJsonBinaryPath(root, path, value as JsonValue, isJsonFloatType(hint.type));
      }
    }
  }
  for (const hint of options.typedPaths) {
    if (seenPaths.has(hint.path)) continue;
    const defaultValue = isDataType(hint.type) ? jsonPathDefaultValue(hint.type) : null;
    setJsonBinaryPath(root, hint.path, defaultValue as JsonValue);
  }
  return root;
}

function isJsonFloatType(type: string): boolean {
  const scalar = type.replace(/^(?:Nullable|LowCardinality)\((.*)\)$/, '$1');
  return scalar === 'Float32' || scalar === 'Float64' || scalar === 'BFloat16';
}

function jsonValueFromTyped(value: unknown, type: string): JsonValue {
  if (value === null || value === undefined) return null;
  if (isDynamicValue(value)) return jsonValueFromTyped(value.value, value.type);
  if (!isDataType(type)) throw new Error('Unsupported JSON value type ' + type);
  if (isNullableDataType(type)) return jsonValueFromTyped(value, type.slice(9, -1));
  if (isLowCardinalityDataType(type)) return jsonValueFromTyped(value, lowCardinalityElementDataType(type));
  if (isArrayDataType(type) && Array.isArray(value)) {
    const element = arrayElementDataType(type);
    const result = value.map((item) => jsonValueFromTyped(item, element));
    value.forEach((item, index) => {
      if (isJsonFloatType(isDynamicValue(item) ? item.type : element)) markJsonFloatField(result, index);
      if (isDynamicValue(item)) setJsonFieldType(result, index, item.type);
    });
    return result;
  }
  if (type === 'Date' && typeof value === 'number') return dayNumberToDate(value);
  if (type === 'Date32' && typeof value === 'number') return dayNumberToDate32(value);
  if (baseDataType(type) === 'DateTime' && typeof value === 'number') return secondNumberToDateTime(value, timeZoneOf(type));
  if (baseDataType(type) === 'DateTime64' && typeof value === 'bigint') {
    return formatDateTime64Value(value, dateTime64PrecisionOf(type) ?? 3, timeZoneOf(type));
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  return value as JsonValue;
}

function setJsonBinaryPath(
  root: Record<string, JsonValue>, path: string, value: JsonValue, isFloat = false, type?: string,
): void {
  setJsonPathValue(root, path, value, isFloat, type);
}

function isPlainJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function decodeBigIntLE(data: Buffer, signed: boolean): bigint {
  let value = 0n;
  for (let index = data.byteLength - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(data[index] ?? 0);
  }
  if (signed && data.byteLength > 0 && ((data[data.byteLength - 1] ?? 0) & 0x80) !== 0) {
    value -= 1n << BigInt(data.byteLength * 8);
  }
  return value;
}

function mapEntries(type: string, value: unknown, where: string): readonly (readonly [unknown, unknown])[] {
  if (value instanceof Map) return [...value.entries()];
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      if (!Array.isArray(entry) || entry.length !== 2) {
        throw new Error('Expected a key/value pair for RowBinary ' + type + ' at ' + where + ' entry ' + index);
      }
      return pairPreservingFloatBits(entry[0], entry[1]);
    });
  }
  const [keyType] = mapKeyValueDataTypes(type);
  if (
    keyType === 'String' && typeof value === 'object' && value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  ) return Object.entries(value as Record<string, unknown>);
  throw new Error('Expected ordered key/value pairs for RowBinary ' + type + ' at ' + where);
}

function scalarWidth(type: string): number {
  switch (type) {
    case 'UInt8': case 'Int8': case 'Enum8': case 'Bool': return 1;
    case 'UInt16': case 'Int16': case 'Enum16': case 'Date': case 'BFloat16': return 2;
    case 'UInt32': case 'Int32': case 'Float32': case 'Date32': case 'DateTime': case 'Time': return 4;
    case 'UInt64': case 'Int64': case 'Float64': case 'DateTime64': case 'Time64': return 8;
    case 'UInt128': case 'Int128': return 16;
    case 'UInt256': case 'Int256': return 32;
    case 'UInt512': case 'Int512': return 64;
    case 'IPv4': return 4;
    case 'UUID': case 'IPv6': return 16;
    default: throw new Error('Unsupported RowBinary scalar type ' + type);
  }
}

function integer(value: unknown, type: string, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error('Expected an integer for RowBinary ' + type + ' at ' + where);
  }
  return value;
}
function numberValue(value: unknown, type: string, where: string): number {
  if (typeof value !== 'number') throw new Error('Expected a number for RowBinary ' + type + ' at ' + where);
  return value;
}
function bigInteger(value: unknown, type: string, where: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Expected an exact integer for RowBinary ' + type + ' at ' + where);
}
function isNullable(type: string): boolean {
  return type.startsWith('Nullable(') && type.endsWith(')');
}
function typeHasBytes(type: string): boolean {
  if (isAggregateFunctionDataType(type)) return true;
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return typeHasBytes(simpleAggregate.argumentType);
  if (isLowCardinalityDataType(type)) return typeHasBytes(lowCardinalityElementDataType(type));
  if (isNullable(type) || isArrayDataType(type) || isMapDataType(type)) return true;
  if (type === 'Dynamic' || isJsonDataType(type)) return true;
  if (isTupleDataType(type)) return tupleFields(type).some((field) => typeHasBytes(field.type));
  return type !== 'Nothing';
}
function comparableType(type: string): string {
  const aggregate = aggregateFunctionInfo(type);
  if (aggregate !== undefined) {
    return aggregateFunctionDataType(aggregate.functionName, aggregate.argumentTypes.map((argumentType) =>
      comparableType(argumentType) as DataType,
    ), aggregate.parameters);
  }
  return type.replace(/DateTime\('[^']+'\)/g, 'DateTime');
}

function inferValuesType(values: readonly unknown[]): string {
  let nullable = false;
  let inferred: string | undefined;
  for (const value of values) {
    if (value === null || value === undefined) {
      nullable = true;
      continue;
    }
    const current = inferValueType(value);
    if (inferred !== undefined && inferred !== current) {
      throw new Error('Cannot infer one RowBinary type for values of ' + inferred + ' and ' + current);
    }
    inferred = current;
  }
  if (inferred === undefined) return nullable ? 'Nullable(Nothing)' : 'Nothing';
  return nullable ? 'Nullable(' + inferred + ')' : inferred;
}
function inferValueType(value: unknown): string {
  if (isDynamicValue(value)) return 'Dynamic';
  if (typeof value === 'string') return 'String';
  if (value instanceof Uint8Array) return `FixedString(${value.byteLength})`;
  if (typeof value === 'boolean') return 'Bool';
  if (typeof value === 'bigint') return normalizeDynamicValue(value).type;
  if (typeof value === 'number') return Number.isInteger(value) ? 'Int64' : 'Float64';
  if (Array.isArray(value)) return 'Array(' + inferValuesType(value) + ')';
  if (isPlainJsonObject(value)) return 'JSON';
  throw new Error('Cannot infer a RowBinary type for ' + typeof value);
}

function encodeString(value: string | Uint8Array): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return Buffer.concat([encodeVarUInt(bytes.byteLength), bytes]);
}
export function encodeVarUInt(value: number | bigint): Buffer {
  let remaining: bigint;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid RowBinary VarUInt value ' + value);
    remaining = BigInt(value);
  } else remaining = value;
  if (remaining < 0n || remaining > 0xffff_ffff_ffff_ffffn) {
    throw new Error('Invalid RowBinary VarUInt value ' + remaining);
  }
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

class RowBinaryReader {
  private offset = 0;
  constructor(private readonly data: Buffer) {}
  get remaining(): number { return this.data.byteLength - this.offset; }
  readEncodedValue(type: DataType): Buffer {
    const start = this.offset;
    decodeValue(this, type);
    return this.data.subarray(start, this.offset);
  }
  readBytes(length: number): Buffer {
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new Error('RowBinary body ended before its declared value was complete');
    }
    if (this.offset + length > this.data.byteLength) throw new RowBinaryIncompleteError(this.offset + length);
    const result = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return result;
  }
  readRegisteredState(type: DataType): Buffer {
    const state = registeredStateSize(type, this.data, this.offset);
    if ('required' in state) throw new RowBinaryIncompleteError(state.required);
    return this.readBytes(state.length);
  }
  readCount(label: string, maximum = Number.MAX_SAFE_INTEGER): number {
    const value = this.readVarUInt();
    if (value > BigInt(maximum)) throw new Error('RowBinary ' + label + ' count exceeds the supported size');
    return Number(value);
  }
  readString(): string {
    const length = this.readCount('string byte');
    return this.readBytes(length).toString('utf8');
  }
  readStringValue(): string | Buffer {
    const length = this.readCount('string byte');
    return decodeByteString(this.readBytes(length));
  }
  readVarUInt(): bigint {
    let value = 0n;
    for (let index = 0; index < 10; index += 1) {
      const byte = this.readBytes(1).readUInt8(0);
      if (index === 9 && byte > 1) throw new Error('RowBinary VarUInt exceeds 64 bits');
      value |= BigInt(byte & 0x7f) << BigInt(index * 7);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error('RowBinary VarUInt is longer than ten bytes');
  }
}


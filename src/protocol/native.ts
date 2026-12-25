import { HLL12_LARGE_BYTES } from '../storage/uniq-hll.js';
import { bfloat16Bits, bfloat16Value } from '../storage/bfloat16.js';
import { decodeByteString } from '../storage/byte-string.js';
import { decodeBoolByte, encodeBoolByte } from '../storage/bool-byte.js';
import { floatBitsKey, mapPreservingFloatBits, pairPreservingFloatBits, readFloat32LE, writeFloat32LE } from '../storage/float-bits.js';
import { combinedLargeLength } from '../storage/uniq-combined.js';
import { reservoirSampleCount } from '../storage/quantile-reservoir.js';
import { deterministicPairWidth, deterministicSampleCount } from '../storage/quantile-deterministic.js';
import { QUANTILE_TIMING_BINS, QUANTILE_TIMING_HISTOGRAM_BYTES, quantileTimingIsDense } from '../storage/quantile-timing.js';
import { readQuantileDDWire } from '../storage/quantile-dd.js';
import { quantileGKSampleCount } from '../storage/quantile-gk.js';
import { spaceSavingAlphaSize } from '../storage/space-saving.js';
import {
  aggregateFunctionDataType,
  aggregateFunctionInfo,
  conditionalAggregateBase,
  nestedAggregateInfo,
  arrayElementDataType,
  dateTime64PrecisionOf,
  dayNumberToDate,
  dayNumberToDate32,
  formatDateTime64Value,
  isAggregateFunctionDataType,
  baseDataType,
  DynamicValue,
  isArrayDataType,
  isDataType,
  isDeterministicQuantileFunction,
  isDynamicIntegerType,
  isDynamicValue,
  isJsonDataType,
  isLowCardinalityDataType,
  isMapDataType,
  isNullableValueType,
  isNullableDataType,
  isTupleDataType,
  isGeoDataType,
  isVariantDataType,
  lowCardinalityElementDataType,
  jsonPathDefaultValue,
  mapDataType,
  mapKeyValueDataTypes,
  normalizeDynamicValue,
  simpleAggregateFunctionInfo,
  secondNumberToDateTime,
  timeZoneOf,
  tupleDataType,
  tupleFields,
  variantDataTypes,
  type DataType,
  type AggregateFunctionInfo,
  type DynamicIntegerType,
} from '../storage/types.js';
import {
  decodeSignedBigIntLE,
  decimalTypeInfo,
  encodeSignedBigIntLE,
  formatDecimalValue,
} from '../storage/decimal.js';
import type { QueryResult } from '../sql/engine.js';
import { queryResultColumnValue } from '../sql/result-columns.js';
import {
  addressValueWidth,
  decodeAddressValue,
  encodeAddressValue,
  formatAddressValue,
  isAddressDataType,
  normalizeAddressValue,
} from '../storage/address-types.js';
import {
  decodeFixedStringValue,
  encodeFixedStringValue,
  fixedStringLength,
  isFixedStringDataType,
} from '../storage/fixed-string.js';
import { enumCodeForValue, enumDefaultValue, enumLabelForValue, isEnumDataType } from '../storage/enums.js';
import { jsonDynamicPathCandidates, jsonObjectPathEntries, jsonPathLayout, jsonPathValue, markJsonFloatField, parseJsonDataTypeOptions, parseNativeJsonDocument, setJsonFieldType, setJsonPathLayout, setJsonPathValue, type JsonObject, type JsonValue } from '../storage/json-data.js';
import { inferJsonDynamicValue, jsonDynamicValueForType, jsonTypedDynamicValue } from '../sql/json-functions.js';
import { jsonOptions, serializeSqlJson, type JsonOptions } from '../sql/json-serialization.js';
import { formatTimeValue, time64PrecisionOf } from '../storage/time-value.js';
import { windowFunnelPayloadLength } from '../storage/window-funnel.js';
import { sequencePayloadLength } from '../storage/sequence-match.js';
import { timeSeriesSamplesPayloadLength } from '../storage/time-series-samples.js';
import { hasTimeSeriesGridExtraState, timeSeriesGridBucketCount, timeSeriesGridEntryLength, timeSeriesGridEntryPrefixSize,
  timeSeriesGridExtraPayloadLength, timeSeriesGridPayloadLength } from '../storage/time-series-grid.js';
import { bitmapWirePayloadLength } from '../storage/bitmap.js';
import { vectorBitmapCount } from '../storage/numeric-indexed-vector.js';
import { masksByteLength } from '../storage/time-series-masks.js';
import {
  convertVersionedNativeState,
  aggregateFunctionStateBinaryEncoding,
  decodeAggregateFunctionForEachSize,
  convertLegacyMapNativeState,
  aggregateFunctionStateUsesClickHouseSerialization,
  encodeAggregateFunctionVarUInt,
  encodeMapStateKey,
  encodeSortedArrayField,
  mapStateKeyWireKind,
  validateAggregateFunctionState,
} from '../storage/aggregate-state.js';
import { readRegisteredState } from './registered-states.js';
import { decodeRowBinaryDynamicType, decodeRowBinaryDynamicValue, encodeRowBinaryDynamicValue, RowBinaryIncompleteError } from './row-binary.js';

export interface NativeBlockReader {
  readBytes(length: number): Promise<Buffer>;
  /** The received bytes that the next reads return. */
  peekBytes?(): Buffer;
}

export interface NativeBlockOptions {
  readonly blockInfo?: boolean;
  readonly protocolRevision?: number;
  readonly preserveDateTimeTimeZone?: boolean;
  readonly jsonAsString?: boolean;
  readonly flattenedDynamicAndJson?: boolean;
}

interface NativeEncodingOptions {
  readonly jsonAsString: boolean;
  readonly flattenedDynamicAndJson: boolean;
  readonly json: JsonOptions;
}

export interface DecodedNativeBlock {
  readonly columns: readonly string[];
  readonly columnTypes: readonly DataType[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
  readonly columnValues?: readonly (readonly unknown[])[];
}

const NATIVE_DYNAMIC_MAX_TYPES = 32;
const NATIVE_DYNAMIC_NULL_DISCRIMINATOR = 0xff;
const NATIVE_DYNAMIC_SHARED_TYPE = 'SharedVariant';
const MAX_NATIVE_COLUMNS = 4096;
const MAX_NATIVE_ROWS = 1_000_000;
const MAX_NATIVE_VALUES = 4_000_000;
const MAX_NATIVE_STRING_BYTES = 64 * 1024 * 1024;

export class NativeBufferReader implements NativeBlockReader {
  private offset = 0;

  constructor(private readonly data: Buffer) {}

  get remaining(): number {
    return this.data.byteLength - this.offset;
  }

  peekBytes(): Buffer { return this.data.subarray(this.offset); }

  async readBytes(length: number): Promise<Buffer> {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset + length > this.data.byteLength) {
      throw new Error('Native block ended before its declared data was complete');
    }
    const value = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
}

export function encodeNativeBlock(result: QueryResult, options: NativeBlockOptions = {}): Buffer {
  const chunks: Buffer[] = [];
  const encoding: NativeEncodingOptions = {
    jsonAsString: options.jsonAsString ?? result.outputSettings?.nativeJsonAsString ?? false,
    flattenedDynamicAndJson: options.flattenedDynamicAndJson ??
      result.outputSettings?.nativeFlattenedDynamicAndJson ?? false,
    json: result.outputSettings?.json ?? {
      ...jsonOptions(undefined, true), decimalTrailingZeros: result.outputSettings?.decimalTrailingZeros ?? false,
    },
  };
  if (options.blockInfo === true) chunks.push(encodeNativeBlockInfo());
  chunks.push(encodeVarUInt(result.columns.length), encodeVarUInt(result.rows.length));
  result.columns.forEach((name, index) => {
    const type = nativeTypeName(result, name, index, options.preserveDateTimeTimeZone === true);
    const wireType = nativeWireType(type, options.preserveDateTimeTimeZone === true, options.protocolRevision);
    chunks.push(encodeNativeString(name), encodeNativeString(wireType));
    if ((options.protocolRevision ?? 0) >= 54454) chunks.push(Buffer.from([0]));
    if (result.rows.length > 0) {
      const values = mapPreservingFloatBits(result.rows, (_row, rowIndex) => {
        const value = queryResultColumnValue(result, rowIndex, index);
        if (value === undefined) throw new Error(`Native output row ${rowIndex} is missing column ${name}`);
        return value;
      });
      chunks.push(encodeNativeColumn(type, values, options.protocolRevision, encoding));
    }
  });
  return Buffer.concat(chunks);
}

/** The data of one column as it is in a Native block, without its name and type. */
export function encodeNativeColumnData(type: string, values: readonly unknown[], json: JsonOptions): Buffer {
  return encodeNativeColumn(type, values, undefined, { jsonAsString: false, flattenedDynamicAndJson: false, json });
}

export async function decodeNativeBlock(
  reader: NativeBlockReader,
  revision: number,
): Promise<DecodedNativeBlock> {
  if (revision >= 51903) {
    const field = await readVarUInt(reader);
    if (field !== 1n) throw new Error(`Invalid Native block info field ${field}`);
    await reader.readBytes(1);
    const bucketField = await readVarUInt(reader);
    if (bucketField !== 2n) throw new Error(`Invalid Native block bucket field ${bucketField}`);
    await reader.readBytes(4);
    const endField = await readVarUInt(reader);
    if (endField !== 0n) throw new Error(`Invalid Native block info terminator ${endField}`);
  }

  const columnCount = await readCount(reader, 'column');
  const rowCount = await readCount(reader, 'row');
  if (columnCount > MAX_NATIVE_COLUMNS || rowCount > MAX_NATIVE_ROWS ||
      rowCount * columnCount > MAX_NATIVE_VALUES || (columnCount === 0 && rowCount !== 0)) {
    throw new Error('Native block exceeds the supported dimensions');
  }
  const columns: string[] = [];
  const columnTypes: DataType[] = [];
  const decodedColumns: unknown[][] = [];

  for (let index = 0; index < columnCount; index += 1) {
    const name = await readNativeString(reader);
    const wireType = await readNativeString(reader);
    if (revision >= 54454) {
      const serializationLength = (await reader.readBytes(1)).readUInt8(0);
      if (serializationLength !== 0) throw new Error('Custom Native column serialization is not supported');
    }
    if (!isDataType(wireType)) throw new Error(`Unsupported Native input type ${wireType}`);
    columns.push(name);
    columnTypes.push(wireType);
    decodedColumns.push(rowCount === 0 ? [] : await decodeNativeColumn(reader, wireType, rowCount, revision));
  }

  const rows: Record<string, unknown>[] = Array.from({ length: rowCount }, () => ({}));
  columns.forEach((name, columnIndex) => {
    const values = decodedColumns[columnIndex];
    if (values === undefined) throw new Error(`Native block is missing column ${name}`);
    values.forEach((value, rowIndex) => {
      const row = rows[rowIndex];
      if (row === undefined) throw new Error(`Native block is missing row ${rowIndex}`);
      row[name] = value;
    });
  });
  return {
    columns, columnTypes, rows,
    ...(new Set(columns).size === columns.length ? {} : {
      columnValues: rows.map((_row, rowIndex) => decodedColumns.map((values) => values[rowIndex])),
    }),
  };
}

export async function decodeNativeBlocks(data: Buffer, revision: number): Promise<DecodedNativeBlock[]> {
  const reader = new NativeBufferReader(data);
  const blocks: DecodedNativeBlock[] = [];
  while (reader.remaining > 0) blocks.push(await decodeNativeBlock(reader, revision));
  return blocks;
}

export function normalizeNativeInsertRows(
  block: DecodedNativeBlock, expectedColumns: readonly string[], expectedTypes: readonly string[],
): Record<string, unknown>[] {
  const convert = (value: unknown, source: string, target: string): unknown => {
    if (value === null) return value;
    const from = aggregateFunctionInfo(source);
    const to = aggregateFunctionInfo(target);
    if (from !== undefined && to !== undefined && value instanceof Uint8Array &&
        (from.version !== to.version) && (from.version !== undefined || to.version !== undefined)) {
      if (nativeLegacyMapState(target) && to.version !== undefined) {
        return convertLegacyMapNativeState(source as DataType, value, to.version);
      }
      return to.version === 1
        ? convertVersionedNativeState(target, value, 'read') : convertVersionedNativeState(source, value, 'write');
    }
    if (source.startsWith('Nullable(') && target.startsWith('Nullable(')) {
      return convert(value, source.slice(9, -1), target.slice(9, -1));
    }
    if (isArrayDataType(source) && isArrayDataType(target) && Array.isArray(value)) {
      return value.map((item) => convert(item, arrayElementDataType(source), arrayElementDataType(target)));
    }
    if (isTupleDataType(source) && isTupleDataType(target) && Array.isArray(value)) {
      const sourceFields = tupleFields(source), targetFields = tupleFields(target);
      return value.map((item, index) => convert(item, sourceFields[index]!.type, targetFields[index]!.type));
    }
    if (isMapDataType(source) && isMapDataType(target) && Array.isArray(value)) {
      const sourceTypes = mapKeyValueDataTypes(source), targetTypes = mapKeyValueDataTypes(target);
      return value.map((entry: unknown) => Array.isArray(entry)
        ? entry.map((item, index) => convert(item, sourceTypes[index]!, targetTypes[index]!)) : entry);
    }
    return value;
  };
  const targets = new Map(expectedColumns.map((name, index) => [name, expectedTypes[index]!]));
  return block.rows.map((row) => Object.fromEntries(block.columns.map((name, index) =>
    [name, convert(row[name], block.columnTypes[index]!, targets.get(name)!)])));
}

export function validateNativeInsertBlock(
  block: DecodedNativeBlock,
  expectedColumns: readonly string[],
  expectedTypes: readonly string[],
): void {
  if (block.columns.length !== expectedColumns.length) {
    throw new Error(`Native insert has ${block.columns.length} columns; expected ${expectedColumns.length}`);
  }
  const expected = new Map(expectedColumns.map((name, index) => [name, expectedTypes[index]]));
  const seen = new Set<string>();
  block.columns.forEach((name, index) => {
    const expectedType = expected.get(name);
    const actualType = block.columnTypes[index];
    if (expectedType === undefined) throw new Error(`Unexpected Native insert column ${name}`);
    if (seen.has(name)) throw new Error(`Native insert repeats column ${name}`);
    seen.add(name);
    if (comparableNativeType(expectedType) !== comparableNativeType(actualType ?? '')) {
      throw new Error(`Native insert column ${name} has type ${actualType}; expected ${expectedType}`);
    }
  });
}

export function encodeNativeString(value: string | Uint8Array): Buffer {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return Buffer.concat([encodeVarUInt(bytes.byteLength), bytes]);
}

export function encodeVarUInt(value: number | bigint): Buffer {
  let remaining = typeof value === 'bigint' ? value : BigInt(value);
  if (remaining < 0n) throw new Error(`Invalid Native VarUInt value ${remaining}`);
  const bytes: number[] = [];
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

export function encodeNativeBlockInfo(): Buffer {
  const bucket = Buffer.allocUnsafe(4);
  bucket.writeInt32LE(-1);
  return Buffer.concat([
    encodeVarUInt(1), Buffer.from([0]),
    encodeVarUInt(2), bucket,
    encodeVarUInt(0),
  ]);
}

export async function readNativeString(reader: NativeBlockReader): Promise<string> {
  return (await readNativeStringBytes(reader)).toString('utf8');
}

async function readNativeStringBytes(reader: NativeBlockReader): Promise<Buffer> {
  const length = await readVarUInt(reader);
  if (length > BigInt(MAX_NATIVE_STRING_BYTES)) throw new Error('Native string exceeds the supported size');
  return reader.readBytes(Number(length));
}

export async function readVarUInt(reader: NativeBlockReader): Promise<bigint> {
  let value = 0n;
  let shift = 0n;
  for (let index = 0; index < 10; index += 1) {
    const byte = (await reader.readBytes(1)).readUInt8(0);
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7n;
  }
  throw new Error('Native VarUInt is longer than ten bytes');
}

function nativeTypeName(
  result: QueryResult,
  column: string,
  index: number,
  preserveDateTimeTimeZone: boolean,
): string {
  const declaredType = result.columnTypes?.[index];
  if (declaredType !== undefined) {
    return nativeWireType(declaredType, preserveDateTimeTimeZone);
  }

  let nullable = false;
  let inferred: string | undefined;
  for (let rowIndex = 0; rowIndex < result.rows.length; rowIndex += 1) {
    const value = queryResultColumnValue(result, rowIndex, index);
    if (value === null || value === undefined) {
      nullable = true;
      continue;
    }
    if (isDynamicValue(value)) inferred ??= 'Dynamic';
    if (typeof value === 'string') inferred ??= 'String';
    else if (value instanceof Uint8Array) inferred ??= `FixedString(${value.byteLength})`;
    else if (typeof value === 'boolean') inferred ??= 'Bool';
    else if (typeof value === 'bigint') inferred ??= normalizeDynamicValue(value).type;
    else if (typeof value === 'number') inferred ??= Number.isInteger(value) ? 'Int64' : 'Float64';
    else if (Array.isArray(value)) inferred ??= inferNativeArrayType(value);
    else if (isJsonObjectValue(value)) inferred ??= 'JSON';
  }
  const base = inferred ?? 'Nothing';
  return nativeWireType(nullable ? `Nullable(${base})` : base, preserveDateTimeTimeZone);
}

function inferNativeArrayType(values: readonly unknown[]): string {
  if (values.length === 0) return 'Array(Nothing)';
  let nestedType: string | undefined;
  let nullable = false;
  for (const value of values) {
    if (value === null || value === undefined) {
      nullable = true;
      continue;
    }
    const currentType = Array.isArray(value)
      ? inferNativeArrayType(value)
      : typeof value === 'string'
        ? 'String'
        : value instanceof Uint8Array
          ? `FixedString(${value.byteLength})`
        : typeof value === 'boolean'
          ? 'Bool'
          : typeof value === 'bigint'
            ? normalizeDynamicValue(value).type
            : typeof value === 'number'
              ? Number.isInteger(value) ? 'Int64' : 'Float64'
              : isJsonObjectValue(value)
                ? 'JSON'
              : 'Nothing';
    if (nestedType !== undefined && nestedType !== currentType) {
      throw new Error(`Native output array contains incompatible types ${nestedType} and ${currentType}`);
    }
    nestedType = currentType;
  }
  nestedType ??= 'Nothing';
  if (nullable) {
    if (nestedType.startsWith('Array(')) throw new Error('Native arrays cannot contain nullable Array values');
    nestedType = `Nullable(${nestedType})`;
  }
  return `Array(${nestedType})`;
}

function comparableNativeType(type: string, nested = false): string {
  const aggregate = aggregateFunctionInfo(type);
  if (aggregate !== undefined) {
    return aggregateFunctionDataType(aggregate.functionName, aggregate.argumentTypes.map((argumentType) =>
      comparableNativeType(argumentType, true) as DataType,
    ), aggregate.parameters);
  }
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) {
    return `SimpleAggregateFunction(${simpleAggregate.functionName}, ${comparableNativeType(simpleAggregate.argumentType, true)})`;
  }
  if (type.startsWith('Nullable(') && type.endsWith(')')) {
    return `Nullable(${comparableNativeType(type.slice(9, -1), true)})`;
  }
  if (isLowCardinalityDataType(type)) {
    return `LowCardinality(${comparableNativeType(lowCardinalityElementDataType(type), true)})`;
  }
  if (isArrayDataType(type)) {
    return `Array(${comparableNativeType(arrayElementDataType(type), true)})`;
  }
  if (isTupleDataType(type)) {
    return tupleDataType(tupleFields(type).map((field) => ({
      ...(field.name === undefined ? {} : { name: field.name }),
      type: comparableNativeType(field.type, true) as DataType,
    })));
  }
  if (isMapDataType(type)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return mapDataType(
      comparableNativeType(keyType, true) as DataType,
      comparableNativeType(valueType, true) as DataType,
    );
  }
  return !nested && /^DateTime\('[^']+'\)$/.test(type) ? 'DateTime' : type;
}

function nativeAggregateVersion(info: AggregateFunctionInfo, revision: number | undefined): 0 | 1 | undefined {
  if (info.version === undefined || revision === undefined || !Number.isFinite(revision)) return info.version;
  const nested = nestedAggregateInfo(info);
  const name = conditionalAggregateBase(nested.functionName) ?? nested.functionName.toLowerCase();
  return revision >= (name === 'uniq' ? 54493 : isDeterministicQuantileFunction(name) ? 54491 : 54452) ? 1 : 0;
}

function nativeLegacyMapState(type: string): boolean {
  let encoding = aggregateFunctionStateBinaryEncoding(type);
  while (encoding?.nestedState !== undefined || encoding?.forEachState !== undefined || encoding?.mapState !== undefined) {
    encoding = aggregateFunctionStateBinaryEncoding((encoding.nestedState ?? encoding.forEachState ?? encoding.mapState)!.nestedType);
  }
  return encoding?.legacyMapState !== undefined;
}

function nativeWireType(type: string, preserveDateTimeTimeZone: boolean, revision?: number): string {
  if (isGeoDataType(type)) return type;
  if (!preserveDateTimeTimeZone && /^DateTime\('[^']+'\)$/.test(type)) return 'DateTime';
  const aggregate = aggregateFunctionInfo(type);
  if (aggregate !== undefined) {
    return aggregateFunctionDataType(aggregate.functionName, aggregate.argumentTypes.map((argumentType) =>
      nativeWireType(argumentType, true, revision) as DataType,
    ), aggregate.parameters, nativeAggregateVersion(aggregate, revision));
  }
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) {
    return `SimpleAggregateFunction(${simpleAggregate.functionName}, ${nativeWireType(simpleAggregate.argumentType, true, revision)})`;
  }
  if (type.startsWith('Nullable(') && type.endsWith(')')) {
    return `Nullable(${nativeWireType(type.slice(9, -1), true, revision)})`;
  }
  if (isLowCardinalityDataType(type)) {
    return `LowCardinality(${nativeWireType(lowCardinalityElementDataType(type), true, revision)})`;
  }
  if (isArrayDataType(type)) {
    return `Array(${nativeWireType(arrayElementDataType(type), true, revision)})`;
  }
  if (isTupleDataType(type)) {
    return tupleDataType(tupleFields(type).map((field) => ({
      ...(field.name === undefined ? {} : { name: field.name }),
      type: nativeWireType(field.type, true, revision) as DataType,
    })));
  }
  if (isMapDataType(type)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return mapDataType(
      nativeWireType(keyType, true, revision) as DataType,
      nativeWireType(valueType, true, revision) as DataType,
    );
  }
  return type;
}

function encodeNativeColumn(
  type: string, values: readonly unknown[], revision: number | undefined, options: NativeEncodingOptions,
): Buffer {
  if (!isDataType(type)) throw new Error(`Unsupported Native output type ${type}`);
  return Buffer.concat([encodeNativePrefix(type, values, options), encodeNativeValues(type, values, revision, options)]);
}

function nativeVersion(version: bigint): Buffer {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigUInt64LE(version);
  return bytes;
}

function nativeNeedsPrefix(type: DataType): boolean {
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type) || isLowCardinalityDataType(type)) return true;
  if (isArrayDataType(type)) return nativeNeedsPrefix(arrayElementDataType(type));
  if (isTupleDataType(type)) return tupleFields(type).some((field) => nativeNeedsPrefix(field.type));
  if (isMapDataType(type)) return mapKeyValueDataTypes(type).some(nativeNeedsPrefix);
  if (isNullableDataType(type)) return nativeNeedsPrefix(type.slice('Nullable('.length, -1) as DataType);
  const simple = simpleAggregateFunctionInfo(type);
  return simple !== undefined && nativeNeedsPrefix(simple.argumentType);
}

function encodeNativePrefix(type: DataType, values: readonly unknown[], options: NativeEncodingOptions): Buffer {
  if (!nativeNeedsPrefix(type)) return Buffer.alloc(0);
  if (type === 'Dynamic') {
    if (options.flattenedDynamicAndJson) {
      const dynamic = flattenedNativeDynamicValues(values);
      return Buffer.concat([
        nativeVersion(3n), encodeVarUInt(dynamic.types.length), ...dynamic.types.map(encodeNativeString),
        ...dynamic.types.map((name, index) => isDataType(name) ? encodeNativePrefix(name, dynamic.values[index]!, options) : Buffer.alloc(0)),
      ]);
    }
    const dynamic = nativeDynamicValues(values);
    return Buffer.concat([
      nativeVersion(1n), encodeVarUInt(dynamic.types.length), encodeVarUInt(dynamic.types.length),
      ...dynamic.types.map(encodeNativeString), nativeVersion(0n),
      ...dynamic.types.map((name, index) => isDataType(name) ? encodeNativePrefix(name, dynamic.values[index]!, options) : Buffer.alloc(0)),
    ]);
  }
  if (isVariantDataType(type)) {
    const { variants, values: grouped } = nativeVariantValues(type, values);
    return Buffer.concat([nativeVersion(0n), ...variants.map((variant, index) => encodeNativePrefix(variant, grouped[index]!, options))]);
  }
  if (isJsonDataType(type)) {
    if (options.jsonAsString) return nativeVersion(1n);
    const json = nativeJsonColumns(type, values, options.flattenedDynamicAndJson);
    return Buffer.concat([
      nativeVersion(options.flattenedDynamicAndJson ? 3n : 0n),
      ...(options.flattenedDynamicAndJson ? [] : [encodeVarUInt(json.dynamic.length)]), encodeVarUInt(json.dynamic.length),
      ...json.dynamic.map((path) => encodeNativeString(path.path)),
      ...json.typed.map((path) => encodeNativePrefix(path.type, path.values, options)),
      ...json.dynamic.map((path) => encodeNativePrefix('Dynamic', path.values, options)),
    ]);
  }
  if (isLowCardinalityDataType(type)) return nativeVersion(1n);
  if (isArrayDataType(type)) {
    return encodeNativePrefix(arrayElementDataType(type), values.flatMap((value) => Array.isArray(value) ? value : []), options);
  }
  if (isTupleDataType(type)) {
    return Buffer.concat(tupleFields(type).map((field, index) =>
      encodeNativePrefix(field.type, values.map((value) => Array.isArray(value) ? value[index] : undefined), options)));
  }
  if (isMapDataType(type)) {
    const entries = values.flatMap((value) => Array.isArray(value) ? value : []);
    return Buffer.concat(mapKeyValueDataTypes(type).map((part, index) =>
      encodeNativePrefix(part, entries.map((entry) => Array.isArray(entry) ? entry[index] : undefined), options)));
  }
  if (isNullableDataType(type)) return encodeNativePrefix(type.slice('Nullable('.length, -1) as DataType, values, options);
  const simple = simpleAggregateFunctionInfo(type);
  return simple === undefined ? Buffer.alloc(0) : encodeNativePrefix(simple.argumentType, values, options);
}

function nativeJsonColumns(type: DataType, values: readonly unknown[], flattened: boolean): {
  readonly typed: readonly { readonly path: string; readonly type: DataType; readonly values: readonly unknown[] }[];
  readonly dynamic: readonly { readonly path: string; readonly values: readonly unknown[] }[];
  readonly shared: readonly (readonly (readonly [string, Buffer])[])[];
} {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error(`Invalid Native JSON type ${type}`);
  const hints = new Map(options.typedPaths.map((hint) => [hint.path, hint.type]));
  const documents = values.map((value, index) => {
    if (!isJsonObjectValue(value)) throw new Error(`Invalid Native ${type} value at row ${index}`);
    return value as JsonObject;
  });
  const entries = documents.map((document) => new Map(
    jsonObjectPathEntries(document, (path) => hints.has(path)).map((entry) => [entry.path, entry]),
  ));
  const selected = new Set<string>();
  const candidates = new Set<string>();
  documents.forEach((document) => {
    const layout = jsonPathLayout(document);
    for (const path of jsonDynamicPathCandidates(document, options)) {
      if (flattened || layout === true || layout?.has(path)) selected.add(path);
      else if (layout === undefined) candidates.add(path);
    }
  });
  const compare = (left: string, right: string): number => Buffer.compare(Buffer.from(left), Buffer.from(right));
  for (const path of candidates) {
    if (selected.size >= options.maxDynamicPaths) break;
    selected.add(path);
  }
  const dynamicValue = (row: number, path: string): unknown => {
    const entry = entries[row]!.get(path);
    if (entry === undefined || entry.value === null) return null;
    return hints.get(path) === 'Dynamic'
      ? jsonTypedDynamicValue(entry.value, entry.isFloat, entry.type)
      : entry.type === undefined ? inferJsonDynamicValue(entry.value, entry.isFloat)
        : jsonDynamicValueForType(entry.value, entry.type, entry.isFloat);
  };
  const typed = [...hints.entries()].sort(([left], [right]) => compare(left, right)).map(([path, pathType]) => {
    if (!isDataType(pathType)) throw new Error(`Unsupported Native JSON path type ${pathType}`);
    const pathValues = documents.map((document, row) => {
      if (pathType === 'Dynamic') return dynamicValue(row, path);
      const value = jsonPathValue(document, path);
      return value === undefined || value === null && !isNullableValueType(pathType) ? jsonPathDefaultValue(pathType) : value;
    });
    return { path, type: pathType, values: pathValues };
  });
  const dynamic = [...selected].sort(compare).map((path) => ({
    path, values: documents.map((_, row) => dynamicValue(row, path)),
  }));
  const shared = entries.map((rowEntries, row) => [...rowEntries.keys()]
    .filter((path) => !hints.has(path) && !selected.has(path) && rowEntries.get(path)!.value !== null)
    .sort(compare).flatMap((path): Array<readonly [string, Buffer]> => {
      const value = dynamicValue(row, path);
      return value === null ? [] : [[path, encodeRowBinaryDynamicValue(value)]];
    }));
  return { typed, dynamic, shared };
}

function formatNativeJsonScalar(value: unknown, type: DataType | undefined): unknown {
  if (type === undefined || value === null) return value;
  const base = baseDataType(type);
  if (isAddressDataType(base)) return formatAddressValue(base, value);
  if (isEnumDataType(type)) return enumLabelForValue(type, value);
  if (base === 'Date' && typeof value === 'number') return dayNumberToDate(value);
  if (base === 'Date32' && typeof value === 'number') return dayNumberToDate32(value);
  if (base === 'DateTime' && typeof value === 'number') return secondNumberToDateTime(value, timeZoneOf(type));
  if (base === 'DateTime64' && typeof value === 'bigint') {
    return formatDateTime64Value(value, dateTime64PrecisionOf(type) ?? 3, timeZoneOf(type));
  }
  if (base === 'Time' && typeof value === 'number' || base === 'Time64' && typeof value === 'bigint') {
    return formatTimeValue(value as number | bigint, time64PrecisionOf(type) ?? 0);
  }
  return value;
}

interface NativeSerializationState {
  readonly mode?: bigint;
  readonly version?: bigint;
  readonly dynamicTypes?: readonly string[];
  readonly jsonPaths?: readonly string[];
  readonly jsonTypedPaths?: readonly { readonly path: string; readonly type: DataType }[];
  readonly children?: readonly NativeSerializationState[];
}

async function readNativePrefix(reader: NativeBlockReader, type: DataType): Promise<NativeSerializationState> {
  if (type === 'Dynamic') {
    const version = (await reader.readBytes(8)).readBigUInt64LE();
    if (version !== 1n && version !== 2n && version !== 3n) throw new Error(`Unsupported Native Dynamic serialization version ${version}`);
    if (version === 1n) await readVarUInt(reader);
    const count = await readCount(reader, 'Dynamic type');
    if (count > (version === 3n ? 65_535 : 254)) throw new Error(`Native Dynamic column has too many types: ${count}`);
    const types: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < count; index++) {
      const name = await readNativeString(reader);
      if (name === 'Nothing' || !isNativeDynamicType(name) || seen.has(name)) {
        throw new Error(`Invalid Native Dynamic variant type ${name}`);
      }
      seen.add(name);
      types.push(name);
    }
    if (version !== 3n) types.sort();
    const mode = version === 3n ? undefined : (await reader.readBytes(8)).readBigUInt64LE();
    if (mode !== undefined && mode !== 0n && mode !== 1n) throw new Error(`Invalid Native Variant discriminator mode ${mode}`);
    const children: NativeSerializationState[] = [];
    for (const name of types) children.push(isDataType(name) ? await readNativePrefix(reader, name) : {});
    return { version, ...(mode === undefined ? {} : { mode }), dynamicTypes: types, children };
  }
  if (isVariantDataType(type)) {
    const mode = (await reader.readBytes(8)).readBigUInt64LE();
    if (mode !== 0n && mode !== 1n) throw new Error(`Invalid Native Variant discriminator mode ${mode}`);
    const children: NativeSerializationState[] = [];
    for (const variant of variantDataTypes(type)) children.push(await readNativePrefix(reader, variant));
    return { mode, children };
  }
  if (isJsonDataType(type)) {
    const version = (await reader.readBytes(8)).readBigUInt64LE();
    if (version === 1n) return { version };
    if (version !== 0n && version !== 2n && version !== 3n) {
      throw new Error(`Unsupported Native ${type} serialization version ${version}`);
    }
    if (version === 0n) await readVarUInt(reader);
    const count = await readCount(reader, 'JSON path');
    if (count > MAX_NATIVE_VALUES) throw new Error('Native JSON column has too many paths');
    const paths: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < count; index++) {
      const path = await readNativeString(reader);
      if (seen.has(path)) throw new Error(`Duplicate Native JSON path ${path}`);
      seen.add(path);
      paths.push(path);
    }
    const typed = [...(parseJsonDataTypeOptions(type)?.typedPaths ?? [])]
      .sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
      .map(({ path, type: pathType }) => {
        if (!isDataType(pathType)) throw new Error(`Unsupported Native JSON path type ${pathType}`);
        return { path, type: pathType };
      });
    const children: NativeSerializationState[] = [];
    for (const path of typed) children.push(await readNativePrefix(reader, path.type));
    for (const _path of paths) children.push(await readNativePrefix(reader, 'Dynamic'));
    return { version, jsonPaths: paths, jsonTypedPaths: typed, children };
  }
  if (isLowCardinalityDataType(type)) {
    const version = (await reader.readBytes(8)).readBigUInt64LE();
    if (version !== 1n) throw new Error(`Unsupported Native ${type} serialization version ${version}`);
    return { version };
  }
  let nested: readonly DataType[] = [];
  if (isArrayDataType(type)) nested = [arrayElementDataType(type)];
  else if (isTupleDataType(type)) nested = tupleFields(type).map((field) => field.type);
  else if (isMapDataType(type)) nested = mapKeyValueDataTypes(type);
  else if (isNullableDataType(type)) nested = [type.slice('Nullable('.length, -1) as DataType];
  else {
    const simple = simpleAggregateFunctionInfo(type);
    if (simple !== undefined) nested = [simple.argumentType];
  }
  const children: NativeSerializationState[] = [];
  for (const child of nested) children.push(await readNativePrefix(reader, child));
  return children.length === 0 ? {} : { children };
}

function nativeDefaultValue(type: string): unknown {
  if (isVariantDataType(type)) return null;
  if (isAggregateFunctionDataType(type)) return Buffer.alloc(0);
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return nativeDefaultValue(simpleAggregate.argumentType);
  if (isLowCardinalityDataType(type)) return nativeDefaultValue(lowCardinalityElementDataType(type));
  if (isArrayDataType(type)) return [];
  if (isMapDataType(type)) return [];
  if (isTupleDataType(type)) return tupleFields(type).map((field) => nativeDefaultValue(field.type));
  if (type.startsWith('Nullable(') && type.endsWith(')')) return null;
  if (type === 'Dynamic') return new DynamicValue('Nothing', null);
  if (isEnumDataType(type)) return enumDefaultValue(type);
  if (type === 'String') return '';
  if (type === 'Bool') return false;
  if (isFixedStringDataType(type)) return Buffer.alloc(fixedStringLength(type));
  if (type === 'IPv4') return normalizeAddressValue('IPv4', '0.0.0.0');
  if (type === 'IPv6' || type === 'UUID') return 0n;
  if (
    type === 'UInt64' || type === 'Int64' || type === 'DateTime64' || time64PrecisionOf(type) !== undefined ||
    isDynamicIntegerType(type) || decimalTypeInfo(type) !== undefined
  ) return 0n;
  return 0;
}

function encodeNativeValues(
  type: DataType, values: readonly unknown[], revision = Infinity, options?: NativeEncodingOptions,
): Buffer {
  if (type === 'Dynamic') return encodeNativeDynamicValues(values, revision, options);
  if (isVariantDataType(type)) return encodeNativeVariantValues(type, values, revision, options);
  if (isAggregateFunctionDataType(type)) {
    const info = aggregateFunctionInfo(type)!;
    const version = nativeAggregateVersion(info, revision);
    const legacyMap = version !== info.version && nativeLegacyMapState(type);
    const target = version === 1 && version !== info.version
      ? aggregateFunctionDataType(info.functionName, info.argumentTypes, info.parameters, version) : undefined;
    const chunks = values.map((value, rowIndex) => {
      if (!(value instanceof Uint8Array)) throw new Error(`Invalid Native ${type} value at row ${rowIndex}`);
      const bytes = validateAggregateFunctionState(type, value);
      if (version !== undefined && version !== info.version) {
        if (legacyMap) return convertLegacyMapNativeState(type, bytes, version);
        if (version === 0) return convertVersionedNativeState(type, bytes, 'write');
        return convertVersionedNativeState(target!, bytes, 'read');
      }
      return aggregateFunctionStateUsesClickHouseSerialization(type)
        ? bytes
        : Buffer.concat([encodeVarUInt(bytes.byteLength), bytes]);
    });
    return Buffer.concat(chunks);
  }
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return encodeNativeValues(simpleAggregate.argumentType, values, revision, options);
  if (isLowCardinalityDataType(type)) {
    return encodeNativeLowCardinality(lowCardinalityElementDataType(type), values);
  }
  if (type.startsWith('Nullable(')) {
    const nestedType = type.slice('Nullable('.length, -1) as DataType;
    const nullMap = Buffer.alloc(values.length);
    const normalized = mapPreservingFloatBits(values, (value, index) => {
      if (value !== null && value !== undefined) return value;
      nullMap[index] = 1;
      return nativeDefaultValue(nestedType);
    });
    return Buffer.concat([nullMap, encodeNativeValues(nestedType, normalized, revision, options)]);
  }
  if (isArrayDataType(type)) {
    const offsets = Buffer.allocUnsafe(values.length * 8);
    const flattened: unknown[] = [null];
    values.forEach((value, rowIndex) => {
      if (!Array.isArray(value)) throw new Error(`Invalid Native ${type} value at row ${rowIndex}`);
      flattened.push(...value);
      offsets.writeBigUInt64LE(BigInt(flattened.length - 1), rowIndex * 8);
    });
    return Buffer.concat([offsets, encodeNativeValues(arrayElementDataType(type), flattened.slice(1), revision, options)]);
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    const tuples = values.map((value, rowIndex) => {
      if (!Array.isArray(value) || value.length !== fields.length) {
        throw new Error(`Invalid Native ${type} value at row ${rowIndex}`);
      }
      return value;
    });
    return Buffer.concat(fields.map((field, fieldIndex) =>
      encodeNativeValues(field.type, mapPreservingFloatBits(tuples, (value) => value[fieldIndex]), revision, options),
    ));
  }
  if (isMapDataType(type)) {
    const offsets = Buffer.allocUnsafe(values.length * 8);
    const keys: unknown[] = [null];
    const items: unknown[] = [null];
    values.forEach((value, rowIndex) => {
      if (!Array.isArray(value)) throw new Error(`Invalid Native ${type} value at row ${rowIndex}`);
      for (const [entryIndex, entry] of value.entries()) {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new Error(`Invalid Native ${type} key/value pair ${entryIndex + 1} at row ${rowIndex}`);
        }
        keys.push(entry[0]);
        items.push(entry[1]);
      }
      offsets.writeBigUInt64LE(BigInt(keys.length - 1), rowIndex * 8);
    });
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return Buffer.concat([
      offsets,
      encodeNativeValues(keyType, keys.slice(1), revision, options),
      encodeNativeValues(valueType, items.slice(1), revision, options),
    ]);
  }
  if (isJsonDataType(type)) {
    if (options?.jsonAsString) {
      return Buffer.concat(values.map((value, index) => {
        if (!isJsonObjectValue(value)) throw new Error(`Invalid Native ${type} value at row ${index}`);
        const json = serializeSqlJson(value, type, options.json, formatNativeJsonScalar);
        return encodeNativeString(json);
      }));
    }
    const flattened = options?.flattenedDynamicAndJson ?? false;
    const json = nativeJsonColumns(type, values, flattened);
    return Buffer.concat([
      ...json.typed.map((path) => encodeNativeValues(path.type, path.values, revision, options)),
      ...json.dynamic.map((path) => encodeNativeValues('Dynamic', path.values, revision, options)),
      ...(flattened ? [] : [encodeNativeValues('Map(String, String)', json.shared, revision, options)]),
    ]);
  }

  const baseType = baseDataType(type);
  if (isEnumDataType(type)) {
    return encodeNativeScalarValues(baseType, values.map((value) => enumCodeForValue(type, value)));
  }
  return encodeNativeScalarValues(baseType, values);
}

function nativeVariantValues(type: DataType, values: readonly unknown[]): {
  readonly variants: readonly DataType[];
  readonly values: readonly unknown[][];
  readonly discriminators: Buffer;
} {
  const variants = variantDataTypes(type);
  const byType = variants.map(() => [] as unknown[]);
  const discriminators = Buffer.allocUnsafe(values.length);
  values.forEach((value, row) => {
    if (value === null) {
      discriminators[row] = 255;
      return;
    }
    if (!isDynamicValue(value)) throw new Error(`Expected a typed ${type} value at row ${row}`);
    const index = variants.indexOf(value.type as DataType);
    if (index < 0) throw new Error(`Type ${value.type} is not a variant of ${type}`);
    discriminators[row] = index;
    byType[index]!.push(value.value);
  });
  return { variants, values: byType, discriminators };
}

function encodeNativeVariantValues(
  type: DataType, values: readonly unknown[], revision: number, options?: NativeEncodingOptions,
): Buffer {
  const grouped = nativeVariantValues(type, values);
  return Buffer.concat([grouped.discriminators,
    ...grouped.variants.map((variant, index) => encodeNativeValues(variant, grouped.values[index]!, revision, options))]);
}

function nativeDynamicValues(values: readonly unknown[]): {
  readonly types: readonly string[];
  readonly wireTypes: readonly string[];
  readonly values: readonly unknown[][];
  readonly discriminators: Buffer;
  readonly shared: readonly Buffer[];
} {
  const normalized = values.map((value, rowIndex) => {
    if (value === undefined) throw new Error(`Missing Native Dynamic value at row ${rowIndex}`);
    return normalizeDynamicValue(value);
  });
  const dynamicTypes: string[] = [];
  for (const value of normalized) {
    if (value.type === 'Nothing') continue;
    if (!isNativeDynamicType(value.type)) throw new Error(`Unsupported Native Dynamic type ${value.type}`);
    if (!dynamicTypes.includes(value.type) && dynamicTypes.length < NATIVE_DYNAMIC_MAX_TYPES) {
      dynamicTypes.push(value.type);
    }
  }

  dynamicTypes.sort();
  const wireTypes = [...dynamicTypes, NATIVE_DYNAMIC_SHARED_TYPE].sort();
  const typeIndexes = new Map(wireTypes.map((type, index) => [type, index]));
  const selectedTypes = new Set(dynamicTypes);
  const valuesByType = new Map(dynamicTypes.map((type) => [type, [] as unknown[]]));
  const discriminators = Buffer.allocUnsafe(normalized.length);
  const sharedValues: Buffer[] = [];
  normalized.forEach((value, rowIndex) => {
    if (value.type === 'Nothing') {
      discriminators.writeUInt8(NATIVE_DYNAMIC_NULL_DISCRIMINATOR, rowIndex);
      return;
    }
    const typeIndex = typeIndexes.get(value.type);
    if (typeIndex === undefined || !selectedTypes.has(value.type)) {
      discriminators.writeUInt8(typeIndexes.get(NATIVE_DYNAMIC_SHARED_TYPE)!, rowIndex);
      sharedValues.push(encodeRowBinaryDynamicValue(value));
      return;
    }
    discriminators.writeUInt8(typeIndex, rowIndex);
    valuesByType.get(value.type)?.push(value.value);
  });

  return {
    types: dynamicTypes,
    wireTypes,
    values: dynamicTypes.map((type) => valuesByType.get(type) ?? []),
    discriminators,
    shared: sharedValues,
  };
}

function flattenedNativeDynamicValues(values: readonly unknown[]): {
  readonly types: readonly string[];
  readonly values: readonly unknown[][];
  readonly indexes: readonly number[];
} {
  const normalized = values.map((value) => normalizeDynamicValue(value));
  const types = [...new Set(normalized.map((value) => value.type).filter((type) => type !== 'Nothing'))].sort();
  if (types.length > 65_535 || types.some((type) => !isNativeDynamicType(type))) {
    throw new Error('Unsupported flattened Native Dynamic types');
  }
  const positions = new Map(types.map((type, index) => [type, index]));
  const grouped = types.map(() => [] as unknown[]);
  const indexes = normalized.map((value) => {
    if (value.type === 'Nothing') return types.length;
    const index = positions.get(value.type)!;
    grouped[index]!.push(value.value);
    return index;
  });
  return { types, values: grouped, indexes };
}

function encodeNativeDynamicValues(values: readonly unknown[], revision: number, options?: NativeEncodingOptions): Buffer {
  if (options?.flattenedDynamicAndJson) {
    const dynamic = flattenedNativeDynamicValues(values);
    return Buffer.concat([
      encodeNativeScalarValues(dynamic.types.length < 256 ? 'UInt8' : 'UInt16', dynamic.indexes),
      ...dynamic.types.map((type, index) => encodeNativeDynamicTypeValues(type, dynamic.values[index]!, revision, options)),
    ]);
  }
  const dynamic = nativeDynamicValues(values);
  return Buffer.concat([
    dynamic.discriminators,
    ...dynamic.wireTypes.map((type) => type === NATIVE_DYNAMIC_SHARED_TYPE
      ? Buffer.concat(dynamic.shared.map(encodeNativeByteString))
      : encodeNativeDynamicTypeValues(type, dynamic.values[dynamic.types.indexOf(type)]!, revision, options)),
  ]);
}

function encodeNativeDynamicTypeValues(
  type: string, values: readonly unknown[], revision = Infinity, options?: NativeEncodingOptions,
): Buffer {
  if (isDynamicIntegerType(type)) {
    const width = Number(type.match(/[0-9]+/)?.[0]) / 8;
    return Buffer.concat(values.map((value, index) => {
      const integer = nativeBigInt(value, type, index);
      return type.startsWith('Int')
        ? encodeSignedBigIntLE(integer, width)
        : encodeUnsignedBigIntLE(integer, width, type, index);
    }));
  }
  if (!isDataType(type)) throw new Error(`Unsupported Native Dynamic type ${type}`);
  return encodeNativeValues(type, values, revision, options);
}

function encodeUnsignedBigIntLE(value: bigint, width: number, type: string, rowIndex: number): Buffer {
  const maximum = (1n << BigInt(width * 8)) - 1n;
  if (value < 0n || value > maximum) throw new Error(`Invalid Native ${type} value at row ${rowIndex}`);
  const data = Buffer.allocUnsafe(width);
  let remaining = value;
  for (let index = 0; index < width; index += 1) {
    data[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return data;
}

function encodeNativeByteString(value: Buffer): Buffer {
  return Buffer.concat([encodeVarUInt(value.byteLength), value]);
}

function encodeNativeLowCardinality(type: DataType, values: readonly unknown[]): Buffer {
  const keyType = isNullableDataType(type) ? type.slice('Nullable('.length, -1) as DataType : type;
  const nullable = isNullableDataType(type);
  const dictionary = mapPreservingFloatBits(nullable ? [0, 1] : [0], () => nativeDefaultValue(keyType));
  const positions = new Map<string, number>();
  const defaultIndex = nullable ? 1 : 0;
  positions.set(nativeLowCardinalityValueKey(keyType, dictionary[defaultIndex]), defaultIndex);
  const indexes: number[] = [];
  for (let row = 0; row < values.length; row += 1) {
    const value = values[row];
    if (value === undefined) throw new Error(`Missing Native LowCardinality value at row ${row}`);
    if (nullable && value === null) {
      indexes.push(0);
      continue;
    }
    const key = nativeLowCardinalityValueKey(keyType, value);
    let index = positions.get(key);
    if (index === undefined) {
      index = dictionary.length;
      positions.set(key, index);
      dictionary.push(value);
    }
    indexes.push(index);
  }

  if (values.length === 0) return Buffer.alloc(0);
  if (dictionary.length === 0) throw new Error('Native LowCardinality block has rows but no dictionary values');
  const indexWidth = dictionary.length <= 0x100 ? 1 : dictionary.length <= 0x1_0000 ? 2 : 4;
  const indexType = indexWidth === 1 ? 0 : indexWidth === 2 ? 1 : 2;
  const flags = Buffer.allocUnsafe(8);
  flags.writeBigUInt64LE(BigInt(indexType | (1 << 9) | (1 << 10)));
  const encodedDictionarySize = encodeNativeUInt64(dictionary.length);
  const encodedDictionary = encodeNativeValues(keyType, dictionary);
  const encodedRowCount = encodeNativeUInt64(values.length);
  const encodedIndexes = Buffer.allocUnsafe(indexWidth * indexes.length);
  indexes.forEach((index, row) => {
    const offset = row * indexWidth;
    if (indexWidth === 1) encodedIndexes.writeUInt8(index, offset);
    else if (indexWidth === 2) encodedIndexes.writeUInt16LE(index, offset);
    else encodedIndexes.writeUInt32LE(index, offset);
  });
  return Buffer.concat([
    flags,
    encodedDictionarySize,
    encodedDictionary,
    encodedRowCount,
    encodedIndexes,
  ]);
}

function nativeLowCardinalityValueKey(type: DataType, value: unknown): string {
  if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`;
  if (value === null || value === undefined) return 'null:';
  const base = baseDataType(type);
  if (typeof value === 'number' && (base === 'Float32' || base === 'Float64' || base === 'BFloat16')) {
    return `float:${floatBitsKey(value, base === 'Float64' ? 64 : 32)}`;
  }
  return `${typeof value}:${String(value)}`;
}

function encodeNativeUInt64(value: number): Buffer {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid Native UInt64 value ${value}`);
  const data = Buffer.allocUnsafe(8);
  data.writeBigUInt64LE(BigInt(value));
  return data;
}

function encodeNativeScalarValues(type: string, values: readonly unknown[]): Buffer {
  if (type === 'Nothing') return Buffer.alloc(values.length, 0x30);
  if (type === 'String') {
    return Buffer.concat(values.flatMap((value, index) => {
      if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
        throw new Error(`Invalid Native String value at row ${index}`);
      }
      return [encodeNativeString(value)];
    }));
  }
  if (isFixedStringDataType(type)) {
    return Buffer.concat(values.map((value) => encodeFixedStringValue(type, value)));
  }
  if (isAddressDataType(type)) {
    return Buffer.concat(values.map((value) => encodeAddressValue(type, value)));
  }

  const widths: Readonly<Record<string, number>> = {
    UInt8: 1, Int8: 1, Enum8: 1, Bool: 1,
    UInt16: 2, Int16: 2, Enum16: 2, Date: 2, BFloat16: 2,
    UInt32: 4, Int32: 4, Float32: 4, Date32: 4, DateTime: 4, Time: 4,
    UInt64: 8, Int64: 8, Float64: 8, DateTime64: 8, Time64: 8,
    UInt128: 16, Int128: 16, UInt256: 32, Int256: 32, UInt512: 64, Int512: 64,
    Decimal32: 4, Decimal64: 8, Decimal128: 16, Decimal256: 32, Decimal512: 64,
    IPv4: 4, IPv6: 16, UUID: 16,
  };
  const width = widths[type];
  if (width === undefined) throw new Error(`Unsupported Native output type ${type}`);
  if (isDynamicIntegerType(type)) {
    return Buffer.concat(values.map((value, index) => {
      const integer = nativeBigInt(value, type, index);
      return type.startsWith('Int')
        ? encodeSignedBigIntLE(integer, width)
        : encodeUnsignedBigIntLE(integer, width, type, index);
    }));
  }
  if (type.startsWith('Decimal')) {
    const data = Buffer.allocUnsafe(width * values.length);
    values.forEach((value, index) => {
      encodeSignedBigIntLE(nativeBigInt(value, type, index), width).copy(data, index * width);
    });
    return data;
  }
  const data = Buffer.allocUnsafe(width * values.length);
  values.forEach((value, index) => {
    const offset = index * width;
    switch (type) {
      case 'UInt8': data.writeUInt8(nativeNumber(value, type, index), offset); break;
      case 'Int8': data.writeInt8(nativeNumber(value, type, index), offset); break;
      case 'Enum8': data.writeInt8(nativeNumber(value, type, index), offset); break;
      case 'Bool':
        data.writeUInt8(encodeBoolByte(value), offset);
        break;
      case 'UInt16': case 'Date': data.writeUInt16LE(nativeNumber(value, type, index), offset); break;
      case 'Int16': data.writeInt16LE(nativeNumber(value, type, index), offset); break;
      case 'BFloat16': data.writeUInt16LE(bfloat16Bits(nativeNumber(value, type, index)), offset); break;
      case 'Enum16': data.writeInt16LE(nativeNumber(value, type, index), offset); break;
      case 'UInt32': case 'DateTime': data.writeUInt32LE(nativeNumber(value, type, index), offset); break;
      case 'Int32': case 'Date32': case 'Time': data.writeInt32LE(nativeNumber(value, type, index), offset); break;
      case 'UInt64': data.writeBigUInt64LE(nativeBigInt(value, type, index), offset); break;
      case 'Int64': case 'DateTime64': case 'Time64': data.writeBigInt64LE(nativeBigInt(value, type, index), offset); break;
      case 'Float32': writeFloat32LE(data, nativeNumber(value, type, index), offset); break;
      case 'Float64': data.writeDoubleLE(nativeNumber(value, type, index), offset); break;
    }
  });
  return data;
}

async function decodeNativeColumn(
  reader: NativeBlockReader,
  type: DataType,
  rowCount: number,
  revision: number,
): Promise<unknown[]> {
  return decodeNativeValues(reader, type, rowCount, revision);
}

async function readSortedArrayFieldBytes(reader: NativeBlockReader, type: DataType, revision: number): Promise<Buffer> {
  if (isLowCardinalityDataType(type)) return readSortedArrayFieldBytes(reader, lowCardinalityElementDataType(type), revision);
  if (type === 'Nothing') return Buffer.alloc(0);
  if (isVariantDataType(type)) {
    const flag = await reader.readBytes(1);
    if (flag[0] === 255) return flag;
    const variant = variantDataTypes(type)[flag[0]!];
    if (variant === undefined) throw new Error('Invalid aggregate Variant discriminator');
    return Buffer.concat([flag, await readSortedArrayFieldBytes(reader, variant, revision)]);
  }
  if (type === 'Dynamic') {
    let tag = Buffer.alloc(0);
    for (;;) {
      try {
        const decoded = decodeRowBinaryDynamicType(tag);
        if (isDynamicIntegerType(decoded.type)) {
          const width = Number(decoded.type.match(/\d+/)?.[0]) / 8;
          return Buffer.concat([tag, await reader.readBytes(width)]);
        }
        if (!isDataType(decoded.type)) throw new Error('Unsupported aggregate Dynamic type ' + decoded.type);
        return Buffer.concat([tag, await readSortedArrayFieldBytes(reader, decoded.type, revision)]);
      } catch (error) {
        if (!(error instanceof RowBinaryIncompleteError)) throw error;
        if (error.requiredLength > 1_048_576) throw new Error('Oversized aggregate Dynamic type');
        tag = Buffer.concat([tag, await reader.readBytes(error.requiredLength - tag.length)]);
      }
    }
  }
  if (isJsonDataType(type)) {
    const options = parseJsonDataTypeOptions(type);
    if (options === undefined) throw new Error('Invalid aggregate JSON type');
    const count = await readVarUInt(reader);
    if (count > 0x00ff_ffffn) throw new Error('Oversized aggregate JSON field');
    const chunks = [encodeAggregateFunctionVarUInt(count)];
    for (let index = 0; index < Number(count); index++) {
      const length = await readVarUInt(reader);
      if (length > BigInt(MAX_NATIVE_STRING_BYTES)) throw new Error('Oversized aggregate JSON path');
      const path = await reader.readBytes(Number(length));
      const fieldType = (options.typedPaths.find((field) => field.path === path.toString('utf8'))?.type ?? 'Dynamic') as DataType;
      chunks.push(encodeAggregateFunctionVarUInt(length), path, await readSortedArrayFieldBytes(reader, fieldType, revision));
    }
    return Buffer.concat(chunks);
  }
  if (isNullableDataType(type)) {
    const flag = await reader.readBytes(1);
    if (flag[0] === 1) return flag;
    if (flag[0] !== 0) throw new Error('Invalid nullable aggregate field');
    return Buffer.concat([flag, await readSortedArrayFieldBytes(reader, type.slice(9, -1) as DataType, revision)]);
  }
  if (isArrayDataType(type) || isMapDataType(type)) {
    const count = await readVarUInt(reader);
    if (count > 0x00ff_ffffn) throw new Error('Oversized aggregate field');
    const chunks = [encodeAggregateFunctionVarUInt(count)];
    for (let index = 0; index < Number(count); index += 1) {
      if (isArrayDataType(type)) chunks.push(await readSortedArrayFieldBytes(reader, arrayElementDataType(type), revision));
      else {
        const [key, value] = mapKeyValueDataTypes(type);
        chunks.push(await readSortedArrayFieldBytes(reader, key, revision), await readSortedArrayFieldBytes(reader, value, revision));
      }
    }
    return Buffer.concat(chunks);
  }
  if (isTupleDataType(type)) {
    const chunks: Buffer[] = [];
    for (const field of tupleFields(type)) chunks.push(await readSortedArrayFieldBytes(reader, field.type, revision));
    return Buffer.concat(chunks);
  }
  const values = await decodeNativeValues(reader, type, 1, revision);
  return encodeSortedArrayField(type, values[0] as Parameters<typeof encodeSortedArrayField>[1]);
}

async function decodeNativeValues(
  reader: NativeBlockReader,
  type: DataType,
  rowCount: number,
  revision = Infinity,
  state?: NativeSerializationState,
): Promise<unknown[]> {
  if (!Number.isSafeInteger(rowCount) || rowCount < 0 || rowCount > MAX_NATIVE_VALUES) {
    throw new Error('Native column exceeds the supported value count');
  }
  if (state === undefined) {
    const prefix = await readNativePrefix(reader, type);
    return decodeNativeValues(reader, type, rowCount, revision, prefix);
  }
  if (type === 'Dynamic') return decodeNativeDynamicValues(reader, rowCount, state);
  if (isVariantDataType(type)) return decodeNativeVariantValues(reader, type, rowCount, revision, state);
  if (isAggregateFunctionDataType(type)) {
    const values: Buffer[] = [];
    for (let row = 0; row < rowCount; row += 1) {
      const encoding = aggregateFunctionStateBinaryEncoding(type);
      if (encoding?.registeredState === true) {
        values.push(await readRegisteredState(type, reader));
        continue;
      }
      if (encoding !== undefined) {
        const prefix = encoding.nullableState === true ? await reader.readBytes(1) : Buffer.alloc(0);
        if (prefix.length !== 0 && prefix[0] !== 0 && prefix[0] !== 1) {
          throw new Error(`Native ${type} state has an invalid nullable flag`);
        }
        if (prefix[0] === 0) {
          values.push(Buffer.from(prefix));
          continue;
        }
        const pushState = (state: Buffer): void => {
          values.push(prefix.length === 0 ? state : Buffer.concat([prefix, state]));
        };
        if (encoding.bitmapState !== undefined) {
          const { width, initialized } = encoding.bitmapState;
          const flag = initialized ? await reader.readBytes(1) : Buffer.alloc(0);
          if (initialized && flag[0] !== 48 && flag[0] !== 49) throw new Error('Invalid Native groupBitmap state flag');
          const kind = await reader.readBytes(1);
          const length = await readVarUInt(reader);
          pushState(Buffer.concat([flag, kind, encodeAggregateFunctionVarUInt(length),
            await reader.readBytes(bitmapWirePayloadLength(kind[0]!, length, width))]));
          continue;
        }
        if (encoding.timeSeriesMasksState === true) {
          const parts = [await reader.readBytes(2)];
          if (parts[0]![1] !== 0) {
            const steps = await readVarUInt(reader);
            parts.push(encodeAggregateFunctionVarUInt(steps), await reader.readBytes(masksByteLength(steps, 8)));
            for (let step = 0n; step < steps; step++) {
              const count = await readVarUInt(reader);
              parts.push(encodeAggregateFunctionVarUInt(count), await reader.readBytes(masksByteLength(count, 16)));
            }
          }
          pushState(Buffer.concat(parts));
          continue;
        }
        if (encoding.numericIndexedVectorState !== undefined) {
          const parts = [await reader.readBytes(8)];
          for (let bitmaps = vectorBitmapCount(parts[0]!); bitmaps > 0; bitmaps--) {
            const flag = await reader.readBytes(1);
            parts.push(flag);
            if (flag[0] === 1) continue;
            const kind = await reader.readBytes(1);
            const length = await readVarUInt(reader);
            parts.push(kind, encodeAggregateFunctionVarUInt(length),
              await reader.readBytes(bitmapWirePayloadLength(kind[0]!, length, encoding.numericIndexedVectorState.width)));
          }
          pushState(Buffer.concat(parts));
          continue;
        }
        if (encoding.sequenceState !== undefined) {
          const header = await reader.readBytes(9);
          pushState(Buffer.concat([header, await reader.readBytes(sequencePayloadLength(header, encoding.sequenceState.width))]));
          continue;
        }
        if (encoding.timeSeriesGridState !== undefined) {
          const header = await reader.readBytes(18);
          const layout = encoding.timeSeriesGridState;
          const prefixSize = timeSeriesGridEntryPrefixSize(layout);
          const chunks = [header];
          if (prefixSize !== 0) {
            const count = timeSeriesGridBucketCount(header, layout);
            for (let index = 0; index < count; index++) {
              const prefix = await reader.readBytes(prefixSize);
              chunks.push(prefix, await reader.readBytes(timeSeriesGridEntryLength(prefix, layout)));
            }
          } else chunks.push(await reader.readBytes(timeSeriesGridPayloadLength(header, layout)));
          if (hasTimeSeriesGridExtraState(layout)) {
            const extra = await reader.readBytes(8);
            chunks.push(extra, await reader.readBytes(timeSeriesGridExtraPayloadLength(extra, layout)));
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.timeSeriesSamplesState !== undefined) {
          const layout = encoding.timeSeriesSamplesState;
          const header = await reader.readBytes(layout.lastTwo ? 4 : 10);
          pushState(Buffer.concat([header, await reader.readBytes(timeSeriesSamplesPayloadLength(header, layout))]));
          continue;
        }
        if (encoding.windowFunnelState !== undefined) {
          const header = await reader.readBytes(9);
          const { width, once } = encoding.windowFunnelState;
          pushState(Buffer.concat([header, await reader.readBytes(windowFunnelPayloadLength(header, width, once))]));
          continue;
        }
        if (encoding.forEachState !== undefined) {
          const size = await reader.readBytes(8), count = decodeAggregateFunctionForEachSize(size);
          const chunks = [size];
          for (let index = 0; index < count; index++) {
            const nested = (await decodeNativeValues(reader, encoding.forEachState.nestedType, 1, revision))[0];
            if (!(nested instanceof Uint8Array)) throw new Error('Invalid ForEach nested state');
            chunks.push(Buffer.from(nested));
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.distinctState !== undefined) {
          const count = await readVarUInt(reader);
          if (count > 0x00ff_ffffn) throw new Error('Oversized Native distinct aggregate state');
          const chunks = [encodeAggregateFunctionVarUInt(count)];
          for (let index = 0; index < Number(count); index++) {
            let size = encoding.distinctState.numericWidth;
            if (size === undefined) {
              const length = await readVarUInt(reader);
              if (length > 0x00ff_ffffn) throw new Error('Oversized Native distinct aggregate key');
              chunks.push(encodeAggregateFunctionVarUInt(length));
              size = Number(length);
            }
            chunks.push(await reader.readBytes(size));
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.nestedState !== undefined) {
          const nested = (await decodeNativeValues(reader, encoding.nestedState.nestedType, 1, revision))[0];
          if (!(nested instanceof Uint8Array)) throw new Error('Invalid nested aggregate state');
          const suffix = encoding.nestedState.suffix ? await reader.readBytes(1) : Buffer.alloc(0);
          if (suffix.length !== 0 && suffix[0] !== 0 && suffix[0] !== 1) throw new Error('Invalid aggregate fill flag');
          pushState(Buffer.concat([nested, suffix]));
          continue;
        }
        if (encoding.groupConcatState !== undefined) {
          const size = await readVarUInt(reader);
          if (size > (1n << 48n)) throw new Error('Oversized Native groupConcat state');
          const chunks = [encodeAggregateFunctionVarUInt(size), await reader.readBytes(Number(size))];
          if (encoding.groupConcatState.limited) {
            const count = await readVarUInt(reader);
            if (count > 0x00ff_ffffn) throw new Error('Oversized Native groupConcat row count');
            chunks.push(encodeAggregateFunctionVarUInt(count));
            let previous = 0n;
            for (let index = 0; index < Number(count) * 2; index++) {
              const offset = await readVarUInt(reader);
              if (offset < previous || offset > size) throw new Error('Invalid groupConcat state offset');
              chunks.push(encodeAggregateFunctionVarUInt(offset));
              previous = offset;
            }
            if (count !== 0n && previous !== size) throw new Error('Invalid groupConcat state end offset');
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.insertArrayState !== undefined) {
          const { elementType } = encoding.insertArrayState;
          const count = await readVarUInt(reader);
          if (count > 0x00ff_ffffn) throw new Error('Oversized Native groupArrayInsertAt state');
          const chunks = [encodeAggregateFunctionVarUInt(count)];
          for (let index = 0; index < Number(count); index++) {
            const flag = await reader.readBytes(1);
            if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid groupArrayInsertAt field flag');
            chunks.push(flag);
            if (flag[0] === 0) chunks.push(await readSortedArrayFieldBytes(reader, elementType, revision));
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.sortedArrayState !== undefined) {
          const { elementType, width, limit } = encoding.sortedArrayState;
          const count = await readVarUInt(reader);
          if (count > BigInt(limit)) throw new Error('Oversized Native groupArraySorted state');
          const chunks = [encodeAggregateFunctionVarUInt(count)];
          for (let index = 0; index < Number(count); index += 1) {
            if (width !== undefined) chunks.push(await reader.readBytes(width));
            else {
              const flag = await reader.readBytes(1);
              if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid groupArraySorted field flag');
              chunks.push(flag);
              if (flag[0] === 1) chunks.push(await readSortedArrayFieldBytes(reader, elementType, revision));
            }
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.legacyMapState !== undefined) {
          const { keyType, valueTypes } = encoding.legacyMapState;
          const count = await readVarUInt(reader);
          if (count > 0x00ff_ffffn) throw new Error('Oversized Native map aggregate state');
          const chunks = [encodeAggregateFunctionVarUInt(count)];
          for (let index = 0; index < Number(count); index += 1) {
            for (const type of [keyType, ...valueTypes]) {
              const decoded = await decodeNativeValues(reader, type, 1, revision);
              chunks.push(encodeNativeValues(type, decoded, revision));
            }
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.mapState !== undefined) {
          const { keyType, nestedType } = encoding.mapState;
          const count = await readVarUInt(reader);
          if (count > 0x00ff_ffffn) throw new Error('Oversized Native map aggregate state');
          const chunks = [encodeAggregateFunctionVarUInt(count)];
          for (let index = 0; index < Number(count); index += 1) {
            const kind = mapStateKeyWireKind(keyType);
            if (kind === 'bytes') {
              const size = await readVarUInt(reader);
              if (size > 0x00ff_ffffn) throw new Error('Oversized Native map aggregate key');
              chunks.push(encodeAggregateFunctionVarUInt(size), await reader.readBytes(Number(size)));
            } else if (kind === 'uuid') chunks.push(await reader.readBytes(16));
            else {
              const keys = await decodeNativeValues(reader, keyType, 1, revision);
              chunks.push(encodeMapStateKey(keyType, keys[0] as Parameters<typeof encodeMapStateKey>[1]));
            }
            const states = await decodeNativeValues(reader, nestedType, 1, revision);
            if (!(states[0] instanceof Uint8Array)) throw new Error('Invalid Native map aggregate state');
            chunks.push(Buffer.from(states[0]));
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.spaceSaving !== undefined) {
          const config = encoding.spaceSaving;
          const count = await readVarUInt(reader);
          if (count > BigInt(config.capacity)) throw new Error('Invalid Native topK counter count');
          const chunks = [encodeAggregateFunctionVarUInt(count)];
          for (let index = 0; index < Number(count); index += 1) {
            let width = config.keyWidth;
            if (width === undefined) {
              const size = await readVarUInt(reader);
              if (size > 0x00ff_ffffn) throw new Error('Oversized Native topK key');
              chunks.push(encodeAggregateFunctionVarUInt(size));
              width = Number(size);
            }
            chunks.push(await reader.readBytes(width), encodeAggregateFunctionVarUInt(await readVarUInt(reader)),
              encodeAggregateFunctionVarUInt(await readVarUInt(reader)));
          }
          const alpha = await readVarUInt(reader);
          if (alpha > BigInt(spaceSavingAlphaSize(config.capacity)) * 2n) throw new Error('Oversized Native topK alpha map');
          chunks.push(encodeAggregateFunctionVarUInt(alpha));
          for (let index = 0; index < Number(alpha); index += 1) chunks.push(encodeAggregateFunctionVarUInt(await readVarUInt(reader)));
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.uniqUpTo !== undefined) {
          const count = await reader.readBytes(1);
          if (count[0]! > encoding.uniqUpTo.threshold + 1) throw new Error('Invalid Native uniqUpTo state count');
          const length = count[0]! > encoding.uniqUpTo.threshold ? 0 : count[0]! * encoding.uniqUpTo.keyWidth;
          pushState(Buffer.concat([count, await reader.readBytes(length)]));
          continue;
        }
        if (encoding.combinedConfig !== undefined) {
          const flag = await reader.readBytes(1);
          if (flag[0] === 3) pushState(Buffer.concat([flag, await reader.readBytes(combinedLargeLength(encoding.combinedConfig) - 1)]));
          else {
            if (flag[0] !== 1 && flag[0] !== 2) throw new Error('Invalid Native combined state flag');
            const count = await readVarUInt(reader);
            if (count > 1_048_576n) throw new Error('Invalid Native combined state size');
            pushState(Buffer.concat([flag, encodeAggregateFunctionVarUInt(count),
              await reader.readBytes(Number(count) * encoding.combinedConfig.keyBytes)]));
          }
          continue;
        }
        if (encoding.uniqHllKeyByteLength !== undefined) {
          const flag = await reader.readBytes(1);
          if (flag[0] === 1) pushState(Buffer.concat([flag, await reader.readBytes(HLL12_LARGE_BYTES - 1)]));
          else {
            if (flag[0] !== 0) throw new Error('Invalid Native HLL flag');
            const count = await reader.readBytes(1);
            if (count[0]! > 16) throw new Error('Invalid Native HLL small state size');
            pushState(Buffer.concat([flag, count, await reader.readBytes(count[0]! * encoding.uniqHllKeyByteLength)]));
          }
          continue;
        }
        if (encoding.uniqSketchVersion !== undefined) {
          const legacy = revision < 54493 && encoding.uniqSketchVersion === 1;
          const flags = encoding.uniqSketchVersion === 1 && !legacy ? await reader.readBytes(1) : Buffer.alloc(0);
          if (flags.length && flags[0]! > 2) throw new Error(`Native ${type} state has invalid flags`);
          const skip = await reader.readBytes(1);
          const count = await readVarUInt(reader);
          if (count > 65536n) throw new Error(`Native ${type} state exceeds the supported size`);
          const main = await reader.readBytes(Number(count) * 4);
          const chunks = [flags, skip, encodeAggregateFunctionVarUInt(count), main];
          if (flags[0] === 1) {
            const wideSkip = await reader.readBytes(1);
            const wideCount = await readVarUInt(reader);
            if (wideCount > 16384n) throw new Error(`Native ${type} wide state exceeds the supported size`);
            chunks.push(wideSkip, encodeAggregateFunctionVarUInt(wideCount), await reader.readBytes(Number(wideCount) * 8));
          }
          const state = Buffer.concat(chunks);
          if (legacy) {
            const full = convertVersionedNativeState(type, Buffer.concat([prefix, state]), 'read');
            values.push(full);
          } else pushState(state);
          continue;
        }
        if (encoding.reservoirElementByteLength !== undefined) {
          const header = await reader.readBytes(16);
          const count = reservoirSampleCount(Buffer.from(header));
          const rngLength = await readVarUInt(reader);
          if (rngLength > 128n) throw new Error(`Native ${type} state has an invalid random state length`);
          const rng = await reader.readBytes(Number(rngLength));
          const samples = await reader.readBytes(count * encoding.reservoirElementByteLength);
          pushState(Buffer.concat([header, encodeAggregateFunctionVarUInt(rngLength), rng, samples]));
          continue;
        }
        if (encoding.ddSketchState === true) {
          const stream = readQuantileDDWire();
          let step = stream.next();
          while (!step.done) {
            const value = step.value === 'var' ? encodeAggregateFunctionVarUInt(await readVarUInt(reader)) : await reader.readBytes(step.value);
            step = stream.next(value);
          }
          pushState(step.value);
          continue;
        }
        if (encoding.gkState !== undefined) {
          const header = await reader.readBytes(32);
          const count = quantileGKSampleCount(header);
          pushState(Buffer.concat([header, await reader.readBytes(count * (encoding.gkState.valueWidth + 16))]));
          continue;
        }
        if (encoding.deterministicState !== undefined) {
          const { valueWidth, version } = encoding.deterministicState;
          const header = await reader.readBytes(16);
          const count = deterministicSampleCount(header);
          const legacy = revision < 54491 && version === 1;
          const state = Buffer.concat([header, await reader.readBytes(count * deterministicPairWidth(valueWidth)),
            version === 1 && !legacy ? await reader.readBytes(1) : Buffer.alloc(0)]);
          if (legacy) values.push(convertVersionedNativeState(type, Buffer.concat([prefix, state]), 'read'));
          else pushState(state);
          continue;
        }
        if (encoding.timingState === true) {
          const kind = await reader.readBytes(1);
          if (kind[0] === 1) {
            const count = await reader.readBytes(2);
            if (count.readUInt16LE() > 31) throw new Error('Invalid quantileTiming tiny state');
            pushState(Buffer.concat([kind, count, await reader.readBytes(count.readUInt16LE() * 2)]));
          } else if (kind[0] === 2) {
            const count = await reader.readBytes(8), size = count.readBigUInt64LE();
            if (size > 10000n) throw new Error('Invalid quantileTiming medium state');
            pushState(Buffer.concat([kind, count, await reader.readBytes(Number(size) * 2)]));
          } else if (kind[0] === 3) {
            const count = await reader.readBytes(8);
            if (quantileTimingIsDense(count.readBigUInt64LE())) {
              pushState(Buffer.concat([kind, count, await reader.readBytes(QUANTILE_TIMING_HISTOGRAM_BYTES)]));
            } else {
              const chunks = [kind, count];
              let done = false;
              for (let i = 0; i <= QUANTILE_TIMING_BINS; i++) {
                const index = await reader.readBytes(2);
                chunks.push(index);
                const key = index.readUInt16LE();
                if (key === 30000) { done = true; break; }
                if (key >= QUANTILE_TIMING_BINS) throw new Error('Invalid quantileTiming histogram index');
                chunks.push(await reader.readBytes(8));
              }
              if (!done) throw new Error('Oversized quantileTiming histogram');
              pushState(Buffer.concat(chunks));
            }
          } else throw new Error('Invalid quantileTiming state kind');
          continue;
        }
        if (encoding.componentEncodings !== undefined) {
          const chunks: Buffer[] = [];
          for (const component of encoding.componentEncodings) {
            if (component.genericValueType !== undefined) {
              const flag = await reader.readBytes(1);
              if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid AggregateFunction presence flag');
              chunks.push(flag);
              if (flag[0] === 1) chunks.push(await readSortedArrayFieldBytes(reader, component.genericValueType, revision));
            } else if (component.signedInt32LengthPrefix === true) {
              const length = await reader.readBytes(4);
              const valueLength = length.readInt32LE(0);
              const value = valueLength > 0
                ? await reader.readBytes(valueLength)
                : Buffer.alloc(0);
              chunks.push(length, value);
            } else {
              const flag = await reader.readBytes(1);
              const hasValue = flag.readUInt8(0);
              if (hasValue > 1) throw new Error(`Native ${type} state has an invalid presence flag`);
              const value = hasValue === 1
                ? await reader.readBytes(component.valueByteLength ?? 0)
                : Buffer.alloc(0);
              chunks.push(flag, value);
            }
          }
          pushState(Buffer.concat(chunks));
          continue;
        }
        if (encoding.genericValueType !== undefined) {
          const flag = await reader.readBytes(1);
          if (flag[0] !== 0 && flag[0] !== 1) throw new Error('Invalid AggregateFunction presence flag');
          const value = flag[0] === 1 ? await readSortedArrayFieldBytes(reader, encoding.genericValueType, revision) : Buffer.alloc(0);
          pushState(Buffer.concat([flag, value, await reader.readBytes(encoding.trailingFixedByteLength ?? 0)]));
          continue;
        }
        if (encoding.signedInt32LengthPrefix === true) {
          const length = await reader.readBytes(4);
          const valueLength = length.readInt32LE(0);
          const value = valueLength > 0
            ? await reader.readBytes(valueLength)
            : Buffer.alloc(0);
          pushState(Buffer.concat([length, value, await reader.readBytes(encoding.trailingFixedByteLength ?? 0)]));
          continue;
        }
        if (encoding.hasValueBytePrefix === true) {
          const flag = await reader.readBytes(1);
          const hasValue = flag.readUInt8(0);
          if (hasValue > 1) throw new Error(`Native ${type} state has an invalid presence flag`);
          const value = hasValue === 1
            ? await reader.readBytes(encoding.valueByteLength ?? 0)
            : Buffer.alloc(0);
          pushState(Buffer.concat([flag, value, await reader.readBytes(encoding.trailingFixedByteLength ?? 0)]));
          continue;
        }
        if (encoding.leadingVarUInt === true) {
          const count = await readVarUInt(reader);
          const maximum = BigInt(encoding.maximumElementCount ?? Number.MAX_SAFE_INTEGER);
          if (encoding.maximumElementCount !== undefined && count > maximum) throw new Error(`Native ${type} state exceeds the supported element count`);
          if (encoding.fixedByteLength > 0) {
            pushState(Buffer.concat([encodeAggregateFunctionVarUInt(count), await reader.readBytes(encoding.fixedByteLength)]));
            continue;
          }
          if (encoding.arrayElementString === true) {
            const chunks: Buffer[] = [encodeAggregateFunctionVarUInt(count)];
            const maximumLength = BigInt(encoding.maximumArrayElementByteLength ?? Number.MAX_SAFE_INTEGER);
            for (let index = 0; index < Number(count); index += 1) {
              const length = await readVarUInt(reader);
              if (length > maximumLength || length > BigInt(Number.MAX_SAFE_INTEGER)) {
                throw new Error(`Native ${type} state has an oversized string element`);
              }
              chunks.push(encodeAggregateFunctionVarUInt(length));
              chunks.push(Buffer.from(await reader.readBytes(Number(length))));
            }
            if (encoding.trailingFixedByteLength !== undefined) chunks.push(await reader.readBytes(encoding.trailingFixedByteLength));
            pushState(Buffer.concat(chunks));
            continue;
          }
          const elementBytes = Number(count) * (encoding.arrayElementByteLength ?? 0);
          const value = await reader.readBytes(elementBytes);
          const suffix = encoding.trailingFixedByteLength === undefined ? Buffer.alloc(0) : await reader.readBytes(encoding.trailingFixedByteLength);
          pushState(Buffer.concat([encodeAggregateFunctionVarUInt(count), value, suffix]));
          continue;
        }
        const fixedBytes = await reader.readBytes(encoding.fixedByteLength);
        const suffix = encoding.trailingVarUInt
          ? encodeAggregateFunctionVarUInt(await readVarUInt(reader))
          : Buffer.alloc(0);
        pushState(Buffer.concat([fixedBytes, suffix]));
        continue;
      }
      const length = await readVarUInt(reader);
      if (length > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Native ${type} state exceeds the supported size`);
      values.push(Buffer.from(await reader.readBytes(Number(length))));
    }
    return values;
  }
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return decodeNativeValues(reader, simpleAggregate.argumentType, rowCount, revision, state.children?.[0]);
  if (isLowCardinalityDataType(type)) {
    return decodeNativeLowCardinality(reader, lowCardinalityElementDataType(type), rowCount);
  }
  if (type.startsWith('Nullable(')) {
    const nullMap = await reader.readBytes(rowCount);
    const nestedType = type.slice('Nullable('.length, -1) as DataType;
    const values = await decodeNativeValues(reader, nestedType, rowCount, revision, state.children?.[0]);
    return mapPreservingFloatBits(values, (value, index) => nullMap[index] === 1 ? null : value);
  }
  if (isArrayDataType(type)) {
    const offsetsData = await reader.readBytes(rowCount * 8);
    const offsets: number[] = [];
    let previous = 0n;
    for (let index = 0; index < rowCount; index += 1) {
      const offset = offsetsData.readBigUInt64LE(index * 8);
      if (offset < previous || offset > BigInt(MAX_NATIVE_VALUES)) {
        throw new Error(`Invalid Native array offset ${offset} at row ${index}`);
      }
      offsets.push(Number(offset));
      previous = offset;
    }
    const elements = await decodeNativeValues(reader, arrayElementDataType(type), Number(previous), revision, state.children?.[0]);
    const values: unknown[][] = [];
    let start = 0;
    for (const end of offsets) {
      values.push(elements.slice(start, end));
      start = end;
    }
    return values;
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    const elements: unknown[][] = [];
    for (const [index, field] of fields.entries()) {
      elements.push(await decodeNativeValues(reader, field.type, rowCount, revision, state.children?.[index]));
    }
    return Array.from({ length: rowCount }, (_unused, rowIndex) =>
      mapPreservingFloatBits(elements, (values) => values[rowIndex]),
    );
  }
  if (isMapDataType(type)) {
    const offsetsData = await reader.readBytes(rowCount * 8);
    const offsets: number[] = [];
    let previous = 0n;
    for (let index = 0; index < rowCount; index += 1) {
      const offset = offsetsData.readBigUInt64LE(index * 8);
      if (offset < previous || offset > BigInt(MAX_NATIVE_VALUES)) {
        throw new Error(`Invalid Native map offset ${offset} at row ${index}`);
      }
      offsets.push(Number(offset));
      previous = offset;
    }
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    const keys = await decodeNativeValues(reader, keyType, Number(previous), revision, state.children?.[0]);
    const items = await decodeNativeValues(reader, valueType, Number(previous), revision, state.children?.[1]);
    const maps: unknown[][] = [];
    let start = 0;
    for (const end of offsets) {
      maps.push(Array.from({ length: end - start }, (_unused, index) =>
        pairPreservingFloatBits(keys[start + index], items[start + index])));
      start = end;
    }
    return maps;
  }
  if (isJsonDataType(type)) {
    if (state.version !== 1n) return decodeNativeJsonObject(reader, rowCount, revision, state);
    const values: Record<string, unknown>[] = [];
    for (let row = 0; row < rowCount; row += 1) {
      values.push(parseNativeJsonDocument(await readNativeString(reader)));
    }
    return values;
  }

  const baseType = baseDataType(type);
  if (isEnumDataType(type)) {
    const values = await decodeNativeScalarValues(reader, baseType, rowCount);
    values.forEach((value) => enumCodeForValue(type, value));
    return values;
  }
  return decodeNativeScalarValues(reader, baseType, rowCount, decimalTypeInfo(type)?.scale);
}

function nativeJsonValue(value: unknown, type: DataType, compactIntegers = false): JsonValue {
  if (value === null || value === undefined) return null;
  if (type === 'Dynamic' || isVariantDataType(type)) {
    if (!isDynamicValue(value) || !isDataType(value.type)) throw new Error(`Invalid Native JSON ${type} value`);
    return nativeJsonValue(value.value, value.type, compactIntegers);
  }
  if (isNullableDataType(type)) return nativeJsonValue(value, type.slice('Nullable('.length, -1) as DataType, compactIntegers);
  if (isLowCardinalityDataType(type)) return nativeJsonValue(value, lowCardinalityElementDataType(type), compactIntegers);
  if (isArrayDataType(type) && Array.isArray(value)) {
    const elementType = arrayElementDataType(type);
    const result = value.map((item) => nativeJsonValue(item, elementType, compactIntegers));
    value.forEach((item, index) => {
      if (isNativeJsonFloat(elementType, item)) markJsonFloatField(result, index);
      if (isDynamicValue(item)) setJsonFieldType(result, index, item.type);
    });
    return result;
  }
  if (isTupleDataType(type) && Array.isArray(value)) {
    const fields = tupleFields(type);
    if (fields[0]?.name !== undefined) {
      const result = Object.fromEntries(fields.map((field, index) => [field.name!, nativeJsonValue(value[index], field.type, compactIntegers)]));
      fields.forEach((field, index) => {
        if (isNativeJsonFloat(field.type, value[index])) markJsonFloatField(result, field.name!);
      });
      return result;
    }
    return fields.map((field, index) => nativeJsonValue(value[index], field.type, compactIntegers));
  }
  if (isMapDataType(type) && Array.isArray(value)) {
    const [, itemType] = mapKeyValueDataTypes(type);
    return Object.fromEntries(value.map((entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error(`Invalid Native JSON ${type} entry`);
      return [String(entry[0]), nativeJsonValue(entry[1], itemType, compactIntegers)];
    }));
  }
  if (isJsonDataType(type)) return value as JsonObject;
  const base = baseDataType(type);
  if (isEnumDataType(type)) return enumLabelForValue(type, value);
  if (isAddressDataType(base)) return formatAddressValue(base, value);
  if (base === 'Date' && typeof value === 'number') return dayNumberToDate(value);
  if (base === 'Date32' && typeof value === 'number') return dayNumberToDate32(value);
  if (base === 'DateTime' && typeof value === 'number') return secondNumberToDateTime(value, timeZoneOf(type));
  if (base === 'DateTime64' && typeof value === 'bigint') {
    return formatDateTime64Value(value, dateTime64PrecisionOf(type) ?? 3, timeZoneOf(type));
  }
  if ((base === 'Time' && typeof value === 'number') || (base === 'Time64' && typeof value === 'bigint')) {
    return formatTimeValue(value, time64PrecisionOf(type) ?? 0);
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    const text = typeof value === 'bigint' ? formatDecimalValue(value, decimal.scale) : String(value);
    return compactIntegers ? Number(text) : text;
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (typeof value === 'bigint' && compactIntegers && Number.isSafeInteger(Number(value))) return Number(value);
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  throw new Error(`Invalid Native JSON value for ${type}`);
}

function isNativeJsonFloat(type: DataType, value: unknown): boolean {
  if (type === 'Dynamic' || isVariantDataType(type)) {
    return isDynamicValue(value) && isDataType(value.type) && isNativeJsonFloat(value.type, value.value);
  }
  if (isNullableDataType(type)) return isNativeJsonFloat(type.slice(9, -1) as DataType, value);
  if (isLowCardinalityDataType(type)) return isNativeJsonFloat(lowCardinalityElementDataType(type), value);
  return type === 'Float32' || type === 'Float64' || type === 'BFloat16';
}

function setNativeJsonPath(
  root: Record<string, JsonValue>, path: string, value: JsonValue, isFloat = false, type?: string,
): void {
  setJsonPathValue(root, path, value, isFloat, type);
}

async function decodeNativeJsonObject(
  reader: NativeBlockReader, rowCount: number, revision: number, state: NativeSerializationState,
): Promise<JsonObject[]> {
  const paths = state.jsonPaths;
  const typed = state.jsonTypedPaths;
  if (paths === undefined || typed === undefined) throw new Error('Missing Native JSON structure');
  const rows = Array.from({ length: rowCount }, () => Object.create(null) as Record<string, JsonValue>);
  for (const [index, field] of typed.entries()) {
    const values = await decodeNativeValues(reader, field.type, rowCount, revision, state.children?.[index]);
    values.forEach((value, row) => setNativeJsonPath(rows[row]!, field.path, nativeJsonValue(value, field.type),
      isNativeJsonFloat(field.type, value), field.type === 'Dynamic' && isDynamicValue(value) && value.type !== 'Nothing'
        ? value.type : undefined));
  }
  for (const [index, path] of paths.entries()) {
    const values = await decodeNativeValues(reader, 'Dynamic', rowCount, revision, state.children?.[typed.length + index]);
    values.forEach((value, row) => {
      if (isDynamicValue(value) && value.type !== 'Nothing' && isDataType(value.type)) {
        setNativeJsonPath(rows[row]!, path, nativeJsonValue(value.value, value.type, true),
          isNativeJsonFloat(value.type, value.value), value.type);
      }
    });
  }
  if (state.version === 3n) {
    rows.forEach((value) => setJsonPathLayout(value, true));
    return rows;
  }
  const offsetBytes = await reader.readBytes(rowCount * 8);
  const offsets: number[] = [];
  let previous = 0n;
  for (let row = 0; row < rowCount; row++) {
    const offset = offsetBytes.readBigUInt64LE(row * 8);
    if (offset < previous || offset > BigInt(MAX_NATIVE_VALUES)) throw new Error('Invalid Native JSON shared path offset');
    offsets.push(Number(offset));
    previous = offset;
  }
  const sharedPaths: string[] = [];
  for (let index = 0; index < Number(previous); index++) sharedPaths.push(await readNativeString(reader));
  let row = 0;
  for (let index = 0; index < sharedPaths.length; index++) {
    while (index >= offsets[row]!) row++;
    const value = decodeRowBinaryDynamicValue(await readNativeByteString(reader));
    if (value.type !== 'Nothing' && isDataType(value.type)) {
      setNativeJsonPath(rows[row]!, sharedPaths[index]!, nativeJsonValue(value.value, value.type, true),
        isNativeJsonFloat(value.type, value.value), value.type);
    }
  }
  const layout = new Set(paths);
  rows.forEach((value) => setJsonPathLayout(value, layout));
  return rows;
}

async function decodeNativeVariantValues(
  reader: NativeBlockReader,
  type: DataType,
  rowCount: number,
  revision: number,
  state: NativeSerializationState,
): Promise<unknown[]> {
  const variants = variantDataTypes(type);
  const mode = state.mode;
  if (mode === undefined) throw new Error(`Missing Native Variant discriminator mode for ${type}`);
  let discriminators: Buffer = Buffer.alloc(0);
  if (rowCount > 0) {
    if (mode === 0n) discriminators = await reader.readBytes(rowCount);
    else {
      const count = await readCount(reader, 'Variant granule row');
      if (count !== rowCount) throw new Error(`Native Variant expected ${rowCount} rows, got ${count}`);
      const format = (await reader.readBytes(1)).readUInt8(0);
      if (format === 0) discriminators = await reader.readBytes(rowCount);
      else if (format === 1) discriminators = Buffer.alloc(rowCount, await reader.readBytes(1));
      else throw new Error(`Invalid Native Variant compact format ${format}`);
    }
  }
  const counts = variants.map(() => 0);
  for (const index of discriminators) {
    if (index === 255) continue;
    if (index >= variants.length) throw new Error(`Invalid Native ${type} discriminator ${index}`);
    counts[index] = counts[index]! + 1;
  }
  const columns: unknown[][] = [];
  for (let index = 0; index < variants.length; index += 1) {
    columns.push(await decodeNativeValues(reader, variants[index]!, counts[index]!, revision, state.children?.[index]));
  }
  const offsets = variants.map(() => 0);
  return [...discriminators].map((index) => {
    if (index === 255) return null;
    const offset = offsets[index]!;
    offsets[index] = offset + 1;
    return new DynamicValue(variants[index]!, columns[index]![offset]);
  });
}

async function decodeNativeDynamicValues(
  reader: NativeBlockReader,
  rowCount: number,
  state: NativeSerializationState,
): Promise<DynamicValue[]> {
  const types = state.dynamicTypes;
  if (state.version === 3n) {
    if (types === undefined) throw new Error('Missing Native Dynamic structure');
    const indexType = types.length < 256 ? 'UInt8' : 'UInt16';
    const indexes = await decodeNativeScalarValues(reader, indexType, rowCount) as number[];
    const counts = types.map(() => 0);
    for (const index of indexes) {
      if (index > types.length) throw new Error(`Invalid flattened Native Dynamic index ${index}`);
      if (index < types.length) counts[index] = counts[index]! + 1;
    }
    const values: unknown[][] = [];
    for (const [index, type] of types.entries()) {
      values.push(await decodeNativeDynamicTypeValues(reader, type, counts[index]!, state.children?.[index]));
    }
    const offsets = types.map(() => 0);
    return indexes.map((index) => {
      if (index === types.length) return new DynamicValue('Nothing', null);
      const type = types[index]!;
      const offset = offsets[index]!;
      offsets[index] = offset + 1;
      return new DynamicValue(type as DataType | DynamicIntegerType, values[index]![offset]);
    });
  }
  const discriminatorMode = state.mode;
  if (types === undefined || discriminatorMode === undefined) throw new Error('Missing Native Dynamic structure');
  let discriminators: Buffer = Buffer.alloc(0);
  if (rowCount > 0) {
    if (discriminatorMode === 0n) {
      discriminators = await reader.readBytes(rowCount);
    } else {
      const granuleRowCount = await readCount(reader, 'Variant granule row');
      if (granuleRowCount !== rowCount) {
        throw new Error(`Native Variant granule expected ${rowCount} rows, got ${granuleRowCount}`);
      }
      const format = (await reader.readBytes(1)).readUInt8(0);
      if (format === 1) {
        discriminators = Buffer.alloc(rowCount, await reader.readBytes(1));
      } else if (format === 0) {
        discriminators = await reader.readBytes(rowCount);
      } else {
        throw new Error(`Invalid Native Variant compact granule format ${format}`);
      }
    }
  }

  const wireTypes = [...types, NATIVE_DYNAMIC_SHARED_TYPE].sort();
  const variantCount = wireTypes.length;
  const counts = Array.from({ length: variantCount }, () => 0);
  for (const [rowIndex, discriminator] of discriminators.entries()) {
    if (discriminator === NATIVE_DYNAMIC_NULL_DISCRIMINATOR) continue;
    if (discriminator >= variantCount) {
      throw new Error(`Invalid Native Dynamic discriminator ${discriminator} at row ${rowIndex}`);
    }
    counts[discriminator] = (counts[discriminator] ?? 0) + 1;
  }

  const valuesByType = new Map<string, unknown[]>();
  const sharedValues: DynamicValue[] = [];
  for (const [index, type] of wireTypes.entries()) {
    if (type === NATIVE_DYNAMIC_SHARED_TYPE) {
      for (let count = 0; count < counts[index]!; count++) {
        sharedValues.push(decodeRowBinaryDynamicValue(await readNativeByteString(reader)));
      }
    } else {
      valuesByType.set(type, await decodeNativeDynamicTypeValues(reader, type, counts[index]!, state.children?.[types.indexOf(type)]));
    }
  }

  const offsets = new Array<number>(wireTypes.length).fill(0);
  let sharedOffset = 0;
  return Array.from(discriminators, (discriminator) => {
    if (discriminator === NATIVE_DYNAMIC_NULL_DISCRIMINATOR) {
      return new DynamicValue('Nothing', null);
    }
    if (wireTypes[discriminator] === NATIVE_DYNAMIC_SHARED_TYPE) {
      const value = sharedValues[sharedOffset];
      sharedOffset += 1;
      if (value === undefined) throw new Error('Native Dynamic shared variant is missing a value');
      return value;
    }
    const type = wireTypes[discriminator];
    const values = type === undefined ? undefined : valuesByType.get(type);
    const value = values?.[offsets[discriminator] ?? 0];
    offsets[discriminator] = (offsets[discriminator] ?? 0) + 1;
    if (type === undefined || value === undefined) {
      throw new Error(`Native Dynamic variant ${discriminator} is missing a value`);
    }
    return new DynamicValue(type as DataType | DynamicIntegerType, value);
  });
}

async function decodeNativeDynamicTypeValues(
  reader: NativeBlockReader,
  type: string,
  valueCount: number,
  state?: NativeSerializationState,
): Promise<unknown[]> {
  if (isDynamicIntegerType(type)) {
    const width = Number(type.match(/[0-9]+/)?.[0]) / 8;
    const data = await reader.readBytes(width * valueCount);
    return Array.from({ length: valueCount }, (_unused, index) =>
      type.startsWith('Int')
        ? decodeSignedBigIntLE(data, index * width, width)
        : decodeUnsignedBigIntLE(data, index * width, width),
    );
  }
  if (!isDataType(type)) throw new Error(`Unsupported Native Dynamic type ${type}`);
  return decodeNativeValues(reader, type, valueCount, Infinity, state);
}

async function readNativeByteString(reader: NativeBlockReader): Promise<Buffer> {
  const length = await readVarUInt(reader);
  if (length > BigInt(MAX_NATIVE_STRING_BYTES)) throw new Error('Native binary string exceeds the supported size');
  return Buffer.from(await reader.readBytes(Number(length)));
}

function decodeUnsignedBigIntLE(data: Buffer, offset: number, width: number): bigint {
  let value = 0n;
  for (let index = width - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(data[offset + index] ?? 0);
  }
  return value;
}

function isNativeDynamicType(type: string): boolean {
  return isDynamicIntegerType(type) || isDataType(type);
}

async function decodeNativeLowCardinality(
  reader: NativeBlockReader,
  type: DataType,
  rowCount: number,
): Promise<unknown[]> {
  if (rowCount === 0) return [];

  const flags = (await reader.readBytes(8)).readBigUInt64LE();
  const indexType = Number(flags & 0xffn);
  if (indexType > 3) throw new Error(`Invalid Native LowCardinality index type ${indexType}`);
  if ((flags & 0x100n) !== 0n) throw new Error('Native LowCardinality cannot use a global dictionary');
  if ((flags & 0x200n) === 0n) throw new Error('Native LowCardinality block is missing dictionary keys');
  if ((flags & ~0x7ffn) !== 0n) throw new Error(`Invalid Native LowCardinality flags ${flags}`);

  const dictionarySize = await readNativeUInt64(reader, 'LowCardinality dictionary size');
  if (dictionarySize === 0 || dictionarySize > MAX_NATIVE_VALUES) {
    throw new Error('Native LowCardinality dictionary has an unsupported size');
  }
  const nullable = isNullableDataType(type);
  if (nullable && dictionarySize < 1) throw new Error('Native Nullable LowCardinality dictionary is missing its NULL key');
  const keyType = nullable ? type.slice('Nullable('.length, -1) as DataType : type;
  const dictionary = await decodeNativeValues(reader, keyType, dictionarySize);
  const encodedRowCount = await readNativeUInt64(reader, 'LowCardinality row count');
  if (encodedRowCount !== rowCount) {
    throw new Error(`Native LowCardinality block expected ${rowCount} rows, got ${encodedRowCount}`);
  }

  const indexWidth = [1, 2, 4, 8][indexType]!;
  const indexData = await reader.readBytes(indexWidth * rowCount);
  const values: unknown[] = [null];
  for (let row = 0; row < rowCount; row += 1) {
    const offset = row * indexWidth;
    const index = indexWidth === 1
      ? indexData.readUInt8(offset)
      : indexWidth === 2
        ? indexData.readUInt16LE(offset)
        : indexWidth === 4
          ? indexData.readUInt32LE(offset)
          : Number(indexData.readBigUInt64LE(offset));
    if (!Number.isSafeInteger(index) || index >= dictionary.length) {
      throw new Error(`Native LowCardinality index ${index} exceeds dictionary size ${dictionary.length}`);
    }
    values.push(nullable && index === 0 ? null : dictionary[index]);
  }
  return values.slice(1);
}

async function readNativeUInt64(reader: NativeBlockReader, label: string): Promise<number> {
  const value = (await reader.readBytes(8)).readBigUInt64LE();
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${label} exceeds the supported size`);
  return Number(value);
}

async function decodeNativeScalarValues(
  reader: NativeBlockReader,
  type: string,
  rowCount: number,
  decimalScale?: number,
): Promise<unknown[]> {
  if (type === 'String') {
    const values: (string | Buffer)[] = [];
    for (let index = 0; index < rowCount; index += 1) values.push(decodeByteString(await readNativeStringBytes(reader)));
    return values;
  }
  if (type === 'Nothing') {
    await reader.readBytes(rowCount);
    return Array.from({ length: rowCount }, () => null);
  }
  if (isFixedStringDataType(type)) {
    const width = fixedStringLength(type);
    const data = await reader.readBytes(width * rowCount);
    return Array.from({ length: rowCount }, (_unused, index) =>
      decodeFixedStringValue(type, data, index * width).value,
    );
  }
  if (isAddressDataType(type)) {
    const width = addressValueWidth(type);
    const data = await reader.readBytes(width * rowCount);
    return Array.from({ length: rowCount }, (_unused, index) =>
      decodeAddressValue(type, data, index * width).value,
    );
  }

  const widths: Readonly<Record<string, number>> = {
    UInt8: 1, Int8: 1, Enum8: 1, Bool: 1,
    UInt16: 2, Int16: 2, Enum16: 2, Date: 2, BFloat16: 2,
    UInt32: 4, Int32: 4, Float32: 4, Date32: 4, DateTime: 4, Time: 4,
    UInt64: 8, Int64: 8, Float64: 8, DateTime64: 8, Time64: 8,
    UInt128: 16, Int128: 16, UInt256: 32, Int256: 32, UInt512: 64, Int512: 64,
    Decimal32: 4, Decimal64: 8, Decimal128: 16, Decimal256: 32, Decimal512: 64,
    IPv4: 4, IPv6: 16, UUID: 16,
  };
  const width = widths[type];
  if (width === undefined) throw new Error(`Unsupported Native input type ${type}`);
  const data = await reader.readBytes(width * rowCount);
  if (isDynamicIntegerType(type)) {
    return Array.from({ length: rowCount }, (_unused, index) =>
      type.startsWith('Int')
        ? decodeSignedBigIntLE(data, index * width, width)
        : decodeUnsignedBigIntLE(data, index * width, width),
    );
  }
  if (type.startsWith('Decimal')) {
    return Array.from({ length: rowCount }, (_unused, index) =>
      formatDecimalValue(decodeSignedBigIntLE(data, index * width, width), decimalScale ?? 0),
    );
  }
  const values: unknown[] = [null];
  for (let index = 0; index < rowCount; index += 1) {
    const offset = index * width;
    switch (type) {
      case 'UInt8': values.push(data.readUInt8(offset)); break;
      case 'Int8': values.push(data.readInt8(offset)); break;
      case 'Enum8': values.push(data.readInt8(offset)); break;
      case 'Bool': values.push(decodeBoolByte(data.readUInt8(offset))); break;
      case 'UInt16': case 'Date': values.push(data.readUInt16LE(offset)); break;
      case 'Int16': values.push(data.readInt16LE(offset)); break;
      case 'BFloat16': values.push(bfloat16Value(data.readUInt16LE(offset))); break;
      case 'Enum16': values.push(data.readInt16LE(offset)); break;
      case 'UInt32': case 'DateTime': values.push(data.readUInt32LE(offset)); break;
      case 'Int32': case 'Date32': case 'Time': values.push(data.readInt32LE(offset)); break;
      case 'UInt64': values.push(data.readBigUInt64LE(offset)); break;
      case 'Int64': case 'DateTime64': case 'Time64': values.push(data.readBigInt64LE(offset)); break;
      case 'Float32': values.push(readFloat32LE(data, offset)); break;
      case 'Float64': values.push(data.readDoubleLE(offset)); break;
    }
  }
  return values.slice(1);
}

async function readCount(reader: NativeBlockReader, kind: string): Promise<number> {
  const value = await readVarUInt(reader);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`Native ${kind} count exceeds the supported size`);
  return Number(value);
}

function nativeNumber(value: unknown, type: string, row: number): number {
  if (typeof value !== 'number' || (type !== 'Float32' && type !== 'Float64' && type !== 'BFloat16' && !Number.isInteger(value))) {
    throw new Error(`Invalid Native ${type} value at row ${row}`);
  }
  return value;
}

function nativeBigInt(value: unknown, type: string, row: number): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(`Invalid Native ${type} value at row ${row}`);
}

function isJsonObjectValue(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

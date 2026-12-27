import { readlinkSync } from 'node:fs';
import type { TextTokenizer } from './text-tokenizer.js';
import { ClickHouseError } from '../error-definitions.js';
import { copyState } from './aggregates/combinators.js';
import { registeredAggregate, registeredStateInfo, registeredStateType, type AggregateInstance } from './aggregates/registry.js';
import type { TableDescription, TableSetting } from './table-description.js';
import type { GroupedTtl } from './ttl-groups.js';
import { decimalToScaledInteger, decimalTypeInfo, formatDecimalValue } from './decimal.js';
import { decodeBoolByte, encodeBoolByte } from './bool-byte.js';
import { decodeByteString } from './byte-string.js';
import { formatFloatText, parseFloatText } from './float-text.js';
import { roundBFloat16 } from './bfloat16.js';
import { mapPreservingFloatBits, pairPreservingFloatBits, roundFloat32PreservingNaN } from './float-bits.js';
import { parseDateTimeStringWithOperations, type DateTimeInputMode } from './date-time-conversion.js';
import type { DecimalBaseDataType } from './decimal.js';
import { normalizeAddressValue } from './address-types.js';
import { formatAggregateParameter, isAggregateDecimalParameter, parseAggregateParameterList, type AggregateFunctionParameter } from './aggregate-parameters.js';
import { parseSequencePattern } from './sequence-match.js';
import { bitmapIntegerLayout } from './bitmap.js';
import { bitmapAggregateOperation } from './bitmap-aggregate.js';
import { checkVectorAggregate, isVectorIndexType, isVectorValueType } from './numeric-indexed-vector.js';
import { checkMasksArguments, isMasksFunction } from './time-series-masks.js';
import {
  GEOMETRY_VARIANTS, geoTypeLayout, isGeoArrayDataType, isGeoDataType, type GeoArrayDataType, type GeoDataType,
} from './geo-types.js';
import { timeSeriesGridGeometry, type TimeSeriesGridGeometry } from './time-series-grid-geometry.js';
export type { AggregateFunctionParameter } from './aggregate-parameters.js';
export { isGeoDataType, type GeoDataType } from './geo-types.js';
import { fixedStringLength, isFixedStringDataType, normalizeFixedStringValue } from './fixed-string.js';
import type { FixedStringDataType } from './fixed-string.js';
import { enumCodeForValue, enumDefaultValue, enumTypeInfo, isEnumDataType } from './enums.js';
import type { EnumDataType, EnumTypeName } from './enums.js';
import {
  jsonDataTypePathType,
  jsonFieldType,
  jsonPathNode,
  jsonPathValue,
  isJsonFloatField,
  markNormalizedJsonValue,
  normalizeJsonValue,
  orderedJsonObjectEntries,
  parseJsonDataTypeOptions,
  setJsonPathValue,
} from './json-data.js';
import type { JsonObject, JsonValue } from './json-data.js';
import { bundledTimeZoneOffsetAt, bundledTimeZoneTransitionAfter, hasTimeZoneData } from './timezone-data.js';
import { sessionTimeZone } from './timezone-context.js';
import { INTERVAL_KINDS, isIntervalDataType, type IntervalDataType } from './interval.js';
import { normalizeTimeFloat, normalizeTimeSeconds, parseTimeText, rescaleTimeValue, time64PrecisionOf } from './time-value.js';

import { memoizeByText } from './memoize.js';
import { quoteName, readQuotedName } from './quote-name.js';

// Results of functions that queries call for every row with the same few types and names.
const isDataTypeCache = memoizeByText((value: string) => computeIsDataType(value));
const baseDataTypeCache = memoizeByText((value: DataType) => computeBaseDataType(value));
const simpleAggregateFunctionInfoCache = memoizeByText((value: string) => computeSimpleAggregateFunctionInfo(value));
const aggregateFunctionInfoCache = memoizeByText((value: string) => computeAggregateFunctionInfo(value));
const normalizeAggregateFunctionAliasCache = memoizeByText((value: string) => computeNormalizeAggregateFunctionAlias(value));
const canonicalAggregateFunctionNameCache = memoizeByText((value: string) => computeCanonicalAggregateFunctionName(value));
const conditionalAggregateBaseCache = memoizeByText((value: string) => computeConditionalAggregateBase(value));
const orFillAggregateFunctionCache = memoizeByText((value: string) => computeOrFillAggregateFunction(value));
const wrappedConditionalAggregateBaseCache = memoizeByText((value: string) => computeWrappedConditionalAggregateBase(value));
const arrayAggregateFunctionCache = memoizeByText((value: string) => computeArrayAggregateFunction(value));
const forEachAggregateFunctionCache = memoizeByText((value: string) => computeForEachAggregateFunction(value));
const mapAggregateFunctionCache = memoizeByText((value: string) => computeMapAggregateFunction(value));
const distinctAggregateFunctionCache = memoizeByText((value: string) => computeDistinctAggregateFunction(value));
const tupleFieldsCache = memoizeByText((value: string) => computeTupleFields(value));
const variantDataTypesCache = memoizeByText((value: string) => computeVariantDataTypes(value));
const mapKeyValueDataTypesCache = memoizeByText((value: string) => computeMapKeyValueDataTypes(value));
const timeZoneOfCache = memoizeByText((value: DataType) => computeTimeZoneOf(value));
const dateTime64PrecisionOfCache = memoizeByText((value: DataType) => computeDateTime64PrecisionOf(value));
const isNullableValueTypeCache = memoizeByText((value: string) => computeIsNullableValueType(value));
const containsBFloat16TypeCache = memoizeByText((type: DataType) => computeContainsBFloat16Type(type));
const isLowCardinalityDataTypeCache = memoizeByText((value: string) => computeIsLowCardinalityDataType(value));
const isTimeSeriesGridFunctionCache = memoizeByText((name: string) => computeIsTimeSeriesGridFunction(name));

export const DATA_TYPES = [
  'UInt8',
  'UInt16',
  'UInt32',
  'UInt64',
  'UInt128',
  'UInt256',
  'UInt512',
  'Int8',
  'Int16',
  'Int32',
  'Int64',
  'Int128',
  'Int256',
  'Int512',
  'Float32',
  'Float64',
  'BFloat16',
  'Date',
  'Date32',
  'DateTime',
  'DateTime64',
  'Time',
  'UUID',
  'IPv4',
  'IPv6',
  'String',
  'JSON',
  'Dynamic',
  'Bool',
  'Nothing',
  ...INTERVAL_KINDS.map((kind): IntervalDataType => `Interval${kind}`),
] as const;

export type BaseDataType =
  | (typeof DATA_TYPES)[number]
  | DecimalBaseDataType
  | FixedStringDataType
  | EnumTypeName
  | 'Tuple'
  | 'Map'
  | 'Variant'
  | 'Time64'
  | 'AggregateFunction';
export type DateTimeDataType = `DateTime('${string}')`;
export type DateTime64Precision = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type DateTime64DataType =
  | `DateTime64(${DateTime64Precision})`
  | `DateTime64(${DateTime64Precision}, '${string}')`;
export type Time64DataType = `Time64(${DateTime64Precision})`;
export type DecimalDataType =
  | `Decimal(${number}, ${number})`
  | `Decimal(${number},${number})`
  | `Decimal32(${number})`
  | `Decimal64(${number})`
  | `Decimal128(${number})`
  | `Decimal256(${number})`
  | `Decimal512(${number})`;
export type ScalarDataType =
  | Exclude<BaseDataType, DecimalBaseDataType | EnumTypeName | 'Tuple' | 'Map'>
  | DateTimeDataType
  | DateTime64DataType
  | Time64DataType
  | DecimalDataType
  | EnumDataType;
export type JsonParameterizedDataType = `JSON(${string})`;
export type JSONDataType = 'JSON' | JsonParameterizedDataType;
export type NullableDataType = `Nullable(${ScalarDataType | JsonParameterizedDataType | TupleDataType})`;
export type LowCardinalityBaseDataType = Exclude<ScalarDataType, DateTime64DataType | Time64DataType | DecimalDataType | 'Nothing'>;
export type LowCardinalityElementDataType =
  | LowCardinalityBaseDataType
  | `Nullable(${LowCardinalityBaseDataType})`;
export type LowCardinalityDataType = `LowCardinality(${LowCardinalityElementDataType})`;
export type ArrayDataType = `Array(${string})` | GeoArrayDataType;
export type TupleDataType = `Tuple(${string})` | 'Point';
export type MapDataType = `Map(${string})`;
export type VariantDataType = `Variant(${string})` | 'Geometry';
declare const simpleAggregateFunctionBrand: unique symbol;
export type SimpleAggregateFunctionDataType = string & { readonly [simpleAggregateFunctionBrand]: true };
declare const aggregateFunctionBrand: unique symbol;
export type AggregateFunctionDataType = string & { readonly [aggregateFunctionBrand]: true };
export type DataType = ScalarDataType | JsonParameterizedDataType | NullableDataType | LowCardinalityDataType | ArrayDataType | TupleDataType | MapDataType |
  VariantDataType | GeoDataType | SimpleAggregateFunctionDataType | AggregateFunctionDataType;

export class DynamicValue {
  readonly __clickhouse_dynamic_value__ = true;
  constructor(readonly type: DataType | DynamicIntegerType, readonly value: unknown) {}
}

export type DynamicIntegerType = 'UInt128' | 'UInt256' | 'UInt512' | 'Int128' | 'Int256' | 'Int512';

export type ColumnValue = string | number | bigint | boolean | null | Uint8Array | readonly ColumnValue[] | JsonObject | DynamicValue;

export interface TupleFieldDefinition {
  readonly name?: string;
  readonly type: DataType;
}

export interface SimpleAggregateFunctionInfo {
  readonly functionName: string;
  readonly argumentType: DataType;
}

export interface AggregateFunctionInfo {
  readonly functionName: string;
  readonly version?: 0 | 1;
  readonly argumentTypes: readonly DataType[];
  readonly parameters?: readonly AggregateFunctionParameter[];
  /** Set for the functions of `aggregates/registry.ts`, which handles their states. */
  readonly instance?: AggregateInstance;
}
export type CompressionCodec =
  | { readonly method: 'NONE' }
  | { readonly method: 'ZSTD'; readonly level: number };

export type ColumnDefaultKind = 'DEFAULT' | 'MATERIALIZED' | 'ALIAS';

export interface ExactNumericLiteral {
  readonly kind: 'exactNumericLiteral';
  readonly text: string;
}

export function exactNumericLiteral(text: string): ExactNumericLiteral {
  return { kind: 'exactNumericLiteral', text };
}

export function isExactNumericLiteral(value: unknown): value is ExactNumericLiteral {
  return typeof value === 'object' && value !== null &&
    (value as ExactNumericLiteral).kind === 'exactNumericLiteral' &&
    typeof (value as ExactNumericLiteral).text === 'string';
}

export function isDynamicValue(value: unknown): value is DynamicValue {
  return typeof value === 'object' && value !== null &&
    (value as { readonly __clickhouse_dynamic_value__?: unknown }).__clickhouse_dynamic_value__ === true &&
    typeof (value as { readonly type?: unknown }).type === 'string' &&
    'value' in value;
}

export function isDynamicIntegerType(value: string): value is DynamicIntegerType {
  return /^(?:U?Int)(?:128|256|512)$/.test(value);
}

export interface ColumnDefinition {
  readonly name: string;
  readonly type: DataType;
  readonly codec?: CompressionCodec;
  readonly codecExplicit?: true;
  readonly defaultKind?: ColumnDefaultKind;
  readonly defaultExpression?: string;
  readonly storageName?: string;
  /** An EPHEMERAL column: `defaultKind` is ALIAS, so nothing is stored, but INSERT accepts values for other defaults. */
  readonly ephemeral?: true;
  readonly comment?: string;
  /** The codecs of the CODEC clause as the server shows them. The storage may use another codec. */
  readonly codecText?: string;
  readonly ttlExpression?: string;
  readonly settings?: readonly TableSetting[];
  readonly statistics?: string;
}

export type TableEngine =
  | 'MergeTree'
  | 'ReplacingMergeTree'
  | 'SummingMergeTree'
  | 'CollapsingMergeTree'
  | 'VersionedCollapsingMergeTree'
  | 'CoalescingMergeTree'
  | 'AggregatingMergeTree'
  | 'ReplicatedMergeTree'
  | 'Join'
  | 'Set'
  | 'Dictionary'
  | 'Distributed'
  | 'Merge'
  | 'Null'
  | 'Alias'
  | 'GenerateRandom'
  | 'Log'
  | 'TinyLog'
  | 'StripeLog'
  | 'Buffer'
  | 'Memory';

export interface GenerateRandomTableDefinition {
  readonly arguments: readonly string[];
  readonly settings?: {
    readonly nullRatio?: number;
    readonly maxJsonDepth?: number;
    readonly maxJsonKeys?: number;
  };
  readonly implicitSeed?: string;
}

export interface MergeTableDefinition {
  readonly database: string;
  readonly databaseRegexp?: true;
  readonly tableRegexp: string;
}

export interface AliasTableDefinition {
  readonly arguments: readonly string[];
  readonly database: string;
}

export type DictionaryLayout = 'HASHED' | 'HASHED_ARRAY' | 'FLAT' | 'COMPLEX_KEY_HASHED' | 'COMPLEX_KEY_HASHED_ARRAY' |
  'RANGE_HASHED' | 'COMPLEX_KEY_RANGE_HASHED';

export interface DictionaryDefinition {
  readonly keys: readonly string[];
  readonly source: {
    readonly table?: string;
    readonly database?: string;
    readonly query?: string;
    readonly resolvedDatabase?: string;
  };
  readonly layout: DictionaryLayout;
  readonly layoutParameters?: Readonly<Record<string, number | string>>;
  readonly range?: { readonly min: string; readonly max: string };
  readonly hierarchical?: string;
  readonly injective?: readonly string[];
  readonly lifetime: { readonly min: number; readonly max: number };
  readonly definer: string;
}

export interface JoinTableDefinition {
  readonly strictness: 'ANY' | 'ALL' | 'SEMI' | 'ANTI';
  readonly type: 'INNER' | 'LEFT' | 'RIGHT' | 'FULL';
  readonly keys: readonly string[];
  readonly useNulls?: boolean;
  readonly takeLastRow?: boolean;
  readonly persistent?: boolean;
}

/** The destination of a Buffer table and the limits that decide when its rows move there. */
export interface BufferTableDefinition {
  readonly database: string;
  readonly table: string;
  readonly layers: number;
  readonly minimum: BufferLimits;
  readonly maximum: BufferLimits;
  /** The limits for flushes in the background, of which the user has given the first `flushArguments`. */
  readonly flush?: BufferLimits;
  readonly flushArguments?: number;
}

export interface BufferLimits {
  readonly seconds: number;
  readonly rows: number;
  readonly bytes: number;
}

export type PartitionExpression =
  | { readonly kind: 'column'; readonly column: string }
  | { readonly kind: 'toDate'; readonly column: string }
  | { readonly kind: 'toYYYYMM'; readonly column: string }
  | { readonly kind: 'expression'; readonly column: string; readonly expression: string; readonly tuple?: true };

export type PartitionValue =
  | string | number | bigint | boolean | Uint8Array | null | ExactNumericLiteral
  | readonly PartitionValue[];

export interface SkippingIndexDefinition {
  readonly name: string;
  readonly column: string;
  readonly granularity: number;
  readonly type?: 'minmax' | 'set' | 'bloom_filter' | 'text' | 'tokenbf_v1' | 'ngrambf_v1' | 'sparse_grams';
  readonly parameter?: number;
  readonly expression?: string;
  readonly textBloom?: {
    readonly tokenizer: TextTokenizer;
    readonly sizeBytes: number;
    readonly hashFunctions: number;
    readonly seed: number;
  };
  readonly textTokenizer?: TextTokenizer;
  readonly textTokenizerSql?: string;
  readonly textPreprocessor?: string;
  readonly textPostprocessor?: string;
  readonly textDictionaryBlockSize?: number;
  readonly textPostingListBlockSize?: number;
  /** The expression and the type as the user wrote them. */
  readonly expressionSql?: string;
  readonly typeSql?: string;
}

export type MinMaxIndexDefinition = SkippingIndexDefinition;

export interface TableTtlRule {
  readonly expression: string;
  readonly condition?: string;
}

export interface KeyExpressionDefinition {
  readonly column: string;
  readonly expression: string;
}

export interface TableDefinition {
  readonly database: string;
  readonly name: string;
  readonly columns: readonly ColumnDefinition[];
  readonly orderBy: readonly string[];
  readonly primaryKey?: readonly string[];
  readonly keyExpressions?: readonly KeyExpressionDefinition[];
  readonly samplingKey?: string;
  readonly partitionBy?: PartitionExpression;
  readonly indexGranularity: number;
  readonly nonReplicatedDeduplicationWindow?: number;
  readonly mergeWithTtlTimeout?: number;
  readonly materializeTtlRecalculateOnly?: boolean;
  readonly ttlOnlyDropParts?: boolean;
  readonly skipIndexes?: readonly MinMaxIndexDefinition[];
  readonly ttlRules?: readonly TableTtlRule[];
  readonly engine?: TableEngine;
  readonly joinTable?: JoinTableDefinition;
  readonly setPersistent?: boolean;
  readonly dictionary?: DictionaryDefinition;
  readonly mergeTable?: MergeTableDefinition;
  readonly aliasTable?: AliasTableDefinition;
  readonly randomTable?: GenerateRandomTableDefinition;
  readonly bufferTable?: BufferTableDefinition;
  readonly replicationPath?: string;
  readonly replicaName?: string;
  readonly clusterName?: string;
  readonly remoteDatabase?: string;
  readonly remoteTable?: string;
  readonly shardingKey?: string;
  readonly versionColumn?: string;
  readonly deletedColumn?: string;
  readonly summingColumns?: readonly string[];
  readonly signColumn?: string;
  readonly coalescingColumns?: readonly string[];
  readonly minRowsToKeep?: number;
  readonly maxRowsToKeep?: number;
  readonly description?: TableDescription;
}

export interface PartMetadata {
  readonly formatVersion: 1 | 2 | 3 | 4 | 5;
  readonly name: string;
  readonly uuid?: string;
  readonly rows: number;
  readonly createdAt: string;
  readonly columns: readonly string[];
  readonly partitionId: string;
  readonly partition?: string;
  readonly partitionName?: string;
  readonly minBlockNumber?: number;
  readonly maxBlockNumber?: number;
  readonly level?: number;
  readonly dataVersion?: number;
  readonly appliedMutationCutoff?: number;
  readonly groupedTtl?: GroupedTtl;
  readonly primaryKeyMax?: {
    readonly column: string;
    readonly type: DataType;
    readonly value: string;
  };
  readonly primaryKeyFloatOrder?: {
    readonly column: string;
    readonly type: 'Float32' | 'Float64' | 'BFloat16';
  };
}

export interface TableMetadata extends TableDefinition {
  readonly formatVersion: 15;
  readonly primaryKey: readonly string[];
  readonly engine: TableEngine;
  readonly skipIndexes: readonly MinMaxIndexDefinition[];
  readonly nonReplicatedDeduplicationWindow: number;
  readonly ttlUnmaterializedParts?: readonly string[];
  readonly nonReplicatedDeduplicationWindowExplicit?: true;
  /** How often ALTER TABLE has changed what the replicas of the table share. */
  readonly definitionVersion?: number;
}

export function isDataType(value: string): value is DataType {
  return isDataTypeCache(value);
}

function computeIsDataType(value: string): boolean {
  if (
    isScalarDataType(value) || isDateTime64DataType(value) || time64PrecisionOf(value) !== undefined ||
    decimalTypeInfo(value) !== undefined || isEnumDataType(value) || isGeoDataType(value)
  ) return true;
  const jsonOptions = parseJsonDataTypeOptions(value);
  if (jsonOptions !== undefined) {
    return jsonOptions.typedPaths.every((hint) => isDataType(hint.type) && !containsBFloat16Type(hint.type));
  }
  const simpleAggregateFunctionMatch = /^SimpleAggregateFunction\(([\s\S]*)\)$/.exec(value);
  if (simpleAggregateFunctionMatch !== null) {
    const arguments_ = splitTupleArguments(simpleAggregateFunctionMatch[1] ?? '');
    const functionName = arguments_?.[0];
    const argumentType = arguments_?.[1];
    return arguments_?.length === 2 && functionName !== undefined &&
      isSimpleAggregateFunctionName(functionName) && argumentType !== undefined && isDataType(argumentType) &&
      !isSimpleAggregateFunctionDataType(argumentType) && !isAggregateFunctionDataType(argumentType);
  }
  if (/^AggregateFunction\([\s\S]*\)$/.test(value)) return aggregateFunctionInfo(value) !== undefined;
  const lowCardinalityMatch = /^LowCardinality\((.+)\)$/.exec(value);
  if (lowCardinalityMatch !== null) return isLowCardinalityElementType(lowCardinalityMatch[1] ?? '');
  const arrayMatch = /^Array\((.+)\)$/.exec(value);
  if (arrayMatch !== null) {
    const nestedType = arrayMatch[1] ?? '';
    return isDataType(nestedType);
  }
  const tupleMatch = /^Tuple\(([\s\S]*)\)$/.exec(value);
  if (tupleMatch !== null) {
    const fields = parseTupleFields(tupleMatch[1] ?? '');
    if (fields === undefined) return false;
    if (fields.length === 0) return true;
    const named = fields[0]?.name !== undefined;
    return fields.every((field) => field.type !== undefined && isDataType(field.type)) &&
      fields.every((field) => (field.name !== undefined) === named) &&
      (named ? new Set(fields.map((field) => field.name)).size === fields.length : true);
  }
  const mapMatch = /^Map\(([\s\S]*)\)$/.exec(value);
  if (mapMatch !== null) {
    const types = splitTupleArguments(mapMatch[1] ?? '');
    const keyType = types?.[0];
    const valueType = types?.[1];
    return types?.length === 2 && keyType !== undefined && valueType !== undefined &&
      isDataType(keyType) && !isNullableValueType(keyType) && isDataType(valueType);
  }
  if (isVariantDataType(value)) {
    try { return variantDataTypes(value).length > 0; } catch { return false; }
  }
  const match = /^Nullable\((.+)\)$/.exec(value);
  const nestedType = match?.[1] ?? '';
  return match !== null && (
    isScalarDataType(nestedType) ||
    isJsonDataType(nestedType) ||
    isDateTime64DataType(nestedType) ||
    time64PrecisionOf(nestedType) !== undefined ||
    (isTupleDataType(nestedType) && isDataType(nestedType)) ||
    decimalTypeInfo(nestedType) !== undefined
  );
}

export function isNullableDataType(value: DataType): value is NullableDataType {
  return value.startsWith('Nullable(');
}

export function isJsonDataType(value: DataType | string): value is JSONDataType {
  const options = parseJsonDataTypeOptions(value);
  return options !== undefined && options.typedPaths.every((hint) =>
    isDataType(hint.type) && !containsBFloat16Type(hint.type));
}

export function containsBFloat16Type(type: DataType): boolean {
  return containsBFloat16TypeCache(type);
}

function computeContainsBFloat16Type(type: DataType): boolean {
  if (type === 'BFloat16') return true;
  if (isNullableDataType(type)) return containsBFloat16Type(type.slice(9, -1) as DataType);
  if (isLowCardinalityDataType(type)) return containsBFloat16Type(lowCardinalityElementDataType(type));
  if (isArrayDataType(type)) return containsBFloat16Type(arrayElementDataType(type));
  if (isTupleDataType(type)) return tupleFields(type).some((field) => containsBFloat16Type(field.type));
  if (isMapDataType(type)) return mapKeyValueDataTypes(type).some(containsBFloat16Type);
  if (isVariantDataType(type)) return variantDataTypes(type).some(containsBFloat16Type);
  const simple = simpleAggregateFunctionInfo(type);
  if (simple !== undefined) return containsBFloat16Type(simple.argumentType);
  const aggregate = aggregateFunctionInfo(type);
  return aggregate?.argumentTypes.some(containsBFloat16Type) ?? false;
}

export function jsonPathDataType(value: DataType | string, path: string): DataType | undefined {
  if (!isJsonDataType(value)) return undefined;
  const type = jsonDataTypePathType(value, path);
  if (type !== undefined && isDataType(type)) return type;
  let separator = path.lastIndexOf('.');
  while (separator >= 0) {
    const parent = jsonDataTypePathType(value, path.slice(0, separator));
    const nested = parent?.startsWith('Nullable(') ? parent.slice(9, -1) : parent;
    if (nested !== undefined && isJsonDataType(nested)) return jsonPathDataType(nested, path.slice(separator + 1));
    if (separator === 0) break;
    separator = path.lastIndexOf('.', separator - 1);
  }
  return undefined;
}

export function isNullableValueType(value: DataType | string | undefined): boolean {
  return value === undefined ? computeIsNullableValueType(undefined) : isNullableValueTypeCache(value);
}

function computeIsNullableValueType(value: DataType | string | undefined): boolean {
  if (value === undefined) return false;
  const simpleAggregate = simpleAggregateFunctionInfo(value);
  if (simpleAggregate !== undefined) return isNullableValueType(simpleAggregate.argumentType);
  if (isAggregateFunctionDataType(value)) return false;
  if (value.startsWith('Nullable(')) return true;
  if (!isLowCardinalityDataType(value)) return false;
  return isNullableDataType(lowCardinalityElementDataType(value));
}

export function isLowCardinalityDataType(value: DataType | string): value is LowCardinalityDataType {
  return isLowCardinalityDataTypeCache(value);
}

function computeIsLowCardinalityDataType(value: DataType | string): boolean {
  return value.startsWith('LowCardinality(') && value.endsWith(')');
}

export function lowCardinalityElementDataType(value: LowCardinalityDataType | string): LowCardinalityElementDataType {
  const match = /^LowCardinality\((.+)\)$/.exec(value);
  const elementType = match?.[1] ?? '';
  if (!isLowCardinalityElementType(elementType)) throw new Error(`Invalid LowCardinality data type ${value}`);
  return elementType;
}

export function lowCardinalityDataType(elementType: LowCardinalityElementDataType): LowCardinalityDataType {
  const type = `LowCardinality(${elementType})`;
  if (!isDataType(type)) throw new Error(`Invalid LowCardinality data type ${type}`);
  return type as LowCardinalityDataType;
}

export function isArrayDataType(value: DataType | string): value is ArrayDataType {
  return value.startsWith('Array(') && value.endsWith(')') || isGeoArrayDataType(value);
}

export function isTupleDataType(value: DataType | string): value is TupleDataType {
  return value.startsWith('Tuple(') && value.endsWith(')') || value === 'Point';
}

export function isMapDataType(value: DataType | string): value is MapDataType {
  return value.startsWith('Map(') && value.endsWith(')');
}

export function isVariantDataType(value: DataType | string): value is VariantDataType {
  return value.startsWith('Variant(') && value.endsWith(')') || value === 'Geometry';
}

export function variantDataTypes(value: VariantDataType | string): readonly DataType[] {
  return variantDataTypesCache(value);
}

function computeVariantDataTypes(value: VariantDataType | string): readonly DataType[] {
  if (value === 'Geometry') return GEOMETRY_VARIANTS;
  if (!isVariantDataType(value)) throw new Error(`Invalid Variant type ${value}`);
  const types = splitTupleArguments(value.slice('Variant('.length, -1));
  if (types === undefined || types.some((type) => !isDataType(type) || type === 'Dynamic' ||
      isVariantDataType(type) || isNullableValueType(type))) throw new Error(`Invalid Variant type ${value}`);
  const variants = [...new Set(types.filter((type) => type !== 'Nothing'))].sort();
  if (variants.length === 0 || variants.length > 254) throw new Error(`Invalid Variant type ${value}`);
  return variants as DataType[];
}

export function variantDataType(types: readonly DataType[]): VariantDataType {
  const flattened = types.flatMap((type) => isVariantDataType(type) ? variantDataTypes(type) : [type]);
  const candidate = `Variant(${flattened.join(', ')})`;
  return `Variant(${variantDataTypes(candidate).join(', ')})`;
}

export function arrayElementDataType(value: ArrayDataType): DataType {
  const elementType = geoTypeLayout(value).slice('Array('.length, -1);
  if (!isDataType(elementType)) {
    throw new Error(`Invalid array element type in ${value}`);
  }
  return elementType;
}

export function mapKeyValueDataTypes(value: MapDataType | string): readonly [DataType, DataType] {
  return mapKeyValueDataTypesCache(value);
}

function computeMapKeyValueDataTypes(value: MapDataType | string): readonly [DataType, DataType] {
  const match = /^Map\(([\s\S]*)\)$/.exec(value);
  const types = match === null ? undefined : splitTupleArguments(match[1] ?? '');
  const keyType = types?.[0];
  const valueType = types?.[1];
  if (
    types?.length !== 2 || keyType === undefined || valueType === undefined ||
    !isDataType(keyType) || isNullableValueType(keyType) || !isDataType(valueType)
  ) {
    throw new Error(`Invalid Map data type ${value}`);
  }
  return [keyType, valueType];
}

export function mapDataType(keyType: DataType, valueType: DataType): MapDataType {
  if (isNullableValueType(keyType)) throw new Error('Map key type cannot be Nullable');
  const type = `Map(${keyType}, ${valueType})`;
  if (!isDataType(type)) throw new Error(`Invalid Map data type ${type}`);
  return type as MapDataType;
}

export function tupleFields(value: TupleDataType | string): readonly TupleFieldDefinition[] {
  return tupleFieldsCache(value);
}

function computeTupleFields(value: TupleDataType | string): readonly TupleFieldDefinition[] {
  const match = /^Tuple\(([\s\S]*)\)$/.exec(geoTypeLayout(value));
  if (match === null) throw new Error(`Invalid Tuple data type ${value}`);
  const fields = parseTupleFields(match[1] ?? '');
  if (
    fields === undefined ||
    fields.some((field) => !isDataType(field.type)) ||
    fields.some((field) => (field.name !== undefined) !== (fields[0]?.name !== undefined)) ||
    (fields[0]?.name !== undefined && new Set(fields.map((field) => field.name)).size !== fields.length)
  ) {
    throw new Error(`Invalid Tuple data type ${value}`);
  }
  return fields;
}

/** Whether two types differ at most in the names of geometric types, so their values have the same layout. */
export function sameDataTypeLayout(left: DataType, right: DataType): boolean {
  if (left === right) return true;
  if (isArrayDataType(left)) {
    return isArrayDataType(right) && sameDataTypeLayout(arrayElementDataType(left), arrayElementDataType(right));
  }
  if (isTupleDataType(left)) {
    if (!isTupleDataType(right)) return false;
    const fields = tupleFields(left);
    const others = tupleFields(right);
    return fields.length === others.length && fields.every((field, index) =>
      field.name === others[index]!.name && sameDataTypeLayout(field.type, others[index]!.type));
  }
  if (isMapDataType(left)) {
    if (!isMapDataType(right)) return false;
    const types = mapKeyValueDataTypes(right);
    return mapKeyValueDataTypes(left).every((type, index) => sameDataTypeLayout(type, types[index]!));
  }
  return false;
}

export function tupleDataType(fields: readonly TupleFieldDefinition[]): TupleDataType {
  if (fields.length === 0) return 'Tuple()' as TupleDataType;
  const hasNames = fields[0]?.name !== undefined;
  if (fields.some((field) => (field.name !== undefined) !== hasNames)) {
    throw new Error('Tuple elements must either all have names or all be unnamed');
  }
  const type = `Tuple(${fields.map((field) =>
    field.name === undefined ? field.type : `${quoteName(field.name)} ${field.type}`,
  ).join(', ')})`;
  if (!isDataType(type)) throw new Error(`Invalid Tuple data type ${type}`);
  return type as TupleDataType;
}

export function baseDataType(value: DataType): BaseDataType {
  return baseDataTypeCache(value);
}

function computeBaseDataType(value: DataType): BaseDataType {
  const simpleAggregate = simpleAggregateFunctionInfo(value);
  if (simpleAggregate !== undefined) return baseDataType(simpleAggregate.argumentType);
  if (isAggregateFunctionDataType(value)) return 'AggregateFunction';
  const elementType = isLowCardinalityDataType(value) ? lowCardinalityElementDataType(value) : value;
  const scalar = isNullableDataType(elementType) ? elementType.slice(9, -1) : elementType;
  if (isArrayDataType(scalar)) {
    throw new Error(`Array type ${value} does not have a scalar base type`);
  }
  // Intervals are stored, sent and printed as Int64.
  if (isIntervalDataType(scalar)) return 'Int64';
  if (isTupleDataType(scalar)) return 'Tuple' as BaseDataType;
  if (isMapDataType(scalar)) return 'Map' as BaseDataType;
  if (isVariantDataType(scalar)) return 'Variant' as BaseDataType;
  if (isJsonDataType(scalar)) return 'JSON';
  if (scalar.startsWith('DateTime(')) return 'DateTime';
  if (scalar.startsWith('DateTime64(')) return 'DateTime64';
  if (scalar.startsWith('Time64(')) return 'Time64';
  const enumInfo = enumTypeInfo(scalar);
  if (enumInfo !== undefined) return enumInfo.name;
  const decimalInfo = decimalTypeInfo(scalar);
  if (decimalInfo !== undefined) return decimalInfo.typeName;
  return scalar as BaseDataType;
}

export function simpleAggregateFunctionInfo(value: DataType | string): SimpleAggregateFunctionInfo | undefined {
  return simpleAggregateFunctionInfoCache(value);
}

function computeSimpleAggregateFunctionInfo(value: DataType | string): SimpleAggregateFunctionInfo | undefined {
  const match = /^SimpleAggregateFunction\(([\s\S]*)\)$/.exec(value);
  if (match === null) return undefined;
  const arguments_ = splitTupleArguments(match[1] ?? '');
  const rawFunctionName = arguments_?.[0];
  const functionName = rawFunctionName === undefined ? undefined : normalizeAggregateFunctionAlias(rawFunctionName);
  const argumentType = arguments_?.[1];
  if (arguments_?.length !== 2 || functionName === undefined || argumentType === undefined ||
      !isSimpleAggregateFunctionName(functionName) || !isDataType(argumentType)) return undefined;
  if (/^(?:groupbit(?:and|or|xor)|sumwithoverflow|grouparrayarray|timeseriesgrouparray)$/i.test(functionName) &&
      !isValidAggregateFunctionSignature(functionName, [argumentType])) return undefined;
  return { functionName: functionName.toLowerCase(), argumentType };
}

export function isSimpleAggregateFunctionDataType(value: DataType | string): value is SimpleAggregateFunctionDataType {
  return simpleAggregateFunctionInfo(value) !== undefined;
}

export function simpleAggregateFunctionDataType(
  functionName: string,
  argumentType: DataType,
): SimpleAggregateFunctionDataType {
  functionName = normalizeAggregateFunctionAlias(functionName);
  if (!isSimpleAggregateFunctionName(functionName)) {
    if (registeredAggregate(functionName) === undefined && !isAggregateFunctionName(functionName)) {
      throw new ClickHouseError('UNKNOWN_AGGREGATE_FUNCTION', `Unknown aggregate function ${functionName}`);
    }
    const name = registeredAggregate(functionName)?.definition?.name ?? aggregateFunctionDisplayName(functionName.toLowerCase());
    throw new ClickHouseError('BAD_ARGUMENTS', `Unsupported aggregate function ${name}, supported functions are ` +
      'any,any_respect_nulls,anyLast,anyLast_respect_nulls,min,max,sum,sumWithOverflow,groupBitAnd,groupBitOr,groupBitXor,sumMap,' +
      'minMap,maxMap,groupArrayArray,groupArrayLastArray,groupUniqArrayArray,groupUniqArrayArrayMap,sumMappedArrays,' +
      'minMappedArrays,maxMappedArrays,timeSeriesGroupArray');
  }
  if (!isDataType(argumentType) || isSimpleAggregateFunctionDataType(argumentType) ||
      isAggregateFunctionDataType(argumentType)) {
    throw new Error(`Unsupported argument type ${argumentType} for SimpleAggregateFunction(${functionName})`);
  }
  if (/^(?:groupbit(?:and|or|xor)|sumwithoverflow|grouparrayarray)$/i.test(functionName) &&
      !isValidAggregateFunctionSignature(functionName, [argumentType])) {
    throw new Error(`Unsupported argument type ${argumentType} for SimpleAggregateFunction(${functionName})`);
  }
  const bitwiseName: Record<string, string> = {
    groupbitand: 'groupBitAnd', groupbitor: 'groupBitOr', groupbitxor: 'groupBitXor',
    grouparrayarray: 'groupArrayArray', timeseriesgrouparray: 'timeSeriesGroupArray', sumwithoverflow: 'sumWithOverflow',
    anylast_respect_nulls: 'anyLast_respect_nulls', summap: 'sumMap', minmap: 'minMap', maxmap: 'maxMap',
    summappedarrays: 'sumMap', minmappedarrays: 'minMap', maxmappedarrays: 'maxMap',
  };
  return `SimpleAggregateFunction(${bitwiseName[functionName.toLowerCase()] ?? functionName}, ${argumentType})` as SimpleAggregateFunctionDataType;
}

function isSimpleAggregateFunctionName(value: string): boolean {
  const name = normalizeAggregateFunctionAlias(value);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
    ['any', 'anylast', 'max', 'min', 'sum', 'sumwithoverflow', 'groupbitand', 'groupbitor', 'groupbitxor', 'grouparrayarray', 'timeseriesgrouparray',
      'any_respect_nulls', 'anylast_respect_nulls', 'summap', 'minmap', 'maxmap', 'summappedarrays', 'minmappedarrays',
      'maxmappedarrays'].includes(name.toLowerCase());
}

export function aggregateFunctionInfo(value: DataType | string): AggregateFunctionInfo | undefined {
  return aggregateFunctionInfoCache(value);
}

function computeAggregateFunctionInfo(value: DataType | string): AggregateFunctionInfo | undefined {
  if (!value.startsWith('AggregateFunction(')) return undefined;
  const registered = registeredStateInfo(value);
  if (registered !== undefined) return registered ?? undefined;
  const match = /^AggregateFunction\(([\s\S]*)\)$/.exec(value);
  if (match === null) return undefined;
  let parts = splitTupleArguments(match[1] ?? '');
  let version: 0 | 1 = 0;
  if (parts?.[0] === '1') { version = 1; parts = parts.slice(1); }
  const declaration = parts?.[0];
  const parsed = declaration === undefined ? undefined : /^([A-Za-z_][A-Za-z0-9_]*)(?:\(([\s\S]*)\))?$/.exec(declaration);
  const functionName = parsed?.[1] === undefined ? undefined : normalizeAggregateFunctionAlias(parsed[1]);
  let parameters: AggregateFunctionParameter[] | undefined;
  const underlyingName = aggregateBaseName(functionName ?? '');
  if (parsed?.[2] !== undefined && (isTimeSeriesGridFunction(conditionalAggregateBase(underlyingName) ?? underlyingName) || ['grouparrayinsertat', 'groupconcat', 'windowfunnel', 'sequencematch', 'sequencecount', 'sequencematchevents', 'argandmin', 'argandmax', 'groupnumericindexedvector'].includes(conditionalAggregateBase(underlyingName) ?? underlyingName))) {
    parameters = parseAggregateParameterList(parsed[2]);
    if (parameters === undefined) return undefined;
  } else if (parsed?.[2] !== undefined) {
    const tokens = parsed[2].split(',').map((token) => token.trim());
    const base = conditionalAggregateBase(underlyingName) ?? underlyingName;
    const counts = (base === 'topk' || base === 'topkweighted') && tokens.at(-1) === "'counts'";
    if (counts) tokens.pop();
    if (tokens.some((token) => !/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(token))) return undefined;
    try {
      parameters = isGKQuantileFunction(base) ? tokens.map((token, index) => index === 0 ? BigInt(token) : Number(token))
        : (base === 'uniqupto' && /[.eE]/.test(tokens[0] ?? '') || isExactQuantileFunction(base) || isWeightedQuantileFunction(base) || isReservoirQuantileFunction(base) || isTDigestQuantileFunction(base) || isTimingQuantileFunction(base) || isDeterministicQuantileFunction(base) || isDDQuantileFunction(base) || isBFloat16QuantileFunction(base) || isPrometheusHistogramQuantileFunction(base))
          ? tokens.map(Number) : tokens.map((token) => BigInt(token));
    } catch { return undefined; }
    if (counts) parameters.push('counts');
  }
  if (parts === undefined || functionName === undefined || !isAggregateFunctionName(functionName) ||
      !validAggregateFunctionParameters(functionName, parameters)) return undefined;
  const argumentTypes = parts.slice(1);
  if (!argumentTypes.every((argumentType) => isDataType(argumentType))) return undefined;
  if (!isValidAggregateFunctionSignature(functionName, argumentTypes)) return undefined;
  const nested = nestedAggregateInfo({ functionName, argumentTypes });
  if (!validSequencePattern(nested, parameters)) return undefined;
  const gridName = conditionalAggregateBase(nested.functionName) ?? nested.functionName;
  if (isTimeSeriesGridFunction(gridName)) {
    try { if (timeSeriesGridLayout(gridName, conditionalAggregateBase(nested.functionName) === undefined ? nested.argumentTypes : nested.argumentTypes.slice(0, -1), parameters) === undefined) return undefined; }
    catch { return undefined; }
  }
  if ((conditionalAggregateBase(nested.functionName) ?? nested.functionName) === 'grouparrayinsertat' && parameters?.[0] != null) {
    try { normalizeAggregateParameter(nested.argumentTypes[0]!, parameters[0]); } catch { return undefined; }
  }
  const base = conditionalAggregateBase(nested.functionName) ?? nested.functionName;
  const legacyMap = legacyMapAggregateTypes(base, conditionalAggregateBase(nested.functionName) === undefined
    ? nested.argumentTypes : nested.argumentTypes.slice(0, -1)) !== undefined;
  const versioned = base === 'uniq' || legacyMap || isDeterministicQuantileFunction(base) ||
    ['and', 'or', 'xor'].includes(bitmapAggregateOperation(base) ?? '');
  if (version === 1 && !versioned) return undefined;
  return { functionName: canonicalAggregateFunctionName(functionName), argumentTypes,
    ...(versioned ? { version } : {}),
    ...(parameters === undefined ? {} : { parameters }) };
}

export function isAggregateFunctionDataType(value: DataType | string): value is AggregateFunctionDataType {
  return aggregateFunctionInfo(value) !== undefined;
}

export function aggregateFunctionDataType(
  functionName: string,
  argumentTypes: readonly DataType[],
  parameters?: readonly AggregateFunctionParameter[],
  version?: 0 | 1,
): AggregateFunctionDataType {
  const registered = registeredStateType(functionName, argumentTypes, parameters, version);
  if (registered !== undefined) return registered as AggregateFunctionDataType;
  functionName = normalizeAggregateFunctionAlias(functionName);
  if (functionName.startsWith('groupnumericindexedvector')) {
    const vector = nestedAggregateInfo({ functionName, argumentTypes });
    checkVectorAggregate(conditionalAggregateBase(vector.functionName) === undefined ? vector.argumentTypes : vector.argumentTypes.slice(0, -1), parameters);
  }
  if (/^timeseries(?:top|bottom|limit)kmasks/.test(functionName)) {
    const masks = nestedAggregateInfo({ functionName, argumentTypes });
    const base = conditionalAggregateBase(masks.functionName);
    const name = base ?? masks.functionName;
    if (isMasksFunction(name)) checkMasksArguments(name, base === undefined ? masks.argumentTypes : masks.argumentTypes.slice(0, -1));
  }
  if (!isAggregateFunctionName(functionName) || !validAggregateFunctionParameters(functionName, parameters) ||
      !isValidAggregateFunctionSignature(functionName, argumentTypes)) {
    const samples = ['UInt64', 'String', 'DateTime', 'Array(UInt64)', 'Array(String)', 'Tuple(UInt64, UInt64)', 'Map(String, UInt64)'] as DataType[];
    const hasArity = samples.some((type) => isValidAggregateFunctionSignature(functionName, argumentTypes.map(() => type)));
    if (isAggregateFunctionName(functionName) && validAggregateFunctionParameters(functionName, parameters)) {
      const name = canonicalAggregateFunctionName(functionName);
      if (hasArity) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal type${argumentTypes.length === 1 ? '' : 's'} ${argumentTypes.join(', ')} of argument${argumentTypes.length === 1 ? '' : 's'} for aggregate function ${name}`);
      }
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Aggregate function ${name} does not take ${argumentTypes.length} arguments`);
    }
    if (!isAggregateFunctionName(functionName)) throw new ClickHouseError('UNKNOWN_AGGREGATE_FUNCTION', `Unknown aggregate function ${functionName}`);
    throw new Error(`Unsupported AggregateFunction signature ${functionName}(${argumentTypes.join(', ')})`);
  }
  const nested = nestedAggregateInfo({ functionName, argumentTypes });
  if (!validSequencePattern(nested, parameters)) throw new Error('Invalid sequence pattern');
  const gridName = conditionalAggregateBase(nested.functionName) ?? nested.functionName;
  if (isTimeSeriesGridFunction(gridName) && timeSeriesGridLayout(gridName,
    conditionalAggregateBase(nested.functionName) === undefined ? nested.argumentTypes : nested.argumentTypes.slice(0, -1), parameters) === undefined) {
    throw new Error('Invalid time series grid');
  }
  if ((conditionalAggregateBase(nested.functionName) ?? nested.functionName) === 'grouparrayinsertat' && parameters?.[0] != null) {
    normalizeAggregateParameter(nested.argumentTypes[0]!, parameters[0]);
  }
  const displayParameters = isTimeSeriesGridFunction(gridName) ? parameters?.map((value) =>
    typeof value === 'boolean' ? BigInt(value) : value) : parameters;
  const canonicalName = aggregateFunctionDisplayName(canonicalAggregateFunctionName(functionName)) +
    (displayParameters === undefined || displayParameters.length === 0 ? '' : `(${displayParameters.map(formatAggregateParameter).join(', ')})`);
  const base = conditionalAggregateBase(nested.functionName) ?? nested.functionName;
  const versioned = base === 'uniq' || isDeterministicQuantileFunction(base) ||
    ['and', 'or', 'xor'].includes(bitmapAggregateOperation(base) ?? '') || legacyMapAggregateTypes(base,
    conditionalAggregateBase(nested.functionName) === undefined ? nested.argumentTypes : nested.argumentTypes.slice(0, -1)) !== undefined;
  if (version !== undefined && !versioned) throw new Error(`Unsupported aggregate state version for ${functionName}`);
  const prefix = versioned && (version ?? 1) === 1 ? '1, ' : '';
  const type = `AggregateFunction(${prefix}${canonicalName}${argumentTypes.length === 0 ? '' : `, ${argumentTypes.join(', ')}`})`;
  if (!isDataType(type)) throw new Error(`Invalid AggregateFunction data type ${type}`);
  return type as AggregateFunctionDataType;
}

function validAggregateFunctionParameters(name: string, parameters: readonly AggregateFunctionParameter[] | undefined): boolean {
  const canonical = canonicalAggregateFunctionName(aggregateBaseName(name));
  const base = conditionalAggregateBase(canonical) ?? canonical;
  if (isTimeSeriesGridFunction(base)) {
    const grid = parameters?.slice(0, 4);
    if (grid?.length !== 4 || !grid.every((value) => typeof value === 'bigint' || typeof value === 'boolean' || isAggregateDecimalParameter(value) ||
      typeof value === 'number' && Number.isFinite(value) || typeof value === 'string')) return false;
    if (base !== 'timeseriespredictlineartogrid') return parameters?.length === 4;
    try { return parameters?.length === 5 && timeSeriesGridPredictionOffset(parameters[4]) !== undefined; }
    catch { return false; }
  }
  if (isSequenceFunction(base)) return parameters?.length === 1 && typeof parameters[0] === 'string';
  if (base === 'windowfunnel') {
    const window = parameters?.[0];
    const modes = parameters?.slice(1) ?? [];
    return typeof window === 'bigint' && window >= -0x8000_0000_0000_0000n && window <= 0xffff_ffff_ffff_ffffn &&
      modes.every((mode) => typeof mode === 'string' && ['strict_once', 'strict_order', 'strict_increase',
        'strict_deduplication', 'allow_reentry'].includes(mode)) &&
      (!modes.includes('allow_reentry') || modes.includes('strict_order'));
  }
  if (base === 'groupconcat') {
    return parameters === undefined || parameters.length === 0 ||
      (parameters.length === 1 || parameters.length === 2) && (typeof parameters[0] === 'string' || parameters[0] instanceof Uint8Array) &&
      (parameters.length === 1 || typeof parameters[1] === 'bigint' &&
        parameters[1] > 0n && parameters[1] <= 0xffff_ffff_ffff_ffffn);
  }
  if (base === 'argandmin' || base === 'argandmax') return true;
  if (isMasksFunction(base)) return parameters === undefined || parameters.length === 0;
  if (base === 'groupnumericindexedvector') {
    return parameters === undefined || parameters.length === 0 || parameters.length === 3 && parameters[0] === 'BSI' &&
      parameters.slice(1).every((value) => typeof value === 'bigint' || typeof value === 'number');
  }
  if (base === 'uniqcombined' || base === 'uniqcombined64') {
    return parameters === undefined || parameters.length === 1 && typeof parameters[0] === 'bigint' &&
      parameters[0] >= 12n && parameters[0] <= 20n;
  }
  if (base === 'uniqupto') {
    return parameters === undefined || parameters.length === 1 &&
      (typeof parameters[0] === 'bigint' || typeof parameters[0] === 'number') &&
      Number.isFinite(Number(parameters[0])) && Number(parameters[0]) >= 0 && Number(parameters[0]) <= 100;
  }
  if (base === 'topk' || base === 'topkweighted') {
    if (parameters === undefined || parameters.length === 0) return true;
    if (parameters.length === 3 && parameters[2] !== 'counts' || parameters.length > 3 ||
        !parameters.slice(0, 2).every((value) => typeof value === 'bigint' && value > 0n)) return false;
    const size = parameters[0] as bigint, factor = parameters[1] as bigint | undefined ?? 3n;
    return size * factor <= 0xff_ffffn;
  }
  if (isDDQuantileFunction(base)) {
    if (parameters === undefined || typeof parameters[0] !== 'number' || !Number.isFinite(parameters[0]) ||
        parameters[0] < 1e-6 || parameters[0] >= 1) return false;
    const levels = parameters.slice(1);
    return (base.startsWith('quantiles') ? levels.length > 0 : levels.length <= 1) &&
      levels.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);
  }
  if (isGKQuantileFunction(base)) {
    const accuracy = parameters?.[0], levels = parameters?.slice(1) ?? [];
    return typeof accuracy === 'bigint' && accuracy > 0n && accuracy <= 0x7fff_ffff_ffff_ffffn &&
      (base.startsWith('quantiles') ? levels.length > 0 : levels.length <= 1) &&
      levels.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);
  }
  if ((isTDigestQuantileFunction(base) || isTimingQuantileFunction(base) || isDeterministicQuantileFunction(base) || isBFloat16QuantileFunction(base) || isPrometheusHistogramQuantileFunction(base)) && !base.startsWith('quantiles') && parameters?.length === 0) return true;
  if (isExactQuantileFunction(base) || isWeightedQuantileFunction(base) || isReservoirQuantileFunction(base) || isTDigestQuantileFunction(base) || isTimingQuantileFunction(base) || isDeterministicQuantileFunction(base) || isBFloat16QuantileFunction(base) || isPrometheusHistogramQuantileFunction(base)) {
    return (!base.startsWith('quantiles') ? parameters === undefined || parameters.length === 1 : (parameters?.length ?? 0) > 0) &&
      (parameters ?? []).every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1);
  }
  if (base === 'grouparraysorted') return parameters?.length === 1 && typeof parameters[0] === 'bigint' &&
    parameters[0] > 0n && parameters[0] <= 0xff_ffffn;
  if (base === 'grouparrayinsertat') {
    if (parameters === undefined || parameters.length <= 1) return true;
    const size = parameters[1];
    return parameters.length === 2 && (typeof size === 'bigint' && size >= 0n && size <= 0xff_ffffn ||
      typeof size === 'number' && Number.isFinite(size) && size >= 0 && Math.trunc(size) <= 0xff_ffff);
  }
  if (base === 'grouparraymovingavg' || base === 'grouparraymovingsum') {
    return parameters === undefined || parameters.length === 0 || parameters.length === 1 &&
      typeof parameters[0] === 'bigint' && parameters[0] > 0n && parameters[0] <= 0xffff_ffff_ffff_ffffn;
  }
  if (base === 'grouparraylast') return parameters?.length === 1 && typeof parameters[0] === 'bigint' &&
    parameters[0] > 0n && parameters[0] <= 0xffff_ffff_ffff_ffffn;
  if (parameters === undefined || parameters.length === 0) return true;
  return (base === 'grouparray' || base === 'grouparrayarray' || base === 'groupuniqarray') && parameters.length === 1 &&
    typeof parameters[0] === 'bigint' && parameters[0] > 0n && parameters[0] <= 0xffff_ffff_ffff_ffffn;
}

export function normalizeExactQuantileAlias(value: string): string {
  const name = value.toLowerCase();
  const alias = /^medianexact(weightedinterpolated|weighted|low|high)?((?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*)$/.exec(name);
  return alias === null ? name : 'quantileexact' + (alias[1] ?? '') + alias[2];
}

const valueAliasTargets: Readonly<Record<string, string>> = {
  first_value: 'any', any_value: 'any', last_value: 'anylast', arbitrary: 'any', bool_and: 'min', bool_or: 'max',
  anova: 'analysisofvariance', lttb: 'largesttrianglethreebuckets', approx_top_count: 'approx_top_k',
  regravgx: 'regr_avgx', regravgy: 'regr_avgy', regrcount: 'regr_count', regrintercept: 'regr_intercept',
  regrr2: 'regr_r2', regrslope: 'regr_slope', regrsxx: 'regr_sxx', regrsxy: 'regr_sxy', regrsyy: 'regr_syy',
};

export function normalizeAggregateFunctionAlias(value: string): string {
  return normalizeAggregateFunctionAliasCache(value);
}

function computeNormalizeAggregateFunctionAlias(value: string): string {
  const name = normalizeExactQuantileAlias(value).replace(/^median(tdigest|timing|deterministic|dd|gk|bfloat16)(weighted)?(?=(?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*$)/, 'quantile$1$2')
    .replace(/^medianinterpolatedweighted(?=(?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*$)/, 'quantileinterpolatedweighted')
    .replace(/^median(?=(?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*$)/, 'quantile');
  const concatAlias = /^(?:group_concat|string_agg)((?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*)$/.exec(name);
  if (concatAlias !== null) return 'groupconcat' + concatAlias[1];
  const arrayConcatAlias = /^array_concat_agg((?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate|simplestate)*)$/.exec(name);
  if (arrayConcatAlias !== null) return 'grouparrayarray' + arrayConcatAlias[1];
  const bitAlias = /^(?:bit_|bitwise_)(and|or|xor)(?:_agg)?((?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*)$/.exec(name);
  if (bitAlias !== null) return 'groupbit' + bitAlias[1] + bitAlias[2];
  const aggregateAlias = /^(array_agg|min_by|max_by)((?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)+)$/.exec(name);
  if (aggregateAlias !== null && /or(?:null|default)|foreach|map|distinct/.test(aggregateAlias[2]!)) {
    const aliases: Record<string, string> = { array_agg: 'grouparray', min_by: 'argmin', max_by: 'argmax' };
    return aliases[aggregateAlias[1]!]! + aggregateAlias[2];
  }
  const valueAlias = /^(first_value|any_value|last_value|arbitrary|bool_and|bool_or|anova|lttb|approx_top_count|regr(?:avg[xy]|count|intercept|r2|slope|s[xy]{2}))((?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)+)$/.exec(name);
  if (valueAlias !== null) return valueAliasTargets[valueAlias[1]!]! + valueAlias[2];
  const alias = /^(std|stddev|stddev_pop|stddev_samp|var_pop|var_samp|covar_pop|covar_samp)((?:if|array|foreach|map|distinct|ornull|ordefault|state|merge|mergestate)*)$/.exec(name);
  if (alias === null) return name;
  const names: Record<string, string> = {
    std: 'stddevpop', stddev: 'stddevsamp', stddev_pop: 'stddevpop',
    stddev_samp: 'stddevsamp', var_pop: 'varpop', var_samp: 'varsamp',
    covar_pop: 'covarpop', covar_samp: 'covarsamp',
  };
  return names[alias[1]!]! + alias[2];
}

export function canonicalAggregateFunctionName(value: string): string {
  return canonicalAggregateFunctionNameCache(value);
}

function computeCanonicalAggregateFunctionName(value: string): string {
  const name = normalizeAggregateFunctionAlias(value);
  const conditional = conditionalAggregateBase(name);
  if (conditional !== undefined) return conditional + 'if';
  if (name === 'array_agg') return 'grouparray';
  if (name === 'min_by') return 'argmin';
  if (name === 'max_by') return 'argmax';
  return name;
}

export function isReservoirQuantileFunction(name: string): boolean {
  return /^quantiles?$/.test(name);
}

export function isTDigestQuantileFunction(name: string): boolean {
  return /^quantiles?tdigest(?:weighted)?$/.test(name);
}

export function isTimingQuantileFunction(name: string): boolean {
  return /^quantiles?timing(?:weighted)?$/.test(name);
}

export function isDDQuantileFunction(name: string): boolean {
  return /^quantiles?dd$/.test(name);
}

export function isGKQuantileFunction(name: string): boolean {
  return /^quantiles?gk$/.test(name);
}

export function isBFloat16QuantileFunction(name: string): boolean {
  return /^quantiles?bfloat16(?:weighted)?$/.test(name);
}

export function isPrometheusHistogramQuantileFunction(name: string): boolean {
  return /^quantiles?prometheushistogram$/.test(name);
}

export function isDeterministicQuantileFunction(name: string): boolean {
  return /^quantiles?deterministic$/.test(name);
}

export function isBivariateStatisticFunction(name: string): boolean {
  return /^(?:covar(?:pop|samp)|corr)(?:stable)?$/.test(name);
}

export function isVarianceFunction(name: string): boolean {
  return /^(?:var(?:pop|samp)|stddev(?:pop|samp))(?:stable)?$/.test(name);
}

export function isExactQuantileFunction(name: string): boolean {
  return /^quantiles?exact(?:low|high|inclusive|exclusive)?$/.test(name);
}

export function isWeightedExactQuantileFunction(name: string): boolean {
  return /^quantiles?exactweighted(?:interpolated)?$/.test(name);
}

export function isInterpolatedWeightedQuantileFunction(name: string): boolean {
  return /^quantiles?interpolatedweighted$/.test(name);
}

export function isWeightedQuantileFunction(name: string): boolean {
  return isWeightedExactQuantileFunction(name) || isInterpolatedWeightedQuantileFunction(name);
}

export function isSequenceFunction(name: string): boolean {
  return name === 'sequencematch' || name === 'sequencecount' || name === 'sequencematchevents';
}

export function isTimeSeriesSamplesFunction(name: string): boolean {
  return name === 'timeseriesgrouparray' || name === 'timeserieslasttwosamples';
}

export function isTimeSeriesGridFunction(name: string): boolean {
  return isTimeSeriesGridFunctionCache(name);
}

function computeIsTimeSeriesGridFunction(name: string): boolean {
  return /^timeseries(?:first|last|present|timestampoffirst|timestampoflast|instantrate|instantdelta|rate|delta|increase|avg|changes|count|max|min|resets|stddev|stdvar|sum|timestampofmax|timestampofmin|deriv|linearregression|predictlinear|mad|quantile)togrid$/.test(name);
}

const TIME_SERIES_GRID_NAMES: Readonly<Record<string, string>> = {
  timeseriesfirsttogrid: 'timeSeriesFirstToGrid', timeserieslasttogrid: 'timeSeriesLastToGrid',
  timeseriespresenttogrid: 'timeSeriesPresentToGrid',
  timeseriestimestampoffirsttogrid: 'timeSeriesTimestampOfFirstToGrid',
  timeseriestimestampoflasttogrid: 'timeSeriesTimestampOfLastToGrid',
  timeseriesinstantratetogrid: 'timeSeriesInstantRateToGrid', timeseriesinstantdeltatogrid: 'timeSeriesInstantDeltaToGrid',
  timeseriesratetogrid: 'timeSeriesRateToGrid', timeseriesdeltatogrid: 'timeSeriesDeltaToGrid',
  timeseriesincreasetogrid: 'timeSeriesIncreaseToGrid',
  timeseriesavgtogrid: 'timeSeriesAvgToGrid', timeserieschangestogrid: 'timeSeriesChangesToGrid',
  timeseriescounttogrid: 'timeSeriesCountToGrid', timeseriesmaxtogrid: 'timeSeriesMaxToGrid',
  timeseriesmintogrid: 'timeSeriesMinToGrid', timeseriesresetstogrid: 'timeSeriesResetsToGrid',
  timeseriesstddevtogrid: 'timeSeriesStddevToGrid', timeseriesstdvartogrid: 'timeSeriesStdvarToGrid',
  timeseriessumtogrid: 'timeSeriesSumToGrid', timeseriestimestampofmaxtogrid: 'timeSeriesTimestampOfMaxToGrid',
  timeseriestimestampofmintogrid: 'timeSeriesTimestampOfMinToGrid',
  timeseriesderivtogrid: 'timeSeriesDerivToGrid', timeserieslinearregressiontogrid: 'timeSeriesLinearRegressionToGrid',
  timeseriespredictlineartogrid: 'timeSeriesPredictLinearToGrid', timeseriesmadtogrid: 'timeSeriesMadToGrid',
  timeseriesquantiletogrid: 'timeSeriesQuantileToGrid',
};

export interface TimeSeriesGridLayout extends TimeSeriesSamplesLayout {
  readonly operation: 'first' | 'last' | 'present' | 'timestampoffirst' | 'timestampoflast' | 'instantrate' | 'instantdelta' | 'rate' | 'delta' | 'increase' |
    'avg' | 'changes' | 'count' | 'max' | 'min' | 'resets' | 'stddev' | 'stdvar' | 'sum' | 'timestampofmax' | 'timestampofmin' |
    'deriv' | 'linearregression' | 'predictlinear' | 'mad' | 'quantile';
  readonly grid: TimeSeriesGridGeometry;
  readonly timestampScale: number;
  readonly predictionOffset: number;
}

function timeSeriesGridPredictionOffset(value: AggregateFunctionParameter | undefined): number {
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return Number(value);
  if (isAggregateDecimalParameter(value)) {
    return Number(decimalToScaledInteger(value.decimal, value.scale, value.width === 32 ? 9 : 18)) / 10 ** value.scale;
  }
  if (typeof value === 'string') {
    if (/^[+]?inf(?:inity)?$/i.test(value)) return Infinity;
    if (/^-inf(?:inity)?$/i.test(value)) return -Infinity;
    if (/^nan$/i.test(value)) return NaN;
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return Number(value);
  }
  throw new Error('Invalid time series prediction offset');
}

function timeSeriesGridSamplesLayout(name: string, types: readonly DataType[]): TimeSeriesSamplesLayout | undefined {
  if (name !== 'timeseriesquantiletogrid') return timeSeriesSamplesLayout('timeseriesgrouparray', types);
  const phi = types.at(-1);
  if (phi === undefined) return undefined;
  const scalar = isArrayDataType(phi) ? arrayElementDataType(phi) : phi;
  if (isArrayDataType(scalar) || isArrayDataType(phi) && isNullableValueType(scalar) ||
      !/^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Bool)$/.test(baseDataType(scalar))) return undefined;
  return timeSeriesSamplesLayout('timeseriesgrouparray', types.slice(0, -1));
}

const timeSeriesGridLayouts = new WeakMap<readonly AggregateFunctionParameter[], Map<string, TimeSeriesGridLayout>>();

export function timeSeriesGridLayout(
  name: string, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[] | undefined,
): TimeSeriesGridLayout | undefined {
  if (!isTimeSeriesGridFunction(name)) return undefined;
  const timeZone = effectiveTimeZone() ?? 'UTC';
  const key = name + '\0' + timeZone + '\0' + types.join('\0');
  const cached = parameters === undefined ? undefined : timeSeriesGridLayouts.get(parameters)?.get(key);
  if (cached !== undefined) return cached;
  const samples = timeSeriesGridSamplesLayout(name, types);
  if (samples === undefined) return undefined;
  const precision = dateTime64PrecisionOf(samples.timestampType);
  const layout: TimeSeriesGridLayout = { ...samples, operation: name.slice('timeseries'.length, -'togrid'.length) as TimeSeriesGridLayout['operation'],
    timestampScale: precision ?? 0,
    predictionOffset: name === 'timeseriespredictlineartogrid' ? timeSeriesGridPredictionOffset(parameters?.[4]) : 0,
    grid: timeSeriesGridGeometry(parameters?.slice(0, 4), precision ?? 0, precision === undefined, timeZone, clickHouseDateTimeFromParts) };
  if (parameters !== undefined) {
    const layouts = timeSeriesGridLayouts.get(parameters) ?? new Map<string, TimeSeriesGridLayout>();
    layouts.set(key, layout);
    timeSeriesGridLayouts.set(parameters, layouts);
  }
  return layout;
}

export interface TimeSeriesSamplesLayout {
  readonly timestampType: DataType;
  readonly valueType: DataType;
  readonly timestampWidth: number;
  readonly valueWidth: 4 | 8;
  readonly mode: 'scalar' | 'arrays' | 'pairs';
  readonly lastTwo: boolean;
}

export function timeSeriesSamplesLayout(name: string, types: readonly DataType[]): TimeSeriesSamplesLayout | undefined {
  if (!isTimeSeriesSamplesFunction(name)) return undefined;
  const lastTwo = name === 'timeserieslasttwosamples';
  let timestamp: DataType, value: DataType, mode: TimeSeriesSamplesLayout['mode'];
  if (!lastTwo && types.length === 1 && isArrayDataType(types[0]!)) {
    const element = arrayElementDataType(types[0]);
    if (!isTupleDataType(element)) return undefined;
    const fields = tupleFields(element);
    if (fields.length !== 2) return undefined;
    [timestamp, value] = [fields[0]!.type, fields[1]!.type];
    mode = 'pairs';
  } else if (types.length === 2 && !lastTwo && isArrayDataType(types[0]!) && isArrayDataType(types[1]!)) {
    [timestamp, value] = [arrayElementDataType(types[0]), arrayElementDataType(types[1])];
    mode = 'arrays';
  } else if (types.length === 2 && !isArrayDataType(types[0]!) && !isArrayDataType(types[1]!)) {
    [timestamp, value] = [funnelScalarType(types[0]!), funnelScalarType(types[1]!)];
    mode = 'scalar';
  } else return undefined;
  const base = baseDataType(timestamp);
  const integer = /^(?:U?Int)(8|16|32|64)$/.exec(base);
  const width = base === 'DateTime64' ? 8 : base === 'DateTime' || base === 'UInt32' ? 4
    : lastTwo && integer !== null ? Number(integer[1]) / 8 : undefined;
  const valueBase = baseDataType(value);
  if (width === undefined || (valueBase !== 'Float32' && valueBase !== 'Float64') ||
      isNullableValueType(timestamp) || isNullableValueType(value)) return undefined;
  return { timestampType: timestamp, valueType: value, timestampWidth: width,
    valueWidth: valueBase === 'Float32' ? 4 : 8, mode, lastTwo };
}

function validSequencePattern(info: AggregateFunctionInfo, parameters: readonly AggregateFunctionParameter[] | undefined): boolean {
  const conditional = conditionalAggregateBase(info.functionName);
  if (!isSequenceFunction(conditional ?? info.functionName)) return true;
  if (typeof parameters?.[0] !== 'string') return false;
  try {
    parseSequencePattern(parameters[0], info.argumentTypes.length - (conditional === undefined ? 1 : 2));
    return true;
  } catch { return false; }
}

export function isInterpolatedWeightedExactQuantileFunction(name: string): boolean {
  return /^quantiles?exactweightedinterpolated$/.test(name);
}

export function isInterpolatedExactQuantileFunction(name: string): boolean {
  return /^quantiles?exact(?:inclusive|exclusive)$/.test(name);
}

export function conditionalAggregateBase(value: string): string | undefined {
  return conditionalAggregateBaseCache(value);
}

function computeConditionalAggregateBase(value: string): string | undefined {
  const name = normalizeAggregateFunctionAlias(value);
  if (!name.endsWith('if')) return undefined;
  const base = name.slice(0, -2);
  const canonical = base === 'array_agg' ? 'grouparray' : base === 'min_by' ? 'argmin' : base === 'max_by' ? 'argmax' : base;
  return [
    'count', 'sum', 'sumkahan', 'sumwithoverflow', 'sumcount', 'groupbitand', 'groupbitor', 'groupbitxor', 'topk', 'topkweighted', 'summap', 'minmap', 'maxmap', 'avgmap', 'sumwithoverflowmap', 'summapwithoverflow', 'avg', 'min', 'max', 'groupconcat', 'retention', 'windowfunnel', 'sequencematch', 'sequencecount', 'sequencematchevents', 'simplelinearregression', 'timeseriesgrouparray', 'timeserieslasttwosamples', 'groupbitmap', 'groupbitmapand', 'groupbitmapor', 'groupbitmapxor', 'groupnumericindexedvector', 'grouparray', 'grouparraylast', 'grouparraysorted', 'grouparrayinsertat', 'grouparraymovingavg', 'grouparraymovingsum', 'grouparrayarray', 'groupuniqarray',
    'avgweighted', 'any', 'anylast', 'anyheavy', 'argmin', 'argmax', 'argandmin', 'argandmax', 'uniq', 'uniqhll12', 'uniqcombined', 'uniqcombined64', 'uniqupto', 'uniqexact',
  ].includes(canonical) || isTimeSeriesGridFunction(canonical) || isMasksFunction(canonical) || mapAggregateFunction(canonical) !== undefined || distinctAggregateFunction(canonical) !== undefined || isExactQuantileFunction(canonical) || isWeightedQuantileFunction(canonical) || isVarianceFunction(canonical) || isBivariateStatisticFunction(canonical) || isReservoirQuantileFunction(canonical) || isTDigestQuantileFunction(canonical) || isTimingQuantileFunction(canonical) || isDeterministicQuantileFunction(canonical) || isDDQuantileFunction(canonical) || isGKQuantileFunction(canonical) || isBFloat16QuantileFunction(canonical) || isPrometheusHistogramQuantileFunction(canonical) ? canonical : undefined;
}

export function orFillAggregateFunction(value: string): { functionName: string; mode: 'null' | 'default' } | undefined {
  return orFillAggregateFunctionCache(value);
}

function computeOrFillAggregateFunction(value: string): { functionName: string; mode: 'null' | 'default' } | undefined {
  if (!/or(?:null|default)$/i.test(value)) return undefined;
  const name = normalizeAggregateFunctionAlias(value);
  const suffix = name.endsWith('ornull') ? 'ornull' : name.endsWith('ordefault') ? 'ordefault' : undefined;
  if (suffix === undefined) return undefined;
  const functionName = name.slice(0, -suffix.length);
  return functionName !== '' && isAggregateFunctionName(functionName)
    ? { functionName, mode: suffix === 'ornull' ? 'null' : 'default' } : undefined;
}

export function wrappedConditionalAggregateBase(value: string): string | undefined {
  return wrappedConditionalAggregateBaseCache(value);
}

function computeWrappedConditionalAggregateBase(value: string): string | undefined {
  if (!/(?:or(?:null|default)|foreach)if$/i.test(value)) return undefined;
  const name = normalizeAggregateFunctionAlias(value);
  if (!name.endsWith('if') || conditionalAggregateBase(name) !== undefined) return undefined;
  const base = name.slice(0, -2);
  return orFillAggregateFunction(base) !== undefined || forEachAggregateFunction(base) !== undefined ? base : undefined;
}

export function nestedAggregateInfo(info: AggregateFunctionInfo): AggregateFunctionInfo {
  let nested = info;
  for (;;) {
    const array = arrayAggregateFunction(nested.functionName);
    if (array !== undefined) {
      const types = array.conditional ? nested.argumentTypes.slice(0, -1) : nested.argumentTypes;
      nested = { ...nested, functionName: array.functionName,
        argumentTypes: types.map((type) => arrayElementDataType(type as ArrayDataType)) };
      continue;
    }
    const each = forEachAggregateFunction(nested.functionName);
    if (each !== undefined) {
      nested = { ...nested, functionName: each.functionName,
        argumentTypes: nested.argumentTypes.map((type) => arrayElementDataType(type as ArrayDataType)) };
      continue;
    }
    const conditionalMap = conditionalAggregateBase(nested.functionName);
    const mapName = conditionalMap !== undefined ? conditionalMap : nested.functionName;
    const distinct = distinctAggregateFunction(mapName);
    if (distinct !== undefined) {
      nested = { ...nested, functionName: distinct.functionName,
        argumentTypes: conditionalMap === undefined ? nested.argumentTypes : nested.argumentTypes.slice(0, -1) };
      continue;
    }
    const map = mapAggregateFunction(mapName);
    const mapArguments = map === undefined ? undefined : mapAggregateArguments(mapName,
      conditionalMap === undefined ? nested.argumentTypes : nested.argumentTypes.slice(0, -1));
    if (map !== undefined && mapArguments !== undefined) {
      nested = { ...nested, functionName: map.functionName, argumentTypes: mapArguments.nestedTypes };
      continue;
    }
    const fill = orFillAggregateFunction(nested.functionName);
    if (fill !== undefined) { nested = { ...nested, functionName: fill.functionName }; continue; }
    const conditional = wrappedConditionalAggregateBase(nested.functionName);
    if (conditional !== undefined) {
      nested = { ...nested, functionName: conditional, argumentTypes: nested.argumentTypes.slice(0, -1) };
      continue;
    }
    return nested;
  }
}

export function arrayAggregateFunction(value: string): { functionName: string; conditional: boolean } | undefined {
  return arrayAggregateFunctionCache(value);
}

function computeArrayAggregateFunction(value: string): { functionName: string; conditional: boolean } | undefined {
  if (!/array(?:if)?$/i.test(value)) return undefined;
  const name = normalizeAggregateFunctionAlias(value);
  if (name === 'grouparrayarray' || conditionalAggregateBase(name) !== undefined) return undefined;
  const conditional = name.endsWith('arrayif');
  const suffix = conditional ? 'arrayif' : 'array';
  if (!name.endsWith(suffix)) return undefined;
  const functionName = name.slice(0, -suffix.length);
  return functionName !== '' && isAggregateFunctionName(functionName) ? { functionName, conditional } : undefined;
}

export function forEachAggregateFunction(value: string): { functionName: string; conditional: false } | undefined {
  return forEachAggregateFunctionCache(value);
}

function computeForEachAggregateFunction(value: string): { functionName: string; conditional: false } | undefined {
  if (!/foreach$/i.test(value)) return undefined;
  const name = normalizeAggregateFunctionAlias(value);
  const functionName = name.slice(0, -7);
  return functionName !== '' && !functionName.endsWith('foreach') && isAggregateFunctionName(functionName)
    ? { functionName, conditional: false } : undefined;
}

export function mapAggregateFunction(value: string): { functionName: string } | undefined {
  return mapAggregateFunctionCache(value);
}

function computeMapAggregateFunction(value: string): { functionName: string } | undefined {
  if (!/map$/i.test(value)) return undefined;
  const name = normalizeAggregateFunctionAlias(value);
  const functionName = name.slice(0, -3);
  return functionName !== '' && !functionName.endsWith('map') && isAggregateFunctionName(functionName)
    ? { functionName } : undefined;
}

export function distinctAggregateFunction(value: string): { functionName: string } | undefined {
  return distinctAggregateFunctionCache(value);
}

function computeDistinctAggregateFunction(value: string): { functionName: string } | undefined {
  if (!/distinct$/i.test(value)) return undefined;
  const name = normalizeAggregateFunctionAlias(value);
  const functionName = name.slice(0, -8);
  return functionName !== '' && !functionName.endsWith('distinct') && isAggregateFunctionName(functionName)
    ? { functionName } : undefined;
}

export function aggregateDefaultsForOnlyNull(name: string): boolean {
  return /^(?:count|uniq(?:hll12|upto|exact)?)(?:if|array|foreach|map|distinct|ornull|ordefault)*$/.test(name);
}

export function mapAggregateArguments(name: string, types: readonly DataType[]): {
  readonly keyType: DataType; readonly nestedTypes: readonly DataType[]; readonly mapInput: boolean;
} | undefined {
  if (types.length === 0 || legacyMapAggregateTypes(name, types) !== undefined) return undefined;
  const mapInput = types.length === 1 && isMapDataType(types[0]!);
  const [key, value] = mapInput ? mapKeyValueDataTypes(types[0] as MapDataType) : [types.at(-1)!, undefined];
  const scalar = isLowCardinalityDataType(key) ? lowCardinalityElementDataType(key) : key;
  const keyType = (isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar) as DataType;
  if (isArrayDataType(keyType) || isTupleDataType(keyType) || isMapDataType(keyType) || isVariantDataType(keyType) ||
      isJsonDataType(keyType) || keyType === 'Dynamic') return undefined;
  const base = baseDataType(keyType);
  if (!/^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|BFloat16|Bool|Date|DateTime(?:64)?|Time(?:64)?|String|UUID|IPv4|IPv6|Enum(?:8|16))$/.test(base) &&
      !isFixedStringDataType(base) && decimalTypeInfo(keyType) === undefined) return undefined;
  return { keyType, nestedTypes: mapInput ? [value!] : types.slice(0, -1), mapInput };
}

export function nestedArrayAggregateInfo(info: AggregateFunctionInfo): AggregateFunctionInfo {
  let nested = info;
  for (;;) {
    const array = arrayAggregateFunction(nested.functionName);
    if (array === undefined) return nested;
    const types = array.conditional ? nested.argumentTypes.slice(0, -1) : nested.argumentTypes;
    nested = { ...nested, functionName: array.functionName,
      argumentTypes: types.map((type) => arrayElementDataType(type as ArrayDataType)) };
  }
}

/** Whether the older aggregate code implements a function under this name, without any combinator. */
export function isBuiltInAggregateBase(name: string): boolean {
  return isAggregateFunctionName(name) && aggregateBaseName(name) === name;
}

function aggregateBaseName(value: string): string {
  let name = value;
  for (;;) {
    const array = arrayAggregateFunction(name);
    if (array !== undefined) { name = array.functionName; continue; }
    const each = forEachAggregateFunction(name);
    if (each !== undefined) { name = each.functionName; continue; }
    const map = mapAggregateFunction(name);
    if (map !== undefined) { name = map.functionName; continue; }
    const distinct = distinctAggregateFunction(name);
    if (distinct !== undefined) { name = distinct.functionName; continue; }
    const fill = orFillAggregateFunction(name);
    if (fill !== undefined) { name = fill.functionName; continue; }
    const conditional = wrappedConditionalAggregateBase(name);
    if (conditional !== undefined) { name = conditional; continue; }
    const simpleConditional = conditionalAggregateBase(name);
    if (simpleConditional !== undefined) { name = simpleConditional; continue; }
    return name;
  }
}

export function aggregateFunctionDisplayName(name: string): string {
  if (isTimeSeriesGridFunction(name)) return TIME_SERIES_GRID_NAMES[name]!;
  const array = arrayAggregateFunction(name);
  if (array !== undefined) return aggregateFunctionDisplayName(array.functionName) + 'Array' + (array.conditional ? 'If' : '');
  const each = forEachAggregateFunction(name);
  if (each !== undefined) return aggregateFunctionDisplayName(each.functionName) + 'ForEach';
  const map = mapAggregateFunction(name);
  if (map !== undefined) return aggregateFunctionDisplayName(map.functionName) + 'Map';
  const distinct = distinctAggregateFunction(name);
  if (distinct !== undefined) return aggregateFunctionDisplayName(distinct.functionName) + 'Distinct';
  const fill = orFillAggregateFunction(name);
  if (fill !== undefined) return aggregateFunctionDisplayName(fill.functionName) + (fill.mode === 'null' ? 'OrNull' : 'OrDefault');
  const wrappedConditional = wrappedConditionalAggregateBase(name);
  if (wrappedConditional !== undefined) return aggregateFunctionDisplayName(wrappedConditional) + 'If';
  const base = conditionalAggregateBase(name);
  if (base !== undefined && isTimeSeriesGridFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  const names: Record<string, string> = {
    avgweighted: 'avgWeighted',
    count: 'count', sum: 'sum', sumkahan: 'sumKahan', sumwithoverflow: 'sumWithOverflow', sumcount: 'sumCount', avg: 'avg', min: 'min', max: 'max',
    groupbitand: 'groupBitAnd', groupbitor: 'groupBitOr', groupbitxor: 'groupBitXor',
    topk: 'topK', topkweighted: 'topKWeighted',
    summap: 'sumMap', minmap: 'minMap', maxmap: 'maxMap', avgmap: 'avgMap', sumwithoverflowmap: 'sumWithOverflowMap', summapwithoverflow: 'sumMapWithOverflow',
    timeseriesgrouparray: 'timeSeriesGroupArray', timeserieslasttwosamples: 'timeSeriesLastTwoSamples', simplelinearregression: 'simpleLinearRegression', groupnumericindexedvector: 'groupNumericIndexedVector', timeseriestopkmasks: 'timeSeriesTopKMasks', timeseriesbottomkmasks: 'timeSeriesBottomKMasks', timeserieslimitkmasks: 'timeSeriesLimitKMasks', groupconcat: 'groupConcat', retention: 'retention', windowfunnel: 'windowFunnel', groupbitmap: 'groupBitmap', groupbitmapand: 'groupBitmapAnd', groupbitmapor: 'groupBitmapOr', groupbitmapxor: 'groupBitmapXor', sequencematch: 'sequenceMatch', sequencecount: 'sequenceCount', sequencematchevents: 'sequenceMatchEvents', grouparray: 'groupArray', grouparraylast: 'groupArrayLast', grouparraysorted: 'groupArraySorted', grouparrayinsertat: 'groupArrayInsertAt',
    grouparraymovingavg: 'groupArrayMovingAvg', grouparraymovingsum: 'groupArrayMovingSum',
    grouparrayarray: 'groupArrayArray', groupuniqarray: 'groupUniqArray', any: 'any',
    anylast: 'anyLast', anyheavy: 'anyHeavy', argmin: 'argMin', argmax: 'argMax', argandmin: 'argAndMin', argandmax: 'argAndMax', uniq: 'uniq', uniqhll12: 'uniqHLL12',
    uniqcombined: 'uniqCombined', uniqcombined64: 'uniqCombined64', uniqupto: 'uniqUpTo', uniqexact: 'uniqExact',
    covarpop: 'covarPop', covarsamp: 'covarSamp', corr: 'corr',
    covarpopstable: 'covarPopStable', covarsampstable: 'covarSampStable', corrstable: 'corrStable',
    varpop: 'varPop', varsamp: 'varSamp', stddevpop: 'stddevPop', stddevsamp: 'stddevSamp',
    varpopstable: 'varPopStable', varsampstable: 'varSampStable',
    stddevpopstable: 'stddevPopStable', stddevsampstable: 'stddevSampStable',
    quantile: 'quantile', quantiles: 'quantiles',
    quantileexact: 'quantileExact', quantilesexact: 'quantilesExact',
    quantileexactlow: 'quantileExactLow', quantilesexactlow: 'quantilesExactLow',
    quantileexacthigh: 'quantileExactHigh', quantilesexacthigh: 'quantilesExactHigh',
    quantileexactinclusive: 'quantileExactInclusive', quantilesexactinclusive: 'quantilesExactInclusive',
    quantileexactexclusive: 'quantileExactExclusive', quantilesexactexclusive: 'quantilesExactExclusive',
  };
  if (isTDigestQuantileFunction(name)) return (name.startsWith('quantiles') ? 'quantilesTDigest' : 'quantileTDigest') +
    (name.endsWith('weighted') ? 'Weighted' : '');
  if (base !== undefined && isTDigestQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isTimingQuantileFunction(name)) return (name.startsWith('quantiles') ? 'quantilesTiming' : 'quantileTiming') +
    (name.endsWith('weighted') ? 'Weighted' : '');
  if (base !== undefined && isTimingQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isDDQuantileFunction(name)) return name.startsWith('quantiles') ? 'quantilesDD' : 'quantileDD';
  if (base !== undefined && isDDQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isGKQuantileFunction(name)) return name.startsWith('quantiles') ? 'quantilesGK' : 'quantileGK';
  if (base !== undefined && isGKQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isBFloat16QuantileFunction(name)) return (name.startsWith('quantiles') ? 'quantilesBFloat16' : 'quantileBFloat16') +
    (name.endsWith('weighted') ? 'Weighted' : '');
  if (base !== undefined && isBFloat16QuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isPrometheusHistogramQuantileFunction(name)) return name.startsWith('quantiles') ? 'quantilesPrometheusHistogram' : 'quantilePrometheusHistogram';
  if (base !== undefined && isPrometheusHistogramQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isDeterministicQuantileFunction(name)) return name.startsWith('quantiles') ? 'quantilesDeterministic' : 'quantileDeterministic';
  if (base !== undefined && isDeterministicQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isInterpolatedWeightedQuantileFunction(name)) return name.startsWith('quantiles') ? 'quantilesInterpolatedWeighted' : 'quantileInterpolatedWeighted';
  if (base !== undefined && isInterpolatedWeightedQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (isWeightedQuantileFunction(name)) return (name.startsWith('quantiles') ? 'quantilesExactWeighted' : 'quantileExactWeighted') +
    (isInterpolatedWeightedExactQuantileFunction(name) ? 'Interpolated' : '');
  if (base !== undefined && isWeightedQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  if (base !== undefined && mapAggregateFunction(base) !== undefined) return aggregateFunctionDisplayName(base) + 'If';
  if (base !== undefined && distinctAggregateFunction(base) !== undefined) return aggregateFunctionDisplayName(base) + 'If';
  if (isExactQuantileFunction(name)) {
    const suffix = /(?:low|high|inclusive|exclusive)$/.exec(name)?.[0] ?? '';
    return (name.startsWith('quantiles') ? 'quantilesExact' : 'quantileExact') +
      (suffix === '' ? '' : suffix[0]!.toUpperCase() + suffix.slice(1));
  }
  if (base !== undefined && isExactQuantileFunction(base)) return aggregateFunctionDisplayName(base) + 'If';
  return base === undefined ? names[name] ?? name : names[base] + 'If';
}

function isAggregateFunctionName(value: string): boolean {
  return arrayAggregateFunction(value) !== undefined || forEachAggregateFunction(value) !== undefined || mapAggregateFunction(value) !== undefined || distinctAggregateFunction(value) !== undefined || orFillAggregateFunction(value) !== undefined ||
    wrappedConditionalAggregateBase(value) !== undefined || conditionalAggregateBase(value) !== undefined || /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && [
    'count', 'sum', 'sumkahan', 'sumwithoverflow', 'sumcount', 'groupbitand', 'groupbitor', 'groupbitxor', 'topk', 'topkweighted', 'summap', 'minmap', 'maxmap', 'avgmap', 'sumwithoverflowmap', 'summapwithoverflow', 'avg', 'min', 'max', 'countif', 'sumif', 'avgif',
    'groupconcat', 'retention', 'windowfunnel', 'sequencematch', 'sequencecount', 'sequencematchevents', 'simplelinearregression', 'timeseriesgrouparray', 'timeserieslasttwosamples', 'groupbitmap', 'groupbitmapand', 'groupbitmapor', 'groupbitmapxor', 'groupnumericindexedvector', 'grouparray', 'grouparraylast', 'grouparraysorted', 'grouparrayinsertat', 'grouparraymovingavg', 'grouparraymovingsum', 'grouparrayarray', 'array_agg', 'groupuniqarray', 'any', 'anylast', 'anyheavy',
    'avgweighted', 'argmin', 'argmax', 'argandmin', 'argandmax', 'min_by', 'max_by', 'uniq', 'uniqhll12', 'uniqcombined', 'uniqcombined64', 'uniqupto', 'uniqexact',
    ].includes(value.toLowerCase()) || isTimeSeriesGridFunction(value.toLowerCase()) || isMasksFunction(value.toLowerCase()) || isExactQuantileFunction(value.toLowerCase()) || isWeightedQuantileFunction(value.toLowerCase()) || isVarianceFunction(value.toLowerCase()) || isBivariateStatisticFunction(value.toLowerCase()) || isReservoirQuantileFunction(value.toLowerCase()) || isTDigestQuantileFunction(value.toLowerCase()) || isTimingQuantileFunction(value.toLowerCase()) || isDeterministicQuantileFunction(value.toLowerCase()) || isDDQuantileFunction(value.toLowerCase()) || isGKQuantileFunction(value.toLowerCase()) || isBFloat16QuantileFunction(value.toLowerCase()) || isPrometheusHistogramQuantileFunction(value.toLowerCase());
}

export type WeightedAverageKind = 'signed' | 'unsigned' | 'float';

export function weightedAverageKind(type: DataType): WeightedAverageKind | undefined {
  const simple = simpleAggregateFunctionInfo(type);
  if (simple !== undefined) return weightedAverageKind(simple.argumentType);
  if (isLowCardinalityDataType(type)) return weightedAverageKind(lowCardinalityElementDataType(type));
  if (isNullableDataType(type)) return weightedAverageKind(type.slice(9, -1) as DataType);
  const base = baseDataType(type);
  if (/^Int(?:8|16|32|64)$/.test(base)) return 'signed';
  if (/^(?:UInt(?:8|16|32|64)|Bool)$/.test(base)) return 'unsigned';
  if (/^(?:U?Int(?:128|256)|Float(?:32|64))$/.test(base)) return 'float';
  return undefined;
}

function isAggregateComparisonType(type: DataType): boolean {
  if (isLowCardinalityDataType(type)) return isAggregateComparisonType(lowCardinalityElementDataType(type));
  if (isNullableDataType(type)) return isAggregateComparisonType(type.slice(9, -1) as DataType);
  if (type === 'Dynamic' || isVariantDataType(type)) return false;
  if (isArrayDataType(type)) return isAggregateComparisonType(arrayElementDataType(type));
  if (isTupleDataType(type)) return tupleFields(type).every((field) => isAggregateComparisonType(field.type));
  if (isMapDataType(type)) return mapKeyValueDataTypes(type).every(isAggregateComparisonType);
  return true;
}

function isValidAggregateFunctionSignature(functionName: string, argumentTypes: readonly DataType[]): boolean {
  const name = canonicalAggregateFunctionName(functionName);
  if (name === 'avgweighted') return argumentTypes.length === 2 && argumentTypes.every((type) => weightedAverageKind(type) !== undefined);
  const array = arrayAggregateFunction(name);
  if (array !== undefined) {
    const condition = array.conditional ? argumentTypes.at(-1) : undefined;
    if (array.conditional && (condition === undefined || !/^(?:UInt8|Bool|Nullable\((?:UInt8|Bool|Nothing)\))$/.test(condition))) return false;
    const types = array.conditional ? argumentTypes.slice(0, -1) : argumentTypes;
    return types.length > 0 && types.every(isArrayDataType) &&
      isValidAggregateFunctionSignature(array.functionName, types.map((type) => arrayElementDataType(type as ArrayDataType)));
  }
  const each = forEachAggregateFunction(name);
  if (each !== undefined) {
    return argumentTypes.length > 0 && argumentTypes.every(isArrayDataType) &&
      isValidAggregateFunctionSignature(each.functionName, argumentTypes.map((type) => arrayElementDataType(type as ArrayDataType)));
  }
  const map = mapAggregateFunction(name);
  if (map !== undefined && legacyMapAggregateTypes(name, argumentTypes) === undefined) {
    const args = mapAggregateArguments(name, argumentTypes);
    if (args?.mapInput && args.nestedTypes[0] === 'Nullable(Nothing)') return !map.functionName.startsWith('quantiles');
    return args !== undefined && isValidAggregateFunctionSignature(map.functionName, args.nestedTypes);
  }
  const distinct = distinctAggregateFunction(name);
  if (distinct !== undefined) {
    return argumentTypes.length > 0 && isValidAggregateFunctionSignature(distinct.functionName, argumentTypes);
  }
  const fill = orFillAggregateFunction(name);
  if (fill !== undefined) return isValidAggregateFunctionSignature(fill.functionName, argumentTypes);
  const wrappedConditional = wrappedConditionalAggregateBase(name);
  if (wrappedConditional !== undefined) {
    const condition = argumentTypes.at(-1);
    return condition !== undefined && /^(?:UInt8|Bool|Nullable\((?:UInt8|Bool|Nothing)\))$/.test(condition) &&
      isValidAggregateFunctionSignature(wrappedConditional, argumentTypes.slice(0, -1));
  }
  const conditional = conditionalAggregateBase(name);
  if (conditional !== undefined) {
    const condition = argumentTypes[argumentTypes.length - 1];
    return condition !== undefined && /^(?:UInt8|Bool|Nullable\((?:UInt8|Bool|Nothing)\))$/.test(condition) &&
      isValidAggregateFunctionSignature(conditional, argumentTypes.slice(0, -1));
  }
  if (name === 'count') return argumentTypes.length <= 1;
  if (isTimeSeriesGridFunction(name)) return timeSeriesGridSamplesLayout(name, argumentTypes) !== undefined;
  if (isTimeSeriesSamplesFunction(name)) return timeSeriesSamplesLayout(name, argumentTypes) !== undefined;
  if (name === 'simplelinearregression') {
    return argumentTypes.length === 2 && argumentTypes.every((type) =>
      /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|BFloat16|Bool|Decimal(?:\(.+\)|(?:32|64|128|256)\(\d+\)))$/.test(funnelScalarType(type)));
  }
  if (isMasksFunction(name)) {
    checkMasksArguments(name, argumentTypes);
    return true;
  }
  if (name === 'groupnumericindexedvector') {
    return argumentTypes.length === 2 && isVectorIndexType(funnelScalarType(argumentTypes[0]!)) &&
      isVectorValueType(funnelScalarType(argumentTypes[1]!));
  }
  const bitmap = bitmapAggregateOperation(name);
  if (bitmap !== undefined) {
    if (argumentTypes.length !== 1) return false;
    if (bitmap === 'build') return bitmapIntegerLayout(funnelScalarType(argumentTypes[0]!)) !== undefined;
    const nested = aggregateFunctionInfo(argumentTypes[0]!);
    return nested?.functionName === 'groupbitmap' && nested.argumentTypes.length === 1 &&
      bitmapIntegerLayout(nested.argumentTypes[0]!) !== undefined;
  }
  if (name === 'windowfunnel') {
    return argumentTypes.length >= 2 && argumentTypes.length <= 33 && windowFunnelTimestampWidth(argumentTypes[0]!) !== undefined &&
      argumentTypes.slice(1).every((type) => funnelScalarType(type) === 'UInt8');
  }
  if (isSequenceFunction(name)) {
    return argumentTypes.length >= 3 && argumentTypes.length <= 33 && sequenceTimestampLayout(argumentTypes[0]!) !== undefined &&
      argumentTypes.slice(1).every((type) => ['UInt8', 'Bool'].includes(funnelScalarType(type)));
  }
  if (name === 'retention') return argumentTypes.length >= 2 && argumentTypes.length <= 32 && argumentTypes.every((type) => {
    let scalar = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
    if (isLowCardinalityDataType(scalar)) scalar = lowCardinalityElementDataType(scalar);
    if (isNullableDataType(scalar)) scalar = scalar.slice(9, -1) as DataType;
    return scalar === 'UInt8' || scalar === 'Bool';
  });
  if (name === 'grouparrayarray') return argumentTypes.length === 1 && isArrayDataType(argumentTypes[0]!);
  if (name === 'grouparrayinsertat') {
    if (argumentTypes.length !== 2) return false;
    const position = argumentTypes[1]!;
    const scalar = isNullableDataType(position) ? position.slice(9, -1) : position;
    return /^UInt(?:8|16|32|64|128|256|512)$/.test(scalar);
  }
  if (/^grouparraymoving(?:avg|sum)$/.test(name)) {
    return argumentTypes.length === 1 && movingArrayResultType(name, argumentTypes[0]!) !== undefined;
  }
  if (legacyMapAggregateTypes(name, argumentTypes) !== undefined) return true;
  if (name === 'summapwithoverflow') return false;
  if (/^(?:sum|min|max|avg|sumwithoverflow)map$/.test(name)) {
    if (argumentTypes.length !== 1 || !isMapDataType(argumentTypes[0]!)) return false;
    const [key, value] = mapKeyValueDataTypes(argumentTypes[0]!);
    if (isArrayDataType(key) || isTupleDataType(key) || isMapDataType(key) || !isTopKValueType(key)) return false;
    const scalar = isNullableDataType(value) ? value.slice(9, -1) as DataType : value;
    if (isArrayDataType(scalar) || isTupleDataType(scalar) || isMapDataType(scalar)) return false;
    if (name === 'minmap' || name === 'maxmap') return isTopKValueType(scalar);
    const base = baseDataType(scalar);
    return /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|BFloat16|Bool)$/.test(base) || decimalTypeInfo(scalar) !== undefined;
  }
  if (name === 'topk' || name === 'topkweighted') {
    if (argumentTypes.length !== (name === 'topk' ? 1 : 2)) return false;
    const scalar = (type: DataType): string => {
      const unwrapped = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
      const value = isLowCardinalityDataType(unwrapped) ? lowCardinalityElementDataType(unwrapped) : unwrapped;
      return isNullableDataType(value) ? value.slice(9, -1) : value;
    };
    return isTopKValueType(scalar(argumentTypes[0]!) as DataType) &&
      (name === 'topk' || /^(?:U?Int(?:8|16|32|64|128|256)|Bool)$/.test(scalar(argumentTypes[1]!)));
  }
  if (/^groupbit(?:and|or|xor)$/.test(name)) {
    if (argumentTypes.length !== 1) return false;
    const type = argumentTypes[0]!;
    const unwrapped = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
    const scalar = isLowCardinalityDataType(unwrapped) ? lowCardinalityElementDataType(unwrapped) : unwrapped;
    const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    return /^(?:U?Int(?:8|16|32|64|128|256)|Bool)$/.test(base);
  }
  if (name === 'sumkahan' || name === 'sumwithoverflow' || name === 'sumcount') {
    if (argumentTypes.length !== 1) return false;
    const type = argumentTypes[0]!;
    const unwrapped = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
    const scalar = isLowCardinalityDataType(unwrapped) ? lowCardinalityElementDataType(unwrapped) : unwrapped;
    const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    return /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|BFloat16|Bool|Decimal(?:\(.+\)|(?:32|64|128|256)\(\d+\)))$/.test(base);
  }
  if (name === 'uniq' || name === 'uniqhll12' || name === 'uniqcombined' || name === 'uniqcombined64' || name === 'uniqupto' || name === 'uniqexact') return argumentTypes.length >= 1;
  if (isDDQuantileFunction(name)) {
    if (argumentTypes.length !== 1) return false;
    const type = argumentTypes[0]!;
    const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
    const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    return /^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Bool|Date|DateTime(?:\(.+\))?)$/.test(base);
  }
  if (isGKQuantileFunction(name)) {
    if (argumentTypes.length !== 1) return false;
    const type = argumentTypes[0]!;
    const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
    const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    const decimal = decimalTypeInfo(base);
    return decimal !== undefined ? decimal.width <= 256 :
      /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Bool|Date|DateTime(?:64)?(?:\(.+\))?)$/.test(base);
  }
  if (isBFloat16QuantileFunction(name)) {
    if (argumentTypes.length !== (name.endsWith('weighted') ? 2 : 1)) return false;
    const unwrap = (type: DataType): string => {
      const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
      return isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    };
    return /^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Bool|Date|DateTime(?:\(.+\))?)$/.test(unwrap(argumentTypes[0]!)) &&
      (!name.endsWith('weighted') || /^(?:UInt(?:8|16|32|64|128|256)|Bool)$/.test(unwrap(argumentTypes[1]!)));
  }
  if (isPrometheusHistogramQuantileFunction(name)) {
    if (argumentTypes.length !== 2) return false;
    const unwrap = (type: DataType): string => {
      const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
      return isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    };
    return /^Float(?:32|64)$/.test(unwrap(argumentTypes[0]!)) &&
      /^(?:UInt(?:8|16|32|64|128|256)|Float(?:32|64)|Bool)$/.test(unwrap(argumentTypes[1]!));
  }
  if (isDeterministicQuantileFunction(name)) {
    if (argumentTypes.length !== 2) return false;
    const unwrap = (type: DataType): string => {
      const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
      return isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    };
    return /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Bool|Date|DateTime(?:\(.+\))?)$/.test(unwrap(argumentTypes[0]!)) &&
      /^(?:UInt(?:8|16|32|64|128|256)|Bool)$/.test(unwrap(argumentTypes[1]!));
  }
  if (isTDigestQuantileFunction(name) || isTimingQuantileFunction(name)) {
    if (argumentTypes.length !== (name.endsWith('weighted') ? 2 : 1)) return false;
    const unwrap = (type: DataType): string => {
      const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
      return isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    };
    return /^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Bool|Date|DateTime(?:\(.+\))?)$/.test(unwrap(argumentTypes[0]!)) &&
      (!name.endsWith('weighted') || /^(?:UInt(?:8|16|32|64|128|256|512)|Bool)$/.test(unwrap(argumentTypes[1]!)));
  }
  if (isReservoirQuantileFunction(name)) {
    if (argumentTypes.length !== 1) return false;
    const type = argumentTypes[0]!;
    const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
    const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    return /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|Bool|Date|DateTime(?:64)?(?:\(.+\))?|Decimal(?:\(.+\)|(?:32|64|128|256|512)\(\d+\)))$/.test(base);
  }
  if (isBivariateStatisticFunction(name)) {
    if (argumentTypes.length !== 2) return false;
    return argumentTypes.every((type) => {
      const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
      const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
      const basic = /^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Bool)$/.test(base);
      return basic || name.endsWith('stable') &&
        /^(?:U?Int(?:128|256|512)|Decimal(?:\(.+\)|(?:32|64|128|256)\(\d+\))|Date(?:32)?|DateTime(?:64)?(?:\(.+\))?)$/.test(base);
    });
  }
  if (isVarianceFunction(name)) {
    if (argumentTypes.length !== 1) return false;
    const type = argumentTypes[0]!;
    const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
    const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    return /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|BFloat16|Decimal\(.+\)|Bool)$/.test(base) ||
      /^Decimal(?:32|64|128|256)\(\d+\)$/.test(base) ||
      name.endsWith('stable') && /^(?:Date(?:32)?|DateTime(?:64)?(?:\(.+\))?)$/.test(base);
  }
  if (isWeightedQuantileFunction(name)) {
    if (argumentTypes.length !== 2) return false;
    const unwrap = (type: DataType): string => {
      const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
      return isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    };
    const value = unwrap(argumentTypes[0]!);
    if (isInterpolatedWeightedQuantileFunction(name)) {
      return (/^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Date|DateTime(?:64)?(?:\(.+\))?|Bool)$/.test(value) || decimalTypeInfo(value) !== undefined) &&
        /^(?:UInt(?:8|16|32|64|128|256)|Bool)$/.test(unwrap(argumentTypes[1]!));
    }
    return /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|Decimal\(.+\)|Date|DateTime(?:64)?(?:\(.+\))?|Bool)$/.test(value) &&
      /^(?:UInt(?:8|16|32|64|128|256|512)|Bool)$/.test(unwrap(argumentTypes[1]!));
  }
  if (isExactQuantileFunction(name)) {
    if (argumentTypes.length !== 1) return false;
    const type = argumentTypes[0]!;
    const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
    const base = isNullableDataType(scalar) ? scalar.slice(9, -1) : scalar;
    if (isInterpolatedExactQuantileFunction(name)) {
      return /^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|Date|DateTime(?:\(.+\))?|Bool)$/.test(base);
    }
    return /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|Decimal\(.+\)|Date(?:32|Time(?:64)?(?:\(.+\))?)?|Bool)$/.test(base);
  }
  if (['argmin', 'argmax', 'argandmin', 'argandmax'].includes(name)) return argumentTypes.length === 2 && isAggregateComparisonType(argumentTypes[1]!);
  if (name === 'min' || name === 'max') return argumentTypes.length === 1 && isAggregateComparisonType(argumentTypes[0]!);
  if (['sumif', 'avgif'].includes(name)) return argumentTypes.length === 2;
  if (['sum', 'avg', 'min', 'max', 'countif', 'groupconcat', 'grouparray', 'grouparraylast', 'grouparraysorted', 'groupuniqarray', 'any', 'anylast', 'anyheavy']
    .includes(name)) return argumentTypes.length === 1;
  return false;
}

function funnelScalarType(type: DataType): DataType {
  let scalar = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  if (isLowCardinalityDataType(scalar)) scalar = lowCardinalityElementDataType(scalar);
  if (isNullableDataType(scalar)) scalar = scalar.slice(9, -1) as DataType;
  return scalar;
}

export function windowFunnelTimestampWidth(type: DataType): number | undefined {
  const scalar = funnelScalarType(type);
  if (isArrayDataType(scalar)) return undefined;
  const base = baseDataType(scalar);
  if (base === 'Bool' || base === 'UInt8') return 1;
  if (base === 'Date' || base === 'UInt16') return 2;
  if (base === 'DateTime' || base === 'UInt32') return 4;
  if (base === 'UInt64') return 8;
  if (base === 'UInt128') return 16;
  if (base === 'UInt256') return 32;
  return undefined;
}

export function sequenceTimestampLayout(type: DataType): { width: number; signed: boolean; scale: bigint } | undefined {
  const scalar = funnelScalarType(type);
  if (baseDataType(scalar) === 'DateTime64') {
    const precision = dateTime64PrecisionOf(scalar);
    return precision === undefined ? undefined : { width: 8, signed: true, scale: 10n ** BigInt(precision) };
  }
  const width = windowFunnelTimestampWidth(scalar);
  return width === undefined ? undefined : { width, signed: false, scale: 1n };
}

export function movingArrayResultType(name: string, type: DataType): DataType | undefined {
  const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  const value = isNullableDataType(scalar) ? scalar.slice(9, -1) as DataType : scalar;
  if (isArrayDataType(value) || isTupleDataType(value) || isMapDataType(value)) return undefined;
  const decimal = decimalTypeInfo(value);
  if (decimal !== undefined) return `Decimal(${decimal.width <= 128 ? 38 : 76}, ${decimal.scale})` as DataType;
  const base = baseDataType(value);
  if (!/^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|BFloat16|Bool)$/.test(base)) return undefined;
  if (name === 'grouparraymovingavg') return 'Float64';
  if (base === 'Bool' || /^UInt(?:8|16|32|64)$/.test(base)) return 'UInt64';
  if (/^Int(?:8|16|32|64)$/.test(base)) return 'Int64';
  return base === 'Float32' || base === 'Float64' || base === 'BFloat16' ? 'Float64' : base as DataType;
}

export function normalizeAggregateParameter(type: DataType, parameter: AggregateFunctionParameter): ColumnValue {
  if (isLowCardinalityDataType(type)) return normalizeAggregateParameter(lowCardinalityElementDataType(type), parameter);
  if (isNullableDataType(type)) return parameter === null ? null : normalizeAggregateParameter(type.slice(9, -1) as DataType, parameter);
  const value = isAggregateDecimalParameter(parameter) ? parameter.decimal :
    typeof parameter === 'object' && parameter !== null && 'tuple' in parameter ? parameter.tuple : parameter;
  if (isArrayDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Expected an array default for ${type}`);
    return value.map((item: AggregateFunctionParameter) => normalizeAggregateParameter(arrayElementDataType(type), item));
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    if (!Array.isArray(value) || value.length !== fields.length) throw new Error(`Expected a tuple default for ${type}`);
    return fields.map((field, index) => normalizeAggregateParameter(field.type, value[index] as AggregateFunctionParameter));
  }
  const base = baseDataType(type);
  if (base === 'String' && (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')) return String(value);
  if (/^U?Int(?:8|16|32)$/.test(base) && (typeof value === 'bigint' || typeof value === 'string' || typeof value === 'boolean')) {
    return normalizeValue(type, Number(value));
  }
  if (/^Float(?:32|64)$/.test(base) && (typeof value === 'bigint' || typeof value === 'string' || typeof value === 'boolean')) {
    return normalizeValue(type, Number(value));
  }
  if (base === 'Bool' && (value === 0n || value === 1n || value === 0 || value === 1)) return value === 1n || value === 1;
  return normalizeValue(type, value);
}

export function legacyMapAggregateTypes(name: string, types: readonly DataType[]): {
  readonly keyType: DataType; readonly valueTypes: readonly DataType[];
} | undefined {
  if (!/^(?:summap|summapwithoverflow|minmap|maxmap)$/.test(name)) return undefined;
  const arrays = types.length === 1 && isTupleDataType(types[0]!)
    ? tupleFields(types[0]!).map((field) => field.type) : types;
  if (arrays.length < 2 || !arrays.every(isArrayDataType)) return undefined;
  const elements = arrays.map(arrayElementDataType);
  const keyType = elements[0]!;
  const valueTypes = elements.slice(1);
  if (!isTopKValueType(keyType)) return undefined;
  const numeric = (type: DataType): boolean => {
    const scalar = isNullableDataType(type) ? type.slice(9, -1) as DataType : type;
    if (isArrayDataType(scalar) || isTupleDataType(scalar) || isMapDataType(scalar)) return false;
    return /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64))$/.test(baseDataType(scalar)) ||
      decimalTypeInfo(scalar) !== undefined;
  };
  if (!valueTypes.every((type) => name.startsWith('sum') ? numeric(type) : isTopKValueType(type))) return undefined;
  return { keyType, valueTypes };
}

export function legacyMapValueSerializationType(type: DataType, version: 0 | 1): DataType {
  if (version === 0) return type;
  const nullable = isNullableDataType(type);
  const scalar = nullable ? type.slice(9, -1) as DataType : type;
  const decimal = decimalTypeInfo(scalar);
  const base = baseDataType(scalar);
  const promoted = decimal !== undefined ? (decimal.width <= 128 ? `Decimal(38, ${decimal.scale})` : `Decimal(76, ${decimal.scale})`)
    : /^UInt(?:8|16|32|64)$/.test(base) ? 'UInt64'
      : /^Int(?:8|16|32|64)$/.test(base) ? 'Int64'
        : /^(?:Float(?:32|64)|BFloat16)$/.test(base) ? 'Float64' : scalar;
  return (nullable ? `Nullable(${promoted})` : promoted) as DataType;
}

function isTopKValueType(type: DataType): boolean {
  if (isLowCardinalityDataType(type)) return isTopKValueType(lowCardinalityElementDataType(type));
  if (isNullableDataType(type)) return isTopKValueType(type.slice(9, -1) as DataType);
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) return true;
  if (isArrayDataType(type)) return isTopKValueType(arrayElementDataType(type));
  if (isTupleDataType(type)) return tupleFields(type).every((field) => isTopKValueType(field.type));
  if (isMapDataType(type)) return mapKeyValueDataTypes(type).every(isTopKValueType);
  const base = baseDataType(type);
  return /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|BFloat16|Bool|String|Date(?:32|Time(?:64)?)?|UUID|IPv4|IPv6|Enum(?:8|16))$/.test(base) ||
    isFixedStringDataType(base) || decimalTypeInfo(type) !== undefined;
}

export function timeZoneOf(value: DataType): string | undefined {
  return timeZoneOfCache(value);
}

function computeTimeZoneOf(value: DataType): string | undefined {
  const simpleAggregate = simpleAggregateFunctionInfo(value);
  if (simpleAggregate !== undefined) return timeZoneOf(simpleAggregate.argumentType);
  const elementType = isLowCardinalityDataType(value) ? lowCardinalityElementDataType(value) : value;
  const scalar = isNullableDataType(elementType) ? elementType.slice(9, -1) : elementType;
  return /^DateTime\('([^']+)'\)$/.exec(scalar)?.[1] ??
    /^DateTime64\([0-9](?:,\s*'([^']+)')?\)$/.exec(scalar)?.[1];
}

export function dateTime64PrecisionOf(value: DataType): DateTime64Precision | undefined {
  return dateTime64PrecisionOfCache(value);
}

function computeDateTime64PrecisionOf(value: DataType): DateTime64Precision | undefined {
  const simpleAggregate = simpleAggregateFunctionInfo(value);
  if (simpleAggregate !== undefined) return dateTime64PrecisionOf(simpleAggregate.argumentType);
  const elementType = isLowCardinalityDataType(value) ? lowCardinalityElementDataType(value) : value;
  const scalar = isNullableDataType(elementType) ? elementType.slice(9, -1) : elementType;
  if (scalar === 'DateTime64') return 3;
  const precision = /^DateTime64\(([0-9])(?:,\s*'[^']+')?\)$/.exec(scalar)?.[1];
  return precision === undefined ? undefined : Number(precision) as DateTime64Precision;
}

export function validateIdentifier(value: string): string {
  if (value === '' || value.includes('\0')) throw new Error(`Invalid identifier: ${JSON.stringify(value)}`);
  return value;
}

/**
 * A value that already has the form in which its column keeps it. Without this mark a bigint for a Decimal or DateTime64
 * column would be read as a whole number and scaled again.
 */
export class StoredValue {
  constructor(readonly value: ColumnValue) {}
}

/** A file name for any identifier: all bytes except letters, digits and underscores are written as %XX, as in ClickHouse. */
export function escapeFileName(name: string): string {
  return /^\w*$/.test(name) ? name :
    [...Buffer.from(name, 'utf8')].map((byte) => {
      const character = String.fromCharCode(byte);
      return /\w/.test(character) ? character : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }).join('');
}

export function unescapeFileName(name: string): string {
  if (!name.includes('%')) return name;
  const bytes: number[] = [];
  for (const [, code, character] of name.matchAll(/%([0-9A-F]{2})|([\s\S])/g)) {
    if (code !== undefined) bytes.push(Number.parseInt(code, 16));
    else bytes.push(...Buffer.from(character!, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

export function normalizeValue(type: DataType, value: unknown): ColumnValue {
  if (value instanceof StoredValue) return value.value;
  if (value === undefined) {
    throw new Error(`${type} does not accept an undefined value`);
  }

  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return normalizeValue(simpleAggregate.argumentType, value);

  if (isVariantDataType(type)) {
    if (value === null) return null;
    const variants = variantDataTypes(type);
    const source = isDynamicValue(value) ? value.type : inferDynamicDataType(value);
    if (source === 'Nothing') return null;
    if (!variants.includes(source as DataType)) throw new Error(`Type ${source} is not a variant of ${type}`);
    return isDynamicValue(value) ? value :
      new DynamicValue(source as DataType, normalizeDynamicTypedValue(source as DataType, value));
  }

  if (isAggregateFunctionDataType(type)) {
    if (value instanceof Uint8Array) return copyState(value);
    if (typeof value === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(value)) {
      return Buffer.from(value.slice(2), 'hex');
    }
    throw new Error(`Expected opaque AggregateFunction state bytes for ${type}`);
  }

  if (isLowCardinalityDataType(type)) {
    return normalizeValue(lowCardinalityElementDataType(type), value);
  }
  if (isNullableDataType(type)) {
    return value === null ? null : normalizeValue(type.slice('Nullable('.length, -1) as DataType, value);
  }
  if (isArrayDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Expected ${type}, received ${typeof value}`);
    const elementType = arrayElementDataType(type);
    return mapPreservingFloatBits(value, (element) => normalizeValue(elementType, element));
  }
  if (isMapDataType(type)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    let entries: readonly (readonly [unknown, unknown])[];
    if (value instanceof Map) {
      entries = [...value.entries()];
    } else if (Array.isArray(value)) {
      entries = value.map((entry, index) => {
        if (!Array.isArray(entry) || entry.length !== 2) {
          throw new Error(`Expected key/value pair ${index + 1} for ${type}`);
        }
        return pairPreservingFloatBits(entry[0], entry[1]);
      });
    } else if (
      keyType === 'String' && typeof value === 'object' && value !== null &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ) {
      entries = Object.entries(value as Record<string, unknown>);
    } else {
      throw new Error(`Expected ${type} as ordered key/value pairs${keyType === 'String' ? ' or an object' : ''}`);
    }
    return entries.map(([key, item], index) => {
      const normalizedKey = normalizeValue(keyType, key);
      if (normalizedKey === null) throw new Error(`Map key ${index + 1} cannot be NULL`);
      return pairPreservingFloatBits(normalizedKey, normalizeValue(valueType, item));
    });
  }
  if (isTupleDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Expected ${type}, received ${typeof value}`);
    const tupleValue = value;
    const fields = tupleFields(type);
    if (tupleValue.length !== fields.length) {
      throw new Error(`Expected ${fields.length} elements for ${type}, received ${tupleValue.length}`);
    }
    return mapPreservingFloatBits(fields, (field, index) => normalizeValue(field.type, tupleValue[index]));
  }
  if (type === 'Nothing') {
    if (value === null) return null;
    throw new Error('Nothing columns only accept NULL values');
  }

  if (value === null && isNullableValueType(type)) return null;
  const baseType = baseDataType(type);
  if (baseType === 'Dynamic') return normalizeDynamicValue(value);
  if (isDynamicIntegerType(baseType)) {
    return normalizeDynamicIntegerValue(baseType, isExactNumericLiteral(value) ? value.text : value);
  }
  if (value === null) {
    throw new Error(`${type} columns do not accept NULL values`);
  }
  if (baseType === 'Nothing') throw new Error(`${type} columns only accept NULL values`);
  if (baseType === 'JSON') {
    const jsonType = isNullableDataType(type) ? type.slice('Nullable('.length, -1) : type;
    return normalizeJsonValue(value, jsonType, (pathType, pathValue, fromJsonText, dateTimeMode) => {
      if (!isDataType(pathType)) throw new Error(`Unsupported JSON path type ${pathType}`);
      return normalizeJsonTypedPath(pathType, pathValue, fromJsonText, dateTimeMode);
    }) as ColumnValue;
  }

  if (baseType === 'Time' || baseType === 'Time64') {
    const precision = baseType === 'Time64' ? time64PrecisionOf(type) ?? 3 : undefined;
    if (precision !== undefined && typeof value === 'bigint') return rescaleTimeValue(value, precision, precision);
    const ticks = typeof value === 'string' ? parseTimeText(value, precision) :
      typeof value === 'number' ? normalizeTimeFloat(value, precision ?? 0) : normalizeTimeSeconds(value, precision ?? 0);
    return precision === undefined ? Number(ticks) : ticks;
  }
  if (baseType === 'DateTime64') {
    const precision = dateTime64PrecisionOf(type);
    if (precision === undefined) throw new Error(`Missing precision for ${type}`);
    if (isExactNumericLiteral(value)) {
      return validateDateTime64Ticks(numericSecondsToTicks(value.text, precision), precision);
    }
    return normalizeDateTime64Value(value, precision, timeZoneOf(type));
  }
  const decimalInfo = decimalTypeInfo(type);
  if (decimalInfo !== undefined) {
    return decimalToScaledInteger(value, decimalInfo.scale, decimalInfo.maxPrecision, type);
  }
  if (baseType === 'UUID' || baseType === 'IPv4' || baseType === 'IPv6') {
    return normalizeAddressValue(baseType, value);
  }
  if (isFixedStringDataType(baseType)) return normalizeFixedStringValue(baseType, value);
  if (isExactNumericLiteral(value)) {
    value = baseType === 'UInt64' || baseType === 'Int64'
      ? decimalToScaledInteger(value, 0, 20, type)
      : Number(value.text);
  }

  if (baseType === 'Date') return normalizeDateValue(value);
  if (baseType === 'Date32') return normalizeDate32Value(value);
  if (baseType === 'Enum8' || baseType === 'Enum16') {
    const enumType = isNullableDataType(type) ? type.slice('Nullable('.length, -1) : type;
    return enumCodeForValue(enumType, value);
  }
  if (baseType === 'DateTime') return normalizeDateTimeValue(value, timeZoneOf(type));

  if (baseType === 'String') {
    if (typeof value === 'string') return value;
    if (value instanceof Uint8Array) return decodeByteString(value);
    throw new Error(`Expected String or bytes, received ${typeof value}`);
  }

  if (baseType === 'Bool') {
    return decodeBoolByte(encodeBoolByte(value));
  }

  if (baseType === 'UInt64' || baseType === 'Int64') {
    let integer: bigint;
    try {
      if (typeof value === 'bigint') integer = value;
      else if (typeof value === 'string' && /^-?[0-9]+$/.test(value)) integer = BigInt(value);
      else if (typeof value === 'number' && Number.isSafeInteger(value)) integer = BigInt(value);
      else throw new Error();
    } catch {
      throw new Error(`Expected ${type}, received ${String(value)}`);
    }
    const [min, max] = baseType === 'UInt64'
      ? [0n, 18_446_744_073_709_551_615n]
      : [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n];
    if (integer < min || integer > max) {
      throw new Error(`${integer} is outside the range of ${type}`);
    }
    return integer;
  }

  if (baseType === 'Float32' || baseType === 'Float64' || baseType === 'BFloat16') {
    const number = typeof value === 'string' ? parseFloatText(value) : value;
    if (typeof number !== 'number') throw new Error(`Expected ${type}, received ${String(value)}`);
    if (baseType === 'BFloat16') return roundBFloat16(number);
    return baseType === 'Float32' ? roundFloat32PreservingNaN(number) : number;
  }

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected ${type}, received ${String(value)}`);
  }

  if (!Number.isInteger(value)) {
    throw new Error(`Expected an integer for ${type}, received ${value}`);
  }

  const ranges: Record<'UInt8' | 'UInt16' | 'UInt32' | 'Int8' | 'Int16' | 'Int32', readonly [number, number]> = {
    UInt8: [0, 255],
    UInt16: [0, 65_535],
    UInt32: [0, 4_294_967_295],
    Int8: [-128, 127],
    Int16: [-32_768, 32_767],
    Int32: [-2_147_483_648, 2_147_483_647],
  };
  const [min, max] = ranges[baseType as keyof typeof ranges];
  if (value < min || value > max) {
    throw new Error(`${value} is outside the range of ${type}`);
  }
  return value;
}

export function restoreStoredJsonValue(type: DataType, value: JsonObject): JsonObject {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error(`Invalid JSON data type ${type}`);
  for (const hint of options.typedPaths) {
    if (!isDataType(hint.type) || hint.type === 'Dynamic') continue;
    const current = jsonPathValue(value, hint.path);
    if (current === undefined) continue;
    const restored = restoreStoredJsonTypedValue(hint.type, current as JsonValue);
    const parts = hint.path.split('.');
    const parent = parts.length === 1 ? value : jsonPathNode(value, parts.slice(0, -1).join('.'));
    const key = parts.at(-1)!;
    setJsonPathValue(value, hint.path, restored,
      typeof parent === 'object' && parent !== null && isJsonFloatField(parent, key),
      typeof parent === 'object' && parent !== null ? jsonFieldType(parent, key) : undefined);
  }
  return markNormalizedJsonValue(value, type);
}

function restoreStoredJsonTypedValue(type: DataType, value: JsonValue): JsonValue {
  if (value === null) return null;
  const aggregate = simpleAggregateFunctionInfo(type);
  if (aggregate !== undefined) return restoreStoredJsonTypedValue(aggregate.argumentType, value);
  if (isLowCardinalityDataType(type)) return restoreStoredJsonTypedValue(lowCardinalityElementDataType(type), value);
  if (isNullableDataType(type)) return restoreStoredJsonTypedValue(type.slice(9, -1) as DataType, value);
  if (isJsonDataType(type) && typeof value === 'object' && !Array.isArray(value)) {
    return restoreStoredJsonValue(type, value as JsonObject);
  }
  if (isArrayDataType(type) && Array.isArray(value)) {
    const element = arrayElementDataType(type);
    const items = value as JsonValue[];
    items.forEach((item, index) => { items[index] = restoreStoredJsonTypedValue(element, item); });
    return items;
  }
  if (isTupleDataType(type) && Array.isArray(value)) {
    const fields = tupleFields(type);
    const items = value as JsonValue[];
    items.forEach((item, index) => {
      if (fields[index] !== undefined) items[index] = restoreStoredJsonTypedValue(fields[index]!.type, item);
    });
    return items;
  }
  if (isMapDataType(type) && Array.isArray(value)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    for (const entry of value) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const pair = entry as JsonValue[];
      pair[0] = restoreStoredJsonTypedValue(keyType, pair[0]!);
      pair[1] = restoreStoredJsonTypedValue(valueType, pair[1]!);
    }
    return value;
  }
  const base = baseDataType(type);
  const bigint = decimalTypeInfo(type) !== undefined || isDynamicIntegerType(base) ||
    /^(?:U?Int64|DateTime64|Time64|UUID|IPv4|IPv6)$/.test(base);
  return bigint && typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value;
}

function jsonElementText(value: JsonValue): string {
  if (typeof value === 'number') return formatFloatText(value);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return '[' + value.map(jsonElementText).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    return '{' + orderedJsonObjectEntries(value as JsonObject).map(([key, item]) =>
      jsonElementText(key) + ':' + jsonElementText(item),
    ).join(',') + '}';
  }
  return JSON.stringify(value).replaceAll('/', '\\/');
}

function normalizeJsonTypedPath(
  type: DataType, value: unknown, fromJsonText = false, dateTimeMode: DateTimeInputMode = 'best_effort',
): ColumnValue {
  if (value === undefined || value === null) {
    if (type === 'Dynamic' || isNullableValueType(type) || isVariantDataType(type)) return null;
    value = jsonPathDefaultValue(type);
    fromJsonText = false;
  }
  if (type === 'Dynamic') return value as ColumnValue;
  const aggregate = simpleAggregateFunctionInfo(type);
  if (aggregate !== undefined) return normalizeJsonTypedPath(aggregate.argumentType, value, fromJsonText, dateTimeMode);
  if (isLowCardinalityDataType(type)) return normalizeJsonTypedPath(lowCardinalityElementDataType(type), value, fromJsonText, dateTimeMode);
  if (isNullableDataType(type)) return normalizeJsonTypedPath(type.slice(9, -1) as DataType, value, fromJsonText, dateTimeMode);
  if (isArrayDataType(type) && Array.isArray(value)) {
    const elementType = arrayElementDataType(type);
    return value.map((item) => normalizeJsonTypedPath(elementType, item, fromJsonText, dateTimeMode));
  }
  const object = typeof value === 'object' && value !== null && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    ? value as JsonObject : undefined;
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    if (Array.isArray(value)) {
      if (value.length === 0) throw new Error(`Cannot read ${type} from an empty JSON array`);
      const items = value;
      return fields.map((field, index) => normalizeJsonTypedPath(field.type, items[index], fromJsonText, dateTimeMode));
    }
    if (object !== undefined) {
      const entries = orderedJsonObjectEntries(object);
      if (entries.length === 0 || fields[0]?.name !== undefined && !fields.some((field) => Object.hasOwn(object, field.name!))) {
        throw new Error(`Cannot read ${type} from the JSON object`);
      }
      return fields.map((field, index) => normalizeJsonTypedPath(
        field.type, field.name === undefined ? entries[index]?.[1] : object[field.name], fromJsonText, dateTimeMode,
      ));
    }
  }
  if (isMapDataType(type) && (object !== undefined || Array.isArray(value))) {
    if (fromJsonText && object === undefined) throw new Error(`Cannot read ${type} from a JSON array`);
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    const entries = object === undefined ? value as unknown[] : orderedJsonObjectEntries(object);
    return entries.map((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error(`Expected a key/value pair for ${type}`);
      return [
        normalizeJsonTypedPath(keyType, entry[0], fromJsonText, dateTimeMode),
        normalizeJsonTypedPath(valueType, entry[1], fromJsonText, dateTimeMode),
      ];
    });
  }
  const base = baseDataType(type);
  if ((base === 'String' || isFixedStringDataType(base)) && typeof value !== 'string' &&
      !(value instanceof Uint8Array)) {
    value = jsonElementText(value as JsonValue);
  } else if (base === 'Bool' && typeof value !== 'boolean') {
    return normalizeJsonTypedPath('UInt8', value, fromJsonText, dateTimeMode) !== 0;
  } else if (/^U?Int(?:8|16|32|64|128|256|512)$/.test(base)) {
    if (typeof value === 'boolean') value = Number(value);
    if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) value = BigInt(value);
    if (typeof value === 'string') {
      const number = parseFloatText(value);
      if (number !== undefined && Number.isFinite(number)) value = number;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (base.startsWith('UInt') && value < 0) throw new Error(`${value} is outside the range of ${type}`);
      const integer = Math.trunc(value);
      value = isDynamicIntegerType(base) || base === 'UInt64' || base === 'Int64' ? BigInt(integer) : integer;
    }
    if (typeof value === 'bigint' && !isDynamicIntegerType(base) && base !== 'UInt64' && base !== 'Int64') value = Number(value);
  } else if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
    if (typeof value === 'boolean' || typeof value === 'bigint') value = Number(value);
  }
  if (fromJsonText && (base === 'Date' || base === 'Date32' || base === 'IPv4' || base === 'IPv6' || base === 'UUID') &&
      typeof value !== 'string') {
    throw new Error(`Cannot read ${type} from a JSON value`);
  }
  if ((base === 'DateTime' || base === 'DateTime64') && typeof value === 'string') {
    const precision = base === 'DateTime64' ? dateTime64PrecisionOf(type) ?? 3 : undefined;
    const parsed = parseDateTimeStringWithOperations(value, precision, dateTimeMode, timeZoneOf(type) ?? effectiveTimeZone() ?? 'UTC', {
      fromParts: clickHouseDateTimeFromParts, offsetAt: timeZoneOffsetAt,
    });
    return typeof parsed === 'bigint' && precision !== undefined ? validateDateTime64Ticks(parsed, precision) : parsed;
  }
  const normalized = normalizeValue(type, value);
  return normalized instanceof Uint8Array ? Buffer.from(normalized).toString('utf8') : normalized;
}

export function normalizeDynamicValue(value: unknown): DynamicValue {
  const type = isDynamicValue(value) ? value.type : inferDynamicDataType(value);
  const rawValue = isDynamicValue(value) ? value.value : value;
  if (isDynamicIntegerType(type)) {
    return new DynamicValue(type, normalizeDynamicIntegerValue(type, rawValue));
  }
  if (type === 'Dynamic' || !isDataType(type)) {
    throw new Error(`Dynamic values require a concrete supported data type, received ${type}`);
  }
  return new DynamicValue(type, normalizeDynamicTypedValue(type, rawValue));
}

function normalizeDynamicTypedValue(type: DataType, value: unknown): ColumnValue {
  if (value === null) return normalizeValue(type, value);
  if (isNullableDataType(type)) return normalizeDynamicTypedValue(type.slice(9, -1) as DataType, value);
  if (isLowCardinalityDataType(type)) return normalizeDynamicTypedValue(lowCardinalityElementDataType(type), value);
  if (isArrayDataType(type) && Array.isArray(value)) {
    return value.map((item) => normalizeDynamicTypedValue(arrayElementDataType(type), item));
  }
  if (isTupleDataType(type) && Array.isArray(value)) {
    const fields = tupleFields(type);
    if (fields.length !== value.length) return normalizeValue(type, value);
    return value.map((item, index) => normalizeDynamicTypedValue(fields[index]!.type, item));
  }
  if (isMapDataType(type) && Array.isArray(value)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return value.map((entry) => Array.isArray(entry) && entry.length === 2
      ? [normalizeDynamicTypedValue(keyType, entry[0]), normalizeDynamicTypedValue(valueType, entry[1])]
      : normalizeValue(type, value)) as ColumnValue;
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined && typeof value === 'bigint') {
    return normalizeValue(type, formatDecimalValue(value, decimal.scale));
  }
  const precision = dateTime64PrecisionOf(type);
  if (precision !== undefined && typeof value === 'bigint') {
    formatDateTime64Value(value, precision, timeZoneOf(type));
    return value;
  }
  const timePrecision = time64PrecisionOf(type);
  if (timePrecision !== undefined && typeof value === 'bigint') {
    return rescaleTimeValue(value, timePrecision, timePrecision);
  }
  return normalizeValue(type, value);
}

function normalizeDynamicIntegerValue(type: DynamicIntegerType, value: unknown): bigint {
  let integer: bigint;
  if (typeof value === 'bigint') integer = value;
  else if (typeof value === 'string' && /^-?[0-9]+$/.test(value)) integer = BigInt(value);
  else if (typeof value === 'number' && Number.isSafeInteger(value)) integer = BigInt(value);
  else throw new Error(`Expected an exact integer for ${type}, received ${String(value)}`);
  const bits = BigInt(Number(type.match(/[0-9]+/)?.[0]));
  const signed = type.startsWith('Int');
  const minimum = signed ? -(1n << (bits - 1n)) : 0n;
  const maximum = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
  if (integer < minimum || integer > maximum) throw new Error(`${integer} is outside the range of ${type}`);
  return integer;
}

function inferDynamicDataType(value: unknown): DataType | DynamicIntegerType {
  if (isDynamicValue(value)) return value.type;
  if (value === null) return 'Nothing';
  if (isExactNumericLiteral(value)) {
    return /^-?(?:0|[1-9]\d*)$/.test(value.text)
      ? inferDynamicDataType(BigInt(value.text))
      : 'Float64';
  }
  if (typeof value === 'string') return 'String';
  if (typeof value === 'boolean') return 'Bool';
  if (typeof value === 'bigint') {
    if (value >= -(1n << 63n) && value <= (1n << 63n) - 1n) return 'Int64';
    if (value >= 0n && value <= 0xffff_ffff_ffff_ffffn) return 'UInt64';
    if (value >= -(1n << 127n) && value < 0n) return 'Int128';
    if (value >= 0n && value <= (1n << 128n) - 1n) return 'UInt128';
    if (value >= -(1n << 255n) && value < 0n) return 'Int256';
    if (value >= 0n && value <= (1n << 256n) - 1n) return 'UInt256';
    if (value >= -(1n << 511n) && value < 0n) return 'Int512';
    if (value >= 0n && value <= (1n << 512n) - 1n) return 'UInt512';
    throw new Error(`Integer ${value} is outside the supported Dynamic integer range`);
  }
  if (typeof value === 'number') return Number.isSafeInteger(value) ? 'Int64' : 'Float64';
  if (value instanceof Uint8Array) {
    const type = `FixedString(${value.byteLength})`;
    if (!isDataType(type)) throw new Error(`Unsupported Dynamic byte value ${type}`);
    return type;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return 'Array(Nothing)';
    const elementTypes = value.map(inferDynamicDataType);
    const uniqueTypes = [...new Set(elementTypes.filter((type) => type !== 'Nothing'))];
    let elementType: string;
    if (uniqueTypes.length === 0) elementType = 'Nothing';
    else if (uniqueTypes.length === 1) {
      const onlyType = uniqueTypes[0]!;
      elementType = elementTypes.includes('Nothing') ? `Nullable(${onlyType})` : onlyType;
    } else elementType = 'Dynamic';
    const arrayType = `Array(${elementType})`;
    return isDataType(arrayType) ? arrayType : 'Array(Dynamic)';
  }
  if (typeof value === 'object' && value !== null &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return 'JSON';
  }
  throw new Error(`Cannot infer a Dynamic type for ${typeof value}`);
}

export function jsonPathDefaultValue(type: string): unknown {
  if (!isDataType(type)) throw new Error(`Unsupported JSON path type ${type}`);
  if (isVariantDataType(type)) return null;
  if (isNullableValueType(type)) return null;
  if (isJsonDataType(type)) return Object.create(null) as JsonObject;
  if (isArrayDataType(type) || isMapDataType(type)) return [];
  if (isTupleDataType(type)) {
    return tupleFields(type).map((field) => jsonPathDefaultValue(field.type));
  }
  if (isFixedStringDataType(type)) return Buffer.alloc(fixedStringLength(type));
  if (isEnumDataType(type)) return enumDefaultValue(type);
  if (isDynamicIntegerType(baseDataType(type))) return 0n;

  switch (baseDataType(type)) {
    case 'String': return '';
    case 'Bool': return false;
    case 'Dynamic': return null;
    case 'Nothing': return null;
    case 'UInt64':
    case 'Int64':
    case 'DateTime64':
    case 'Time64':
    case 'Decimal32':
    case 'Decimal64':
    case 'Decimal128':
    case 'Decimal256':
    case 'Decimal512':
    case 'IPv6':
    case 'UUID': return 0n;
    case 'IPv4': return '0.0.0.0';
    default: return 0;
  }
}

const MILLISECONDS_PER_DAY = 86_400_000;
const SECONDS_PER_DAY = 86_400;
const MAX_DATE_DAYS = 0xffff;
const MAX_DATETIME_SECONDS = 0xffff_ffff;
const MIN_DATE32_DAYS = utcMilliseconds(0, 0, 1) / MILLISECONDS_PER_DAY;
const MAX_DATE32_DAYS = utcMilliseconds(9999, 11, 31) / MILLISECONDS_PER_DAY;
const MAX_DATE32_TIMESTAMP_SECONDS = utcMilliseconds(9999, 11, 31, 23, 59, 59) / 1000;

export function normalizeDateValue(value: unknown): number {
  if (typeof value === 'string') return dateToDayNumber(value);
  const integer = nonNegativeInteger(value, 'Date');
  const days = integer <= MAX_DATE_DAYS ? integer : Math.floor(integer / SECONDS_PER_DAY);
  return validateDateDayNumber(days);
}

export function normalizeDate32Value(value: unknown): number {
  if (typeof value === 'string') return dateToDayNumber32(value);
  let integer: number;
  if (typeof value === 'bigint') {
    if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${value} is outside the supported range of Date32`);
    }
    integer = Number(value);
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    integer = value;
  } else {
    throw new Error(`Expected a Date32 value or epoch day number, received ${String(value)}`);
  }
  if (integer < MIN_DATE32_DAYS || integer > MAX_DATE32_TIMESTAMP_SECONDS) {
    throw new Error(`${integer} is outside the range of Date32`);
  }
  const days = integer <= MAX_DATE32_DAYS ? integer : Math.floor(integer / SECONDS_PER_DAY);
  return validateDate32DayNumber(days);
}

export function dateToDayNumber(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) throw new Error(`Expected a Date in YYYY-MM-DD format, received ${JSON.stringify(value)}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const milliseconds = utcMilliseconds(year, month - 1, day);
  const date = new Date(milliseconds);
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid Date ${JSON.stringify(value)}`);
  }
  return validateDateDayNumber(milliseconds / MILLISECONDS_PER_DAY);
}

export function dateToDayNumber32(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) throw new Error(`Expected a Date32 in YYYY-MM-DD format, received ${JSON.stringify(value)}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const milliseconds = utcMilliseconds(year, month - 1, day);
  const date = new Date(milliseconds);
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid Date32 ${JSON.stringify(value)}`);
  }
  return validateDate32DayNumber(milliseconds / MILLISECONDS_PER_DAY);
}

export function dayNumberToDate(value: number): string {
  const days = validateDateDayNumber(value);
  return new Date(days * MILLISECONDS_PER_DAY).toISOString().slice(0, 10);
}

export function dayNumberToDate32(value: number): string {
  const days = validateDate32DayNumber(value);
  return new Date(days * MILLISECONDS_PER_DAY).toISOString().slice(0, 10);
}

export function normalizeDateTimeValue(value: unknown, timeZone?: string): number {
  if (typeof value === 'string') return Math.max(0, Math.min(MAX_DATETIME_SECONDS, dateTimeTextToSeconds(value, timeZone)));
  if (typeof value === 'bigint') {
    if (value < 0n) return 0;
    if (value > BigInt(MAX_DATETIME_SECONDS)) return MAX_DATETIME_SECONDS;
    return Number(value);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Expected DateTime text or epoch seconds, received ${String(value)}`);
  }
  return Math.max(0, Math.min(MAX_DATETIME_SECONDS, Math.trunc(value)));
}

export function dateTimeToSecondNumber(value: string, timeZone?: string): number {
  return validateDateTimeSecondNumber(dateTimeTextToSeconds(value, timeZone));
}

export function dateToDateTimeSeconds(dayNumber: number, timeZone?: string): number {
  const parts = utcParts(validateDate32DayNumber(dayNumber) * MILLISECONDS_PER_DAY);
  const zone = timeZone ?? effectiveTimeZone();
  const midnight = { ...parts, millisecond: 0 };
  return Math.floor((zone === undefined
    ? localDateTimeToMilliseconds(midnight)
    : zonedDateTimeToMilliseconds(midnight, zone, true)) / 1000);
}

export function clickHouseDateTimeFromParts(
  year: number, month: number, day: number, hour: number, minute: number, second: number, timeZone: string,
): number {
  const midnight = utcMilliseconds(year, month - 1, day) / 1000;
  const wallSeconds = midnight + hour * 3600 + minute * 60 + second;
  return dateTimeFromWallSeconds(wallSeconds, timeZone, midnight);
}

const calendarStart = utcMilliseconds(1900, 0, 1) / 1000;
const calendarEnd = utcMilliseconds(2300, 0, 1) / 1000;

/** Resolve a local clock reading using the transition rules for its calendar day. */
export function dateTimeFromWallSeconds(
  wallSeconds: number, timeZone: string, midnight = Math.floor(wallSeconds / SECONDS_PER_DAY) * SECONDS_PER_DAY,
): number {
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return wallSeconds;
  if (midnight >= calendarStart && midnight < calendarEnd && hasTimeZoneData(timeZone)) {
    return clickHouseLocalDateTimeSeconds(wallSeconds, timeZone, midnight);
  }
  const wall = new Date(wallSeconds * 1000);
  return Math.floor(zonedDateTimeToMilliseconds({
    year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate(),
    hour: wall.getUTCHours(), minute: wall.getUTCMinutes(), second: wall.getUTCSeconds(), millisecond: 0,
  }, timeZone) / 1000);
}

function dateTimeTextToSeconds(value: string, timeZone?: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?$/.exec(value);
  let milliseconds: number;
  if (match !== null) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4] ?? 0);
    const minute = Number(match[5] ?? 0);
    const second = Number(match[6] ?? 0);
    const millisecond = match[7] === undefined ? 0 : Math.floor(Number(`0.${match[7]}`) * 1000);
    validateCalendarDate(year, month, day);
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error(`Invalid DateTime ${JSON.stringify(value)}`);
    }
    const parts = { year, month, day, hour, minute, second, millisecond };
    milliseconds = timeZone === undefined
      ? localDateTimeToMilliseconds(parts)
      : zonedDateTimeToMilliseconds(parts, timeZone);
  } else {
    milliseconds = Date.parse(value);
    if (!Number.isFinite(milliseconds)) {
      throw new Error(`Expected a DateTime string, received ${JSON.stringify(value)}`);
    }
  }
  return Math.floor(milliseconds / 1000);
}

export function secondNumberToDateTime(value: number, timeZone?: string): string {
  const seconds = validateDateTimeSecondNumber(value);
  return formatUnixSeconds(seconds, timeZone);
}

export function normalizeDateTime64Value(
  value: unknown,
  precision: DateTime64Precision,
  timeZone?: string,
): bigint {
  const scale = dateTime64Scale(precision);
  let ticks: bigint;
  if (typeof value === 'bigint') {
    ticks = value * scale;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`Expected DateTime64 text or seconds, received ${String(value)}`);
    ticks = numericSecondsToTicks(value.toString(), precision);
  } else if (typeof value === 'string') {
    const numberText = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)$|^[+-]?(?:\d+\.\d*|\.\d+)$/.test(value);
    if (numberText) {
      ticks = numericSecondsToTicks(value, precision);
    } else {
      ticks = dateTimeTextToTicks(value, precision, timeZone);
    }
  } else {
    throw new Error(`Expected DateTime64 text or seconds, received ${String(value)}`);
  }
  return validateDateTime64Ticks(ticks, precision);
}

export function formatDateTime64Value(
  value: bigint,
  precision: DateTime64Precision,
  timeZone?: string,
): string {
  const ticks = validateDateTime64Ticks(value, precision);
  const scale = dateTime64Scale(precision);
  const seconds = floorDivide(ticks, scale);
  const remainder = ticks - seconds * scale;
  const text = formatUnixSeconds(Number(seconds), timeZone);
  if (precision === 0) return text;
  return `${text}.${remainder.toString().padStart(precision, '0')}`;
}

export function dateTime64ToUnixSeconds(value: bigint, precision: DateTime64Precision): number {
  const ticks = validateDateTime64Ticks(value, precision);
  return Number(floorDivide(ticks, dateTime64Scale(precision)));
}

export function rescaleDateTime64(
  value: bigint,
  fromPrecision: DateTime64Precision,
  toPrecision: DateTime64Precision,
): bigint {
  const ticks = validateDateTime64Ticks(value, fromPrecision);
  const fromScale = dateTime64Scale(fromPrecision);
  const toScale = dateTime64Scale(toPrecision);
  const rescaled = toPrecision >= fromPrecision
    ? ticks * (toScale / fromScale)
    : ticks / (fromScale / toScale);
  return validateDateTime64Ticks(rescaled, toPrecision);
}

function formatUnixSeconds(seconds: number, timeZone?: string): string {
  const pad = (part: number, width = 2) => String(part).padStart(width, '0');
  // The calendar formatter saturates beyond its representable years.
  if (seconds < MIN_DATE32_DAYS * 86400 - 2 * 86400) return '0000-01-01 00:00:00';
  if (seconds > (MAX_DATE32_DAYS + 3) * 86400) return '9999-12-31 23:59:59';
  timeZone ??= effectiveTimeZone();
  if (timeZone === undefined) {
    const date = new Date(seconds * 1000);
    if (date.getFullYear() < 0) return '0000-01-01 00:00:00';
    if (date.getFullYear() > 9999) return '9999-12-31 23:59:59';
    return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }
  const parts = utcParts((seconds + clickHouseTimeZoneOffsetAt(seconds, timeZone)) * 1000);
  if (parts.year < 0) return '0000-01-01 00:00:00';
  if (parts.year > 9999) return '9999-12-31 23:59:59';
  return `${pad(parts.year, 4)}-${pad(parts.month)}-${pad(parts.day)} ` +
    `${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

interface DateTimeParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function parseTupleFields(source: string): readonly TupleFieldDefinition[] | undefined {
  const parts = splitTupleArguments(source);
  if (parts === undefined) return undefined;
  const fields: TupleFieldDefinition[] = [];
  for (const part of parts) {
    const unnamedType = part.trim();
    if (isDataType(unnamedType)) {
      fields.push({ type: unnamedType });
      continue;
    }
    const named = parseNamedTupleField(unnamedType);
    if (named === undefined) return undefined;
    fields.push(named);
  }
  return fields;
}

function isLowCardinalityElementType(value: string): value is LowCardinalityElementDataType {
  const nestedType = /^Nullable\((.+)\)$/.exec(value)?.[1] ?? value;
  return isScalarDataType(nestedType) && nestedType !== 'Nothing' && decimalTypeInfo(nestedType) === undefined;
}

export function splitTupleArguments(source: string): string[] | undefined {
  if (source.trim() === '') return [];
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote !== undefined) {
      if (character === '\\') {
        index += 1;
        continue;
      }
      if (character === quote) {
        if (source[index + 1] === quote) {
          index += 1;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === '(' || character === '[') {
      depth += 1;
    } else if (character === ')' || character === ']') {
      depth -= 1;
      if (depth < 0) return undefined;
    } else if (character === ',' && depth === 0) {
      const part = source.slice(start, index).trim();
      if (part === '') return undefined;
      parts.push(part);
      start = index + 1;
    }
  }
  if (quote !== undefined || depth !== 0) return undefined;
  const finalPart = source.slice(start).trim();
  if (finalPart === '') return undefined;
  parts.push(finalPart);
  return parts;
}

function parseNamedTupleField(source: string): TupleFieldDefinition | undefined {
  let name: string;
  let typeText: string;
  if (source.startsWith('`') || source.startsWith('"')) {
    const quoted = readQuotedName(source);
    if (quoted === undefined) return undefined;
    name = quoted.name;
    typeText = source.slice(quoted.length).trim();
  } else {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(source);
    if (match === null) return undefined;
    name = match[1]!;
    typeText = match[2]!.trim();
  }
  return typeText !== '' && isDataType(typeText) ? { name, type: typeText } : undefined;
}

function isScalarDataType(value: string): value is ScalarDataType {
  if ((DATA_TYPES as readonly string[]).includes(value)) return true;
  if (isFixedStringDataType(value)) return true;
  if (isEnumDataType(value) || isIntervalDataType(value)) return true;
  const match = /^DateTime\('([^']+)'\)$/.exec(value);
  return match !== null && isSupportedTimeZone(match[1] ?? '');
}

function isDateTime64DataType(value: string): value is DateTime64DataType {
  const match = /^DateTime64\(([0-9])(?:,\s*'([^']+)')?\)$/.exec(value);
  return match !== null && (match[2] === undefined || isSupportedTimeZone(match[2]));
}

function isSupportedTimeZone(timeZone: string): boolean {
  return isClickHouseTimeZone(timeZone);
}

export function isClickHouseTimeZone(timeZone: string): boolean {
  if (hasTimeZoneData(timeZone)) return true;
  const fixed = /^Fixed\/UTC[+-](\d{2}):(\d{2}):00$/.exec(timeZone);
  if (fixed === null) return false;
  const hours = Number(fixed[1]);
  const minutes = Number(fixed[2]);
  return minutes < 60 && minutes % 15 === 0 && hours * 60 + minutes <= 14 * 60;
}

function fixedOffsetSeconds(timeZone: string): number | undefined {
  const match = /^Fixed\/UTC([+-])(\d{2}):(\d{2}):(\d{2})$/.exec(timeZone);
  if (match === null) return undefined;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = Number(match[4]);
  if (hours > 23 || minutes > 59 || seconds > 59) {
    throw new Error(`Invalid fixed time zone ${JSON.stringify(timeZone)}`);
  }
  const offset = hours * 3600 + minutes * 60 + seconds;
  return match[1] === '-' ? -offset : offset;
}

const timeZoneFormatters = new Map<string, Intl.DateTimeFormat>();

function createTimeZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = timeZoneFormatters.get(timeZone);
  if (cached !== undefined) return cached;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    era: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  if (timeZoneFormatters.size >= 128) timeZoneFormatters.delete(timeZoneFormatters.keys().next().value!);
  timeZoneFormatters.set(timeZone, formatter);
  return formatter;
}

function timeZoneParts(milliseconds: number, timeZone: string): DateTimeParts {
  const offset = bundledTimeZoneOffsetAt(Math.floor(milliseconds / 1000), timeZone);
  if (offset !== undefined) return utcParts(milliseconds + offset * 1000);
  const parts = createTimeZoneFormatter(timeZone).formatToParts(milliseconds);
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((item) => item.type === type)?.value);
  const year = part('year');
  const era = parts.find((item) => item.type === 'era')?.value;
  return {
    year: era === 'BC' ? 1 - year : year,
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
    second: part('second'),
  };
}

function utcParts(milliseconds: number): DateTimeParts {
  const date = new Date(milliseconds);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
  };
}

let systemZoneKey: string | undefined;
let systemZoneValue: string | undefined;
let systemZoneInitialized = false;

let systemZoneChecked = false;

export function systemTimeZone(): string | undefined {
  // Reading an environment variable is a system call, so within one turn of the event loop it is read once.
  if (systemZoneChecked) return systemZoneValue;
  systemZoneChecked = true;
  setImmediate(() => { systemZoneChecked = false; }).unref();
  if (!systemZoneInitialized || systemZoneKey !== process.env.TZ) {
    systemZoneKey = process.env.TZ;
    let localZone: string | undefined;
    if (systemZoneKey === undefined) {
      try {
        const target = readlinkSync('/etc/localtime');
        const marker = '/zoneinfo/';
        const index = target.indexOf(marker);
        if (index !== -1) localZone = target.slice(index + marker.length);
      } catch {}
    }
    const configured = systemZoneKey ?? localZone;
    systemZoneValue = configured !== undefined && hasTimeZoneData(configured)
      ? configured : Intl.DateTimeFormat().resolvedOptions().timeZone;
    systemZoneInitialized = true;
  }
  return systemZoneValue;
}

export function effectiveTimeZone(): string | undefined {
  return sessionTimeZone() ?? systemTimeZone();
}

export function timeZoneOffsetAt(seconds: number, timeZone?: string): number {
  timeZone ??= effectiveTimeZone();
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return 0;
  const fixed = timeZone === undefined ? undefined : fixedOffsetSeconds(timeZone);
  if (fixed !== undefined) return fixed;
  const bundled = timeZone === undefined ? undefined : bundledTimeZoneOffsetAt(seconds, timeZone);
  if (bundled !== undefined) return bundled;
  const date = new Date(seconds * 1000);
  const parts = timeZone === undefined ? {
    year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(),
    hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds(),
  } : timeZoneParts(seconds * 1000, timeZone);
  return (utcMilliseconds(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) -
    seconds * 1000) / 1000;
}

interface TimeZoneTransition {
  readonly at: number;
  readonly before: number;
  readonly after: number;
}

const timeZoneTransitions = new Map<string, TimeZoneTransition | null>();
const firstLookupSecond = utcMilliseconds(1900, 0, 3) / 1000;
const lastLookupSecond = utcMilliseconds(2300, 0, 1) / 1000 - 2 * 86400;

export function clickHouseTimeZoneOffsetAt(seconds: number, timeZone: string): number {
  const actual = timeZoneOffsetAt(seconds, timeZone);
  if (seconds < firstLookupSecond || seconds >= lastLookupSecond ||
      timeZone === 'UTC' || timeZone === 'Etc/UTC' || fixedOffsetSeconds(timeZone) !== undefined) return actual;
  if (hasTimeZoneData(timeZone)) {
    const nearby = bundledTimeZoneTransitionAfter(seconds - 2 * 86400, timeZone);
    if (nearby === undefined || nearby.at > seconds + 2 * 86400) return actual;

    // The calendar table assigns instants to days by their UTC midnight boundaries.
    let day = Math.floor((seconds + actual) / 86400);
    let start = clickHouseLocalDayStartSeconds(day * 86400, timeZone);
    if (seconds < start) {
      day--;
      start = clickHouseLocalDayStartSeconds(day * 86400, timeZone);
    } else if (seconds >= clickHouseLocalDayStartSeconds((day + 1) * 86400, timeZone)) {
      day++;
      start = clickHouseLocalDayStartSeconds(day * 86400, timeZone);
    }
    const midnight = day * 86400;
    let offset = midnight - start;
    const transition = bundledTimeZoneTransitionAfter(start - 1, timeZone);
    if (transition !== undefined) {
      const from = transition.at + transition.before;
      const to = transition.at + transition.after;
      if (Math.floor(from / 86400) === day || Math.floor(to / 86400) === day) {
        const change = Math.max(-96, Math.min(96, Math.trunc((to - from) / 900)));
        let changeTime = Math.trunc((from - midnight) / 900) & 255;
        if (changeTime + change < 0) changeTime = -change;
        if (seconds >= start + changeTime * 900) offset += change * 900;
      }
    }
    return offset;
  }
  const utcDay = Math.floor(seconds / 86400);
  const key = timeZone + ':' + utcDay;
  let transition = timeZoneTransitions.get(key);
  if (transition === undefined) {
    let low = (utcDay - 2) * 86400;
    let high = (utcDay + 3) * 86400;
    const before = timeZoneOffsetAt(low, timeZone);
    const after = timeZoneOffsetAt(high, timeZone);
    if (before === after) transition = null;
    else {
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (timeZoneOffsetAt(middle, timeZone) === before) low = middle;
        else high = middle;
      }
      transition = { at: high, before, after: timeZoneOffsetAt(high, timeZone) };
    }
    if (timeZoneTransitions.size >= 512) timeZoneTransitions.delete(timeZoneTransitions.keys().next().value!);
    timeZoneTransitions.set(key, transition);
  }
  if (transition === null) return actual;
  const localDay = Math.floor((seconds + actual) / 86400);
  const from = transition.at + transition.before;
  const to = transition.at + transition.after;
  if (Math.floor(from / 86400) !== localDay || Math.floor(to / 86400) !== localDay) return actual;
  const midnight = localDay * 86400;
  const change = Math.trunc((transition.after - transition.before) / 900) * 900;
  let changeTime = Math.trunc((from - midnight) / 900) * 900;
  if (changeTime + change < 0) changeTime = -change;
  // The calendar lookup table records offset changes in 15-minute units.
  return seconds >= midnight - transition.before + changeTime ? transition.before + change : transition.before;
}

function clickHouseLocalDayStartSeconds(midnight: number, timeZone: string): number {
  const nearby = bundledTimeZoneTransitionAfter(midnight - 86401, timeZone);
  if (nearby === undefined || nearby.at > midnight + 86400) {
    return midnight - timeZoneOffsetAt(midnight, timeZone);
  }
  const from = nearby.at + nearby.before;
  const to = nearby.at + nearby.after;
  if (midnight < Math.min(from, to)) return midnight - nearby.before;
  if (midnight >= Math.max(from, to)) return midnight - nearby.after;
  if (from < to) return midnight - nearby.before;
  const laterMidnight = midnight - nearby.after;
  return nearby.at < laterMidnight ? laterMidnight : midnight - nearby.before;
}

function clickHouseLocalDateTimeSeconds(
  wallSeconds: number, timeZone: string, midnight = Math.floor(wallSeconds / 86400) * 86400,
): number {
  const day = midnight / 86400;
  const start = clickHouseLocalDayStartSeconds(midnight, timeZone);

  const transition = bundledTimeZoneTransitionAfter(start - 1, timeZone);
  let elapsed = wallSeconds - midnight;
  if (transition !== undefined) {
    const from = transition.at + transition.before;
    const to = transition.at + transition.after;
    if (Math.floor(from / 86400) === day || Math.floor(to / 86400) === day) {
      const change = Math.max(-96, Math.min(96, Math.trunc((transition.after - transition.before) / 900)));
      let changeTime = Math.trunc((from - midnight) / 900) & 255;
      if (changeTime + change < 0) changeTime = -change;
      // The calendar table records both values in 15-minute units.
      if (elapsed >= changeTime * 900) elapsed -= change * 900;
    }
  }
  return start + elapsed;
}

function zonedDateTimeToMilliseconds(
  parts: DateTimeParts & { readonly millisecond: number },
  timeZone: string,
  startOfDay = false,
): number {
  const wallClockMilliseconds = utcMilliseconds(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    parts.millisecond,
  );
  const fixedOffset = fixedOffsetSeconds(timeZone);
  if (fixedOffset !== undefined) return wallClockMilliseconds - fixedOffset * 1000;
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return wallClockMilliseconds;
  if (parts.year >= 1900 && parts.year <= 2299 && hasTimeZoneData(timeZone)) {
    const wallSeconds = Math.floor(wallClockMilliseconds / 1000);
    const seconds = startOfDay
      ? clickHouseLocalDayStartSeconds(wallSeconds, timeZone)
      : clickHouseLocalDateTimeSeconds(wallSeconds, timeZone);
    return seconds * 1000 + parts.millisecond;
  }

  const offsets = new Set<number>();
  for (let hours = -48; hours <= 48; hours += 6) {
    const instant = wallClockMilliseconds + hours * 3_600_000;
    const zoned = timeZoneParts(instant, timeZone);
    const offset = (utcMilliseconds(
      zoned.year,
      zoned.month - 1,
      zoned.day,
      zoned.hour,
      zoned.minute,
      zoned.second,
    ) - Math.floor(instant / 1000) * 1000) / 1000;
    offsets.add(offset);
  }

  const candidates = [...offsets].map((offset) => wallClockMilliseconds - offset * 1000);
  const exact = candidates.filter((candidate) => sameDateTimeParts(
    timeZoneParts(candidate, timeZone),
    parts,
  ));
  if (exact.length > 0) {
    if (startOfDay) {
      const later = Math.max(...exact);
      const seconds = Math.floor(later / 1000);
      return timeZoneOffsetAt(seconds - 1, timeZone) === timeZoneOffsetAt(seconds, timeZone)
        ? later : Math.min(...exact);
    }
    return parts.year < 1900 || parts.year > 2299 ? Math.max(...exact) : Math.min(...exact);
  }

  const resolved = candidates
    .map((candidate) => ({ candidate, local: timeZoneParts(candidate, timeZone) }))
    .map(({ candidate, local }) => ({
      candidate,
      difference: dateTimePartsAsUtc(local) - dateTimePartsAsUtc(parts),
    }))
    .filter(({ difference }) => startOfDay ? difference > 0 : difference < 0)
    .sort((left, right) => Math.abs(left.difference) - Math.abs(right.difference))[0];
  // Day starts use the earlier offset in a gap, while wall times use the later offset.
  if (resolved !== undefined) return resolved.candidate;
  throw new Error(`Invalid local DateTime for time zone ${JSON.stringify(timeZone)}`);
}

function sameDateTimeParts(left: DateTimeParts, right: DateTimeParts): boolean {
  return left.year === right.year && left.month === right.month && left.day === right.day &&
    left.hour === right.hour && left.minute === right.minute && left.second === right.second;
}

function dateTimePartsAsUtc(parts: DateTimeParts): number {
  return utcMilliseconds(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function dateTimeTextToTicks(
  value: string,
  precision: DateTime64Precision,
  timeZone?: string,
): bigint {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}(?::?\d{2})?)?)?$/.exec(value);
  if (match === null) {
    throw new ClickHouseError('CANNOT_PARSE_DATETIME', `Cannot read DateTime: ${JSON.stringify(value)} is not a date with a time`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  const fractional = match[7] ?? '';
  const explicitZone = match[8];
  validateCalendarDate(year, month, day);
  if (hour > 23 || minute > 59 || second > 59) {
    throw new Error(`Invalid DateTime64 ${JSON.stringify(value)}`);
  }

  let milliseconds: number;
  if (explicitZone !== undefined) {
    const withoutFraction = value.replace(/\.\d+(?=[Zz]|[+-]\d{2}(?::?\d{2})?$)/, '');
    milliseconds = Date.parse(withoutFraction);
    if (!Number.isFinite(milliseconds)) {
      throw new Error(`Invalid DateTime64 ${JSON.stringify(value)}`);
    }
  } else {
    const dateParts = {
      year,
      month,
      day,
      hour,
      minute,
      second,
      millisecond: fractional.length === 0 ? 0 : Number((fractional + '000').slice(0, 3)),
    };
    milliseconds = timeZone === undefined
      ? localDateTimeToMilliseconds(dateParts)
      : zonedDateTimeToMilliseconds(dateParts, timeZone);
  }

  const scale = dateTime64Scale(precision);
  const seconds = Math.floor(milliseconds / 1000);
  const fractionalTicks = precision === 0
    ? 0n
    : BigInt((fractional + '0'.repeat(precision)).slice(0, precision) || '0');
  return BigInt(seconds) * scale + fractionalTicks;
}

function numericSecondsToTicks(value: string, precision: DateTime64Precision): bigint {
  const match = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(value);
  if (match === null) throw new Error(`Invalid DateTime64 seconds value ${JSON.stringify(value)}`);
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2] ?? '0';
  const fractional = match[3] ?? match[4] ?? '';
  const exponent = Number(match[5] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) {
    throw new Error(`DateTime64 seconds value is outside the supported range: ${value}`);
  }
  const digits = BigInt(`${whole}${fractional}` || '0');
  const scaleShift = precision - fractional.length + exponent;
  let ticks = digits;
  if (scaleShift >= 0) {
    ticks *= 10n ** BigInt(scaleShift);
  } else {
    const divisorPower = -scaleShift;
    ticks = divisorPower > 1000 ? 0n : ticks / (10n ** BigInt(divisorPower));
  }
  return sign * ticks;
}

function dateTime64Scale(precision: DateTime64Precision): bigint {
  return 10n ** BigInt(precision);
}

function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value % divisor < 0n ? quotient - 1n : quotient;
}

function validateDateTime64Ticks(value: bigint, precision: DateTime64Precision): bigint {
  const min = -9_223_372_036_854_775_808n;
  const max = 9_223_372_036_854_775_807n;
  if (value < min || value > max) {
    throw new Error(`${value} ticks are outside the range of DateTime64(${precision})`);
  }
  return value;
}

function utcMilliseconds(
  year: number,
  monthIndex: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  millisecond = 0,
): number {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime();
}

function localDateTimeToMilliseconds(parts: DateTimeParts & { readonly millisecond: number }): number {
  const timeZone = effectiveTimeZone();
  if (timeZone !== undefined) return zonedDateTimeToMilliseconds(parts, timeZone);
  const date = new Date(0);
  date.setFullYear(parts.year, parts.month - 1, parts.day);
  date.setHours(parts.hour, parts.minute, parts.second, parts.millisecond);
  return date.getTime();
}

function validateCalendarDate(year: number, month: number, day: number): void {
  const milliseconds = utcMilliseconds(year, month - 1, day);
  const date = new Date(milliseconds);
  if (
    !Number.isInteger(year) || date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date ${year}-${month}-${day}`);
  }
}

function validateDateDayNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATE_DAYS) {
    throw new Error(`${value} is outside the range of Date`);
  }
  return value;
}

function validateDate32DayNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < MIN_DATE32_DAYS || value > MAX_DATE32_DAYS) {
    throw new Error(`${value} is outside the range of Date32`);
  }
  return value;
}

function validateDateTimeSecondNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DATETIME_SECONDS) {
    throw new Error(`${value} is outside the range of DateTime`);
  }
  return value;
}

function nonNegativeInteger(value: unknown, type: string): number {
  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`${value} is outside the supported range of ${type}`);
    }
    return Number(value);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Expected a non-negative integer for ${type}, received ${String(value)}`);
  }
  return value;
}

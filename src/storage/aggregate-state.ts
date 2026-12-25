import { emptyReservoir, insertReservoir, mergeReservoir, parseReservoirRng, reservoirQuantiles, reservoirRngText, reservoirSampleCount, type QuantileReservoir } from './quantile-reservoir.js';
import { addTDigest, decodeTDigest, emptyTDigest, encodeTDigest, mergeTDigest, tdigestQuantiles, type TDigest } from './tdigest.js';
import { addQuantileTiming, decodeQuantileTiming, emptyQuantileTiming, encodeQuantileTiming, mergeQuantileTiming,
  quantileTimingStateLength, quantileTimingValues, type QuantileTiming } from './quantile-timing.js';
import { addQuantileDeterministic, decodeQuantileDeterministic, deterministicStateLength, emptyQuantileDeterministic,
  encodeQuantileDeterministic, mergeQuantileDeterministic, quantileDeterministicValues, type QuantileDeterministic } from './quantile-deterministic.js';
import { addQuantileDD, decodeQuantileDD, emptyQuantileDD, encodeQuantileDD, mergeQuantileDD,
  quantileDDStateLength, quantileDDValues, type QuantileDD } from './quantile-dd.js';
import { addQuantileGK, decodeQuantileGK, emptyQuantileGK, encodeQuantileGK, mergeQuantileGK,
  quantileGKStateLength, quantileGKValueWidth, quantileGKValues, type QuantileGK } from './quantile-gk.js';
import { addBivariate, bivariateFloat32, emptyBivariate, finalizeBivariate, mergeBivariate, type BivariateAccumulator } from './bivariate-statistics.js';
import { addVariance, emptyVariance, finalizeVariance, mergeVariance, varianceFloat32, type VarianceAccumulator } from './variance.js';
import { addSimpleLinearRegression, emptySimpleLinearRegression, mergeSimpleLinearRegression,
  simpleLinearRegressionValue, type SimpleLinearRegressionState } from './simple-linear-regression.js';
import { bfloat16Bits, bfloat16Value, roundBFloat16 } from './bfloat16.js';
import { createFloatBitArray, mapPreservingFloatBits, readFloat32LE, writeFloat32LE } from './float-bits.js';
import { exactQuantileValues, exactQuantileVariant, weightedExactQuantileValues, weightedInterpolatedQuantileValues } from './exact-quantiles.js';
import { interpolatedWeightedQuantileValues } from './weighted-interpolated-quantile.js';
import { clickHouseHashMapValues } from './clickhouse-hash-map.js';
import { distinctKeysInHashOrder } from './distinct-hash.js';
import { nodeMapOrder } from './aggregates/node-map-order.js';
import { ClickHouseError, IncompleteStateError } from '../error-definitions.js';
import { mergedState, readState, registeredStateLength, stateOfRows, writeState } from './aggregates/combinators.js';
import { addWindowFunnel, decodeWindowFunnel, emptyWindowFunnel, encodeWindowFunnel, mergeWindowFunnel,
  windowFunnelLevel, windowFunnelModes, windowFunnelStateLength, type WindowFunnelState } from './window-funnel.js';
import { addSequence, decodeSequence, emptySequence, encodeSequence, mergeSequence, parseSequencePattern,
  sequenceResult, sequenceStateLength, type SequenceState } from './sequence-match.js';
import { addTimeSeriesSamples, decodeTimeSeriesSamples, emptyTimeSeriesSamples, encodeTimeSeriesSamples,
  mergeTimeSeriesSamples, timeSeriesSamplesStateLength, timeSeriesSamplesValue, type TimeSeriesSamplesState } from './time-series-samples.js';
import { addTimeSeriesGrid, decodeTimeSeriesGrid, emptyTimeSeriesGrid, encodeTimeSeriesGrid, mergeTimeSeriesGrid,
  timeSeriesGridStateLength, timeSeriesGridValue, type TimeSeriesGridState } from './time-series-grid.js';
import { aggregateIntegerLayout, aggregateIntegerValue, wrapAggregateInteger } from './aggregate-sum.js';
import { bitmapIntegerLayout, type BitmapIntegerLayout } from './bitmap.js';
import { addVectorValue, combineVectors, decodeVector, emptyVector, encodeVector, vectorBitParameters, vectorStateLength, vectorSum,
  type NumericIndexedVector } from './numeric-indexed-vector.js';
import { addMasksRow, decodeMasks, emptyMasks, encodeMasks, isMasksFunction, masksValue, mergeMasks, type MasksFunction,
  type TimeSeriesMasks } from './time-series-masks.js';
import { addBitmapAggregate, bitmapAggregateOperation, bitmapAggregateStateLength, bitmapAggregateValue,
  decodeBitmapAggregate, emptyBitmapAggregate, encodeBitmapAggregate, mergeBitmapAggregate,
  type BitmapAggregateOperation, type BitmapAggregateState } from './bitmap-aggregate.js';
import { decodeBoolByte, encodeBoolByte } from './bool-byte.js';
import { decodeSignedBigIntLE, encodeSignedBigIntLE, decimalTypeInfo } from './decimal.js';
import { enumCodeForValue, enumDefaultValue } from './enums.js';
import { encodeFixedStringValue, fixedStringLength, isFixedStringDataType } from './fixed-string.js';
import { decodeAddressValue, encodeAddressValue, normalizeAddressValue } from './address-types.js';
import { sipHash128 } from './siphash.js';
import { cityHash64, combineCityHash64 } from './cityhash.js';
import {
  addQuantileBFloat16, decodeQuantileBFloat16, emptyQuantileBFloat16, mergeQuantileBFloat16,
  quantileBFloat16Entries, quantileBFloat16Values, type QuantileBFloat16,
} from './quantile-bfloat16.js';
import {
  addQuantilePrometheusHistogram, decodeQuantilePrometheusHistogram, emptyQuantilePrometheusHistogram,
  mergeQuantilePrometheusHistogram, quantilePrometheusHistogramEntries, quantilePrometheusHistogramValues,
  type QuantilePrometheusHistogram,
} from './quantile-prometheus-histogram.js';
import { emptyUniqHll, insertUniqHll, mergeUniqHll, uniqHllSize, encodeUniqHll, decodeUniqHll, type UniqHllState } from './uniq-hll.js';
import { emptyCombined, insertCombined, mergeCombined, combinedSize, encodeCombined, decodeCombined, type CombinedConfig, type CombinedState } from './uniq-combined.js';
import { convertUniqSketch, decodeUniqSketch, emptyUniqSketch, encodeUniqSketch, insertUniqHash, mergeUniqSketch, rawIntHash64, uniqSketchSize, type UniqSketch } from './uniq-sketch.js';
import { decodeNativeValue, encodeNativeValue } from './codec.js';
import { decodeByteString } from './byte-string.js';
import { addGroupConcat, emptyGroupConcat, groupConcatLimited, groupConcatValue, mergeGroupConcat,
  type GroupConcatState } from './group-concat.js';
import { decodeRowBinaryDynamicValue, decodeRowBinaryValue, encodeDynamicTypeTag, encodeRowBinaryDynamicValue, encodeRowBinaryValue } from '../protocol/row-binary.js';
import { jsonObjectPathEntries, parseJsonDataTypeOptions, type JsonObject, type JsonPathEntry } from './json-data.js';
import { inferJsonDynamicValue, jsonDynamicValueForType } from '../sql/json-functions.js';
import { divideRoundHalfToEven } from './time-value.js';
import {
  decodeSpaceSaving, emptySpaceSaving, encodeSpaceSaving, insertSpaceSaving, mergeSpaceSaving, topSpaceSaving,
  type SpaceSavingConfig, type SpaceSavingState,
} from './space-saving.js';
import { FloatTotal } from './float-total.js';
import { decimalToFloat64 } from './integer-to-float.js';
import {
  aggregateFunctionInfo as parseAggregateFunctionInfo,
  aggregateFunctionDataType,
  arrayAggregateFunction,
  arrayElementDataType,
  aggregateDefaultsForOnlyNull,
  baseDataType,
  conditionalAggregateBase,
  dateTime64PrecisionOf,
  distinctAggregateFunction,
  forEachAggregateFunction,
  isArrayDataType,
  isSequenceFunction,
  isTimeSeriesSamplesFunction,
  isTimeSeriesGridFunction,
  timeSeriesGridLayout,
  type TimeSeriesGridLayout,
  timeSeriesSamplesLayout,
  type TimeSeriesSamplesLayout,
  sequenceTimestampLayout,
  windowFunnelTimestampWidth,
  isExactQuantileFunction,
  isReservoirQuantileFunction,
  isTDigestQuantileFunction,
  isTimingQuantileFunction,
  isDeterministicQuantileFunction,
  isDDQuantileFunction,
  isGKQuantileFunction,
  isBFloat16QuantileFunction,
  isPrometheusHistogramQuantileFunction,
  isVarianceFunction,
  isBivariateStatisticFunction,
  isWeightedQuantileFunction,
  isInterpolatedWeightedQuantileFunction,
  isInterpolatedWeightedExactQuantileFunction,
  isInterpolatedExactQuantileFunction,
  type AggregateFunctionParameter,
  isDynamicIntegerType,
  isDynamicValue,
  DynamicValue,
  isLowCardinalityDataType,
  isMapDataType,
  isJsonDataType,
  isVariantDataType,
  isNullableValueType,
  isTupleDataType,
  legacyMapAggregateTypes,
  legacyMapValueSerializationType,
  mapAggregateArguments,
  mapAggregateFunction,
  lowCardinalityElementDataType,
  mapKeyValueDataTypes,
  movingArrayResultType,
  nestedArrayAggregateInfo,
  nestedAggregateInfo,
  orFillAggregateFunction,
  wrappedConditionalAggregateBase,
  normalizeAggregateParameter,
  normalizeValue,
  simpleAggregateFunctionInfo,
  tupleFields,
  variantDataTypes,
  weightedAverageKind,
  type AggregateFunctionDataType,
  type AggregateFunctionInfo,
  type ColumnValue,
  type DataType,
} from './types.js';

const STATE_HEADER = Buffer.from([0x43, 0x48, 0x41, 0x47, 0x47, 0x54, 0x53, 0x01]);
const VALUE_TAG = '$aggregateStateValue';
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const DEFAULT_WHEN_ONLY_NULL = /^(?:count|uniq(?:hll12|upto|exact)?)$/;
const aggregateTypeCache = new Map<string, AggregateFunctionInfo | undefined>();

function aggregateFunctionInfo(type: DataType | string): AggregateFunctionInfo | undefined {
  if (aggregateTypeCache.has(type)) return aggregateTypeCache.get(type);
  const info = parseAggregateFunctionInfo(type);
  if (aggregateTypeCache.size >= 512) aggregateTypeCache.clear();
  aggregateTypeCache.set(type, info);
  return info;
}

type AggregateState = Record<string, unknown>;
type QuantileWeights = Map<string, { value: unknown; weight: bigint }>;
type LegacyMapEntries = Map<string, { key: ColumnValue; values: ColumnValue[] }>;

type AggregateCombinatorStatePlan = {
  readonly nestedType: AggregateFunctionDataType;
} & ({ readonly kind: 'fill'; readonly mode: 'null' | 'default' } |
  { readonly kind: 'nullable'; readonly mode: 'none' | 'always' | 'presence' } |
  { readonly kind: 'array'; readonly conditional: boolean } | { readonly kind: 'conditional' } |
  { readonly kind: 'distinct' } |
  { readonly kind: 'foreach' } | { readonly kind: 'map'; readonly keyType: DataType; readonly mapInput: boolean;
    readonly nullResult?: 'zero' | 'null' });

const combinatorPlanCache = new WeakMap<AggregateFunctionInfo, AggregateCombinatorStatePlan | undefined>();

function aggregateInfoType(info: AggregateFunctionInfo): AggregateFunctionDataType {
  return aggregateFunctionDataType(info.functionName, info.argumentTypes, info.parameters, info.version);
}

function aggregateResultShape(info: AggregateFunctionInfo): 'scalar' | 'nullable' | 'complex' {
  const array = arrayAggregateFunction(info.functionName);
  if (array !== undefined) return aggregateResultShape({ ...info, functionName: array.functionName,
    argumentTypes: (array.conditional ? info.argumentTypes.slice(0, -1) : info.argumentTypes)
      .map((type) => arrayElementDataType(type as `Array(${string})`)) });
  if (forEachAggregateFunction(info.functionName) !== undefined) return 'complex';
  const conditionalDistinct = conditionalAggregateBase(info.functionName);
  const distinct = distinctAggregateFunction(conditionalDistinct ?? info.functionName);
  if (distinct !== undefined) return aggregateResultShape({ ...info, functionName: distinct.functionName,
    argumentTypes: conditionalDistinct === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1) });
  const map = mapAggregateFunction(conditionalAggregateBase(info.functionName) ?? info.functionName);
  if (map !== undefined && mapAggregateArguments(conditionalAggregateBase(info.functionName) ?? info.functionName,
    conditionalAggregateBase(info.functionName) === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1)) !== undefined) return 'complex';
  const wrapped = wrappedConditionalAggregateBase(info.functionName);
  if (wrapped !== undefined) return aggregateResultShape({ ...info, functionName: wrapped, argumentTypes: info.argumentTypes.slice(0, -1) });
  const fill = orFillAggregateFunction(info.functionName);
  if (fill !== undefined) {
    const nested = aggregateResultShape({ ...info, functionName: fill.functionName });
    return fill.mode === 'null' && nested === 'scalar' ? 'nullable' : nested;
  }
  const base = conditionalAggregateBase(info.functionName) ?? info.functionName;
  const types = conditionalAggregateBase(info.functionName) === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1);
  if (conditionalAggregateBase(info.functionName) !== undefined && (base === 'argandmin' || base === 'argandmax')) return 'scalar';
  if (legacyMapAggregateTypes(base, types) !== undefined) return 'scalar';
  if (isTimeSeriesGridFunction(base) || /^(?:grouparray.*|groupuniqarray|retention|sequencematchevents|timeseriesgrouparray|timeserieslasttwosamples|topk(?:weighted)?|quantiles.*|(?:sum|min|max|avg|sumwithoverflow)map|summapwithoverflow)$/.test(base)) return 'complex';
  if (['any', 'anylast', 'anyheavy', 'argmin', 'argmax', 'min', 'max'].includes(base) && types[0] !== undefined &&
      (isArrayDataType(types[0]) || isMapDataType(types[0]))) return 'complex';
  return types.some(isNullableValueType) && !DEFAULT_WHEN_ONLY_NULL.test(base) ? 'nullable' : 'scalar';
}

function aggregateCombinatorStatePlan(info: AggregateFunctionInfo): AggregateCombinatorStatePlan | undefined {
  if (combinatorPlanCache.has(info)) return combinatorPlanCache.get(info);
  const plan = createAggregateCombinatorStatePlan(info);
  combinatorPlanCache.set(info, plan);
  return plan;
}

function createAggregateCombinatorStatePlan(info: AggregateFunctionInfo): AggregateCombinatorStatePlan | undefined {
  const conditionalMap = conditionalAggregateBase(info.functionName);
  const mapName = conditionalMap ?? info.functionName;
  const map = mapAggregateFunction(mapName);
  const distinct = distinctAggregateFunction(mapName);
  const mapArguments = map === undefined ? undefined : mapAggregateArguments(mapName,
    conditionalMap === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1));
  const array = arrayAggregateFunction(info.functionName);
  if (!/or(?:null|default)|foreach|distinct/.test(info.functionName) && mapArguments === undefined &&
      !(array !== undefined && /map|distinct/.test(array.functionName)) &&
      !((conditionalMap === 'simplelinearregression' || conditionalMap !== undefined && isTimeSeriesSamplesFunction(conditionalMap)) &&
        info.argumentTypes.some(isNullableValueType))) return undefined;
  const nested = (functionName: string, argumentTypes: readonly DataType[]): AggregateFunctionDataType =>
    aggregateInfoType({ ...info, functionName, argumentTypes });
  if (array !== undefined) {
    const condition = info.argumentTypes.at(-1);
    if (array.conditional && condition?.startsWith('Nullable(') && condition !== 'Nullable(Nothing)') {
      const base = nestedAggregateInfo(info);
      if (DEFAULT_WHEN_ONLY_NULL.test(conditionalAggregateBase(base.functionName) ?? base.functionName)) {
        return { kind: 'nullable', mode: 'always', nestedType: nested(info.functionName,
          [...info.argumentTypes.slice(0, -1), condition.slice(9, -1) as DataType]) };
      }
    }
    const types = array.conditional ? info.argumentTypes.slice(0, -1) : info.argumentTypes;
    return { kind: 'array', conditional: array.conditional, nestedType: nested(array.functionName,
      types.map((type) => arrayElementDataType(type as `Array(${string})`))) };
  }
  const each = forEachAggregateFunction(info.functionName);
  if (each !== undefined) return { kind: 'foreach', nestedType: nested(each.functionName,
    info.argumentTypes.map((type) => arrayElementDataType(type as `Array(${string})`))) };
  const nullable = info.argumentTypes.map((type) => type.startsWith('Nullable(') && type !== 'Nullable(Nothing)');
  if (nullable.some(Boolean)) {
    const argumentTypes = info.argumentTypes.map((type, index) => nullable[index] ? type.slice(9, -1) as DataType : type);
    const shape = aggregateResultShape({ ...info, argumentTypes });
    const base = nestedAggregateInfo({ ...info, argumentTypes });
    const baseName = conditionalAggregateBase(base.functionName) ?? base.functionName;
    const defaultWhenNull = DEFAULT_WHEN_ONLY_NULL.test(baseName);
    const conditional = wrappedConditionalAggregateBase(info.functionName) !== undefined ||
      conditionalMap !== undefined && (mapArguments !== undefined || distinct !== undefined ||
        isBFloat16QuantileFunction(baseName) && baseName.endsWith('weighted'));
    const fill = orFillAggregateFunction(info.functionName);
    const sumCountDefault = fill?.mode === 'default' && fill.functionName === 'sumcount';
    const canBeNullable = shape === 'scalar' && !defaultWhenNull && !sumCountDefault &&
      (!conditional || nullable.slice(0, -1).some(Boolean)) && !(conditional && baseName === 'sumcount');
    const quantiles = baseName.startsWith('quantiles') &&
      !(conditional && isBFloat16QuantileFunction(baseName) && baseName.endsWith('weighted')) &&
      (isExactQuantileFunction(baseName) || isWeightedQuantileFunction(baseName) || isReservoirQuantileFunction(baseName) || isTDigestQuantileFunction(baseName) || isTimingQuantileFunction(baseName) || isDeterministicQuantileFunction(baseName) || isDDQuantileFunction(baseName) || isGKQuantileFunction(baseName) || isBFloat16QuantileFunction(baseName) || isPrometheusHistogramQuantileFunction(baseName));
    const mode = conditionalMap === 'simplelinearregression' || conditionalMap !== undefined && isTimeSeriesSamplesFunction(conditionalMap) ? 'none' : quantiles ? 'always' : canBeNullable || conditional && isBFloat16QuantileFunction(baseName) && baseName.endsWith('weighted') ? 'presence'
      : defaultWhenNull || !conditional && info.argumentTypes.length > 1 ? 'always' : 'none';
    return { kind: 'nullable', mode, nestedType: nested(info.functionName, argumentTypes) };
  }
  const conditional = wrappedConditionalAggregateBase(info.functionName);
  if (conditional !== undefined) return { kind: 'conditional', nestedType: nested(conditional, info.argumentTypes.slice(0, -1)) };
  if (conditionalMap !== undefined && distinct !== undefined) {
    return { kind: 'conditional', nestedType: nested(conditionalMap, info.argumentTypes.slice(0, -1)) };
  }
  if (distinct !== undefined) return { kind: 'distinct', nestedType: nested(distinct.functionName, info.argumentTypes) };
  if (conditionalMap !== undefined && mapArguments !== undefined) {
    return { kind: 'conditional', nestedType: nested(conditionalMap, info.argumentTypes.slice(0, -1)) };
  }
  if (map !== undefined && mapArguments !== undefined) {
    const nullResult = mapArguments.mapInput && mapArguments.nestedTypes[0] === 'Nullable(Nothing)'
      ? aggregateDefaultsForOnlyNull(map.functionName) ? 'zero' : 'null' : undefined;
    return { kind: 'map', keyType: mapArguments.keyType, mapInput: mapArguments.mapInput,
      nestedType: nullResult === undefined ? nested(map.functionName, mapArguments.nestedTypes) : aggregateFunctionDataType('count', []),
      ...(nullResult === undefined ? {} : { nullResult }) };
  }
  const fill = orFillAggregateFunction(info.functionName);
  return fill === undefined ? undefined : { kind: 'fill', mode: fill.mode, nestedType: nested(fill.functionName, info.argumentTypes) };
}

function wrapFillState(plan: AggregateCombinatorStatePlan, nested: Uint8Array, present: boolean): Buffer {
  if (plan.kind === 'foreach' || plan.kind === 'map' || plan.kind === 'distinct') throw new Error('Aggregate requires nested states');
  const bytes = Buffer.from(nested);
  if (plan.kind === 'fill') return Buffer.concat([bytes, Buffer.from([Number(present)])]);
  if (plan.kind !== 'nullable' || plan.mode === 'none') return bytes;
  if (plan.mode === 'presence' && !present) return Buffer.from([0]);
  return Buffer.concat([Buffer.from([1]), bytes]);
}

function unwrapFillState(plan: AggregateCombinatorStatePlan, value: unknown, validateNested = true): { nested: Uint8Array; present: boolean } {
  if (plan.kind === 'foreach' || plan.kind === 'map' || plan.kind === 'distinct') throw new Error('Aggregate requires nested states');
  if (!(value instanceof Uint8Array)) throw new Error('AggregateFunction requires opaque state bytes');
  const bytes = Buffer.from(value);
  const nested = (state: Uint8Array): Uint8Array => validateNested ? validateAggregateFunctionState(plan.nestedType, state) : state;
  if (plan.kind === 'fill') {
    const flag = bytes.at(-1);
    if (flag !== 0 && flag !== 1) throw new Error('AggregateFunction state has an invalid fill flag');
    return { nested: nested(bytes.subarray(0, -1)), present: flag === 1 };
  }
  if (plan.kind === 'nullable' && plan.mode !== 'none') {
    const flag = bytes[0];
    if (flag !== 0 && flag !== 1) throw new Error('AggregateFunction state has an invalid nullable flag');
    if (flag === 0) {
      if (bytes.length !== 1) throw new Error('AggregateFunction state has trailing bytes');
      return { nested: createEmptyAggregateFunctionState(plan.nestedType), present: false };
    }
    return { nested: nested(bytes.subarray(1)), present: true };
  }
  return { nested: nested(bytes), present: true };
}

function selectCombinatorRows(
  info: AggregateFunctionInfo, plan: AggregateCombinatorStatePlan, rows: readonly (readonly unknown[])[],
): readonly (readonly unknown[])[] {
  if (plan.kind === 'nullable') {
    const base = conditionalAggregateBase(info.functionName);
    const conditional = wrappedConditionalAggregateBase(info.functionName) !== undefined ||
      base !== undefined && isBFloat16QuantileFunction(base) && base.endsWith('weighted') ||
      distinctAggregateFunction(base ?? '') !== undefined && base !== undefined;
    return rows.filter((row) => {
      if (row.length !== info.argumentTypes.length) throw new Error(`AggregateFunction ${info.functionName} has an invalid argument count`);
      return row.every((value, index) => !isSkippedAggregateValue(value, info.argumentTypes[index])) &&
        (plan.mode !== 'presence' || !conditional || isTruthy(row.at(-1)));
    });
  }
  if (plan.kind === 'conditional') {
    return rows.filter((row) => row.at(-1) != null && isTruthy(row.at(-1))).map((row) => row.slice(0, -1));
  }
  if (plan.kind === 'array') {
    const flattened: unknown[][] = [];
    for (const row of rows) {
      if (row.length !== info.argumentTypes.length) throw new Error(`AggregateFunction ${info.functionName} has an invalid argument count`);
      if (plan.conditional && (row.at(-1) == null || !isTruthy(row.at(-1)))) continue;
      const arrays = plan.conditional ? row.slice(0, -1) : row;
      if (!arrays.every(Array.isArray)) throw new Error(`${info.functionName} expects Array arguments`);
      const values = arrays as unknown[][], length = values[0]!.length;
      if (values.some((value) => value.length !== length)) throw new Error('Array sizes do not match');
      for (let index = 0; index < length; index++) flattened.push(values.map((value) => value[index]));
    }
    return flattened;
  }
  return rows;
}

function encodeForEachStates(states: readonly Uint8Array[]): Buffer {
  if (states.length > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('Oversized ForEach aggregate state');
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(states.length));
  return Buffer.concat([size, ...states]);
}

export function decodeAggregateFunctionForEachSize(bytes: Uint8Array, offset = 0): number {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (offset < 0 || offset + 8 > data.length) throw new Error('Incomplete ForEach aggregate state');
  const size = data.readBigUInt64LE(offset);
  if (size > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized ForEach aggregate state');
  return Number(size);
}

function readForEachStates(nestedType: AggregateFunctionDataType, bytes: Uint8Array, offset = 0): {
  states: Buffer[]; byteLength: number;
} {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const size = decodeAggregateFunctionForEachSize(data, offset);
  let cursor = offset + 8;
  const states: Buffer[] = [];
  for (let index = 0; index < size; index++) {
    const length = aggregateFunctionStateBinaryLength(nestedType, data, cursor);
    if (length === undefined || cursor + length > data.length) throw new Error('Incomplete ForEach nested state');
    states.push(data.subarray(cursor, cursor + length));
    cursor += length;
  }
  return { states, byteLength: cursor - offset };
}

function forEachStates(plan: Extract<AggregateCombinatorStatePlan, { kind: 'foreach' }>, value: unknown): Buffer[] {
  if (!(value instanceof Uint8Array)) throw new Error('AggregateFunction requires opaque state bytes');
  const result = readForEachStates(plan.nestedType, value);
  if (result.byteLength !== value.byteLength) throw new Error('ForEach aggregate state has trailing bytes');
  return result.states;
}

type MapCombinatorPlan = Extract<AggregateCombinatorStatePlan, { kind: 'map' }>;
type MapCombinatorEntry = { key: ColumnValue; state: Uint8Array };

function encodeMapCombinatorStates(plan: MapCombinatorPlan, entries: readonly MapCombinatorEntry[]): Buffer {
  if (entries.length > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('Oversized map aggregate state');
  const chunks = [encodeAggregateFunctionVarUInt(BigInt(entries.length))];
  for (const { key, state } of nodeMapOrder(entries, plan.keyType, (entry) => entry.key)) {
    chunks.push(encodeMapStateKey(plan.keyType, key), Buffer.from(state));
  }
  return Buffer.concat(chunks);
}

function readMapCombinatorStates(plan: MapCombinatorPlan, bytes: Uint8Array, offset = 0): {
  entries: Map<string, MapCombinatorEntry>; byteLength: number;
} {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = decodeAggregateFunctionVarUInt(data, offset);
  if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized map aggregate state');
  const entries = new Map<string, MapCombinatorEntry>();
  let cursor = offset + count.byteLength;
  for (let index = 0; index < Number(count.value); index++) {
    const decoded = decodeMapStateKey(plan.keyType, data, cursor);
    const id = mapStateKeyId(plan.keyType, decoded.value);
    if (entries.has(id)) throw new Error('Duplicate map aggregate key');
    cursor = decoded.nextOffset;
    const length = aggregateFunctionStateBinaryLength(plan.nestedType, data, cursor);
    if (length === undefined || cursor + length > data.length) throw new Error('Incomplete map aggregate state');
    if (plan.nullResult !== undefined && (length !== 1 || data[cursor] !== 0)) throw new Error('Invalid null map aggregate state');
    entries.set(id, { key: decoded.value, state: data.subarray(cursor, cursor + length) });
    cursor += length;
  }
  return { entries, byteLength: cursor - offset };
}

function mapCombinatorStates(plan: MapCombinatorPlan, value: unknown): Map<string, MapCombinatorEntry> {
  if (!(value instanceof Uint8Array)) throw new Error('AggregateFunction requires opaque state bytes');
  const result = readMapCombinatorStates(plan, value);
  if (result.byteLength !== value.byteLength) throw new Error('Map aggregate state has trailing bytes');
  return result.entries;
}

export function createEmptyAggregateFunctionState(type: DataType): Uint8Array {
  const instance = aggregateFunctionInfo(type)?.instance;
  if (instance !== undefined) return writeState(instance, instance.create());
  const parsed = aggregateFunctionInfo(type);
  const plan = parsed === undefined ? undefined : aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach') return encodeForEachStates([]);
  if (plan?.kind === 'map') return encodeMapCombinatorStates(plan, []);
  if (plan?.kind === 'distinct') return Buffer.from([0]);
  if (plan !== undefined) return wrapFillState(plan, createEmptyAggregateFunctionState(plan.nestedType), false);
  const info = requireAggregateFunctionInfo(type);
  return encodeState(type, info, emptyAccumulator(info.functionName, info.parameters, info.argumentTypes));
}

export function aggregateFunctionStateUsesClickHouseSerialization(type: DataType | string): boolean {
  return aggregateFunctionStateBinaryEncoding(type) !== undefined;
}

export interface AggregateFunctionStateBinaryEncoding {
  readonly fixedByteLength: number;
  readonly trailingVarUInt: boolean;
  readonly leadingVarUInt?: boolean;
  readonly hasValueBytePrefix?: boolean;
  readonly signedInt32LengthPrefix?: boolean;
  readonly arrayElementString?: boolean;
  readonly reservoirElementByteLength?: number;
  readonly timingState?: boolean;
  readonly ddSketchState?: boolean;
  readonly gkState?: { readonly valueWidth: number };
  readonly deterministicState?: { readonly valueWidth: number; readonly version: 0 | 1 };
  readonly valueByteLength?: number;
  readonly arrayElementByteLength?: number;
  readonly trailingFixedByteLength?: number;
  readonly genericValueType?: DataType;
  readonly spaceSaving?: SpaceSavingConfig;
  readonly mapState?: { readonly keyType: DataType; readonly nestedType: AggregateFunctionDataType };
  readonly legacyMapState?: { readonly keyType: DataType; readonly valueTypes: readonly DataType[] };
  readonly sortedArrayState?: { readonly elementType: DataType; readonly width?: number; readonly limit: number };
  readonly insertArrayState?: { readonly elementType: DataType };
  readonly groupConcatState?: { readonly limited: boolean };
  readonly windowFunnelState?: { readonly width: number; readonly once: boolean };
  readonly sequenceState?: { readonly width: number };
  readonly timeSeriesSamplesState?: TimeSeriesSamplesLayout;
  readonly timeSeriesGridState?: TimeSeriesGridLayout;
  readonly bitmapState?: { readonly width: number; readonly initialized: boolean };
  readonly numericIndexedVectorState?: { readonly width: number };
  readonly timeSeriesMasksState?: true;
  readonly maximumArrayElementByteLength?: number;
  readonly maximumElementCount?: number;
  readonly componentEncodings?: readonly AggregateFunctionStateComponentBinaryEncoding[];
  readonly nullableState?: boolean;
  readonly nestedState?: { readonly nestedType: AggregateFunctionDataType; readonly suffix: boolean };
  readonly forEachState?: { readonly nestedType: AggregateFunctionDataType };
  readonly distinctState?: { readonly numericWidth?: number };
  readonly uniqSketchVersion?: 0 | 1;
  readonly uniqHllKeyByteLength?: number;
  readonly combinedConfig?: CombinedConfig;
  readonly uniqUpTo?: { readonly keyWidth: number; readonly threshold: number };
  /** The function comes from `aggregates/registry.ts`: `aggregateFunctionStateBinaryLength` parses its states. */
  readonly registeredState?: boolean;
}

export interface AggregateFunctionStateComponentBinaryEncoding {
  readonly hasValueBytePrefix?: boolean;
  readonly signedInt32LengthPrefix?: boolean;
  readonly valueByteLength?: number;
  readonly genericValueType?: DataType;
}

export function aggregateFunctionStateBinaryEncoding(
  type: DataType | string,
): AggregateFunctionStateBinaryEncoding | undefined {
  const parsed = aggregateFunctionInfo(type);
  if (parsed === undefined) return undefined;
  if (parsed.instance !== undefined) return { fixedByteLength: 0, trailingVarUInt: false, registeredState: true };
  const plan = aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach') return { fixedByteLength: 0, trailingVarUInt: false, forEachState: { nestedType: plan.nestedType } };
  if (plan?.kind === 'map') return { fixedByteLength: 0, trailingVarUInt: false, mapState: { keyType: plan.keyType, nestedType: plan.nestedType } };
  if (plan?.kind === 'distinct') {
    const width = distinctNumericWidth(aggregateFunctionInfo(plan.nestedType)!.argumentTypes);
    return { fixedByteLength: 0, trailingVarUInt: false, distinctState: width === undefined ? {} : { numericWidth: width } };
  }
  if (plan !== undefined) return { fixedByteLength: 0, trailingVarUInt: false,
    nestedState: { nestedType: plan.nestedType, suffix: plan.kind === 'fill' },
    ...(plan.kind === 'nullable' && plan.mode !== 'none' ? { nullableState: true } : {}) };
  const info = nestedArrayAggregateInfo(parsed);
  const encoding = aggregateFunctionStateBinaryEncodingForInfo(info);
  return encoding === undefined ? undefined : aggregateStateNullableMode(info) === undefined
    ? encoding : { ...encoding, nullableState: true };
}

function aggregateFunctionStateBinaryEncodingForInfo(info: AggregateFunctionInfo): AggregateFunctionStateBinaryEncoding | undefined {
  const layout = clickHouseStateLayout(info);
  if (layout === undefined) return undefined;
  if (layout.kind === 'uniqHll') return { fixedByteLength: 0, trailingVarUInt: false, uniqHllKeyByteLength: layout.keyWidth };
  if (layout.kind === 'combined') return { fixedByteLength: 0, trailingVarUInt: false, combinedConfig: layout.config };
  if (layout.kind === 'uniqUpTo') return { fixedByteLength: 1, trailingVarUInt: false, uniqUpTo: layout };
  if (layout.kind === 'spaceSaving') return { fixedByteLength: 0, trailingVarUInt: false, spaceSaving: layout.config };
  if (layout.kind === 'map') return { fixedByteLength: 0, trailingVarUInt: false, mapState: layout.config };
  if (layout.kind === 'legacyMap') return { fixedByteLength: 0, trailingVarUInt: false, legacyMapState: layout.config };
  if (layout.kind === 'sortedArray') return { fixedByteLength: 0, trailingVarUInt: false, sortedArrayState: layout.config };
  if (layout.kind === 'insertArray') return { fixedByteLength: 0, trailingVarUInt: false, insertArrayState: { elementType: layout.elementType } };
  if (layout.kind === 'groupConcat') return { fixedByteLength: 0, trailingVarUInt: false, groupConcatState: { limited: layout.limited } };
  if (layout.kind === 'windowFunnel') return { fixedByteLength: 0, trailingVarUInt: false,
    windowFunnelState: { width: layout.width, once: layout.once } };
  if (layout.kind === 'sequence') return { fixedByteLength: 0, trailingVarUInt: false, sequenceState: { width: layout.width } };
  if (layout.kind === 'timeSeriesGrid') return { fixedByteLength: 0, trailingVarUInt: false, timeSeriesGridState: layout.layout };
  if (layout.kind === 'timeSeriesSamples') return { fixedByteLength: 0, trailingVarUInt: false, timeSeriesSamplesState: layout.layout };
  if (layout.kind === 'bitmap') return { fixedByteLength: 0, trailingVarUInt: false,
    bitmapState: { width: layout.layout.width, initialized: layout.operation !== 'build' && info.version !== 0 } };
  if (layout.kind === 'numericIndexedVector') return { fixedByteLength: 0, trailingVarUInt: false,
    numericIndexedVectorState: { width: bitmapIntegerLayout(layout.index)!.width } };
  if (layout.kind === 'timeSeriesMasks') return { fixedByteLength: 0, trailingVarUInt: false, timeSeriesMasksState: true };
  if (layout.kind === 'retention') return { fixedByteLength: 4, trailingVarUInt: false };
  if (layout.kind === 'movingArray') return { fixedByteLength: 0, trailingVarUInt: false, leadingVarUInt: true,
    arrayElementByteLength: layout.numeric.width, maximumElementCount: MAX_GROUP_ARRAY_STATE_ELEMENTS };
  if (layout.kind === 'kahan') return { fixedByteLength: 16, trailingVarUInt: false };
  if (layout.kind === 'uniq') return { fixedByteLength: 0, trailingVarUInt: false, uniqSketchVersion: info.version ?? 0 };
  if (layout.kind === 'count') return { fixedByteLength: 0, trailingVarUInt: true };
  if (layout.kind === 'weightedAvg') return layout.numeric.kind === 'unsigned'
    ? { fixedByteLength: 8, trailingVarUInt: true } : { fixedByteLength: 16, trailingVarUInt: false };
  if (layout.kind === 'tdigest') return { fixedByteLength: 0, trailingVarUInt: false, leadingVarUInt: true,
    arrayElementByteLength: 8, maximumElementCount: 65536 };
  if (layout.kind === 'timing') return { fixedByteLength: 0, trailingVarUInt: false, timingState: true };
  if (layout.kind === 'dd') return { fixedByteLength: 0, trailingVarUInt: false, ddSketchState: true };
  if (layout.kind === 'bfloatQuantile') return { fixedByteLength: 0, trailingVarUInt: false,
    leadingVarUInt: true, arrayElementByteLength: 10, maximumElementCount: 65536 };
  if (layout.kind === 'prometheusHistogram') return { fixedByteLength: 0, trailingVarUInt: false,
    leadingVarUInt: true, arrayElementByteLength: layout.boundWidth + 8, maximumElementCount: MAX_GROUP_ARRAY_STATE_ELEMENTS };
  if (layout.kind === 'gk') return { fixedByteLength: 0, trailingVarUInt: false, gkState: { valueWidth: layout.width } };
  if (layout.kind === 'deterministic') return { fixedByteLength: 0, trailingVarUInt: false,
    deterministicState: { valueWidth: layout.numeric.width, version: info.version ?? 0 } };
  if (layout.kind === 'quantileReservoir') return { fixedByteLength: 16, trailingVarUInt: false, reservoirElementByteLength: layout.numeric.width };
  if (layout.kind === 'bivariate') return { fixedByteLength: layout.width * (layout.correlation ? 6 : 4), trailingVarUInt: false };
  if (layout.kind === 'bivariateStable') return { fixedByteLength: layout.correlation ? 40 : 24, trailingVarUInt: false, leadingVarUInt: true };
  if (layout.kind === 'simpleLinearRegression') return { fixedByteLength: 40, trailingVarUInt: false };
  if (layout.kind === 'variance') return { fixedByteLength: layout.width * 3, trailingVarUInt: false };
  if (layout.kind === 'varianceStable') return { fixedByteLength: 16, trailingVarUInt: false, leadingVarUInt: true };
  if (layout.kind === 'single') {
    return singleValueBinaryEncoding(layout.value);
  }
  if (layout.kind === 'heavy') {
    return {
      ...(layout.value === undefined
        ? { fixedByteLength: 0, trailingVarUInt: false, genericValueType: layout.type }
        : singleValueBinaryEncoding(layout.value)),
      trailingFixedByteLength: 8,
    };
  }
  if (layout.kind === 'singleSerialized') {
    return { fixedByteLength: 1, trailingVarUInt: false, hasValueBytePrefix: true, valueByteLength: layout.width };
  }
  if (layout.kind === 'argMinMax') {
    return {
      fixedByteLength: 0,
      trailingVarUInt: false,
      componentEncodings: [
        singleValueComponentBinaryEncoding(layout.result),
        singleValueComponentBinaryEncoding(layout.comparison),
      ],
    };
  }
  if (layout.kind === 'groupArray' || layout.kind === 'groupUniqArray') {
    const groupArrayLimit = layout.kind === 'groupArray';
    return {
      fixedByteLength: 0,
      trailingVarUInt: false,
      leadingVarUInt: true,
      ...(layout.element.kind === 'string' || layout.element.kind === 'serialized'
        ? { arrayElementString: true }
        : { arrayElementByteLength: layout.element.width }),
      ...(layout.element.kind === 'string' || layout.element.kind === 'serialized'
        ? { maximumArrayElementByteLength: groupArrayLimit ? MAX_GROUP_ARRAY_ELEMENT_BYTES : MAX_GROUP_UNIQ_ARRAY_ELEMENT_BYTES }
        : {}),
      ...(layout.kind === 'groupArray' && layout.last ? { trailingFixedByteLength: 8 } : {}),
      maximumElementCount: groupArrayMaximumCount(info, groupArrayLimit),
    };
  }
  if (layout.kind === 'weightedQuantileExact') {
    return { fixedByteLength: 0, trailingVarUInt: false, leadingVarUInt: true,
      arrayElementByteLength: layout.numeric.width + 8, maximumElementCount: MAX_GROUP_ARRAY_STATE_ELEMENTS };
  }
  if (layout.kind === 'quantileExact') {
    return { fixedByteLength: 0, trailingVarUInt: false, leadingVarUInt: true,
      arrayElementByteLength: layout.numeric.width, maximumElementCount: MAX_GROUP_ARRAY_STATE_ELEMENTS };
  }
  if (layout.kind === 'uniqExact') {
    return {
      fixedByteLength: 0,
      trailingVarUInt: false,
      leadingVarUInt: true,
      arrayElementByteLength: layout.element.width,
      maximumElementCount: MAX_UNIQ_EXACT_STATE_ELEMENTS,
    };
  }
  return {
    fixedByteLength: layout.numeric.width,
    trailingVarUInt: layout.kind === 'avg',
  };
}

function singleValueComponentBinaryEncoding(
  layout: AnySingleValueStateLayout,
): AggregateFunctionStateComponentBinaryEncoding {
  if (layout.kind === 'generic') return { genericValueType: layout.type };
  return layout.kind === 'string'
    ? { signedInt32LengthPrefix: true }
    : { hasValueBytePrefix: true, valueByteLength: layout.width };
}

function singleValueBinaryEncoding(layout: AnySingleValueStateLayout): AggregateFunctionStateBinaryEncoding {
  const component = singleValueComponentBinaryEncoding(layout);
  return {
    fixedByteLength: component.genericValueType !== undefined ? 0 : component.signedInt32LengthPrefix === true ? 4 : 1,
    trailingVarUInt: false,
    ...component,
  };
}

function singleValueStateBinaryLength(
  encoding: AggregateFunctionStateComponentBinaryEncoding,
  data: Buffer,
  offset: number,
): number {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid AggregateFunction state offset');
  if (encoding.genericValueType !== undefined) return genericSingleValueLength(encoding.genericValueType, data, offset);
  if (encoding.signedInt32LengthPrefix === true) {
    if (offset + 4 > data.byteLength) throw new Error('AggregateFunction string state ended before its length');
    const valueLength = data.readInt32LE(offset);
    const length = valueLength < 0 ? 4 : 4 + valueLength;
    if (offset + length > data.byteLength) throw new Error('AggregateFunction string state ended before its value was complete');
    return length;
  }
  if (offset >= data.byteLength) throw new Error('AggregateFunction single-value state ended before its presence flag');
  const hasValue = data.readUInt8(offset);
  if (hasValue > 1) throw new Error('AggregateFunction single-value state has an invalid presence flag');
  const length = hasValue === 0 ? 1 : 1 + (encoding.valueByteLength ?? 0);
  if (offset + length > data.byteLength) throw new Error('AggregateFunction single-value state ended before its value was complete');
  return length;
}

function genericSingleValueLength(type: DataType, bytes: Buffer, offset: number): number {
  const flag = bytes[offset];
  if (flag !== 0 && flag !== 1) throw new Error('AggregateFunction single-value state has an invalid presence flag');
  return flag === 0 ? 1 : decodeSortedArrayField(type, bytes, offset + 1).nextOffset - offset;
}

export function aggregateFunctionStateBinaryLength(
  type: DataType | string,
  bytes: Uint8Array,
  offset = 0,
): number | undefined {
  const parsed = aggregateFunctionInfo(type);
  if (parsed?.instance !== undefined) return registeredStateLength(parsed.instance, bytes, offset);
  if (parsed === undefined) return undefined;
  const plan = aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach') return readForEachStates(plan.nestedType, bytes, offset).byteLength;
  if (plan?.kind === 'map') return readMapCombinatorStates(plan, bytes, offset).byteLength;
  if (plan?.kind === 'distinct') return readDistinctHistory(aggregateFunctionInfo(plan.nestedType)!.argumentTypes, bytes, offset).byteLength;
  if (plan !== undefined) {
    let start = offset;
    if (plan.kind === 'nullable' && plan.mode !== 'none') {
      const flag = bytes[start++];
      if (flag !== 0 && flag !== 1) throw new Error(`AggregateFunction ${type} state has an invalid nullable flag`);
      if (flag === 0) return 1;
    }
    const length = aggregateFunctionStateBinaryLength(plan.nestedType, bytes, start);
    if (length === undefined) return undefined;
    if (plan.kind === 'fill' && bytes[start + length] !== 0 && bytes[start + length] !== 1) {
      throw new Error(`AggregateFunction ${type} state has an invalid fill flag`);
    }
    return start - offset + length + (plan.kind === 'fill' ? 1 : 0);
  }
  const info = nestedArrayAggregateInfo(parsed);
  if (aggregateStateNullableMode(info) !== undefined) {
    const flag = bytes[offset];
    if (flag !== 0 && flag !== 1) throw new Error(`AggregateFunction ${type} state has an invalid nullable flag`);
    if (flag === 0) return 1;
    const length = aggregateFunctionStateBinaryLengthForInfo(info, bytes, offset + 1);
    return length === undefined ? undefined : length + 1;
  }
  return aggregateFunctionStateBinaryLengthForInfo(info, bytes, offset);
}

function aggregateFunctionStateBinaryLengthForInfo(info: AggregateFunctionInfo, bytes: Uint8Array, offset: number): number | undefined {
  const layout = clickHouseStateLayout(info);
  if (layout === undefined) return undefined;
  if (layout.kind === 'weightedAvg') {
    const length = layout.numeric.kind === 'unsigned'
      ? 8 + decodeAggregateFunctionVarUInt(bytes, offset + 8).byteLength : 16;
    if (offset < 0 || offset + length > bytes.byteLength) throw new Error('Incomplete avgWeighted state');
    return length;
  }
  if (layout.kind === 'count') return decodeAggregateFunctionVarUInt(bytes, offset).byteLength;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (layout.kind === 'uniqHll') return decodeUniqHll(data, offset, layout.keyWidth).length;
  if (layout.kind === 'combined') return decodeCombined(data, offset, layout.config).length;
  if (layout.kind === 'uniqUpTo') return decodeUniqUpTo(data, offset, layout.keyWidth, layout.threshold).length;
  if (layout.kind === 'spaceSaving') return decodeSpaceSaving(data, offset, layout.config).length;
  if (layout.kind === 'map') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized map aggregate state');
    let cursor = offset + count.byteLength;
    for (let index = 0; index < Number(count.value); index += 1) {
      cursor = decodeMapStateKey(layout.config.keyType, data, cursor).nextOffset;
      const length = aggregateFunctionStateBinaryLength(layout.config.nestedType, data, cursor);
      if (length === undefined) throw new Error('Unsupported map aggregate state');
      cursor += length;
    }
    return cursor - offset;
  }
  if (layout.kind === 'legacyMap') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized map aggregate state');
    let cursor = offset + count.byteLength;
    for (let index = 0; index < Number(count.value); index += 1) {
      for (const type of [layout.config.keyType, ...layout.config.valueTypes]) {
        cursor = decodeNativeValue(type, data, cursor).nextOffset;
      }
    }
    return cursor - offset;
  }
  if (layout.kind === 'sortedArray') {
    return decodeSortedArray(data, offset, layout.config).length;
  }
  if (layout.kind === 'insertArray') return decodeInsertArray(data, offset, layout.elementType).length;
  if (layout.kind === 'groupConcat') return decodeGroupConcatState(data, offset, layout.limited).length;
  if (layout.kind === 'windowFunnel') return windowFunnelStateLength(data, offset, layout.width, layout.once);
  if (layout.kind === 'sequence') return sequenceStateLength(data, offset, layout.width);
  if (layout.kind === 'timeSeriesGrid') return timeSeriesGridStateLength(data, offset, layout.layout);
  if (layout.kind === 'timeSeriesSamples') return timeSeriesSamplesStateLength(data, offset, layout.layout);
  if (layout.kind === 'bitmap') return bitmapAggregateStateLength(data, offset, layout.layout, layout.operation !== 'build' && info.version !== 0);
  if (layout.kind === 'numericIndexedVector') return vectorStateLength(data, offset, layout.index);
  if (layout.kind === 'timeSeriesMasks') return decodeMasks(layout.name, data, offset).length;
  if (layout.kind === 'retention') {
    if (offset + 4 > data.length) throw new Error('Incomplete retention state');
    return 4;
  }
  if (layout.kind === 'movingArray') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized moving array state');
    const length = count.byteLength + Number(count.value) * layout.numeric.width;
    if (offset + length > data.length) throw new Error('Incomplete moving array state');
    return length;
  }
  if (layout.kind === 'kahan') {
    if (offset < 0 || offset + 16 > data.length) throw new Error('Incomplete sumKahan state');
    return 16;
  }
  if (layout.kind === 'uniq') return decodeUniqSketch(data, offset, info.version ?? 0).length;
  if (layout.kind === 'tdigest') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > 65536n) throw new Error('Oversized t-digest state');
    const length = count.byteLength + Number(count.value) * 8;
    if (offset + length > data.length) throw new Error('Incomplete t-digest state');
    return length;
  }
  if (layout.kind === 'timing') return quantileTimingStateLength(data, offset);
  if (layout.kind === 'dd') return quantileDDStateLength(data, offset);
  if (layout.kind === 'bfloatQuantile') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > 65536n) throw new Error('Oversized BFloat16 quantile state');
    const length = count.byteLength + Number(count.value) * 10;
    if (offset + length > data.length) throw new Error('Incomplete BFloat16 quantile state');
    return length;
  }
  if (layout.kind === 'prometheusHistogram') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized Prometheus histogram state');
    const length = count.byteLength + Number(count.value) * (layout.boundWidth + 8);
    if (offset + length > data.length) throw new Error('Incomplete Prometheus histogram state');
    return length;
  }
  if (layout.kind === 'gk') return quantileGKStateLength(data, offset, layout.width);
  if (layout.kind === 'deterministic') return deterministicStateLength(data, offset, layout.numeric.width, info.version ?? 0);
  if (layout.kind === 'quantileReservoir') {
    if (offset < 0 || offset + 16 > data.length) throw new Error('Invalid quantile reservoir header');
    const count = reservoirSampleCount(data.subarray(offset, offset + 16));
    const rng = decodeAggregateFunctionVarUInt(data, offset + 16);
    if (rng.value > 128n) throw new Error('Invalid quantile reservoir random state length');
    const length = 16 + rng.byteLength + Number(rng.value) + count * layout.numeric.width;
    if (offset + length > data.length) throw new Error('Incomplete quantile reservoir state');
    return length;
  }
  if (layout.kind === 'bivariate' || layout.kind === 'bivariateStable') {
    const prefix = layout.kind === 'bivariateStable' ? decodeAggregateFunctionVarUInt(data, offset).byteLength : 0;
    const length = prefix + (layout.kind === 'bivariateStable' ? 8 * (layout.correlation ? 5 : 3) : layout.width * (layout.correlation ? 6 : 4));
    if (offset < 0 || offset + length > data.byteLength) throw new Error('AggregateFunction bivariate state ended before its values were complete');
    return length;
  }
  if (layout.kind === 'simpleLinearRegression') {
    if (offset + 40 > data.length) throw new Error('Incomplete simpleLinearRegression state');
    return 40;
  }
  if (layout.kind === 'variance' || layout.kind === 'varianceStable') {
    const prefix = layout.kind === 'varianceStable' ? decodeAggregateFunctionVarUInt(data, offset).byteLength : 0;
    const length = prefix + (layout.kind === 'variance' ? layout.width * 3 : 16);
    if (offset < 0 || offset + length > data.byteLength) throw new Error('AggregateFunction variance state ended before its values were complete');
    return length;
  }
  if (layout.kind === 'single') {
    return singleValueStateBinaryLength(singleValueComponentBinaryEncoding(layout.value), data, offset);
  }
  if (layout.kind === 'heavy') {
    const length = layout.value !== undefined
      ? singleValueStateBinaryLength(singleValueComponentBinaryEncoding(layout.value), data, offset)
      : genericSingleValueLength(layout.type, data, offset);
    if (offset + length + 8 > data.length) throw new Error('Incomplete anyHeavy state');
    return length + 8;
  }
  if (layout.kind === 'singleSerialized') {
    return singleValueStateBinaryLength({ hasValueBytePrefix: true, valueByteLength: layout.width }, data, offset);
  }
  if (layout.kind === 'argMinMax') {
    const resultLength = singleValueStateBinaryLength(
      singleValueComponentBinaryEncoding(layout.result),
      data,
      offset,
    );
    const comparisonLength = singleValueStateBinaryLength(
      singleValueComponentBinaryEncoding(layout.comparison),
      data,
      offset + resultLength,
    );
    return resultLength + comparisonLength;
  }
  if (layout.kind === 'groupArray' || layout.kind === 'groupUniqArray') {
    const groupArrayLimit = layout.kind === 'groupArray';
    const count = decodeAggregateFunctionVarUInt(data, offset);
    const maximumElementCount = groupArrayMaximumCount(info, groupArrayLimit);
    if (count.value > BigInt(maximumElementCount)) {
      throw new Error(`AggregateFunction ${groupArrayLimit ? 'groupArray' : 'groupUniqArray'} state exceeds the supported element count`);
    }
    if (layout.element.kind === 'string' || layout.element.kind === 'serialized') {
      let cursor = offset + count.byteLength;
      for (let index = 0; index < Number(count.value); index += 1) {
        const itemLength = decodeAggregateFunctionVarUInt(data, cursor);
        const maximumLength = groupArrayLimit ? MAX_GROUP_ARRAY_ELEMENT_BYTES : MAX_GROUP_UNIQ_ARRAY_ELEMENT_BYTES;
        if (itemLength.value > BigInt(maximumLength)) {
          throw new Error(`AggregateFunction ${groupArrayLimit ? 'groupArray' : 'groupUniqArray'} string element exceeds the supported size`);
        }
        cursor += itemLength.byteLength + Number(itemLength.value);
        if (cursor > data.byteLength) throw new Error('AggregateFunction groupArray state ended before its string values were complete');
      }
      if (layout.kind === 'groupArray' && layout.last) {
        if (cursor + 8 > data.byteLength) throw new Error('Incomplete groupArrayLast state');
        cursor += 8;
      }
      return cursor - offset;
    }
    const itemBytes = Number(count.value) * layout.element.width;
    const length = count.byteLength + itemBytes + (layout.kind === 'groupArray' && layout.last ? 8 : 0);
    if (offset + length > data.byteLength) throw new Error('AggregateFunction groupArray state ended before its values were complete');
    return length;
  }
  if (layout.kind === 'weightedQuantileExact') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Weighted quantile state exceeds the supported element count');
    const length = count.byteLength + Number(count.value) * (layout.numeric.width + 8);
    if (offset + length > data.byteLength) throw new Error('Weighted quantile state ended before its values were complete');
    return length;
  }
  if (layout.kind === 'quantileExact') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('AggregateFunction quantileExact state exceeds the supported element count');
    const length = count.byteLength + Number(count.value) * layout.numeric.width;
    if (offset + length > data.byteLength) throw new Error('AggregateFunction quantileExact state ended before its values were complete');
    return length;
  }
  if (layout.kind === 'uniqExact') {
    const count = decodeAggregateFunctionVarUInt(data, offset);
    if (count.value > BigInt(MAX_UNIQ_EXACT_STATE_ELEMENTS)) {
      throw new Error('AggregateFunction uniqExact state exceeds the supported key count');
    }
    const itemBytes = Number(count.value) * layout.element.width;
    const length = count.byteLength + itemBytes;
    if (offset + length > data.byteLength) throw new Error('AggregateFunction uniqExact state ended before its keys were complete');
    return length;
  }
  const prefixLength = layout.numeric.width;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + prefixLength > data.byteLength) {
    throw new Error('AggregateFunction numeric state ended before its accumulator was complete');
  }
  if (layout.kind === 'sum') return prefixLength;
  const denominator = decodeAggregateFunctionVarUInt(data, offset + prefixLength);
  return prefixLength + denominator.byteLength;
}

export function encodeAggregateFunctionVarUInt(value: bigint): Buffer {
  if (value < 0n || value > MAX_UINT64) throw new Error(`Invalid AggregateFunction UInt64 state ${value}`);
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0n);
  return Buffer.from(bytes);
}

const MAX_GROUP_ARRAY_STATE_ELEMENTS = 0x00ff_ffff;
const MAX_GROUP_ARRAY_ELEMENT_BYTES = 0x00ff_ffff;
const MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS = 0x00ff_ffff;
const MAX_GROUP_UNIQ_ARRAY_ELEMENT_BYTES = 0x7fff_ffff;
const MAX_UNIQ_EXACT_STATE_ELEMENTS = 0x00ff_ffff;

function groupArrayMaximumCount(info: AggregateFunctionInfo, groupArray: boolean): number {
  const maximum = groupArray ? MAX_GROUP_ARRAY_STATE_ELEMENTS : MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS;
  const limit = info.parameters?.[0] as bigint | undefined;
  return limit === undefined || limit >= BigInt(maximum) ? maximum : Number(limit);
}

function limitGroupArrayValues(values: unknown[], parameters: readonly AggregateFunctionParameter[] | undefined): unknown[] {
  const limit = parameters?.[0] as bigint | undefined;
  return limit === undefined || limit >= BigInt(values.length) ? values : values.slice(0, Number(limit));
}

export function decodeAggregateFunctionVarUInt(
  bytes: Uint8Array,
  offset = 0,
): { readonly value: bigint; readonly byteLength: number } {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let value = 0n;
  for (let index = 0; index < 10; index += 1) {
    const byteOffset = offset + index;
    if (byteOffset >= data.byteLength) throw new Error('AggregateFunction UInt64 state ended before its VarUInt was complete');
    const byte = data.readUInt8(byteOffset);
    if (index === 9 && byte > 1) throw new Error('AggregateFunction UInt64 state exceeds 64 bits');
    value |= BigInt(byte & 0x7f) << BigInt(index * 7);
    if ((byte & 0x80) === 0) return { value, byteLength: index + 1 };
  }
  throw new Error('AggregateFunction UInt64 state VarUInt is longer than ten bytes');
}

function decodeGroupConcatState(data: Buffer, offset: number, limited: boolean): {
  state: GroupConcatState; length: number;
} {
  const size = decodeAggregateFunctionVarUInt(data, offset);
  if (size.value > (1n << 48n) || size.value > BigInt(data.length - offset - size.byteLength)) {
    throw new Error('Invalid groupConcat state size');
  }
  let cursor = offset + size.byteLength;
  const bytes = data.subarray(cursor, cursor + Number(size.value));
  cursor += bytes.length;
  const offsets: number[] = [];
  if (limited) {
    const count = decodeAggregateFunctionVarUInt(data, cursor);
    cursor += count.byteLength;
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS) || count.value * 2n > BigInt(data.length - cursor)) {
      throw new Error('Invalid groupConcat state row count');
    }
    for (let index = 0; index < Number(count.value) * 2; index++) {
      const offset = decodeAggregateFunctionVarUInt(data, cursor);
      cursor += offset.byteLength;
      if (offset.value > size.value || offset.value < BigInt(offsets.at(-1) ?? 0)) {
        throw new Error('Invalid groupConcat state offset');
      }
      offsets.push(Number(offset.value));
    }
    if (offsets.length !== 0 && offsets.at(-1) !== bytes.length) throw new Error('Invalid groupConcat state end offset');
  }
  return { state: { parts: bytes.length === 0 ? [] : [bytes], size: bytes.length, offsets, hasValue: true },
    length: cursor - offset };
}

/** Converts a String with the bytes of a state, like `CAST(unhex('...') AS AggregateFunction(...))`. */
export function aggregateFunctionStateFromBytes(type: DataType, value: unknown): Uint8Array {
  const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value as Uint8Array);
  const incomplete = (required: number): ClickHouseError => new ClickHouseError('CANNOT_READ_ALL_DATA',
    `Cannot read all data. Bytes read: ${bytes.length}. Bytes expected: ${required}`);
  let length: number | undefined;
  try {
    length = aggregateFunctionStateBinaryLength(type, bytes);
  } catch (error) {
    if (error instanceof IncompleteStateError) throw incomplete(error.required);
    if (error instanceof ClickHouseError) throw error;
    throw incomplete(bytes.length + 1);
  }
  const name = /^AggregateFunction\((?:\d+, )?(\w+)/.exec(type)?.[1];
  if (length === undefined) throw new ClickHouseError('NOT_IMPLEMENTED', `Conversion of a String to a state of ${name} is not supported`);
  if (length > bytes.length) throw incomplete(length);
  if (length < bytes.length) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `AggregateFunction state for \`${name}\` has ${bytes.length - length} trailing byte(s) after deserialization`);
  }
  return validateAggregateFunctionState(type, bytes);
}

export function validateAggregateFunctionState(type: DataType, value: unknown): Uint8Array {
  const instance = aggregateFunctionInfo(type)?.instance;
  if (instance !== undefined) {
    readState(instance, value);
    return value as Uint8Array;
  }
  const parsed = aggregateFunctionInfo(type);
  const plan = parsed === undefined ? undefined : aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach') {
    for (const state of forEachStates(plan, value)) validateAggregateFunctionState(plan.nestedType, state);
    return Buffer.from(value as Uint8Array);
  }
  if (plan?.kind === 'map') {
    for (const { state } of mapCombinatorStates(plan, value).values()) validateAggregateFunctionState(plan.nestedType, state);
    return Buffer.from(value as Uint8Array);
  }
  if (plan?.kind === 'distinct') {
    distinctHistory(plan, value);
    return Buffer.from(value as Uint8Array);
  }
  if (plan !== undefined) {
    unwrapFillState(plan, value);
    return Buffer.from(value as Uint8Array);
  }
  const info = requireAggregateFunctionInfo(type);
  decodeState(type, info, value);
  if (!(value instanceof Uint8Array)) throw new Error(`AggregateFunction ${type} requires opaque state bytes`);
  return Buffer.from(value);
}

export function convertVersionedNativeState(type: string, value: Uint8Array, direction: 'read' | 'write'): Buffer {
  const parsed = aggregateFunctionInfo(type);
  if (parsed?.instance !== undefined) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const plan = parsed === undefined ? undefined : aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach' && parsed !== undefined) {
    const source = direction === 'read' && parsed.version === 1
      ? aggregateFunctionDataType(parsed.functionName, parsed.argumentTypes, parsed.parameters, 0) : type;
    const sourcePlan = aggregateCombinatorStatePlan(aggregateFunctionInfo(source)!);
    if (sourcePlan?.kind !== 'foreach') throw new Error('Invalid ForEach aggregate type');
    return encodeForEachStates(forEachStates(sourcePlan, value).map((state) => convertVersionedNativeState(plan.nestedType, state, direction)));
  }
  if (plan?.kind === 'map' && parsed !== undefined) {
    const source = direction === 'read' && parsed.version === 1
      ? aggregateFunctionDataType(parsed.functionName, parsed.argumentTypes, parsed.parameters, 0) : type;
    const sourcePlan = aggregateCombinatorStatePlan(aggregateFunctionInfo(source)!);
    if (sourcePlan?.kind !== 'map') throw new Error('Invalid map aggregate type');
    const entries = [...mapCombinatorStates(sourcePlan, value).values()].map(({ key, state }) =>
      ({ key, state: convertVersionedNativeState(plan.nestedType, state, direction) }));
    return encodeMapCombinatorStates(plan, entries);
  }
  if (plan?.kind === 'distinct') {
    distinctHistory(plan, value);
    return Buffer.from(value);
  }
  if (plan !== undefined) {
    const state = unwrapFillState(plan, value, false);
    return wrapFillState(plan, convertVersionedNativeState(plan.nestedType, state.nested, direction), state.present);
  }
  const info = parsed === undefined ? undefined : nestedArrayAggregateInfo(parsed);
  const bytes = Buffer.from(value);
  if (info === undefined || info.version !== 1) return bytes;
  const base = conditionalAggregateBase(info.functionName) ?? info.functionName;
  if (base !== 'uniq' && !isDeterministicQuantileFunction(base)) return bytes;
  const prefixLength = aggregateStateNullableMode(info) === undefined ? 0 : 1;
  if (prefixLength && bytes[0] === 0) return bytes;
  const state = bytes.subarray(prefixLength);
  if (isDeterministicQuantileFunction(base)) {
    const numeric = singleValueStateLayout(uniqExactArgumentType(info.argumentTypes[0]!));
    if (numeric === undefined || numeric.kind === 'string') throw new Error('Invalid quantileDeterministic argument type');
    const sourceVersion = direction === 'read' ? 0 : 1;
    if (deterministicStateLength(state, 0, numeric.width, sourceVersion) !== state.length) {
      throw new Error('Invalid quantileDeterministic state length');
    }
    return Buffer.concat([bytes.subarray(0, prefixLength), direction === 'read'
      ? Buffer.concat([state, Buffer.from([0])]) : state.subarray(0, -1)]);
  }
  return Buffer.concat([bytes.subarray(0, prefixLength),
    convertUniqSketch(state, direction === 'read' ? 0 : 1, direction === 'read' ? 1 : 0)]);
}

/**
 * The state of an aggregate function for these rows. Without GROUP BY, ClickHouse adds floating point numbers of a block in
 * lanes. The rows of a group are added one after the other, which `order` says, because the last digits depend on it.
 */
export function aggregateFunctionStateForRows(
  type: AggregateFunctionDataType,
  rows: readonly (readonly unknown[])[],
  order: 'block' | 'rows' = 'block',
): Uint8Array {
  const instance = aggregateFunctionInfo(type)?.instance;
  if (instance !== undefined) return writeState(instance, stateOfRows(instance, rows));
  let info = aggregateFunctionInfo(type);
  if (info === undefined) throw new Error(`${type} is not a supported AggregateFunction type`);
  const plan = aggregateCombinatorStatePlan(info);
  if (plan?.kind === 'foreach') {
    const positions: unknown[][][] = [];
    for (const row of rows) {
      if (row.length !== info.argumentTypes.length || !row.every(Array.isArray)) {
        throw new Error(`${info.functionName} expects Array arguments`);
      }
      const arrays = row as unknown[][];
      const length = arrays[0]!.length;
      if (length > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('Oversized ForEach aggregate state');
      if (arrays.some((value) => value.length !== length)) throw new Error('Array sizes do not match');
      for (let index = 0; index < length; index++) {
        (positions[index] ??= []).push(arrays.map((value) => value[index]));
      }
    }
    return encodeForEachStates(positions.map((position) => aggregateFunctionStateForRows(plan.nestedType, position, 'rows')));
  }
  if (plan?.kind === 'map') {
    const groups = new Map<string, { key: ColumnValue; rows: unknown[][] }>();
    const add = (key: unknown, values: unknown[]): void => {
      const id = mapStateKeyId(plan.keyType, key as ColumnValue);
      let group = groups.get(id);
      if (group === undefined) { group = { key: key as ColumnValue, rows: [] }; groups.set(id, group); }
      group.rows.push(values);
    };
    for (const row of rows) {
      if (row.length !== info.argumentTypes.length) throw new Error(`AggregateFunction ${info.functionName} has an invalid argument count`);
      if (plan.mapInput) {
        const input = row[0] instanceof Map ? [...row[0].entries()] : row[0];
        if (!Array.isArray(input)) throw new Error('Map aggregate expects a map');
        for (const pair of input) {
          if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid map aggregate entry');
          add(pair[0], [pair[1]]);
        }
      } else {
        add(row.at(-1), row.slice(0, -1));
      }
    }
    return encodeMapCombinatorStates(plan, [...groups.values()].map(({ key, rows }) =>
      ({ key, state: plan.nullResult === undefined ? aggregateFunctionStateForRows(plan.nestedType, rows, 'rows')
        : createEmptyAggregateFunctionState(plan.nestedType) })));
  }
  if (plan?.kind === 'distinct') {
    const types = aggregateFunctionInfo(plan.nestedType)!.argumentTypes;
    const keys = new Map<string, Buffer>();
    for (const row of rows) {
      if (row.length !== types.length) throw new Error('Invalid distinct aggregate argument count');
      const key = encodeDistinctKey(types, row);
      keys.set(key.toString('hex'), key);
    }
    return encodeDistinctHistory(types, [...keys.values()]);
  }
  if (plan !== undefined) {
    const selected = selectCombinatorRows(info, plan, rows);
    let present = selected.length > 0;
    if (plan.kind === 'fill') {
      const nested = nestedAggregateInfo(info);
      const base = conditionalAggregateBase(nested.functionName) ?? nested.functionName;
      if (base === 'retention') {
        const conditional = conditionalAggregateBase(nested.functionName) !== undefined;
        present = selected.some((row) => row.every((value, index) => !isSkippedAggregateValue(value, info!.argumentTypes[index])) &&
          (plan.mode !== 'null' || !conditional || isTruthy(row.at(-1))));
      }
      if (base.startsWith('quantiles') && (isTDigestQuantileFunction(base) || isTimingQuantileFunction(base) || isDeterministicQuantileFunction(base) || isDDQuantileFunction(base) || isGKQuantileFunction(base) || isBFloat16QuantileFunction(base) || isPrometheusHistogramQuantileFunction(base) || isInterpolatedWeightedQuantileFunction(base))) {
        present = selected.some((row) => row.every((value, index) => !isSkippedAggregateValue(value, info!.argumentTypes[index])));
      }
    }
    return wrapFillState(plan, aggregateFunctionStateForRows(plan.nestedType, selected, order), present);
  }
  for (;;) {
    const array = arrayAggregateFunction(info.functionName);
    if (array === undefined) break;
    const flattened: unknown[][] = [];
    for (const row of rows) {
      if (row.length !== info.argumentTypes.length) throw new Error(`AggregateFunction ${info.functionName} has an invalid argument count`);
      if (array.conditional && (row.at(-1) == null || !isTruthy(row.at(-1)))) continue;
      const values = array.conditional ? row.slice(0, -1) : row;
      if (!values.every(Array.isArray)) throw new Error(`${info.functionName} expects Array arguments`);
      const arrays = values as unknown[][];
      const length = arrays[0]!.length;
      if (arrays.some((value) => value.length !== length)) throw new Error('Array sizes do not match');
      for (let index = 0; index < length; index++) flattened.push(arrays.map((value) => value[index]));
    }
    rows = flattened;
    info = { ...info, functionName: array.functionName,
      argumentTypes: (array.conditional ? info.argumentTypes.slice(0, -1) : info.argumentTypes)
        .map((type) => arrayElementDataType(type as `Array(${string})`)) };
  }
  const accumulator = emptyAccumulator(info.functionName, info.parameters, info.argumentTypes);
  const base = conditionalAggregateBase(info.functionName) ?? info.functionName;
  if ((base === 'topk' || base === 'topkweighted') && rows.length > 0) {
    (accumulator.space as SpaceSavingState).initialized = true;
  }
  if (order === 'block' && (base === 'sum' || base === 'avg') && /^Float(?:32|64)$/.test(baseDataType(uniqExactArgumentType(info.argumentTypes[0]!)))) {
    addFloatBlock(accumulator, rows, conditionalAggregateBase(info.functionName) !== undefined);
    return encodeState(type, info, accumulator);
  }
  if (order === 'block' && base === info.functionName && !base.endsWith('stable') && rows.length >= 2 * STATISTIC_LANES &&
      (isVarianceFunction(base) || isBivariateStatisticFunction(base))) {
    return encodeState(type, info, statisticInLanes(accumulator, rows, info));
  }
  if (order === 'block' && base === 'sumkahan' && decimalTypeInfo(uniqExactArgumentType(info.argumentTypes[0]!)) === undefined) {
    addKahanBatch(accumulator, rows, conditionalAggregateBase(info.functionName) !== undefined);
    return encodeState(type, info, accumulator);
  }
  if (base === 'sumwithoverflow' && /^(?:Float(?:32|64)|BFloat16)$/.test(baseDataType(uniqExactArgumentType(info.argumentTypes[0]!)))) {
    addOverflowFloatBatch(accumulator, rows, info.argumentTypes[0]!, conditionalAggregateBase(info.functionName) !== undefined);
    return encodeState(type, info, accumulator);
  }
  if (base === 'sumcount' && /^(?:Float(?:32|64)|BFloat16)$/.test(baseDataType(uniqExactArgumentType(info.argumentTypes[0]!)))) {
    const conditional = conditionalAggregateBase(info.functionName) !== undefined;
    addOverflowFloatBatch(accumulator, rows, 'Float64', conditional);
    accumulator.count = BigInt(rows.filter((row) => row[0] !== null && (!conditional || row[1] !== null && isTruthy(row[1]))).length);
    return encodeState(type, info, accumulator);
  }
  const layout = clickHouseStateLayout(info);
  const exactLayout = layout?.kind === 'uniqExact' ? layout.element : undefined;
  const conditional = conditionalAggregateBase(info.functionName);
  const exactTypes = conditional === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1);
  const exactKeys = new Set<string>();
  const groupKey = (conditional ?? info.functionName) === 'groupuniqarray' && exactTypes[0] !== undefined
    ? createGroupUniqArrayKeyEncoder(exactTypes[0]) : undefined;
  const groupKeys = new Set<string>();
  for (const row of rows) {
    if (row.length !== info.argumentTypes.length) {
      throw new Error(`AggregateFunction ${info.functionName} expected ${info.argumentTypes.length} values, received ${row.length}`);
    }
    const limit = (conditional ?? info.functionName) === 'grouparray' ||
      (conditional ?? info.functionName) === 'grouparrayarray' || (conditional ?? info.functionName) === 'groupuniqarray'
      ? info.parameters?.[0] as bigint | undefined : undefined;
    if (limit !== undefined && BigInt((accumulator.values as unknown[]).length) >= limit) continue;
    if (exactLayout !== undefined) {
      if (conditional !== undefined && (row.at(-1) === null || !isTruthy(row.at(-1)))) continue;
      const values = conditional === undefined ? row : row.slice(0, -1);
      if (values.some((value, index) => isSkippedAggregateValue(value, exactTypes[index]))) continue;
      const key = encodeUniqExactKey(exactLayout, exactTypes, values).toString('hex');
      if (!exactKeys.has(key)) {
        exactKeys.add(key);
        (accumulator.tuples as unknown[][]).push([...values]);
      }
    } else if (groupKey !== undefined) {
      if (conditional !== undefined && (row.at(-1) === null || !isTruthy(row.at(-1)))) continue;
      if (isSkippedAggregateValue(row[0], exactTypes[0])) continue;
      const key = groupKey(row[0]);
      if (!groupKeys.has(key)) {
        groupKeys.add(key);
        (accumulator.values as unknown[]).push(row[0]);
      }
    } else {
      addRow(info.functionName, accumulator, row, info.argumentTypes, info.parameters);
    }
  }
  return encodeState(type, info, accumulator);
}

export function aggregateFunctionValueForRows(type: AggregateFunctionDataType, rows: readonly (readonly unknown[])[]): ColumnValue {
  const instance = aggregateFunctionInfo(type)?.instance;
  if (instance !== undefined) return instance.finalize(stateOfRows(instance, rows)) as ColumnValue;
  const info = requireAggregateFunctionInfo(type);
  const parsed = aggregateFunctionInfo(type)!;
  const plan = aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'distinct') {
    const types = aggregateFunctionInfo(plan.nestedType)!.argumentTypes;
    const unique = new Map<string, readonly unknown[]>();
    for (const row of rows) {
      const key = encodeDistinctKey(types, row).toString('hex');
      if (!unique.has(key)) unique.set(key, row);
    }
    return aggregateFunctionValueForRows(plan.nestedType, [...unique.values()]);
  }
  if (plan !== undefined && (plan.kind === 'nullable' || plan.kind === 'conditional' || plan.kind === 'array' || plan.kind === 'fill') &&
      hasDistinctCombinator(plan.nestedType)) {
    const selected = selectCombinatorRows(parsed, plan, rows);
    if (plan.kind === 'nullable' && plan.mode === 'presence' && selected.length === 0) return null;
    if (plan.kind === 'fill') {
      const state = aggregateFunctionStateForRows(type, rows);
      if (!unwrapFillState(plan, state).present) return finalizeAggregateFunctionState(type, state);
    }
    return aggregateFunctionValueForRows(plan.nestedType, selected);
  }
  const base = conditionalAggregateBase(info.functionName) ?? info.functionName;
  if (!isInterpolatedWeightedQuantileFunction(info.functionName) && !isBFloat16QuantileFunction(base) && !isPrometheusHistogramQuantileFunction(base) &&
      !base.startsWith('topk')) {
    return finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, rows, 'rows'));
  }
  const accumulator = emptyAccumulator(info.functionName, info.parameters, info.argumentTypes);
  for (const row of rows) addRow(info.functionName, accumulator, row, info.argumentTypes, info.parameters);
  return finalizeAccumulator(info.functionName, info.argumentTypes, accumulator, info.parameters);
}

function hasDistinctCombinator(type: DataType): boolean {
  const info = aggregateFunctionInfo(type);
  const plan = info === undefined ? undefined : aggregateCombinatorStatePlan(info);
  if (plan === undefined) return false;
  if (plan.kind === 'distinct') return true;
  return (plan.kind === 'nullable' || plan.kind === 'conditional' || plan.kind === 'array' || plan.kind === 'fill') &&
    hasDistinctCombinator(plan.nestedType);
}

export function mergeAggregateFunctionStates(
  type: DataType,
  left: unknown,
  right: unknown,
): Uint8Array {
  const instance = aggregateFunctionInfo(type)?.instance;
  if (instance !== undefined) return writeState(instance, mergedState(instance, [left, right]));
  const parsed = aggregateFunctionInfo(type);
  const plan = parsed === undefined ? undefined : aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach') {
    const a = forEachStates(plan, left), b = forEachStates(plan, right);
    const states = Array.from({ length: Math.max(a.length, b.length) }, (_, index) =>
      a[index] === undefined ? b[index]! : b[index] === undefined ? a[index]! : mergeAggregateFunctionStates(plan.nestedType, a[index], b[index]));
    return encodeForEachStates(states);
  }
  if (plan?.kind === 'map') {
    const entries = mapCombinatorStates(plan, left);
    for (const [id, entry] of mapCombinatorStates(plan, right)) {
      const previous = entries.get(id);
      entries.set(id, previous === undefined ? entry : { key: entry.key,
        state: mergeAggregateFunctionStates(plan.nestedType, previous.state, entry.state) });
    }
    return encodeMapCombinatorStates(plan, [...entries.values()]);
  }
  if (plan?.kind === 'distinct') {
    const entries = distinctHistory(plan, left).entries;
    for (const [id, entry] of distinctHistory(plan, right).entries) if (!entries.has(id)) entries.set(id, entry);
    return encodeDistinctHistory(aggregateFunctionInfo(plan.nestedType)!.argumentTypes, [...entries.values()].map((entry) => entry.key));
  }
  if (plan !== undefined) {
    const a = unwrapFillState(plan, left), b = unwrapFillState(plan, right);
    return wrapFillState(plan, mergeAggregateFunctionStates(plan.nestedType, a.nested, b.nested), a.present || b.present);
  }
  const info = requireAggregateFunctionInfo(type);
  const leftState = decodeState(type, info, left);
  const rightState = decodeState(type, info, right);
  return encodeState(type, info, mergeAccumulators(info.functionName, leftState, rightState, info.argumentTypes, info.parameters));
}

export function convertLegacyMapNativeState(type: DataType, value: Uint8Array, targetVersion: 0 | 1): Uint8Array {
  const parsed = aggregateFunctionInfo(type);
  if (parsed?.instance !== undefined) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const plan = parsed === undefined ? undefined : aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach') {
    return encodeForEachStates(forEachStates(plan, value).map((state) => convertLegacyMapNativeState(plan.nestedType, state, targetVersion)));
  }
  if (plan?.kind === 'map') {
    return encodeMapCombinatorStates(plan, [...mapCombinatorStates(plan, value).values()].map(({ key, state }) =>
      ({ key, state: convertLegacyMapNativeState(plan.nestedType, state, targetVersion) })));
  }
  if (plan?.kind === 'distinct') {
    distinctHistory(plan, value);
    return value;
  }
  if (plan !== undefined) {
    const state = unwrapFillState(plan, value);
    return wrapFillState(plan, convertLegacyMapNativeState(plan.nestedType, state.nested, targetVersion), state.present);
  }
  const info = requireAggregateFunctionInfo(type);
  if (legacyMapConfig(info) === undefined || info.version === targetVersion) return value;
  const source = { ...info, version: (targetVersion === 1 ? 0 : 1) as 0 | 1 };
  const target = { ...info, version: targetVersion };
  return encodeState(type, target, decodeState(type, source, value));
}

export function mergeAggregateFunctionStateValues(type: DataType, values: readonly unknown[]): Uint8Array {
  const instance = aggregateFunctionInfo(type)?.instance;
  if (instance !== undefined) return writeState(instance, mergedState(instance, values));
  const parsed = aggregateFunctionInfo(type);
  if (parsed !== undefined && aggregateCombinatorStatePlan(parsed) !== undefined) {
    let state = createEmptyAggregateFunctionState(type);
    for (const value of values) state = mergeAggregateFunctionStates(type, state, value);
    return state;
  }
  const info = requireAggregateFunctionInfo(type);
  let accumulator = emptyAccumulator(info.functionName, info.parameters, info.argumentTypes);
  for (const value of values) {
    accumulator = mergeAccumulators(info.functionName, accumulator, decodeState(type, info, value), info.argumentTypes, info.parameters);
  }
  return encodeState(type, info, accumulator);
}

export function finalizeMergedAggregateFunctionStates(
  type: DataType, values: readonly unknown[], resultType: DataType = type,
): ColumnValue {
  const instance = aggregateFunctionInfo(resultType)?.instance;
  if (instance !== undefined) return instance.finalize(mergedState(instance, values)) as ColumnValue;
  const info = aggregateFunctionInfo(type);
  const plan = info === undefined ? undefined : aggregateCombinatorStatePlan(info);
  const resultInfo = aggregateFunctionInfo(resultType);
  const resultPlan = resultInfo === undefined ? undefined : aggregateCombinatorStatePlan(resultInfo);
  if (plan?.kind === 'distinct') {
    const types = aggregateFunctionInfo(plan.nestedType)!.argumentTypes;
    const width = distinctNumericWidth(types);
    const numericType = width === undefined ? undefined : baseDataType(types[0]!);
    const unique = new Map<string, readonly unknown[]>();
    for (const value of values) {
      const history = distinctHistory(plan, value).entries;
      const keys = distinctKeysInHashOrder([...history.values()].map((entry) => entry.key), numericType);
      for (const key of keys) {
        const id = key.toString('hex');
        if (!unique.has(id)) unique.set(id, history.get(id)!.row);
      }
    }
    return aggregateFunctionValueForRows(resultPlan?.kind === 'distinct' ? resultPlan.nestedType : plan.nestedType, [...unique.values()]);
  }
  if (plan !== undefined && (plan.kind === 'nullable' || plan.kind === 'conditional' || plan.kind === 'array' || plan.kind === 'fill') &&
      hasDistinctCombinator(plan.nestedType)) {
    const states = values.map((value) => unwrapFillState(plan, value));
    if ((plan.kind === 'nullable' && plan.mode === 'presence' || plan.kind === 'fill') && !states.some((state) => state.present)) {
      return finalizeAggregateFunctionState(resultType, mergeAggregateFunctionStateValues(type, values));
    }
    const nestedResult = resultPlan !== undefined && (resultPlan.kind === 'nullable' || resultPlan.kind === 'conditional' ||
      resultPlan.kind === 'array' || resultPlan.kind === 'fill') ? resultPlan.nestedType : plan.nestedType;
    return finalizeMergedAggregateFunctionStates(plan.nestedType, states.map((state) => state.nested), nestedResult);
  }
  return finalizeAggregateFunctionState(resultType, mergeAggregateFunctionStateValues(type, values));
}

export function mergeAggregateFunctionStateValuesAs(
  targetType: DataType,
  sourceType: DataType,
  values: readonly unknown[],
): Uint8Array {
  const instance = aggregateFunctionInfo(targetType)?.instance;
  if (instance !== undefined) return writeState(instance, mergedState(instance, values));
  if (targetType === sourceType) return mergeAggregateFunctionStateValues(targetType, values);
  const target = requireAggregateFunctionInfo(targetType);
  const source = requireAggregateFunctionInfo(sourceType);
  const targetPlan = aggregateCombinatorStatePlan(target);
  const sourcePlan = aggregateCombinatorStatePlan(source);
  if (targetPlan !== undefined || sourcePlan !== undefined) {
    if (targetPlan === undefined || sourcePlan === undefined ||
        targetPlan.kind === 'foreach' || targetPlan.kind === 'map' || targetPlan.kind === 'distinct' ||
        sourcePlan.kind === 'foreach' || sourcePlan.kind === 'map' || sourcePlan.kind === 'distinct') {
      throw new Error('Incompatible aggregate state wrappers');
    }
    let present = false;
    const nested = values.map((value) => {
      const state = unwrapFillState(sourcePlan, value);
      present ||= state.present;
      return state.nested;
    });
    const merged = mergeAggregateFunctionStateValuesAs(targetPlan.nestedType, sourcePlan.nestedType, nested);
    return wrapFillState(targetPlan, merged, present);
  }
  let accumulator = emptyAccumulator(target.functionName, target.parameters, target.argumentTypes);
  for (const value of values) {
    accumulator = mergeAccumulators(target.functionName, accumulator, decodeState(sourceType, source, value),
      target.argumentTypes, target.parameters);
  }
  return encodeState(targetType, target, accumulator);
}

export function finalizeAggregateFunctionState(type: DataType, value: unknown): ColumnValue {
  const instance = aggregateFunctionInfo(type)?.instance;
  if (instance !== undefined) return instance.finalize(readState(instance, value)) as ColumnValue;
  const parsed = aggregateFunctionInfo(type);
  const plan = parsed === undefined ? undefined : aggregateCombinatorStatePlan(parsed);
  if (plan?.kind === 'foreach') return forEachStates(plan, value).map((state) => finalizeAggregateFunctionState(plan.nestedType, state));
  if (plan?.kind === 'map') return [...mapCombinatorStates(plan, value).values()]
    .sort((a, b) => compareMapStateKeys(plan.keyType, a.key, b.key))
    .map(({ key, state }) => [key, plan.nullResult === 'null' ? null
      : finalizeAggregateFunctionState(plan.nestedType, state)]) as ColumnValue[];
  if (plan?.kind === 'distinct') {
    const rows = [...distinctHistory(plan, value).entries.values()].map((entry) => entry.row);
    return finalizeAggregateFunctionState(plan.nestedType, aggregateFunctionStateForRows(plan.nestedType, rows));
  }
  if (plan !== undefined) {
    const state = unwrapFillState(plan, value);
    if (plan.kind === 'nullable' && plan.mode === 'presence' && !state.present) return null;
    const nested = finalizeAggregateFunctionState(plan.nestedType, state.nested);
    if (plan.kind !== 'fill' || state.present) return nested;
    const shape = aggregateResultShape(aggregateFunctionInfo(plan.nestedType)!);
    const base = nestedAggregateInfo(aggregateFunctionInfo(plan.nestedType)!);
    if ((conditionalAggregateBase(base.functionName) ?? base.functionName) === 'retention') return [];
    if (shape === 'complex' && /^(?:quantiles)/.test(conditionalAggregateBase(base.functionName) ?? base.functionName)) return [];
    if (shape === 'nullable' || plan.mode === 'null' && shape === 'scalar') return null;
    return typeof nested === 'number' && Number.isNaN(nested) ? 0 : nested;
  }
  const info = requireAggregateFunctionInfo(type);
  return finalizeAccumulator(info.functionName, info.argumentTypes, decodeState(type, info, value), info.parameters);
}

function requireAggregateFunctionInfo(type: DataType): AggregateFunctionInfo {
  const info = aggregateFunctionInfo(type);
  if (info === undefined) throw new Error(`${type} is not a supported AggregateFunction type`);
  return nestedArrayAggregateInfo(info);
}

export function encodeState(
  type: DataType,
  info: AggregateFunctionInfo,
  accumulator: AggregateState,
  includeNullable = true,
): Buffer {
  const nullable = includeNullable ? aggregateStateNullableMode(info) : undefined;
  if (nullable !== undefined) {
    const base = conditionalAggregateBase(info.functionName) ?? info.functionName;
    let present = nullable === 'always';
    if (!present) {
      if (isVarianceFunction(base) || isBivariateStatisticFunction(base) || base === 'simplelinearregression') present = Number(accumulator.count) > 0;
      else if (isExactQuantileFunction(base) || isWeightedQuantileFunction(base) || isReservoirQuantileFunction(base) || isTDigestQuantileFunction(base) || isTimingQuantileFunction(base) || isDeterministicQuantileFunction(base) || isDDQuantileFunction(base) || isGKQuantileFunction(base) || isBFloat16QuantileFunction(base) || isPrometheusHistogramQuantileFunction(base)) present = accumulator.hasInput === true;
      else if (base === 'sum' || base === 'sumkahan' || base === 'sumwithoverflow' || base === 'avg' || /^groupbit(?:and|or|xor)$/.test(base)) present = accumulator.sum !== null;
      else if (base === 'min' || base === 'max') present = accumulator.value !== null;
      else if (base === 'uniqcombined' || base === 'uniqcombined64') {
        const state = accumulator as CombinedState;
        present = state.keys.size > 0 || state.ranks !== undefined;
      }
      else present = accumulator.hasValue === true;
    }
    return present
      ? Buffer.concat([Buffer.from([1]), encodeState(type, info, accumulator, false)])
      : Buffer.from([0]);
  }
  const layout = clickHouseStateLayout(info);
  if (layout?.kind === 'uniqHll') return encodeUniqHll(accumulator as UniqHllState);
  if (layout?.kind === 'combined') return encodeCombined(accumulator as CombinedState, layout.config);
  if (layout?.kind === 'uniqUpTo') return encodeUniqUpTo(accumulator, layout.threshold);
  if (layout?.kind === 'spaceSaving') return encodeSpaceSaving(accumulator.space as SpaceSavingState, layout.config);
  if (layout?.kind === 'map') {
    const entries = accumulator.entries as Map<string, { key: ColumnValue; state: Uint8Array }>;
    const parts = [encodeAggregateFunctionVarUInt(BigInt(entries.size))];
    for (const { key, state } of entries.values()) parts.push(encodeMapStateKey(layout.config.keyType, key), Buffer.from(state));
    return Buffer.concat(parts);
  }
  if (layout?.kind === 'legacyMap') {
    const entries = accumulator.entries as LegacyMapEntries;
    const parts = [encodeAggregateFunctionVarUInt(BigInt(entries.size))];
    for (const { key, values } of [...entries.values()].sort((a, b) => compareTypedAggregateValues(layout.config.keyType, a.key, b.key))) {
      parts.push(encodeNativeValue(layout.config.keyType, key));
      values.forEach((value, index) => {
        const type = layout.config.valueTypes[index]!;
        parts.push(encodeNativeValue(type, castLegacyMapValue(type, value)));
      });
    }
    return Buffer.concat(parts);
  }
  if (layout?.kind === 'sortedArray') {
    const stored = accumulator.values as ColumnValue[];
    const values = stored.length <= layout.config.limit ? stored : [...stored]
      .sort((a, b) => compareSortedArrayValues(layout.config.elementType, a, b)).slice(0, layout.config.limit);
    const parts = [encodeAggregateFunctionVarUInt(BigInt(values.length))];
    for (const value of values) {
      if (layout.config.width !== undefined) parts.push(encodeNativeValue(layout.config.elementType, value));
      else parts.push(isNullAggregateField(value) ? Buffer.from([0]) :
        Buffer.concat([Buffer.from([1]), encodeAggregateFieldValue(layout.config.elementType, value)]));
    }
    return Buffer.concat(parts);
  }
  if (layout?.kind === 'insertArray') {
    const values = accumulator.values as ColumnValue[];
    if (values.length > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('Oversized groupArrayInsertAt state');
    return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(values.length)), ...values.map((value) =>
      isNullAggregateField(value) ? Buffer.from([1]) :
        Buffer.concat([Buffer.from([0]), encodeAggregateFieldValue(layout.elementType, value)]))]);
  }
  if (layout?.kind === 'groupConcat') {
    const state = accumulator as GroupConcatState;
    const parts = [encodeAggregateFunctionVarUInt(BigInt(state.size)), Buffer.concat(state.parts, state.size)];
    if (layout.limited) {
      parts.push(encodeAggregateFunctionVarUInt(BigInt(state.offsets.length / 2)));
      for (const offset of state.offsets) parts.push(encodeAggregateFunctionVarUInt(BigInt(offset)));
    }
    return Buffer.concat(parts);
  }
  if (layout?.kind === 'windowFunnel') return encodeWindowFunnel(accumulator as WindowFunnelState, layout.width, layout.once);
  if (layout?.kind === 'sequence') return encodeSequence(accumulator as SequenceState, layout.width);
  if (layout?.kind === 'bitmap') return encodeBitmapAggregate(accumulator as BitmapAggregateState, layout.operation, info.version);
  if (layout?.kind === 'numericIndexedVector') return encodeVector(accumulator as NumericIndexedVector);
  if (layout?.kind === 'timeSeriesMasks') return encodeMasks(layout.name, accumulator as unknown as TimeSeriesMasks);
  if (layout?.kind === 'retention') {
    const bytes = Buffer.allocUnsafe(4);
    bytes.writeUInt32LE(Number(accumulator.events) >>> 0);
    return bytes;
  }
  if (layout?.kind === 'movingArray') {
    const values = accumulator.values as unknown[];
    if (values.length > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('Oversized moving array state');
    return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(values.length)),
      ...values.map((value) => encodeNumericState(layout.numeric, value))]);
  }
  if (layout?.kind === 'kahan') {
    const bytes = Buffer.alloc(16);
    bytes.writeDoubleLE((accumulator.sum ?? 0) as number, 0);
    bytes.writeDoubleLE(accumulator.compensation as number, 8);
    return bytes;
  }
  if (layout?.kind === 'uniq') return encodeUniqSketch(accumulator as UniqSketch, info.version ?? 0);
  if (layout?.kind === 'tdigest') return encodeTDigest(accumulator as TDigest);
  if (layout?.kind === 'timing') return encodeQuantileTiming(accumulator as QuantileTiming);
  if (layout?.kind === 'dd') return encodeQuantileDD(accumulator as QuantileDD);
  if (layout?.kind === 'bfloatQuantile') {
    const entries = quantileBFloat16Entries(accumulator as QuantileBFloat16);
    const bytes = Buffer.allocUnsafe(entries.length * 10);
    entries.forEach(([key, weight], index) => {
      bytes.writeUInt16LE(key, index * 10);
      bytes.writeBigUInt64LE(weight, index * 10 + 2);
    });
    return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(entries.length)), bytes]);
  }
  if (layout?.kind === 'prometheusHistogram') {
    const entries = quantilePrometheusHistogramEntries(accumulator as QuantilePrometheusHistogram);
    if (entries.length > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('Oversized Prometheus histogram state');
    const width = layout.boundWidth + 8, bytes = Buffer.allocUnsafe(entries.length * width);
    entries.forEach(([key, bucket], index) => {
      Buffer.from(key, 'hex').copy(bytes, index * width);
      if (layout.floatingCount) bytes.writeDoubleLE(Number(bucket.cumulative), index * width + layout.boundWidth);
      else bytes.writeBigUInt64LE(BigInt(bucket.cumulative), index * width + layout.boundWidth);
    });
    return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(entries.length)), bytes]);
  }
  if (layout?.kind === 'gk') return encodeQuantileGK(accumulator as QuantileGK, layout.width,
    (value) => encodeNativeValue(layout.valueType, value));
  if (layout?.kind === 'deterministic') return encodeQuantileDeterministic(accumulator as QuantileDeterministic,
    layout.numeric.width, info.version ?? 0, (value) => encodeNumericState(layout.numeric, value));
  if (layout?.kind === 'quantileReservoir') {
    const state = accumulator as QuantileReservoir;
    const header = Buffer.alloc(16);
    header.writeBigUInt64LE(state.capacity, 0);
    header.writeBigUInt64LE(state.total, 8);
    const rng = Buffer.from(reservoirRngText(state.rng));
    return Buffer.concat([header, encodeAggregateFunctionVarUInt(BigInt(rng.length)), rng,
      ...state.samples.map((value) => encodeNumericState(layout.numeric, value))]);
  }
  if (layout?.kind === 'bivariate' || layout?.kind === 'bivariateStable') {
    const state = accumulator as BivariateAccumulator;
    const stable = layout.kind === 'bivariateStable';
    const width = stable ? 8 : layout.width;
    const values = [...(stable ? [] : [state.count as number]), state.x, state.y, state.xy,
      ...(layout.correlation ? [state.x2, state.y2] : [])];
    const bytes = Buffer.alloc(values.length * width);
    values.forEach((value, index) => width === 4 ? bytes.writeFloatLE(value, index * width) : bytes.writeDoubleLE(value, index * width));
    return stable ? Buffer.concat([encodeAggregateFunctionVarUInt(state.count as bigint), bytes]) : bytes;
  }
  if (layout?.kind === 'timeSeriesGrid') return encodeTimeSeriesGrid(accumulator as TimeSeriesGridState, layout.layout);
  if (layout?.kind === 'timeSeriesSamples') return encodeTimeSeriesSamples(accumulator as TimeSeriesSamplesState, layout.layout);
  if (layout?.kind === 'simpleLinearRegression') {
    const state = accumulator as SimpleLinearRegressionState;
    const bytes = Buffer.allocUnsafe(40);
    bytes.writeBigUInt64LE(state.count, 0);
    [state.x, state.y, state.xx, state.xy].forEach((value, index) => bytes.writeDoubleLE(value, 8 + index * 8));
    return bytes;
  }
  if (layout?.kind === 'variance') {
    const bytes = Buffer.alloc(layout.width * 3);
    const values = [accumulator.count as number, accumulator.sum as number, accumulator.sumSquares as number];
    values.forEach((value, index) => layout.width === 4 ? bytes.writeFloatLE(value, index * 4) : bytes.writeDoubleLE(value, index * 8));
    return bytes;
  }
  if (layout?.kind === 'varianceStable') {
    const bytes = Buffer.alloc(16);
    bytes.writeDoubleLE(accumulator.mean as number, 0);
    bytes.writeDoubleLE(accumulator.m2 as number, 8);
    return Buffer.concat([encodeAggregateFunctionVarUInt(accumulator.count as bigint), bytes]);
  }
  if (layout?.kind === 'count') {
    return encodeAggregateFunctionVarUInt(BigInt.asUintN(64, toBigInt(accumulator.count)));
  }
  if (layout?.kind === 'sum') {
    const base = conditionalAggregateBase(info.functionName) ?? info.functionName;
    return encodeNumericState(layout.numeric, base === 'groupbitand' && accumulator.sum === null ? -1n : accumulator.sum);
  }
  if (layout?.kind === 'avg') {
    const numerator = encodeNumericState(layout.numeric, accumulator.sum);
    const denominator = encodeAggregateFunctionVarUInt(BigInt.asUintN(64, toBigInt(accumulator.count)));
    return Buffer.concat([numerator, denominator]);
  }
  if (layout?.kind === 'weightedAvg') {
    const numerator = encodeNumericState(layout.numeric, accumulator.sum);
    const denominator = layout.numeric.kind === 'unsigned'
      ? encodeAggregateFunctionVarUInt(BigInt.asUintN(64, toBigInt(accumulator.weight ?? 0n)))
      : encodeNumericState(layout.numeric, accumulator.weight);
    return Buffer.concat([numerator, denominator]);
  }
  if (layout?.kind === 'single') {
    const functionName = conditionalAggregateBase(info.functionName) ?? info.functionName;
    const hasValue = functionName === 'min' || functionName === 'max'
      ? accumulator.value !== null
      : accumulator.hasValue === true;
    return encodeSingleValueState(layout.value, accumulator.value, hasValue);
  }
  if (layout?.kind === 'heavy') {
    const hasValue = accumulator.hasValue === true;
    const value = layout.value !== undefined ? encodeSingleValueState(layout.value, accumulator.value, hasValue)
      : hasValue ? Buffer.concat([Buffer.from([1]), encodeSortedArrayField(layout.type, accumulator.value as ColumnValue)])
        : Buffer.from([0]);
    const count = Buffer.allocUnsafe(8);
    count.writeBigUInt64LE(BigInt.asUintN(64, toBigInt(accumulator.count)));
    return Buffer.concat([value, count]);
  }
  if (layout?.kind === 'singleSerialized') {
    const functionName = conditionalAggregateBase(info.functionName) ?? info.functionName;
    const hasValue = functionName === 'min' || functionName === 'max'
      ? accumulator.value !== null : accumulator.hasValue === true;
    return hasValue ? Buffer.concat([Buffer.from([1]), encodeNativeValue(layout.type, accumulator.value as ColumnValue)])
      : Buffer.from([0]);
  }
  if (layout?.kind === 'argMinMax') {
    const hasValue = accumulator.hasValue === true;
    return Buffer.concat([
      encodeSingleValueState(layout.result, accumulator.argument, hasValue),
      encodeSingleValueState(layout.comparison, accumulator.comparison, hasValue),
    ]);
  }
  if (layout?.kind === 'weightedQuantileExact') {
    const weights = accumulator.weights as QuantileWeights;
    if (weights.size > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('Weighted quantile state exceeds the supported element count');
    const parts = [encodeAggregateFunctionVarUInt(BigInt(weights.size))];
    const values = isInterpolatedWeightedQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName)
      ? clickHouseHashMapValues(weights) : weights.values();
    for (const { value, weight } of values) {
      const encodedWeight = Buffer.allocUnsafe(8);
      encodedWeight.writeBigUInt64LE(weight);
      parts.push(encodeNumericState(layout.numeric, value), encodedWeight);
    }
    return Buffer.concat(parts);
  }
  if (layout?.kind === 'quantileExact') {
    const values = accumulator.values as unknown[];
    if (values.length > MAX_GROUP_ARRAY_STATE_ELEMENTS) throw new Error('AggregateFunction quantileExact state exceeds the supported element count');
    return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(values.length)), ...values.map((value) => encodeNumericState(layout.numeric, value))]);
  }
  if (layout?.kind === 'groupArray' || layout?.kind === 'groupUniqArray') {
    const groupArrayLimit = layout.kind === 'groupArray';
    const values = limitGroupArrayValues(accumulator.values as unknown[], info.parameters);
    const maximumElementCount = groupArrayMaximumCount(info, groupArrayLimit);
    if (values.length > maximumElementCount) {
      throw new Error(`AggregateFunction ${info.functionName} state exceeds the supported element count`);
    }
    const encodedValues = values.map((value) => {
      if (layout.element.kind === 'string' || layout.element.kind === 'serialized') {
        if (layout.element.kind === 'string' && typeof value !== 'string') {
          throw new Error('AggregateFunction groupArray String state requires string values');
        }
        const string = layout.element.kind === 'string'
          ? Buffer.from(value as string, 'utf8')
          : Buffer.concat(aggregateColumnValueParts(layout.element.type, value));
        const maximumLength = groupArrayLimit ? MAX_GROUP_ARRAY_ELEMENT_BYTES : MAX_GROUP_UNIQ_ARRAY_ELEMENT_BYTES;
        if (string.byteLength > maximumLength) {
          throw new Error(`AggregateFunction ${info.functionName} string element exceeds the supported size`);
        }
        return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(string.byteLength)), string]);
      }
      if (layout.element.kind === 'address') return encodeAddressValue(layout.element.type, value);
      if (layout.element.kind === 'enum') return uniqExactScalarBytes(layout.element.type, value);
      return encodeNumericState(layout.element, value);
    });
    const suffix = Buffer.alloc(layout.kind === 'groupArray' && layout.last ? 8 : 0);
    if (suffix.length) suffix.writeBigUInt64LE(BigInt.asUintN(64, toBigInt(accumulator.total)));
    return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(values.length)), ...encodedValues, suffix]);
  }
  if (layout?.kind === 'uniqExact') {
    const tuples = accumulator.tuples as unknown[][];
    if (tuples.length > MAX_UNIQ_EXACT_STATE_ELEMENTS) {
      throw new Error('AggregateFunction uniqExact state exceeds the supported key count');
    }
    const types = conditionalAggregateBase(info.functionName) === undefined
      ? info.argumentTypes : info.argumentTypes.slice(0, -1);
    const keys = tuples.map((tuple) => encodeUniqExactKey(layout.element, types, tuple));
    const uniqueKeys = [...new Map(keys.map((key) => [key.toString('hex'), key])).values()];
    return Buffer.concat([
      encodeAggregateFunctionVarUInt(BigInt(uniqueKeys.length)),
      ...uniqueKeys,
    ]);
  }
  const payload = Buffer.from(JSON.stringify(encodeTaggedValue({
    functionName: info.functionName,
    argumentTypes: info.argumentTypes,
    ...(info.parameters === undefined ? {} : { parameters: info.parameters.map(String) }),
    accumulator,
  })), 'utf8');
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32LE(payload.byteLength);
  if (payload.byteLength > 0xffff_ffff) throw new Error(`AggregateFunction state for ${type} is too large`);
  return Buffer.concat([STATE_HEADER, length, payload]);
}

export function encodeSingleValueState(layout: AnySingleValueStateLayout, value: unknown, hasValue: boolean): Buffer {
  if (layout.kind === 'generic') {
    return hasValue ? Buffer.concat([Buffer.from([1]), encodeSortedArrayField(layout.type, value as ColumnValue)]) : Buffer.from([0]);
  }
  if (layout.kind === 'string') {
    const length = Buffer.allocUnsafe(4);
    if (!hasValue) {
      length.writeInt32LE(-1);
      return length;
    }
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new Error('AggregateFunction String state requires a string value');
    const encodedValue = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
    if (encodedValue.byteLength >= 0x7fff_ffff) throw new Error('AggregateFunction string state exceeds the supported size');
    length.writeInt32LE(encodedValue.byteLength + 1);
    return Buffer.concat([length, encodedValue, Buffer.from([0])]);
  }
  if (!hasValue) return Buffer.from([0]);
  return Buffer.concat([Buffer.from([1]), encodeNumericState(layout, value)]);
}

export function decodeState(
  type: DataType,
  info: NonNullable<ReturnType<typeof aggregateFunctionInfo>>,
  value: unknown,
  includeNullable = true,
): AggregateState {
  if (!(value instanceof Uint8Array)) throw new Error(`AggregateFunction ${type} requires opaque state bytes`);
  const bytes = Buffer.from(value);
  if (includeNullable && aggregateStateNullableMode(info) !== undefined) {
    const flag = bytes[0];
    if (flag !== 0 && flag !== 1) throw new Error(`AggregateFunction ${type} state has an invalid nullable flag`);
    if (flag === 0) {
      if (bytes.length !== 1) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
      return emptyAccumulator(info.functionName, info.parameters, info.argumentTypes);
    }
    const decoded = decodeState(type, info, bytes.subarray(1), false);
    if (isExactQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isWeightedQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isReservoirQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isTDigestQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isTimingQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isDeterministicQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isDDQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isGKQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isBFloat16QuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isPrometheusHistogramQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName)) decoded.hasInput = true;
    if (['windowfunnel', 'groupnumericindexedvector'].includes(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        isSequenceFunction(conditionalAggregateBase(info.functionName) ?? info.functionName) ||
        bitmapAggregateOperation(conditionalAggregateBase(info.functionName) ?? info.functionName) !== undefined) decoded.hasValue = true;
    return decoded;
  }
  const layout = clickHouseStateLayout(info);
  if (layout?.kind === 'tdigest') return decodeTDigest(bytes);
  if (layout?.kind === 'timing') return decodeQuantileTiming(bytes);
  if (layout?.kind === 'dd') return decodeQuantileDD(bytes);
  if (layout?.kind === 'bfloatQuantile') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (count.value > 65536n || count.byteLength + Number(count.value) * 10 !== bytes.length) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    return decodeQuantileBFloat16(bytes, Number(count.value), count.byteLength);
  }
  if (layout?.kind === 'prometheusHistogram') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS) ||
        count.byteLength + Number(count.value) * (layout.boundWidth + 8) !== bytes.length) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    return decodeQuantilePrometheusHistogram(bytes, Number(count.value), count.byteLength, layout.boundWidth, layout.floatingCount);
  }
  if (layout?.kind === 'gk') return decodeQuantileGK(bytes, layout.width,
    (data, offset) => decodeNativeValue(layout.valueType, data, offset).value);
  if (layout?.kind === 'deterministic') return decodeQuantileDeterministic(bytes, layout.numeric.width, info.version ?? 0,
    (data, offset) => decodeNumericState(layout.numeric, data, offset));
  if (layout?.kind === 'groupArray' && layout.last) {
    if (bytes.length < 9) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    const total = bytes.readBigUInt64LE(bytes.length - 8);
    const decoded = decodeState(type, { functionName: 'grouparray', argumentTypes: [info.argumentTypes[0]!],
      ...(info.parameters === undefined ? {} : { parameters: info.parameters }) }, bytes.subarray(0, -8), false);
    const limit = info.parameters![0] as bigint;
    if (BigInt((decoded.values as unknown[]).length) !== (total < limit ? total : limit)) {
      throw new Error(`AggregateFunction state for ${type} has an invalid total`);
    }
    return { ...decoded, total };
  }
  if (layout?.kind === 'uniqHll') {
    const decoded = decodeUniqHll(bytes, 0, layout.keyWidth);
    if (decoded.length !== bytes.length) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    return decoded.state;
  }
  if (layout?.kind === 'combined') {
    const decoded = decodeCombined(bytes, 0, layout.config);
    if (decoded.length !== bytes.length) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    return decoded.state;
  }
  if (layout?.kind === 'uniqUpTo') {
    const decoded = decodeUniqUpTo(bytes, 0, layout.keyWidth, layout.threshold);
    if (decoded.length !== bytes.length) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    return decoded.state;
  }
  if (layout?.kind === 'spaceSaving') {
    const decoded = decodeSpaceSaving(bytes, 0, layout.config);
    if (decoded.length !== bytes.length) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    return { space: decoded.state };
  }
  if (layout?.kind === 'map') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized map aggregate state');
    const entries = new Map<string, { key: ColumnValue; state: Uint8Array }>();
    let cursor = count.byteLength;
    for (let index = 0; index < Number(count.value); index += 1) {
      const decoded = decodeMapStateKey(layout.config.keyType, bytes, cursor);
      const id = mapStateKeyId(layout.config.keyType, decoded.value);
      cursor = decoded.nextOffset;
      const length = aggregateFunctionStateBinaryLength(layout.config.nestedType, bytes, cursor);
      if (length === undefined || entries.has(id)) throw new Error('Invalid map aggregate state');
      entries.set(id, { key: decoded.value, state: Buffer.from(bytes.subarray(cursor, cursor + length)) });
      cursor += length;
    }
    if (cursor !== bytes.length) throw new Error('Map aggregate state has trailing bytes');
    return { entries };
  }
  if (layout?.kind === 'legacyMap') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized map aggregate state');
    const entries: LegacyMapEntries = new Map();
    let cursor = count.byteLength;
    for (let index = 0; index < Number(count.value); index += 1) {
      const start = cursor;
      const key = decodeNativeValue(layout.config.keyType, bytes, cursor);
      cursor = key.nextOffset;
      const id = bytes.subarray(start, cursor).toString('hex');
      const values = layout.config.valueTypes.map((type) => {
        const decoded = decodeNativeValue(type, bytes, cursor);
        cursor = decoded.nextOffset;
        return decoded.value;
      });
      if (entries.has(id)) throw new Error('Duplicate map aggregate key');
      entries.set(id, { key: key.value, values });
    }
    if (cursor !== bytes.length) throw new Error('Map aggregate state has trailing bytes');
    return { entries };
  }
  if (layout?.kind === 'sortedArray') {
    const decoded = decodeSortedArray(bytes, 0, layout.config);
    if (decoded.length !== bytes.length) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    return { values: decoded.values };
  }
  if (layout?.kind === 'insertArray') {
    const decoded = decodeInsertArray(bytes, 0, layout.elementType);
    if (decoded.length !== bytes.length) throw new Error('groupArrayInsertAt state has trailing bytes');
    return { values: decoded.values };
  }
  if (layout?.kind === 'groupConcat') {
    const decoded = decodeGroupConcatState(bytes, 0, layout.limited);
    if (decoded.length !== bytes.length) throw new Error('groupConcat state has trailing bytes');
    return { ...decoded.state };
  }
  if (layout?.kind === 'windowFunnel') {
    if (windowFunnelStateLength(bytes, 0, layout.width, layout.once) !== bytes.length) throw new Error('Invalid windowFunnel state size');
    return decodeWindowFunnel(bytes, 0, layout.width, layout.once, layout.order, layout.steps);
  }
  if (layout?.kind === 'bitmap') return decodeBitmapAggregate(bytes, layout.layout, layout.operation, info.version);
  if (layout?.kind === 'numericIndexedVector') return decodeVector(bytes, layout.index, layout.value);
  if (layout?.kind === 'timeSeriesMasks') {
    const { state, length } = decodeMasks(layout.name, bytes);
    if (length !== bytes.length) throw new Error('Invalid time series masks state size');
    return { ...state };
  }
  if (layout?.kind === 'sequence') {
    if (sequenceStateLength(bytes, 0, layout.width) !== bytes.length) throw new Error('Invalid sequence state size');
    return decodeSequence(bytes, 0, layout.width, layout.signed);
  }
  if (layout?.kind === 'retention') {
    if (bytes.length !== 4) throw new Error('Invalid retention state size');
    return { events: bytes.readUInt32LE() };
  }
  if (layout?.kind === 'movingArray') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS) ||
        count.byteLength + Number(count.value) * layout.numeric.width !== bytes.length) throw new Error('Invalid moving array state');
    return { values: Array.from({ length: Number(count.value) }, (_, index) =>
      decodeNumericState(layout.numeric, bytes, count.byteLength + index * layout.numeric.width)) };
  }
  if (layout?.kind === 'kahan') {
    if (bytes.length !== 16) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    return { sum: bytes.readDoubleLE(0), compensation: bytes.readDoubleLE(8) };
  }
  if (layout?.kind === 'uniq') {
    const decoded = decodeUniqSketch(bytes, 0, info.version ?? 0);
    if (decoded.length !== bytes.length) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    return decoded.state;
  }
  if (layout?.kind === 'quantileReservoir') {
    if (bytes.length < 17) throw new Error('Invalid quantile reservoir header');
    const count = reservoirSampleCount(bytes.subarray(0, 16));
    const rng = decodeAggregateFunctionVarUInt(bytes, 16);
    if (rng.value > 128n) throw new Error('Invalid quantile reservoir random state length');
    const start = 16 + rng.byteLength + Number(rng.value);
    if (bytes.length !== start + count * layout.numeric.width) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    return { capacity: bytes.readBigUInt64LE(0), total: bytes.readBigUInt64LE(8),
      rng: parseReservoirRng(bytes.subarray(16 + rng.byteLength, start).toString('ascii')),
      samples: Array.from({ length: count }, (_, index) => decodeNumericState(layout.numeric, bytes, start + index * layout.numeric.width)),
      hasInput: count > 0 };
  }
  if (layout?.kind === 'bivariate' || layout?.kind === 'bivariateStable') {
    const stable = layout.kind === 'bivariateStable';
    const width = stable ? 8 : layout.width;
    const count = stable ? decodeAggregateFunctionVarUInt(bytes) : undefined;
    const offset = count?.byteLength ?? 0;
    const length = width * ((layout.correlation ? 6 : 4) - (stable ? 1 : 0));
    if (bytes.length !== offset + length) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    const values = Array.from({ length: length / width }, (_, index) =>
      width === 4 ? bytes.readFloatLE(offset + index * width) : bytes.readDoubleLE(offset + index * width));
    const regularCount = stable ? count!.value : values.shift()!;
    const [x, y, xy, x2 = 0, y2 = 0] = values;
    return { count: regularCount, x: x!, y: y!, xy: xy!, x2, y2 };
  }
  if (layout?.kind === 'timeSeriesGrid') return decodeTimeSeriesGrid(bytes, layout.layout);
  if (layout?.kind === 'timeSeriesSamples') return decodeTimeSeriesSamples(bytes, layout.layout);
  if (layout?.kind === 'simpleLinearRegression') {
    if (bytes.length !== 40) throw new Error('Invalid simpleLinearRegression state size');
    return { count: bytes.readBigUInt64LE(0), x: bytes.readDoubleLE(8), y: bytes.readDoubleLE(16),
      xx: bytes.readDoubleLE(24), xy: bytes.readDoubleLE(32) };
  }
  if (layout?.kind === 'variance') {
    if (bytes.length !== layout.width * 3) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    const read = (offset: number): number => layout.width === 4 ? bytes.readFloatLE(offset) : bytes.readDoubleLE(offset);
    return { ...emptyVariance(false), count: read(0), sum: read(layout.width), sumSquares: read(layout.width * 2) };
  }
  if (layout?.kind === 'varianceStable') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (bytes.length !== count.byteLength + 16) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    return { ...emptyVariance(true), count: count.value, mean: bytes.readDoubleLE(count.byteLength), m2: bytes.readDoubleLE(count.byteLength + 8) };
  }
  if (layout?.kind === 'count') {
    const decoded = decodeAggregateFunctionVarUInt(bytes);
    if (decoded.byteLength !== bytes.byteLength) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    return { count: decoded.value };
  }
  if (layout?.kind === 'sum') {
    if (bytes.byteLength !== layout.numeric.width) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    return { sum: decodeNumericState(layout.numeric, bytes, 0) };
  }
  if (layout?.kind === 'avg') {
    const denominator = decodeAggregateFunctionVarUInt(bytes, layout.numeric.width);
    if (layout.numeric.width + denominator.byteLength !== bytes.byteLength) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    return {
      sum: decodeNumericState(layout.numeric, bytes, 0),
      count: denominator.value,
    };
  }
  if (layout?.kind === 'weightedAvg') {
    if (bytes.length < 8) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    const denominator = layout.numeric.kind === 'unsigned'
      ? decodeAggregateFunctionVarUInt(bytes, 8) : undefined;
    if (denominator === undefined ? bytes.length !== 16 : 8 + denominator.byteLength !== bytes.length) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    return { sum: decodeNumericState(layout.numeric, bytes, 0),
      weight: denominator?.value ?? decodeNumericState(layout.numeric, bytes, 8), hasValue: true };
  }
  if (layout?.kind === 'single') {
    const decoded = decodeSingleValueState(layout.value, bytes, 0);
    if (decoded.byteLength !== bytes.byteLength) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    const functionName = conditionalAggregateBase(info.functionName) ?? info.functionName;
    const value = normalizeSingleValueResult(layout.value, info.argumentTypes[0]!, decoded.value);
    return functionName === 'min' || functionName === 'max'
      ? { value }
      : { hasValue: decoded.hasValue, value };
  }
  if (layout?.kind === 'heavy') {
    const decoded = decodeSingleValueState(layout.value ?? { kind: 'generic', type: layout.type }, bytes, 0);
    const length = decoded.byteLength;
    if (length + 8 !== bytes.length) throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    const value = layout.value === undefined ? decoded.value : normalizeSingleValueResult(layout.value, layout.type, decoded.value);
    return { hasValue: decoded.hasValue, value, count: bytes.readBigUInt64LE(length) };
  }
  if (layout?.kind === 'singleSerialized') {
    const length = singleValueStateBinaryLength({ hasValueBytePrefix: true, valueByteLength: layout.width }, bytes, 0);
    if (length !== bytes.length) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    const hasValue = bytes[0] === 1;
    const value = hasValue ? decodeNativeValue(layout.type, bytes, 1).value : null;
    const functionName = conditionalAggregateBase(info.functionName) ?? info.functionName;
    return functionName === 'min' || functionName === 'max' ? { value } : { hasValue, value };
  }
  if (layout?.kind === 'argMinMax') {
    const result = decodeSingleValueState(layout.result, bytes, 0);
    const comparison = decodeSingleValueState(layout.comparison, bytes, result.byteLength);
    if (result.byteLength + comparison.byteLength !== bytes.byteLength) {
      throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
    }
    if (result.hasValue !== comparison.hasValue) {
      throw new Error(`AggregateFunction state for ${type} has mismatched value presence flags`);
    }
    return {
      hasValue: result.hasValue,
      argument: normalizeSingleValueResult(layout.result, info.argumentTypes[0]!, result.value),
      comparison: normalizeSingleValueResult(layout.comparison, info.argumentTypes[1]!, comparison.value),
    };
  }
  if (layout?.kind === 'weightedQuantileExact') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    const width = layout.numeric.width + 8;
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS) || count.byteLength + Number(count.value) * width !== bytes.length) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    const weights: QuantileWeights = new Map();
    for (let index = 0; index < Number(count.value); index += 1) {
      const offset = count.byteLength + index * width;
      const value = decodeAggregateColumnValue(uniqExactArgumentType(info.argumentTypes[0]!), bytes, offset, bytes.length).value;
      const weight = bytes.readBigUInt64LE(offset + layout.numeric.width);
      if (weight !== 0n || !isInterpolatedWeightedExactQuantileFunction(conditionalAggregateBase(info.functionName) ?? info.functionName)) {
        addQuantileWeight(weights, value, weight, layout.numeric);
      }
    }
    return { weights };
  }
  if (layout?.kind === 'quantileExact') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS) ||
        count.byteLength + Number(count.value) * layout.numeric.width !== bytes.byteLength) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    const values: unknown[] = [];
    for (let index = 0; index < Number(count.value); index += 1) {
      values.push(decodeAggregateColumnValue(uniqExactArgumentType(info.argumentTypes[0]!), bytes,
        count.byteLength + index * layout.numeric.width, bytes.length).value);
    }
    return { values };
  }
  if (layout?.kind === 'groupArray' || layout?.kind === 'groupUniqArray') {
    const groupArrayLimit = layout.kind === 'groupArray';
    const count = decodeAggregateFunctionVarUInt(bytes);
    const maximumElementCount = groupArrayMaximumCount(info, groupArrayLimit);
    if (count.value > BigInt(maximumElementCount)) {
      throw new Error(`AggregateFunction state for ${type} exceeds the supported element count`);
    }
    const itemCount = Number(count.value);
    const valueOffset = count.byteLength;
    const element = layout.element;
    if (element.kind === 'string' || element.kind === 'serialized') {
      const values: unknown[] = [];
      let cursor = valueOffset;
      for (let index = 0; index < itemCount; index += 1) {
        const itemLength = decodeAggregateFunctionVarUInt(bytes, cursor);
        const maximumLength = groupArrayLimit ? MAX_GROUP_ARRAY_ELEMENT_BYTES : MAX_GROUP_UNIQ_ARRAY_ELEMENT_BYTES;
        if (itemLength.value > BigInt(maximumLength)) {
          throw new Error(`AggregateFunction state for ${type} has an oversized string element`);
        }
        cursor += itemLength.byteLength;
        const length = Number(itemLength.value);
        if (cursor + length > bytes.byteLength) {
          throw new Error(`AggregateFunction state for ${type} ended before its string values were complete`);
        }
        const end = cursor + length;
        const decoded = element.kind === 'string'
          ? { value: bytes.toString('utf8', cursor, end), nextOffset: end }
          : decodeAggregateColumnValue(element.type, bytes, cursor, end);
        if (decoded.nextOffset !== end) throw new Error(`AggregateFunction state for ${type} has trailing element bytes`);
        const value = decoded.value;
        values.push(value);
        cursor += length;
      }
      if (cursor !== bytes.byteLength) throw new Error(`AggregateFunction state for ${type} has trailing bytes`);
      return { values: (conditionalAggregateBase(info.functionName) ?? info.functionName) === 'groupuniqarray'
        ? uniqueGroupArrayValues(values, info.argumentTypes[0]) : values };
    }
    if (valueOffset + itemCount * element.width !== bytes.byteLength) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    const values = createFloatBitArray<unknown>();
    for (let index = 0; index < itemCount; index += 1) {
      const aggregateBase = conditionalAggregateBase(info.functionName) ?? info.functionName;
      const inputType = info.argumentTypes[0]!;
      const argumentType = uniqExactArgumentType(aggregateBase === 'grouparrayarray' && isArrayDataType(inputType)
        ? arrayElementDataType(inputType) : inputType);
      const value = decodeAggregateColumnValue(argumentType, bytes, valueOffset + index * element.width,
        valueOffset + (index + 1) * element.width).value;
      values.push(value);
    }
    return { values: (conditionalAggregateBase(info.functionName) ?? info.functionName) === 'groupuniqarray'
      ? uniqueGroupArrayValues(values, info.argumentTypes[0]) : values };
  }
  if (layout?.kind === 'uniqExact') {
    const count = decodeAggregateFunctionVarUInt(bytes);
    if (count.value > BigInt(MAX_UNIQ_EXACT_STATE_ELEMENTS)) {
      throw new Error(`AggregateFunction state for ${type} exceeds the supported key count`);
    }
    const itemCount = Number(count.value);
    const valueOffset = count.byteLength;
    if (valueOffset + itemCount * layout.element.width !== bytes.byteLength) {
      throw new Error(`AggregateFunction state for ${type} has an invalid size`);
    }
    const tuples: unknown[][] = [];
    const keys = new Set<string>();
    for (let index = 0; index < itemCount; index += 1) {
      const offset = valueOffset + index * layout.element.width;
      const key = bytes.subarray(offset, offset + layout.element.width).toString('hex');
      if (keys.has(key)) continue;
      keys.add(key);
      const value = layout.element.kind === 'hash128'
        ? new UniqExactHashKey(Buffer.from(bytes.subarray(offset, offset + layout.element.width)))
        : layout.element.kind === 'address'
          ? decodeAddressValue(layout.element.type, bytes, offset).value
          : decodeNumericState(layout.element, bytes, offset);
      tuples.push([value]);
    }
    return { tuples };
  }
  const headerLength = STATE_HEADER.byteLength + 4;
  if (bytes.byteLength < headerLength || !bytes.subarray(0, STATE_HEADER.byteLength).equals(STATE_HEADER)) {
    throw new Error(`AggregateFunction state for ${type} has an invalid header`);
  }
  const payloadLength = bytes.readUInt32LE(STATE_HEADER.byteLength);
  if (payloadLength !== bytes.byteLength - headerLength) {
    throw new Error(`AggregateFunction state for ${type} has an invalid payload length`);
  }
  let decoded: unknown;
  try {
    decoded = decodeTaggedValue(JSON.parse(bytes.toString('utf8', headerLength)) as unknown);
  } catch (error) {
    throw new Error(`AggregateFunction state for ${type} is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(decoded) || decoded.functionName !== info.functionName ||
      JSON.stringify(decoded.parameters ?? []) !== JSON.stringify(info.parameters?.map(String) ?? []) ||
      !Array.isArray(decoded.argumentTypes) ||
      decoded.argumentTypes.length !== info.argumentTypes.length ||
      decoded.argumentTypes.some((argumentType, index) => argumentType !== info.argumentTypes[index]) ||
      !isRecord(decoded.accumulator)) {
    throw new Error(`AggregateFunction state signature does not match ${type}`);
  }
  return decoded.accumulator;
}

export function decodeSingleValueState(
  layout: AnySingleValueStateLayout,
  bytes: Buffer,
  offset: number,
): { readonly hasValue: boolean; readonly value: unknown; readonly byteLength: number } {
  if (layout.kind === 'generic') {
    const flag = bytes[offset];
    if (flag !== 0 && flag !== 1) throw new Error('AggregateFunction single-value state has an invalid presence flag');
    if (flag === 0) return { hasValue: false, value: null, byteLength: 1 };
    const decoded = decodeSortedArrayField(layout.type, bytes, offset + 1);
    return { hasValue: true, value: decoded.value, byteLength: decoded.nextOffset - offset };
  }
  const byteLength = singleValueStateBinaryLength(singleValueComponentBinaryEncoding(layout), bytes, offset);
  if (layout.kind === 'string') {
    const valueLength = bytes.readInt32LE(offset);
    if (valueLength < 0) return { hasValue: false, value: null, byteLength };
    const encodedValue = bytes.subarray(offset + 4, offset + byteLength);
    const value = valueLength > 0 && encodedValue[valueLength - 1] === 0
      ? decodeByteString(encodedValue.subarray(0, valueLength - 1))
      : decodeByteString(encodedValue);
    return { hasValue: true, value, byteLength };
  }
  const hasValue = bytes.readUInt8(offset) === 1;
  return {
    hasValue,
    value: hasValue ? decodeNumericState(layout, bytes, offset + 1) : null,
    byteLength,
  };
}

function normalizeSingleValueResult(layout: AnySingleValueStateLayout, type: DataType, value: unknown): unknown {
  return typeof value === 'bigint' && layout.kind !== 'string' && layout.kind !== 'generic' &&
    layout.width <= 4 && decimalTypeInfo(uniqExactArgumentType(type)) === undefined ? Number(value) : value;
}

function encodeTaggedValue(value: unknown): unknown {
  if (typeof value === 'bigint') return { [VALUE_TAG]: 'bigint', value: value.toString() };
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { [VALUE_TAG]: 'number', value: String(value) };
  }
  if (value instanceof Uint8Array) return { [VALUE_TAG]: 'bytes', value: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(encodeTaggedValue);
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeTaggedValue(item)]));
  }
  return value;
}

function decodeTaggedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeTaggedValue);
  if (!isRecord(value)) return value;
  if (value[VALUE_TAG] === 'bigint' && typeof value.value === 'string' && /^-?\d+$/.test(value.value)) {
    return BigInt(value.value);
  }
  if (value[VALUE_TAG] === 'number' && typeof value.value === 'string') {
    if (value.value === 'NaN') return Number.NaN;
    if (value.value === 'Infinity') return Number.POSITIVE_INFINITY;
    if (value.value === '-Infinity') return Number.NEGATIVE_INFINITY;
  }
  if (value[VALUE_TAG] === 'bytes' && typeof value.value === 'string') {
    return Buffer.from(value.value, 'base64');
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeTaggedValue(item)]));
}

export function emptyAccumulator(functionName: string, parameters?: readonly AggregateFunctionParameter[], argumentTypes: readonly DataType[] = []): AggregateState {
  functionName = conditionalAggregateBase(functionName) ?? functionName;
  const bitmap = bitmapAggregateOperation(functionName);
  if (bitmap !== undefined) return emptyBitmapAggregate(bitmapLayoutForAggregate(bitmap, argumentTypes));
  if (functionName === 'groupnumericindexedvector') {
    const { index, value } = vectorLayoutForAggregate(argumentTypes);
    return emptyVector(index, value, vectorBitParameters(parameters));
  }
  if (isMasksFunction(functionName)) return { ...emptyMasks() };
  if (isDDQuantileFunction(functionName)) return emptyQuantileDD(Number(parameters?.[0]));
  if (isGKQuantileFunction(functionName)) return emptyQuantileGK(parameters?.[0] as bigint);
  if (isBFloat16QuantileFunction(functionName)) return emptyQuantileBFloat16();
  if (isPrometheusHistogramQuantileFunction(functionName)) return emptyQuantilePrometheusHistogram();
  if (isDeterministicQuantileFunction(functionName)) return emptyQuantileDeterministic();
  if (isTimingQuantileFunction(functionName)) return emptyQuantileTiming();
  if (isTDigestQuantileFunction(functionName)) return emptyTDigest();
  if (isReservoirQuantileFunction(functionName)) return emptyReservoir();
  if (isTimeSeriesGridFunction(functionName)) return emptyTimeSeriesGrid();
  if (functionName === 'simplelinearregression') return emptySimpleLinearRegression();
  if (isBivariateStatisticFunction(functionName)) return emptyBivariate(functionName.endsWith('stable'));
  if (isVarianceFunction(functionName)) return emptyVariance(functionName.endsWith('stable'));
  if (isExactQuantileFunction(functionName)) return { values: [], hasInput: false };
  if (isWeightedQuantileFunction(functionName)) return { weights: new Map(), hasInput: false };
  switch (functionName) {
    case 'count':
    case 'countif': return { count: 0n };
    case 'sum':
    case 'sumif':
    case 'sumwithoverflow': return { sum: null };
    case 'groupbitand':
    case 'groupbitor':
    case 'groupbitxor': return { sum: null };
    case 'sumkahan': return { sum: null, compensation: 0 };
    case 'avg':
    case 'avgif': return { count: 0n, sum: null };
    case 'avgweighted': return { sum: null, weight: null, hasValue: false };
    case 'sumcount': return { count: 0n, sum: null };
    case 'min':
    case 'max': return { value: null };
    case 'any':
    case 'anylast': return { hasValue: false, value: null };
    case 'anyheavy': return { hasValue: false, value: null, count: 0n };
    case 'argmin':
    case 'argmax':
    case 'argandmin':
    case 'argandmax': return { hasValue: false, argument: null, comparison: null };
    case 'groupconcat': return { ...emptyGroupConcat() };
    case 'retention': return { events: 0 };
    case 'timeseriesgrouparray':
    case 'timeserieslasttwosamples': return emptyTimeSeriesSamples();
    case 'windowfunnel': return emptyWindowFunnel();
    case 'sequencematch':
    case 'sequencecount':
    case 'sequencematchevents': return emptySequence();
    case 'grouparray':
    case 'grouparrayarray':
    case 'groupuniqarray':
    case 'grouparraysorted':
    case 'grouparrayinsertat': return { values: createFloatBitArray<unknown>() };
    case 'grouparraymovingavg':
    case 'grouparraymovingsum': return { values: [] };
    case 'grouparraylast': return { values: [], total: 0n };
    case 'uniqhll12': return emptyUniqHll();
    case 'uniqcombined':
    case 'uniqcombined64': return emptyCombined();
    case 'uniqupto': return { keys: [], overflow: false };
    case 'topk':
    case 'topkweighted': return { space: emptySpaceSaving() };
    case 'summap':
    case 'minmap':
    case 'maxmap':
    case 'avgmap':
    case 'sumwithoverflowmap': return { entries: new Map() };
    case 'summapwithoverflow': return { entries: new Map() };
    case 'uniq': return emptyUniqSketch();
    case 'uniqexact': return { tuples: [] };
    default: throw new Error(`Unsupported AggregateFunction ${functionName}`);
  }
}

export function isSkippedAggregateValue(value: unknown, type: DataType | undefined): boolean {
  if (value !== null) return false;
  const scalar = type !== undefined && isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  return scalar !== 'Dynamic' && (scalar === undefined || !isVariantDataType(scalar));
}

export function addRow(functionName: string, accumulator: AggregateState, values: readonly unknown[], argumentTypes: readonly DataType[],
  parameters?: readonly AggregateFunctionParameter[]): void {
  const conditional = conditionalAggregateBase(functionName);
  if (conditional !== undefined) {
    const condition = values[values.length - 1];
    if (condition !== null && isTruthy(condition)) addRow(conditional, accumulator, values.slice(0, -1), argumentTypes.slice(0, -1), parameters);
    return;
  }
  const bitmap = bitmapAggregateOperation(functionName);
  if (bitmap !== undefined) {
    if (!isSkippedAggregateValue(values[0], argumentTypes[0])) addBitmapAggregate(accumulator as BitmapAggregateState, values[0], bitmap);
    return;
  }
  if (functionName === 'groupnumericindexedvector') {
    if (values.some((value) => value === null)) return;
    addVectorValue(accumulator as NumericIndexedVector, Number(values[0]), values[1] as number | bigint | boolean);
    accumulator.hasValue = true;
    return;
  }
  if (isMasksFunction(functionName)) {
    if (values.every((value) => value !== null)) addMasksRow(accumulator as unknown as TimeSeriesMasks, functionName, values);
    return;
  }
  if (isDDQuantileFunction(functionName)) {
    addQuantileDD(accumulator as QuantileDD, values[0]);
    return;
  }
  if (isGKQuantileFunction(functionName)) {
    addQuantileGK(accumulator as QuantileGK, values[0], argumentTypes[0]!);
    return;
  }
  if (isBFloat16QuantileFunction(functionName)) {
    addQuantileBFloat16(accumulator as QuantileBFloat16, values[0], functionName.endsWith('weighted') ? values[1] : 1);
    return;
  }
  if (isPrometheusHistogramQuantileFunction(functionName)) {
    addQuantilePrometheusHistogram(accumulator as QuantilePrometheusHistogram, values[0], values[1], argumentTypes);
    return;
  }
  if (isDeterministicQuantileFunction(functionName)) {
    addQuantileDeterministic(accumulator as QuantileDeterministic, values[0], values[1]);
    return;
  }
  if (isTimingQuantileFunction(functionName)) {
    addQuantileTiming(accumulator as QuantileTiming, values[0], functionName.endsWith('weighted') ? values[1] : undefined);
    return;
  }
  if (isTDigestQuantileFunction(functionName)) {
    addTDigest(accumulator as TDigest, values[0], functionName.endsWith('weighted') ? values[1] : 1);
    return;
  }
  if (isReservoirQuantileFunction(functionName)) {
    if (values[0] !== null) insertReservoir(accumulator as QuantileReservoir, values[0]);
    return;
  }
  if (functionName === 'simplelinearregression') {
    addSimpleLinearRegression(accumulator as SimpleLinearRegressionState, values, argumentTypes);
    return;
  }
  if (isTimeSeriesGridFunction(functionName)) {
    addTimeSeriesGrid(accumulator as TimeSeriesGridState, values, timeSeriesGridLayout(functionName, argumentTypes, parameters)!);
    return;
  }
  if (isTimeSeriesSamplesFunction(functionName)) {
    addTimeSeriesSamples(accumulator as TimeSeriesSamplesState, values, timeSeriesSamplesLayout(functionName, argumentTypes)!);
    return;
  }
  if (isBivariateStatisticFunction(functionName)) {
    addBivariate(accumulator as BivariateAccumulator, values, argumentTypes, functionName);
    return;
  }
  if (isVarianceFunction(functionName)) {
    if (values[0] !== null) addVariance(accumulator as VarianceAccumulator, values[0], argumentTypes[0]!, functionName.endsWith('stable'));
    return;
  }
  if (isWeightedQuantileFunction(functionName)) {
    if (values[0] === null || values[1] === null) return;
    accumulator.hasInput = true;
    if (typeof values[0] === 'number' && Number.isNaN(values[0])) return;
    const weight = BigInt.asUintN(64, typeof values[1] === 'boolean' ? BigInt(Number(values[1])) : toBigInt(values[1]));
    if (weight === 0n && isInterpolatedWeightedExactQuantileFunction(functionName)) return;
    addQuantileWeight(accumulator.weights as QuantileWeights, values[0], weight, quantileNumericLayout(argumentTypes[0]!),
      isInterpolatedWeightedQuantileFunction(functionName));
    return;
  }
  if (isExactQuantileFunction(functionName)) {
    if (values[0] !== null) {
      accumulator.hasInput = true;
      if (typeof values[0] !== 'number' || !Number.isNaN(values[0])) (accumulator.values as unknown[]).push(values[0]);
    }
    return;
  }
  switch (functionName) {
    case 'sequencematch':
    case 'sequencecount':
    case 'sequencematchevents':
      if (!values.some((value, index) => isSkippedAggregateValue(value, argumentTypes[index]))) {
        addSequence(accumulator as SequenceState, values);
      }
      return;
    case 'windowfunnel':
      if (!values.some((value, index) => isSkippedAggregateValue(value, argumentTypes[index]))) {
        addWindowFunnel(accumulator as WindowFunnelState, values, parameters);
      }
      return;
    case 'groupconcat':
      if (!isSkippedAggregateValue(values[0], argumentTypes[0])) {
        addGroupConcat(accumulator as GroupConcatState, values[0], argumentTypes[0]!, parameters);
      }
      return;
    case 'retention': {
      if (values.some((value, index) => isSkippedAggregateValue(value, argumentTypes[index]))) return;
      let events = Number(accumulator.events) >>> 0;
      for (let index = 0; index < values.length; index++) if (isTruthy(values[index])) events = (events | (1 << index)) >>> 0;
      accumulator.events = events;
      return;
    }
    case 'summap':
    case 'minmap':
    case 'maxmap':
    case 'avgmap':
    case 'sumwithoverflowmap':
    case 'summapwithoverflow': {
      const legacy = legacyMapAggregateTypes(functionName, argumentTypes);
      if (legacy !== undefined) {
        const arrays = argumentTypes.length === 1 ? values[0] : values;
        if (!Array.isArray(arrays) || arrays.length !== legacy.valueTypes.length + 1 ||
            !arrays.every(Array.isArray)) throw new Error('Map aggregate expects arrays');
        const keys = arrays[0] as ColumnValue[];
        const columns = arrays.slice(1) as ColumnValue[][];
        if (columns.some((column) => column.length !== keys.length)) throw new Error('Map aggregate array sizes do not match');
        const entries = accumulator.entries as LegacyMapEntries;
        keys.forEach((key, index) => {
          const id = encodeNativeValue(legacy.keyType, key).toString('hex');
          const incoming = columns.map((column) => column[index]!);
          const previous = entries.get(id);
          entries.set(id, { key, values: previous === undefined ? incoming :
            mergeLegacyMapValues(functionName, previous.values, incoming, legacy.valueTypes) });
        });
        return;
      }
      if (values[0] === null) return;
      const config = mapAggregateConfig(functionName, argumentTypes[0]!);
      const entries = accumulator.entries as Map<string, { key: ColumnValue; state: Uint8Array }>;
      const input = values[0] instanceof Map ? [...values[0].entries()] : values[0];
      if (!Array.isArray(input)) throw new Error('Map aggregate expects a map');
      for (const pair of input) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid map aggregate entry');
        const key = pair[0] as ColumnValue;
        const id = mapStateKeyId(config.keyType, key);
        const state = aggregateFunctionStateForRows(config.nestedType, [[pair[1]]]);
        const previous = entries.get(id);
        entries.set(id, { key, state: previous === undefined ? state : mergeAggregateFunctionStates(config.nestedType, previous.state, state) });
      }
      return;
    }
    case 'topk':
    case 'topkweighted': {
      if (values.some((value, index) => isSkippedAggregateValue(value, argumentTypes[index]))) return;
      const config = spaceSavingConfig(argumentTypes, parameters);
      const type = spaceSavingScalar(argumentTypes[0]!);
      const key = encodeSpaceSavingKey(type, values[0]);
      const weight = functionName === 'topk' ? 1n : BigInt.asUintN(64,
        typeof values[1] === 'boolean' ? BigInt(Number(values[1])) : toBigInt(values[1]));
      insertSpaceSaving(accumulator.space as SpaceSavingState, key, weight, config);
      return;
    }
    case 'groupbitand':
    case 'groupbitor':
    case 'groupbitxor':
      if (values[0] !== null) accumulator.sum = combineBitwise(functionName, accumulator.sum, values[0]);
      return;
    case 'sumkahan':
      if (values[0] !== null) {
        if (decimalTypeInfo(uniqExactArgumentType(argumentTypes[0]!)) !== undefined) {
          addNumeric(accumulator, values[0], false, argumentTypes[0]);
        }
        else addKahan(accumulator, Number(values[0]));
      }
      return;
    case 'sumwithoverflow':
      if (values[0] !== null) accumulator.sum = addOverflow(accumulator.sum, values[0], argumentTypes[0]!);
      return;
    case 'sumcount':
      if (values[0] !== null) addNumeric(accumulator, values[0], true, argumentTypes[0]);
      return;
    case 'count':
      if (values.length === 0 || !isSkippedAggregateValue(values[0], argumentTypes[0])) {
        accumulator.count = BigInt.asUintN(64, toBigInt(accumulator.count) + 1n);
      }
      return;
    case 'countif':
      if (isTruthy(values[0])) accumulator.count = BigInt.asUintN(64, toBigInt(accumulator.count) + 1n);
      return;
    case 'sum':
    case 'avg':
      if (values[0] !== null) addNumeric(accumulator, values[0], functionName === 'avg', argumentTypes[0]);
      return;
    case 'avgweighted':
      if (values[0] !== null && values[1] !== null) addWeightedAverage(accumulator, values[0], values[1], argumentTypes[1]!);
      return;
    case 'sumif':
    case 'avgif':
      if (values[1] !== null && isTruthy(values[1]) && values[0] !== null) {
        addNumeric(accumulator, values[0], functionName === 'avgif', argumentTypes[0]);
      }
      return;
    case 'min':
    case 'max':
      if (values[0] !== null && (accumulator.value === null ||
          (functionName === 'min' ? compareTypedAggregateValues(argumentTypes[0]!, values[0], accumulator.value, 1) < 0
            : compareTypedAggregateValues(argumentTypes[0]!, values[0], accumulator.value, -1) > 0))) {
        accumulator.value = values[0];
      }
      return;
    case 'any':
    case 'anylast':
      if ((values[0] !== null || isVariantDataType(uniqExactArgumentType(argumentTypes[0]!))) &&
          (functionName === 'anylast' || accumulator.hasValue === false)) {
        accumulator.hasValue = true;
        accumulator.value = values[0];
      }
      return;
    case 'anyheavy':
      if (values[0] === null && !isVariantDataType(uniqExactArgumentType(argumentTypes[0]!))) return;
      if (accumulator.hasValue === true && heavyValuesEqual(accumulator.value, values[0], argumentTypes[0])) {
        accumulator.count = BigInt.asUintN(64, toBigInt(accumulator.count) + 1n);
      } else if (toBigInt(accumulator.count) === 0n) {
        accumulator.hasValue = true;
        accumulator.value = values[0];
        accumulator.count = 1n;
      } else accumulator.count = toBigInt(accumulator.count) - 1n;
      return;
    case 'argmin':
    case 'argmax':
    case 'argandmin':
    case 'argandmax': {
      const argument = values[0];
      const comparisonValue = values[1];
      if (argument === null && !isVariantDataType(uniqExactArgumentType(argumentTypes[0]!)) || comparisonValue === null) return;
      const selected = accumulator.hasValue === true;
      const minimum = functionName === 'argmin' || functionName === 'argandmin';
      const comparison = selected ? compareTypedAggregateValues(argumentTypes[1]!, comparisonValue, accumulator.comparison,
        minimum ? 1 : -1) : 0;
      if (!selected || (minimum ? comparison < 0 : comparison > 0)) {
        accumulator.hasValue = true;
        accumulator.argument = argument;
        accumulator.comparison = comparisonValue;
      }
      return;
    }
    case 'grouparray':
      if (!isSkippedAggregateValue(values[0], argumentTypes[0])) (accumulator.values as unknown[]).push(values[0]);
      return;
    case 'grouparrayarray': {
      const array = values[0];
      if (array === null) return;
      if (!Array.isArray(array)) throw new Error('groupArrayArray expects an Array argument');
      const items = accumulator.values as unknown[];
      const limit = parameters?.[0] as bigint | undefined;
      const elementType = isArrayDataType(argumentTypes[0]!) ? arrayElementDataType(argumentTypes[0]!) : undefined;
      for (const value of array) {
        if (isSkippedAggregateValue(value, elementType)) continue;
        if (limit !== undefined && BigInt(items.length) >= limit) break;
        items.push(value);
      }
      return;
    }
    case 'grouparraylast': {
      if (isSkippedAggregateValue(values[0], argumentTypes[0])) return;
      const limit = parameters![0] as bigint;
      const total = toBigInt(accumulator.total);
      const items = accumulator.values as unknown[];
      if (BigInt(items.length) < limit) items.push(values[0]);
      else items[Number(total % limit)] = values[0];
      accumulator.total = BigInt.asUintN(64, total + 1n);
      return;
    }
    case 'grouparraysorted':
      if (!isSkippedAggregateValue(values[0], argumentTypes[0])) insertGroupArraySorted(accumulator.values as ColumnValue[], values[0] as ColumnValue,
        argumentTypes[0]!, Number(parameters![0]));
      return;
    case 'grouparrayinsertat': {
      if (isSkippedAggregateValue(values[0], argumentTypes[0]) || values[1] === null) return;
      const position = toBigInt(values[1]);
      const length = insertArrayLength(parameters);
      if (position < 0n || position >= 0xff_ffffn) {
        if (length > 0n && position >= length) return;
        throw new Error('groupArrayInsertAt position exceeds the maximum');
      }
      if (length > 0n && position >= length) return;
      const items = accumulator.values as ColumnValue[];
      const index = Number(position);
      while (items.length <= index) items.push(null);
      if (isNullAggregateField(items[index])) items[index] = values[0] as ColumnValue;
      return;
    }
    case 'grouparraymovingavg':
    case 'grouparraymovingsum': {
      if (values[0] === null) return;
      const layout = movingArrayNumericLayout(functionName, argumentTypes[0]!);
      const prefixes = accumulator.values as unknown[];
      prefixes.push(movingArrayArithmetic(layout, prefixes.at(-1) ?? 0n, values[0], false));
      return;
    }
    case 'groupuniqarray':
      if (!isSkippedAggregateValue(values[0], argumentTypes[0])) appendUnique(accumulator.values as unknown[], values[0]);
      return;
    case 'uniqhll12':
      if (values.every((value, index) => !isSkippedAggregateValue(value, argumentTypes[index]))) {
        insertUniqHll(accumulator as UniqHllState, uniqHllKey(argumentTypes, values), uniqHllTrivial(argumentTypes));
      }
      return;
    case 'uniqcombined':
    case 'uniqcombined64':
      if (values.every((value, index) => !isSkippedAggregateValue(value, argumentTypes[index]))) {
        const config = combinedConfig(functionName, argumentTypes, parameters);
        insertCombined(accumulator as CombinedState, combinedKey(argumentTypes, values), config);
      }
      return;
    case 'uniqupto':
      if (values.every((value, index) => !isSkippedAggregateValue(value, argumentTypes[index]))) {
        const threshold = uniqUpToThreshold(parameters);
        if (accumulator.overflow !== true) insertUniqUpTo(accumulator, uniqUpToKey(argumentTypes, values), threshold, argumentTypes);
      }
      return;
    case 'uniq':
      if (values.every((value, index) => !isSkippedAggregateValue(value, argumentTypes[index]))) insertUniqHash(accumulator as UniqSketch, hashUniqValues(argumentTypes, values));
      return;
    case 'uniqexact':
      if (values.every((value, index) => !isSkippedAggregateValue(value, argumentTypes[index]))) appendUnique(accumulator.tuples as unknown[][], [...values]);
      return;
    default: throw new Error(`Unsupported AggregateFunction ${functionName}`);
  }
}

function combineBitwise(name: string, left: unknown, right: unknown): bigint | null {
  if (right === null) return left === null ? null : typeof left === 'boolean' ? BigInt(Number(left)) : toBigInt(left);
  const value = (item: unknown): bigint => typeof item === 'boolean' ? BigInt(Number(item)) : toBigInt(item);
  const rhs = value(right);
  if (left === null) return rhs;
  const lhs = value(left);
  return name === 'groupbitand' ? lhs & rhs : name === 'groupbitor' ? lhs | rhs : lhs ^ rhs;
}

function overflowLayout(type: DataType): NumericStateLayout {
  const scalar = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  const layout = singleValueStateLayout(uniqExactArgumentType(scalar));
  if (layout === undefined || layout.kind === 'string') throw new Error(`Unsupported sumWithOverflow type ${type}`);
  return layout.kind === 'bool' ? { kind: 'unsigned', width: 1 } : layout;
}

function addOverflow(left: unknown, right: unknown, type: DataType): number | bigint {
  const layout = overflowLayout(type);
  if (layout.kind === 'float') {
    const sum = Number(left ?? 0) + Number(right);
    return layout.width === 2 ? roundBFloat16(sum) : layout.width === 4 ? Math.fround(sum) : sum;
  }
  const value = (item: unknown): bigint => typeof item === 'boolean' ? BigInt(Number(item)) : toBigInt(item ?? 0n);
  const sum = value(left) + value(right);
  return layout.kind === 'unsigned' ? BigInt.asUintN(layout.width * 8, sum) : BigInt.asIntN(layout.width * 8, sum);
}

function addOverflowFloatBatch(state: AggregateState, rows: readonly (readonly unknown[])[], type: DataType, conditional: boolean): void {
  const width = overflowLayout(type).width, lanes = 128 / width, end = rows.length - rows.length % lanes;
  const partial = new Array<number>(lanes).fill(0);
  let present = false;
  const add = (a: number, b: number): number => width === 2 ? roundBFloat16(a + b) : width === 4 ? Math.fround(a + b) : a + b;
  const value = (row: readonly unknown[]): number | undefined => {
    if (row.length !== (conditional ? 2 : 1)) throw new Error('Invalid sumWithOverflow argument count');
    if (row[0] === null || conditional && (row[1] === null || !isTruthy(row[1]))) return undefined;
    if (typeof row[0] !== 'number') throw new Error('sumWithOverflow requires numeric values');
    present = true;
    return row[0];
  };
  if (width === 2 && conditional) {
    let sum = 0;
    for (const row of rows) sum = add(sum, value(row) ?? 0);
    if (present) state.sum = sum;
    return;
  }
  for (let i = 0; i < end; i++) partial[i % lanes] = add(partial[i % lanes]!, value(rows[i]!) ?? 0);
  let sum = 0, tail = 0;
  for (const lane of partial) sum = add(sum, lane);
  for (let i = end; i < rows.length; i++) tail = add(tail, value(rows[i]!) ?? 0);
  if (present) state.sum = add(sum, tail);
}

/** Adds the rows of a block for sum and avg. */
function addFloatBlock(state: AggregateState, rows: readonly (readonly unknown[])[], conditional: boolean): void {
  const total = new FloatTotal();
  let count = 0n;
  for (const [value, condition] of rows) {
    const counts = value !== null && (!conditional || condition !== null && isTruthy(condition));
    total.add(counts ? Number(value) : 0);
    if (counts) count += 1n;
  }
  if (count === 0n) return;
  state.sum = total.value();
  if ('count' in state) state.count = count;
}

const STATISTIC_LANES = 16;

/** Adds the rows of a block for variances and correlations: in lanes, then the lanes, then the rows that are left over. */
function statisticInLanes(empty: AggregateState, rows: readonly (readonly unknown[])[], info: AggregateFunctionInfo): AggregateState {
  const { functionName, argumentTypes, parameters } = info;
  const count = argumentTypes.every(varianceFloat32) ? 2 * STATISTIC_LANES : STATISTIC_LANES;
  const lanes = Array.from({ length: count }, () => ({ ...empty }));
  const end = rows.length - rows.length % count;
  for (let index = 0; index < end; index += 1) addRow(functionName, lanes[index % count]!, rows[index]!, argumentTypes, parameters);
  let state = empty;
  for (const lane of lanes) state = mergeAccumulators(functionName, state, lane, argumentTypes, parameters);
  for (let index = end; index < rows.length; index += 1) addRow(functionName, state, rows[index]!, argumentTypes, parameters);
  return state;
}

function addKahan(state: AggregateState, value: number): void {
  const sum = (state.sum ?? 0) as number;
  const adjusted = value - (state.compensation as number);
  const next = sum + adjusted;
  state.compensation = (next - sum) - adjusted;
  state.sum = next;
}

function mergeKahan(left: AggregateState, right: AggregateState): AggregateState {
  if (left.sum === null) return { ...right };
  if (right.sum === null) return { ...left };
  const a = left.sum as number, b = right.sum as number;
  const raw = a + b, rhs = raw - a;
  const correction = ((b - rhs) + (a - (raw - rhs))) + (left.compensation as number) + (right.compensation as number);
  const sum = raw + correction;
  return { sum, compensation: correction - (sum - raw) };
}

function addKahanBatch(state: AggregateState, rows: readonly (readonly unknown[])[], conditional: boolean): void {
  const lanes: AggregateState[] = Array.from({ length: 4 }, () => ({ sum: 0, compensation: 0 }));
  const end = rows.length - rows.length % 4;
  let present = false;
  const add = (target: AggregateState, row: readonly unknown[]): void => {
    if (row.length !== (conditional ? 2 : 1)) throw new Error('Invalid sumKahan argument count');
    if (row[0] === null || conditional && (row[1] === null || !isTruthy(row[1]))) return;
    if (typeof row[0] !== 'number' && typeof row[0] !== 'bigint' && typeof row[0] !== 'boolean') {
      throw new Error('sumKahan requires numeric values');
    }
    present = true;
    addKahan(target, Number(row[0]));
  };
  for (let i = 0; i < end; i++) add(lanes[i % 4]!, rows[i]!);
  let total: AggregateState = { sum: 0, compensation: 0 };
  for (const lane of lanes) total = mergeKahan(total, lane);
  for (let i = end; i < rows.length; i++) add(total, rows[i]!);
  if (present) Object.assign(state, total);
}

function weightedAverageOperand(value: unknown, kind: 'signed' | 'unsigned' | 'float'): number | bigint {
  if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') {
    throw new Error('avgWeighted requires numeric values');
  }
  if (kind === 'float') return Number(value);
  let integer: bigint;
  if (typeof value === 'number') {
    const upper = kind === 'unsigned' ? 2 ** 64 : 2 ** 63;
    integer = !Number.isFinite(value) || value < -(2 ** 63) || value >= upper
      ? -(1n << 63n) : BigInt(Math.trunc(value));
  } else integer = BigInt(value);
  return kind === 'unsigned' ? BigInt.asUintN(64, integer) : BigInt.asIntN(64, integer);
}

function addWeightedAverage(state: AggregateState, value: unknown, weight: unknown, weightType: DataType): void {
  const kind = weightedAverageKind(weightType);
  if (kind === undefined) throw new Error('avgWeighted requires a numeric weight');
  const x = weightedAverageOperand(value, kind), w = weightedAverageOperand(weight, kind);
  if (kind === 'float') {
    state.sum = Number(state.sum ?? 0) + Number(x) * Number(w);
    state.weight = Number(state.weight ?? 0) + Number(w);
  } else {
    const wrap = kind === 'signed' ? BigInt.asIntN : BigInt.asUintN;
    state.sum = wrap(64, BigInt(state.sum as bigint | null ?? 0n) + BigInt(x) * BigInt(w));
    state.weight = wrap(64, BigInt(state.weight as bigint | null ?? 0n) + BigInt(w));
  }
  state.hasValue = true;
}

function mergeWeightedAverage(left: AggregateState, right: AggregateState, weightType: DataType): AggregateState {
  const kind = weightedAverageKind(weightType);
  if (kind === undefined) throw new Error('avgWeighted requires a numeric weight');
  if (left.hasValue !== true) return { ...right };
  if (right.hasValue !== true) return { ...left };
  if (kind === 'float') return { sum: Number(left.sum) + Number(right.sum), weight: Number(left.weight) + Number(right.weight), hasValue: true };
  const wrap = kind === 'signed' ? BigInt.asIntN : BigInt.asUintN;
  return { sum: wrap(64, BigInt(left.sum as bigint) + BigInt(right.sum as bigint)),
    weight: wrap(64, BigInt(left.weight as bigint) + BigInt(right.weight as bigint)), hasValue: true };
}

function addNumeric(accumulator: AggregateState, value: unknown, average: boolean, type: DataType | undefined): void {
  const layout = aggregateIntegerLayout(type);
  const temporal = type !== undefined && !isArrayDataType(type) &&
    ['Date', 'Date32', 'DateTime', 'DateTime64', 'Time', 'Time64'].includes(baseDataType(type));
  const numeric = layout === undefined && !(average && temporal) ? value : aggregateIntegerValue(value);
  if (typeof numeric !== 'number' && typeof numeric !== 'bigint') {
    throw new Error('sum and avg aggregate states require numeric values');
  }
  const sum = accumulator.sum === null ? numeric : addNumbers(accumulator.sum as number | bigint, numeric);
  accumulator.sum = layout !== undefined && typeof sum === 'bigint' ? wrapAggregateInteger(sum, layout) : sum;
  if (average) accumulator.count = BigInt.asUintN(64, toBigInt(accumulator.count) + 1n);
}

export function mergeAccumulators(
  functionName: string,
  left: AggregateState,
  right: AggregateState,
  argumentTypes: readonly DataType[] = [],
  parameters?: readonly AggregateFunctionParameter[],
): AggregateState {
  if (conditionalAggregateBase(functionName) !== undefined) argumentTypes = argumentTypes.slice(0, -1);
  functionName = conditionalAggregateBase(functionName) ?? functionName;
  const merged = { ...left };
  const bitmap = bitmapAggregateOperation(functionName);
  if (bitmap !== undefined) return mergeBitmapAggregate(left as BitmapAggregateState, right as BitmapAggregateState, bitmap);
  if (functionName === 'groupnumericindexedvector') {
    return { ...combineVectors(left as NumericIndexedVector, right as NumericIndexedVector, 'Add'),
      hasValue: left.hasValue === true || right.hasValue === true };
  }
  if (isMasksFunction(functionName)) {
    return { ...mergeMasks(functionName, left as unknown as TimeSeriesMasks, right as unknown as TimeSeriesMasks) };
  }
  if (functionName === 'groupconcat') return { ...mergeGroupConcat(left as GroupConcatState, right as GroupConcatState, parameters) };
  if (functionName === 'retention') return { events: (Number(left.events) | Number(right.events)) >>> 0 };
  if (functionName === 'windowfunnel') return mergeWindowFunnel(left as WindowFunnelState, right as WindowFunnelState, parameters);
  if (isSequenceFunction(functionName)) return mergeSequence(left as SequenceState, right as SequenceState);
  if (isDDQuantileFunction(functionName)) return mergeQuantileDD(left as QuantileDD, right as QuantileDD);
  if (isGKQuantileFunction(functionName)) return mergeQuantileGK(left as QuantileGK, right as QuantileGK);
  if (isBFloat16QuantileFunction(functionName)) return mergeQuantileBFloat16(left as QuantileBFloat16, right as QuantileBFloat16);
  if (isPrometheusHistogramQuantileFunction(functionName)) return mergeQuantilePrometheusHistogram(left as QuantilePrometheusHistogram, right as QuantilePrometheusHistogram);
  if (isDeterministicQuantileFunction(functionName)) return mergeQuantileDeterministic(left as QuantileDeterministic, right as QuantileDeterministic);
  if (isTimingQuantileFunction(functionName)) return mergeQuantileTiming(left as QuantileTiming, right as QuantileTiming);
  if (isTDigestQuantileFunction(functionName)) return mergeTDigest(left as TDigest, right as TDigest);
  if (isReservoirQuantileFunction(functionName)) {
    return mergeReservoir(left as QuantileReservoir, right as QuantileReservoir);
  }
  if (functionName === 'simplelinearregression') {
    return mergeSimpleLinearRegression(left as SimpleLinearRegressionState, right as SimpleLinearRegressionState);
  }
  if (isTimeSeriesGridFunction(functionName)) {
    return mergeTimeSeriesGrid(left as TimeSeriesGridState, right as TimeSeriesGridState,
      timeSeriesGridLayout(functionName, argumentTypes, parameters)!);
  }
  if (isTimeSeriesSamplesFunction(functionName)) {
    return mergeTimeSeriesSamples(left as TimeSeriesSamplesState, right as TimeSeriesSamplesState,
      timeSeriesSamplesLayout(functionName, argumentTypes)!);
  }
  if (isBivariateStatisticFunction(functionName)) {
    return mergeBivariate(left as BivariateAccumulator, right as BivariateAccumulator, argumentTypes, functionName);
  }
  if (isVarianceFunction(functionName)) {
    return mergeVariance(left as VarianceAccumulator, right as VarianceAccumulator, functionName.endsWith('stable'), varianceFloat32(argumentTypes[0]!));
  }
  if (isWeightedQuantileFunction(functionName)) {
    const weights = new Map(left.weights as QuantileWeights);
    const numeric = quantileNumericLayout(argumentTypes[0]!);
    const rightWeights = right.weights as QuantileWeights;
    const values = isInterpolatedWeightedQuantileFunction(functionName) ? clickHouseHashMapValues(rightWeights) : rightWeights.values();
    for (const { value, weight } of values) {
      addQuantileWeight(weights, value, weight, numeric, isInterpolatedWeightedQuantileFunction(functionName));
    }
    merged.weights = weights;
    merged.hasInput = left.hasInput === true || right.hasInput === true;
    return merged;
  }
  if (isExactQuantileFunction(functionName)) {
    merged.values = [...left.values as unknown[], ...right.values as unknown[]];
    merged.hasInput = left.hasInput === true || right.hasInput === true;
    return merged;
  }
  switch (functionName) {
    case 'summap':
    case 'minmap':
    case 'maxmap':
    case 'avgmap':
    case 'sumwithoverflowmap':
    case 'summapwithoverflow': {
      const legacy = legacyMapAggregateTypes(functionName, argumentTypes);
      if (legacy !== undefined) {
        const entries = new Map(left.entries as LegacyMapEntries);
        for (const [id, entry] of right.entries as LegacyMapEntries) {
          const previous = entries.get(id);
          entries.set(id, previous === undefined ? entry : { key: entry.key,
            values: mergeLegacyMapValues(functionName, previous.values, entry.values, legacy.valueTypes) });
        }
        return { entries };
      }
      const config = mapAggregateConfig(functionName, argumentTypes[0]!);
      const entries = new Map(left.entries as Map<string, { key: ColumnValue; state: Uint8Array }>);
      for (const [id, entry] of right.entries as Map<string, { key: ColumnValue; state: Uint8Array }>) {
        const previous = entries.get(id);
        entries.set(id, previous === undefined ? entry : { key: entry.key,
          state: mergeAggregateFunctionStates(config.nestedType, previous.state, entry.state) });
      }
      return { entries };
    }
    case 'topk':
    case 'topkweighted':
      return { space: mergeSpaceSaving(left.space as SpaceSavingState, right.space as SpaceSavingState,
        spaceSavingConfig(argumentTypes, parameters)) };
    case 'groupbitand':
    case 'groupbitor':
    case 'groupbitxor':
      merged.sum = combineBitwise(functionName, left.sum, right.sum);
      return merged;
    case 'sumkahan':
      if (decimalTypeInfo(uniqExactArgumentType(argumentTypes[0]!)) !== undefined) {
        merged.sum = mergeAggregateSum(left.sum, right.sum, argumentTypes[0]);
        return merged;
      }
      return mergeKahan(left, right);
    case 'sumwithoverflow':
      merged.sum = right.sum === null ? left.sum : addOverflow(left.sum, right.sum, argumentTypes[0]!);
      return merged;
    case 'count':
    case 'countif':
      merged.count = BigInt.asUintN(64, toBigInt(left.count) + toBigInt(right.count));
      return merged;
    case 'sum':
    case 'sumif':
      merged.sum = mergeAggregateSum(left.sum, right.sum, argumentTypes[0]);
      return merged;
    case 'avg':
    case 'avgif':
    case 'sumcount':
      merged.sum = mergeAggregateSum(left.sum, right.sum, argumentTypes[0]);
      merged.count = BigInt.asUintN(64, toBigInt(left.count) + toBigInt(right.count));
      return merged;
    case 'avgweighted':
      return mergeWeightedAverage(left, right, argumentTypes[1]!);
    case 'min':
    case 'max':
      if (left.value === null) merged.value = right.value;
      else if (right.value !== null && (functionName === 'min'
        ? compareMergedAggregateValues(argumentTypes[0]!, right.value, left.value, true) < 0
        : compareMergedAggregateValues(argumentTypes[0]!, right.value, left.value, false) > 0)) merged.value = right.value;
      return merged;
    case 'any':
      if (left.hasValue !== true && right.hasValue === true) {
        merged.hasValue = true;
        merged.value = right.value;
      }
      return merged;
    case 'anylast':
      if (right.hasValue === true) {
        merged.hasValue = true;
        merged.value = right.value;
      }
      return merged;
    case 'anyheavy':
      if (right.hasValue !== true) return merged;
      if (left.hasValue === true && heavyValuesEqual(left.value, right.value, argumentTypes[0])) {
        merged.count = BigInt.asUintN(64, toBigInt(left.count) + toBigInt(right.count));
      } else if (left.hasValue !== true || toBigInt(left.count) < toBigInt(right.count)) {
        merged.hasValue = true;
        merged.value = right.value;
        merged.count = toBigInt(right.count) - toBigInt(left.count);
      } else merged.count = toBigInt(left.count) - toBigInt(right.count);
      return merged;
    case 'argmin':
    case 'argmax':
    case 'argandmin':
    case 'argandmax':
      if (left.hasValue !== true && right.hasValue === true) {
        merged.hasValue = true;
        merged.argument = right.argument;
        merged.comparison = right.comparison;
      } else if (left.hasValue === true && right.hasValue === true) {
        const minimum = functionName === 'argmin' || functionName === 'argandmin';
        const compared = compareMergedAggregateValues(argumentTypes[1]!, right.comparison, left.comparison, minimum);
        if (minimum ? compared < 0 : compared > 0) {
          merged.argument = right.argument;
          merged.comparison = right.comparison;
        }
      }
      return merged;
    case 'grouparray':
    case 'grouparrayarray':
      merged.values = limitGroupArrayValues([...left.values as unknown[], ...right.values as unknown[]], parameters);
      return merged;
    case 'grouparraylast': {
      const limit = parameters![0] as bigint;
      const items = [...left.values as unknown[]];
      const incoming = right.values as unknown[];
      let total = toBigInt(left.total);
      for (const value of incoming) {
        if (BigInt(items.length) < limit) items.push(value);
        else items[Number(total % limit)] = value;
        total = BigInt.asUintN(64, total + 1n);
      }
      merged.values = items;
      merged.total = BigInt.asUintN(64, total + toBigInt(right.total) - BigInt(incoming.length));
      return merged;
    }
    case 'grouparraysorted': {
      const values = [...left.values as ColumnValue[]];
      for (const value of right.values as ColumnValue[]) {
        insertGroupArraySorted(values, value, argumentTypes[0]!, Number(parameters![0]));
      }
      return { values };
    }
    case 'grouparrayinsertat': {
      const values = [...left.values as ColumnValue[]];
      const incoming = right.values as ColumnValue[];
      while (values.length < incoming.length) values.push(null);
      incoming.forEach((value, index) => {
        if (isNullAggregateField(values[index]) && !isNullAggregateField(value)) values[index] = value;
      });
      return { values };
    }
    case 'grouparraymovingavg':
    case 'grouparraymovingsum': {
      const layout = movingArrayNumericLayout(functionName, argumentTypes[0]!);
      const values = [...left.values as unknown[]];
      if (values.length === 0) return { values: [...right.values as unknown[]] };
      const offset = values.at(-1);
      for (const value of right.values as unknown[]) values.push(movingArrayArithmetic(layout, offset, value, false));
      return { values };
    }
    case 'groupuniqarray':
      merged.values = limitGroupArrayValues(
        uniqueGroupArrayValues([...left.values as unknown[], ...right.values as unknown[]], argumentTypes[0]), parameters,
      );
      return merged;
    case 'uniqhll12': return mergeUniqHll(left as UniqHllState, right as UniqHllState, uniqHllTrivial(argumentTypes));
    case 'uniqcombined':
    case 'uniqcombined64': return mergeCombined(left as CombinedState, right as CombinedState, combinedConfig(functionName, argumentTypes, parameters));
    case 'uniqupto': {
      const result: AggregateState = { keys: [...left.keys as Buffer[]], overflow: left.overflow === true };
      if (right.overflow === true) result.overflow = true;
      else for (const key of right.keys as Buffer[]) insertUniqUpTo(result, key, uniqUpToThreshold(parameters), argumentTypes);
      return result;
    }
    case 'uniq': return mergeUniqSketch(left as UniqSketch, right as UniqSketch);
    case 'uniqexact':
      merged.tuples = mergeUniqExactTuples(
        left.tuples as unknown[][],
        right.tuples as unknown[][],
        argumentTypes,
      );
      return merged;
    default: throw new Error(`Unsupported AggregateFunction ${functionName}`);
  }
}

function quantileNumericLayout(type: DataType): NumericStateLayout {
  const layout = singleValueStateLayout(uniqExactArgumentType(type));
  if (layout === undefined || layout.kind === 'string') throw new Error(`Unsupported weighted quantile type ${type}`);
  return layout;
}

function addQuantileWeight(weights: QuantileWeights, value: unknown, weight: bigint, numeric: NumericStateLayout, wrap = false): void {
  const key = encodeNumericState(numeric, value).toString('hex');
  const total = (weights.get(key)?.weight ?? 0n) + weight;
  if (!wrap && total > MAX_UINT64) throw new Error('The sum of weights in an exact weighted quantile does not fit UInt64');
  weights.set(key, { value, weight: BigInt.asUintN(64, total) });
}

function mergeOptionalNumeric(left: unknown, right: unknown): number | bigint | null {
  if (left === null) return right as number | bigint | null;
  if (right === null) return left as number | bigint;
  return addNumbers(left as number | bigint, right as number | bigint);
}

function mergeAggregateSum(left: unknown, right: unknown, type: DataType | undefined): number | bigint | null {
  const sum = mergeOptionalNumeric(left, right);
  const layout = aggregateIntegerLayout(type);
  return layout !== undefined && typeof sum === 'bigint' ? wrapAggregateInteger(sum, layout) : sum;
}

function sortedArrayNumericWidth(type: DataType): number | undefined {
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type) || decimalTypeInfo(type) !== undefined) return undefined;
  const base = baseDataType(type);
  if (!/^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|Bool|Date|DateTime|IPv4)$/.test(base)) return undefined;
  if (base === 'IPv4') return 4;
  const layout = singleValueStateLayout(type);
  return layout === undefined || layout.kind === 'string' ? undefined : layout.width;
}

function isNullAggregateField(value: unknown): boolean {
  return value === null || isDynamicValue(value) && value.type === 'Nothing';
}

function commonAggregateFieldValues(fields: readonly DynamicValue[]): { type: string; values: unknown[] } {
  const types = [...new Set(fields.filter((field) => field.type !== 'Nothing').map((field) => field.type))];
  let common: string = types[0] ?? 'Nothing';
  if (types.length > 1) {
    const integers = types.map((item) => /^(U?Int)(8|16|32|64)$/.exec(item));
    if (integers.every((item) => item !== null)) {
      const hasSigned = integers.some((item) => item![1] === 'Int');
      const bits = Math.max(...integers.map((item) => Number(item![2]) + (hasSigned && item![1] === 'UInt' ? 1 : 0)));
      const width = [8, 16, 32, 64, 128].find((size) => size >= bits);
      common = width === undefined ? 'Dynamic' : `${hasSigned ? 'Int' : 'UInt'}${width}`;
    } else common = 'Dynamic';
  }
  if (common !== 'Dynamic' && common !== 'Nothing' && fields.some((field) => field.type === 'Nothing')) {
    common = `Nullable(${common})`;
  }
  return { type: common, values: fields.map((field) => common === 'Dynamic' ? field
    : field.type === 'Nothing' ? null : field.value) };
}

function fieldDynamicValue(type: DataType, value: unknown): DynamicValue {
  if (value === null) return new DynamicValue('Nothing', null);
  if (type === 'Dynamic' || isVariantDataType(type)) {
    if (!isDynamicValue(value)) throw new Error(`Invalid ${type} aggregate field`);
    return value.type === 'Nothing' ? value : fieldDynamicValue(value.type as DataType, value.value);
  }
  if (isNullableValueType(type) || isLowCardinalityDataType(type)) {
    return fieldDynamicValue(isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type)
      : type.slice(9, -1) as DataType, value);
  }
  const base = isArrayDataType(type) ? 'Array' : baseDataType(type);
  if (base === 'Enum8' || base === 'Enum16') return fieldDynamicValue('Int64', enumCodeForValue(type, value));
  if (isFixedStringDataType(base)) return new DynamicValue('String', value);
  if (base === 'DateTime64' || base === 'Time64') {
    const scale = base === 'DateTime64' ? dateTime64PrecisionOf(type) : Number(/^Time64\((\d+)\)$/.exec(type)?.[1] ?? 3);
    return new DynamicValue(`Decimal(18, ${scale ?? 3})`, typeof value === 'string' ? normalizeValue(type, value) : value);
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return new DynamicValue(`Decimal(${decimal.maxPrecision}, ${decimal.scale})`,
    typeof value === 'string' ? normalizeValue(type, value) : value);
  const unsigned = /^UInt(?:8|16|32|64)$/.test(base) || base === 'Date' || base === 'DateTime';
  const signed = /^Int(?:8|16|32|64)$/.test(base) || base === 'Date32' || base === 'Time';
  if (unsigned || signed) {
    const normalized = typeof value === 'string' ? normalizeValue(type, value) : value;
    const integer = BigInt(normalized as number | bigint);
    const widths = [8, 16, 32, 64];
    const width = widths.find((bits) => unsigned ? integer <= (1n << BigInt(bits)) - 1n
      : integer >= -(1n << BigInt(bits - 1)) && integer < (1n << BigInt(bits - 1))) ?? 64;
    return new DynamicValue(`${unsigned ? 'UInt' : 'Int'}${width}` as DataType, width <= 32 ? Number(integer) : integer);
  }
  if (base === 'Float32' || base === 'BFloat16') return new DynamicValue('Float64', value);
  if (isTupleDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Invalid aggregate tuple field');
    const fields = tupleFields(type).map((field, index) => fieldDynamicValue(field.type, value[index]));
    return new DynamicValue(`Tuple(${fields.map((field) => field.type === 'Nothing' ? 'Nullable(Nothing)' : field.type).join(', ')})`,
      fields.map((field) => field.type === 'Nothing' ? null : field.value));
  }
  if (isArrayDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Invalid aggregate array field');
    const element = arrayElementDataType(type);
    const fields = value.map((item) => fieldDynamicValue(element, item));
    const common = commonAggregateFieldValues(fields);
    return new DynamicValue(`Array(${common.type})` as DataType, common.values);
  }
  if (isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Invalid aggregate map field');
    const [key, item] = mapKeyValueDataTypes(type);
    const pairs = value.map((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid aggregate map field');
      return [fieldDynamicValue(key, entry[0]), fieldDynamicValue(item, entry[1])] as const;
    });
    const keys = commonAggregateFieldValues(pairs.map((pair) => pair[0]));
    const items = commonAggregateFieldValues(pairs.map((pair) => pair[1]));
    return new DynamicValue(`Map(${keys.type}, ${items.type})` as DataType,
      keys.values.map((keyValue, index) => [keyValue, items.values[index]]));
  }
  return new DynamicValue(type, value);
}

function encodeAggregateFieldValue(type: DataType, value: ColumnValue): Buffer {
  if (isLowCardinalityDataType(type)) return encodeAggregateFieldValue(lowCardinalityElementDataType(type), value);
  if (type === 'Dynamic') {
    const field = fieldDynamicValue(type, value);
    return field.type === 'Nothing' ? Buffer.from([0]) : Buffer.concat([
      encodeDynamicTypeTag(field.type), encodeAggregateFieldValue(field.type as DataType, field.value as ColumnValue),
    ]);
  }
  if (isJsonDataType(type)) {
    const options = parseJsonDataTypeOptions(type);
    if (options === undefined) throw new Error(`Invalid ${type} aggregate field`);
    const hints = new Map(options.typedPaths.map((hint) => [hint.path, hint.type as DataType]));
    const row = encodeRowBinaryValue(type, value);
    const count = decodeAggregateFunctionVarUInt(row);
    const entries: { path: Buffer; value: Buffer }[] = [];
    let offset = count.byteLength;
    for (let index = 0; index < Number(count.value); index++) {
      const length = decodeAggregateFunctionVarUInt(row, offset);
      offset += length.byteLength;
      if (length.value > BigInt(row.length - offset)) throw new Error('Invalid aggregate JSON field');
      const path = row.subarray(offset, offset + Number(length.value));
      offset += path.length;
      const hint = hints.get(path.toString('utf8')) ?? 'Dynamic';
      const decoded = decodeRowBinaryValue(hint, row, offset);
      entries.push({ path, value: encodeAggregateFieldValue(hint, decoded.value as ColumnValue) });
      offset = decoded.nextOffset;
    }
    if (offset !== row.length) throw new Error('Invalid aggregate JSON field');
    return Buffer.concat([encodeAggregateFunctionVarUInt(count.value), ...entries
      .sort((a, b) => Buffer.compare(a.path, b.path))
      .flatMap(({ path, value: entry }) => [encodeAggregateFunctionVarUInt(BigInt(path.length)), path, entry])]);
  }
  if (isNullableValueType(type)) return value === null ? Buffer.from([1]) :
    Buffer.concat([Buffer.from([0]), encodeAggregateFieldValue(type.slice(9, -1) as DataType, value)]);
  if (isArrayDataType(type) || isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Invalid ${type} aggregate field`);
    const parts = [encodeAggregateFunctionVarUInt(BigInt(value.length))];
    for (const item of value) {
      if (isArrayDataType(type)) parts.push(encodeAggregateFieldValue(arrayElementDataType(type), item));
      else {
        if (!Array.isArray(item) || item.length !== 2) throw new Error('Invalid aggregate map field');
        const [key, entry] = mapKeyValueDataTypes(type);
        parts.push(encodeAggregateFieldValue(key, item[0]!), encodeAggregateFieldValue(entry, item[1]!));
      }
    }
    return Buffer.concat(parts);
  }
  if (isTupleDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Invalid aggregate tuple field');
    return Buffer.concat(tupleFields(type).map((field, index) => encodeAggregateFieldValue(field.type, value[index]!)));
  }
  if (/^(?:U?Int)(?:8|16|32)$/.test(type) && typeof value === 'bigint') return encodeSortedArrayField(type, Number(value));
  if (/^(?:U?Int)64$/.test(type) && typeof value === 'number') return encodeSortedArrayField(type, BigInt(value));
  return encodeSortedArrayField(type, value);
}

export function encodeSortedArrayField(type: DataType, value: ColumnValue): Buffer {
  if (isLowCardinalityDataType(type)) return encodeSortedArrayField(lowCardinalityElementDataType(type), value);
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) return encodeRowBinaryValue(type, value);
  if (isNullableValueType(type)) return value === null ? Buffer.from([1])
    : Buffer.concat([Buffer.from([0]), encodeSortedArrayField(type.slice(9, -1) as DataType, value)]);
  if (isArrayDataType(type) || isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Invalid ${type} aggregate field`);
    const parts = [encodeAggregateFunctionVarUInt(BigInt(value.length))];
    for (const item of value) {
      if (isArrayDataType(type)) parts.push(encodeSortedArrayField(arrayElementDataType(type), item));
      else {
        if (!Array.isArray(item) || item.length !== 2) throw new Error('Invalid aggregate map field');
        const [key, entry] = mapKeyValueDataTypes(type);
        parts.push(encodeSortedArrayField(key, item[0]!), encodeSortedArrayField(entry, item[1]!));
      }
    }
    return Buffer.concat(parts);
  }
  if (isTupleDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Invalid aggregate tuple field');
    return Buffer.concat(tupleFields(type).map((field, index) => encodeSortedArrayField(field.type, value[index]!)));
  }
  return encodeNativeValue(type, value);
}

export function decodeSortedArrayField(type: DataType, bytes: Buffer, offset: number): { value: ColumnValue; nextOffset: number } {
  if (isLowCardinalityDataType(type)) return decodeSortedArrayField(lowCardinalityElementDataType(type), bytes, offset);
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) {
    const decoded = decodeRowBinaryValue(type, bytes, offset);
    return { value: decoded.value as ColumnValue, nextOffset: decoded.nextOffset };
  }
  if (isNullableValueType(type)) {
    const flag = bytes[offset];
    if (flag === 1) return { value: null, nextOffset: offset + 1 };
    if (flag !== 0) throw new Error('Invalid nullable aggregate field');
    return decodeSortedArrayField(type.slice(9, -1) as DataType, bytes, offset + 1);
  }
  if (isArrayDataType(type) || isMapDataType(type)) {
    const count = decodeAggregateFunctionVarUInt(bytes, offset);
    if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized aggregate field');
    let cursor = offset + count.byteLength;
    const values: ColumnValue[] = [];
    for (let index = 0; index < Number(count.value); index += 1) {
      if (isArrayDataType(type)) {
        const item = decodeSortedArrayField(arrayElementDataType(type), bytes, cursor);
        values.push(item.value);
        cursor = item.nextOffset;
      } else {
        const [keyType, valueType] = mapKeyValueDataTypes(type);
        const key = decodeSortedArrayField(keyType, bytes, cursor);
        const item = decodeSortedArrayField(valueType, bytes, key.nextOffset);
        values.push([key.value, item.value]);
        cursor = item.nextOffset;
      }
    }
    return { value: values, nextOffset: cursor };
  }
  if (isTupleDataType(type)) {
    let cursor = offset;
    const values = tupleFields(type).map((field) => {
      const item = decodeSortedArrayField(field.type, bytes, cursor);
      cursor = item.nextOffset;
      return item.value;
    });
    return { value: values, nextOffset: cursor };
  }
  return decodeNativeValue(type, bytes, offset);
}

function decodeSortedArray(bytes: Buffer, offset: number, config: { elementType: DataType; width?: number; limit: number }): {
  values: ColumnValue[]; length: number;
} {
  const count = decodeAggregateFunctionVarUInt(bytes, offset);
  if (count.value > BigInt(config.limit)) throw new Error('Oversized groupArraySorted state');
  let cursor = offset + count.byteLength;
  const values: ColumnValue[] = [];
  for (let index = 0; index < Number(count.value); index += 1) {
    if (config.width !== undefined) {
      const item = decodeNativeValue(config.elementType, bytes, cursor);
      values.push(item.value);
      cursor = item.nextOffset;
    } else {
      const flag = bytes[cursor++];
      if (flag === 0) values.push(config.elementType === 'Dynamic' ? new DynamicValue('Nothing', null) : null);
      else if (flag === 1) {
        const item = decodeSortedArrayField(config.elementType, bytes, cursor);
        values.push(item.value);
        cursor = item.nextOffset;
      } else throw new Error('Invalid groupArraySorted field flag');
    }
  }
  return { values, length: cursor - offset };
}

function decodeInsertArray(bytes: Buffer, offset: number, type: DataType): { values: ColumnValue[]; length: number } {
  const count = decodeAggregateFunctionVarUInt(bytes, offset);
  if (count.value > BigInt(MAX_GROUP_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized groupArrayInsertAt state');
  let cursor = offset + count.byteLength;
  const values: ColumnValue[] = [];
  for (let index = 0; index < Number(count.value); index++) {
    const flag = bytes[cursor++];
    if (flag === 1) values.push(null);
    else if (flag === 0) {
      const value = decodeSortedArrayField(type, bytes, cursor);
      values.push(value.value);
      cursor = value.nextOffset;
    } else throw new Error('Invalid groupArrayInsertAt field flag');
  }
  return { values, length: cursor - offset };
}

function insertArrayLength(parameters: readonly AggregateFunctionParameter[] | undefined): bigint {
  const value = parameters?.[1];
  return typeof value === 'bigint' ? value : typeof value === 'number' ? BigInt(Math.trunc(value)) : 0n;
}

function compareSortedArrayValues(type: DataType, left: unknown, right: unknown): number {
  const a = typeof left === 'number' && Number.isNaN(left);
  const b = typeof right === 'number' && Number.isNaN(right);
  if (a || b) return a === b ? 0 : a ? -1 : 1;
  // Unlike NaN, a NULL in an array, a tuple or a map comes before all values.
  return compareTypedAggregateValues(type, left, right, 1, -1);
}

function insertGroupArraySorted(values: ColumnValue[], value: ColumnValue, type: DataType, limit: number): void {
  const compare = (a: ColumnValue, b: ColumnValue): number => compareSortedArrayValues(type, a, b);
  if (limit > 1_000_000) {
    values.push(value);
    if (values.length >= 2 * limit) values.sort(compare).splice(limit);
    return;
  }
  if (values.length < limit) {
    values.push(value);
    let index = values.length - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compare(values[parent]!, values[index]!) >= 0) break;
      [values[parent], values[index]] = [values[index]!, values[parent]!];
      index = parent;
    }
    return;
  }
  if (compare(value, values[0]!) >= 0) return;
  let index = 0;
  while (2 * index + 1 < values.length) {
    let child = 2 * index + 1;
    if (child + 1 < values.length && compare(values[child]!, values[child + 1]!) < 0) child += 1;
    if (compare(values[child]!, value) < 0) break;
    values[index] = values[child]!;
    index = child;
  }
  values[index] = value;
}

function mergeLegacyMapValues(name: string, left: ColumnValue[], right: ColumnValue[], types: readonly DataType[]): ColumnValue[] {
  return left.map((value, index) => {
    const other = right[index]!;
    if (value === null) return other;
    if (other === null) return value;
    if (name.startsWith('sum')) {
      return /^Float(?:32|64)$/.test(baseDataType(types[index]!))
        ? Number(value) + Number(other) : BigInt(value as number | bigint) + BigInt(other as number | bigint);
    }
    // NaN never wins against a number.
    const comparison = compareTypedAggregateValues(types[index]!, value, other, name === 'minmap' ? 1 : -1);
    return (name === 'minmap' ? comparison <= 0 : comparison >= 0) ? value : other;
  });
}

function castLegacyMapValue(type: DataType, value: ColumnValue): ColumnValue {
  if (value === null || Array.isArray(value)) return value;
  const scalar = isNullableValueType(type) ? type.slice(9, -1) as DataType : type;
  const decimal = decimalTypeInfo(scalar);
  if (decimal !== undefined) return BigInt.asIntN(decimal.width, BigInt(value as number | bigint));
  const base = baseDataType(scalar);
  const integer = /^(U?Int)(8|16|32|64|128|256|512)$/.exec(base);
  if (integer !== null) {
    const width = Number(integer[2]);
    const result = integer[1] === 'UInt' ? BigInt.asUintN(width, BigInt(value as number | bigint))
      : BigInt.asIntN(width, BigInt(value as number | bigint));
    return width <= 32 ? Number(result) : result;
  }
  return value;
}

export function finalizeAccumulator(
  functionName: string,
  argumentTypes: readonly DataType[],
  accumulator: AggregateState,
  parameters?: readonly AggregateFunctionParameter[],
): ColumnValue {
  const conditional = conditionalAggregateBase(functionName);
  if (conditional !== undefined) argumentTypes = argumentTypes.slice(0, -1);
  functionName = conditional ?? functionName;
  if (bitmapAggregateOperation(functionName) !== undefined) {
    const state = accumulator as BitmapAggregateState;
    return argumentTypes.some(isNullableValueType) && !state.hasValue ? null : bitmapAggregateValue(state);
  }
  if (functionName === 'groupnumericindexedvector') {
    return argumentTypes.some(isNullableValueType) && accumulator.hasValue !== true ? null : vectorSum(accumulator as NumericIndexedVector);
  }
  if (isMasksFunction(functionName)) return masksValue(accumulator as unknown as TimeSeriesMasks);
  if (functionName === 'groupconcat') {
    const state = accumulator as GroupConcatState;
    return argumentTypes.some(isNullableValueType) && !state.hasValue ? null : groupConcatValue(state);
  }
  if (functionName === 'retention') {
    const events = Number(accumulator.events) >>> 0;
    const first = events & 1;
    return argumentTypes.map((_type, index) => index === 0 ? first : first && ((events >>> index) & 1));
  }
  if (functionName === 'windowfunnel') {
    const state = accumulator as WindowFunnelState;
    return argumentTypes.some(isNullableValueType) && !state.hasValue ? null
      : windowFunnelLevel(state, argumentTypes.length - 1, parameters);
  }
  if (isSequenceFunction(functionName)) {
    if (functionName !== 'sequencematchevents' && argumentTypes.some(isNullableValueType) && accumulator.hasValue !== true) return null;
    const timestamp = sequenceTimestampLayout(argumentTypes[0]!)!;
    const pattern = parseSequencePattern(parameters![0] as string, argumentTypes.length - 1);
    const kind = functionName === 'sequencematch' ? 'match' : functionName === 'sequencecount' ? 'count' : 'events';
    const result = sequenceResult(accumulator as SequenceState, pattern, kind, timestamp.scale);
    if (typeof result === 'boolean') return Number(result);
    if (!Array.isArray(result)) return result;
    const type = uniqExactArgumentType(argumentTypes[0]!);
    return result.map((value) => baseDataType(type) === 'Bool' ? value !== 0n : timestamp.width <= 4 ? Number(value) : value);
  }
  if (isTimeSeriesGridFunction(functionName)) {
    return timeSeriesGridValue(accumulator as TimeSeriesGridState, timeSeriesGridLayout(functionName, argumentTypes, parameters)!);
  }
  if (isTimeSeriesSamplesFunction(functionName)) {
    return timeSeriesSamplesValue(accumulator as TimeSeriesSamplesState, timeSeriesSamplesLayout(functionName, argumentTypes)!);
  }
  const levels = parameters?.filter((value): value is number | bigint => typeof value !== 'string');
  if (isBFloat16QuantileFunction(functionName)) {
    const state = accumulator as QuantileBFloat16, plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && !state.hasInput) return null;
    return quantileBFloat16Values(state, levels, plural, uniqExactArgumentType(argumentTypes[0]!)) as ColumnValue;
  }
  if (isPrometheusHistogramQuantileFunction(functionName)) {
    const state = accumulator as QuantilePrometheusHistogram, plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && !state.hasInput) return null;
    return quantilePrometheusHistogramValues(state, levels, plural, uniqExactArgumentType(argumentTypes[0]!)) as ColumnValue;
  }
  if (isGKQuantileFunction(functionName)) {
    const state = accumulator as QuantileGK, plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && !state.hasInput) return null;
    const scalar = uniqExactArgumentType(argumentTypes[0]!);
    const zero = decodeNativeValue(scalar, Buffer.alloc(quantileGKValueWidth(scalar))).value;
    const requested = levels?.slice(1);
    return quantileGKValues(state, requested?.length ? requested : undefined, plural, zero) as ColumnValue;
  }
  if (isDDQuantileFunction(functionName)) {
    const state = accumulator as QuantileDD, plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && !state.hasInput) return null;
    const scalar = baseDataType(uniqExactArgumentType(argumentTypes[0]!));
    const requested = levels?.slice(1);
    return quantileDDValues(state, requested?.length ? requested : undefined, plural, scalar === 'Date' || scalar === 'DateTime') as ColumnValue;
  }
  if (isDeterministicQuantileFunction(functionName)) {
    const state = accumulator as QuantileDeterministic, plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && !state.hasInput) return null;
    const scalar = baseDataType(uniqExactArgumentType(argumentTypes[0]!));
    return quantileDeterministicValues(state, levels, plural, scalar === 'Date' || scalar === 'DateTime') as ColumnValue;
  }
  if (isTimingQuantileFunction(functionName)) {
    const state = accumulator as QuantileTiming;
    const plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && !state.hasInput) return null;
    return quantileTimingValues(state, levels, plural) as ColumnValue;
  }
  if (isTDigestQuantileFunction(functionName)) {
    const state = accumulator as TDigest;
    const plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && !state.hasInput) return null;
    const scalar = baseDataType(uniqExactArgumentType(argumentTypes[0]!));
    const temporalMax = scalar === 'Date' ? 65535 : scalar === 'DateTime' ? 4294967295 : undefined;
    return tdigestQuantiles(state, levels, plural, temporalMax) as ColumnValue;
  }
  if (isReservoirQuantileFunction(functionName)) {
    const state = accumulator as QuantileReservoir;
    const scalar = uniqExactArgumentType(argumentTypes[0]!);
    const plural = functionName === 'quantiles';
    if (!plural && isNullableValueType(argumentTypes[0]) && !state.hasInput) return null;
    const native = scalar.startsWith('Decimal') || scalar.startsWith('DateTime64') ? 'decimal' : scalar.startsWith('Date') ? 'temporal' : undefined;
    const empty = native === 'temporal' ? defaultAggregateValue(scalar) : native === 'decimal' ? 0n : NaN;
    return reservoirQuantiles(state.samples, levels, plural, native, empty) as ColumnValue;
  }
  if (functionName === 'simplelinearregression') {
    const state = accumulator as SimpleLinearRegressionState;
    return argumentTypes.some(isNullableValueType) && state.count === 0n ? null : simpleLinearRegressionValue(state);
  }
  if (isBivariateStatisticFunction(functionName)) {
    if (argumentTypes.some(isNullableValueType) && Number(accumulator.count) === 0) return null;
    return finalizeBivariate(accumulator as BivariateAccumulator, argumentTypes, functionName);
  }
  if (isVarianceFunction(functionName)) {
    if (isNullableValueType(argumentTypes[0]) && Number(accumulator.count) === 0) return null;
    return finalizeVariance(accumulator as VarianceAccumulator, functionName, varianceFloat32(argumentTypes[0]!));
  }
  if (isInterpolatedWeightedQuantileFunction(functionName)) {
    const plural = functionName.startsWith('quantiles');
    if (!plural && argumentTypes.some(isNullableValueType) && accumulator.hasInput !== true) return null;
    return interpolatedWeightedQuantileValues(clickHouseHashMapValues(accumulator.weights as QuantileWeights), levels, plural,
      uniqExactArgumentType(argumentTypes[0]!));
  }
  if (isWeightedQuantileFunction(functionName)) {
    const type = argumentTypes[0]!;
    const scalar = uniqExactArgumentType(type);
    const plural = functionName.startsWith('quantiles');
    const interpolated = isInterpolatedWeightedExactQuantileFunction(functionName);
    const native = /^(?:Decimal\(|Date)/.test(scalar);
    const empty = !plural && argumentTypes.some(isNullableValueType) && accumulator.hasInput !== true ? null
      : interpolated && !native || !plural && (scalar === 'Float32' || scalar === 'Float64') ? NaN : defaultAggregateValue(scalar);
    const entries = [...(accumulator.weights as QuantileWeights).values()].map(({ value, weight }) => [value, weight] as const);
    return (interpolated ? weightedInterpolatedQuantileValues(entries, levels, plural, empty, native)
      : weightedExactQuantileValues(entries, levels, plural, empty)) as ColumnValue;
  }
  if (isExactQuantileFunction(functionName)) {
    const type = argumentTypes[0]!;
    const plural = functionName.startsWith('quantiles');
    const scalar = uniqExactArgumentType(type);
    const floating = scalar === 'Float32' || scalar === 'Float64';
    const empty = isInterpolatedExactQuantileFunction(functionName)
      ? !plural && isNullableValueType(type) && accumulator.hasInput !== true ? null : NaN
      : !plural && floating && (!isNullableValueType(type) || accumulator.hasInput === true) ? NaN
        : !plural && isNullableValueType(type) ? null : defaultAggregateValue(scalar);
    return exactQuantileValues(accumulator.values as unknown[], levels, plural, empty, exactQuantileVariant(functionName)) as ColumnValue;
  }
  switch (functionName) {
    case 'summap':
    case 'minmap':
    case 'maxmap':
    case 'avgmap':
    case 'sumwithoverflowmap':
    case 'summapwithoverflow': {
      const legacy = legacyMapAggregateTypes(functionName, argumentTypes);
      if (legacy !== undefined) {
        const compact = functionName.startsWith('sum');
        const entries = [...(accumulator.entries as LegacyMapEntries).values()]
          .filter(({ values }) => !compact || values.some((value, index) =>
            value !== null && (isNullableValueType(legacy.valueTypes[index]!) || value !== 0 && value !== 0n)))
          .sort((a, b) => compareTypedAggregateValues(legacy.keyType, a.key, b.key, 1, -1));
        const keys = entries.map(({ key }) => key);
        const columns = legacy.valueTypes.map((type, index) => {
          const resultType = functionName === 'summap' && decimalTypeInfo(type) === undefined
            ? legacyMapValueSerializationType(type, 1) : type;
          return entries.map(({ values }) => values[index] === null
            ? defaultAggregateValue(isNullableValueType(type) ? type.slice(9, -1) as DataType : type)
            : castLegacyMapValue(resultType, values[index]!));
        });
        return [keys, ...columns] as ColumnValue[];
      }
      const config = mapAggregateConfig(functionName, argumentTypes[0]!);
      const entries = [...(accumulator.entries as Map<string, { key: ColumnValue; state: Uint8Array }>).values()];
      entries.sort((a, b) => compareMapStateKeys(config.keyType, a.key, b.key));
      const [, valueType] = mapKeyValueDataTypes(argumentTypes[0]!);
      return entries.map(({ key, state }) => {
        const value = finalizeAggregateFunctionState(config.nestedType, state);
        const narrow = decimalTypeInfo(valueType) === undefined &&
          /^(?:U?Int(?:8|16|32)|Date|Date32|DateTime)$/.test(baseDataType(valueType));
        return [key, (functionName === 'minmap' || functionName === 'maxmap') && narrow && typeof value === 'bigint'
          ? Number(value) : value];
      }) as ColumnValue[];
    }
    case 'topk':
    case 'topkweighted': {
      const type = spaceSavingScalar(argumentTypes[0]!);
      const count = Number(parameters?.[0] ?? 10);
      return topSpaceSaving(accumulator.space as SpaceSavingState, count).map(({ key, count: weight, error }) => {
        const value = decodeSpaceSavingKey(type, key);
        return parameters?.[2] === 'counts' ? [value, weight, error] : value;
      }) as ColumnValue[];
    }
    case 'groupbitand':
    case 'groupbitor':
    case 'groupbitxor': {
      if (accumulator.sum === null && isNullableValueType(argumentTypes[0])) return null;
      const layout = overflowLayout(argumentTypes[0]!);
      const value = accumulator.sum === null ? functionName === 'groupbitand' ? -1n : 0n : toBigInt(accumulator.sum);
      const result = layout.kind === 'unsigned' ? BigInt.asUintN(layout.width * 8, value) : BigInt.asIntN(layout.width * 8, value);
      return layout.width < 8 ? Number(result) : result;
    }
    case 'sumkahan': return accumulator.sum === null && isNullableValueType(argumentTypes[0]) ? null
      : (accumulator.sum ?? (decimalTypeInfo(uniqExactArgumentType(argumentTypes[0]!)) === undefined ? 0 : 0n)) as ColumnValue;
    case 'sumwithoverflow': {
      const argument = argumentTypes[0]!;
      const type = uniqExactArgumentType(simpleAggregateFunctionInfo(argument)?.argumentType ?? argument);
      if (accumulator.sum === null && isNullableValueType(argumentTypes[0])) return null;
      const layout = overflowLayout(type);
      const value = accumulator.sum ?? (layout.kind === 'float' ? 0 : 0n);
      return (layout.kind !== 'float' && layout.width < 8 && decimalTypeInfo(type) === undefined ? Number(value) : value) as ColumnValue;
    }
    case 'sumcount': return [(accumulator.sum ?? 0n) as number | bigint, toBigInt(accumulator.count)];
    case 'count':
    case 'countif': return toSafeCount(accumulator.count);
    case 'sum':
    case 'sumif': return accumulator.sum === null && isNullableValueType(argumentTypes[0])
      ? null : (accumulator.sum ?? 0) as ColumnValue;
    case 'avg':
    case 'avgif': {
      const count = toBigInt(accumulator.count);
      const type = argumentTypes[0];
      const base = type === undefined || isArrayDataType(type) ? undefined : baseDataType(type);
      if (base !== undefined && ['Date', 'Date32', 'DateTime', 'DateTime64', 'Time', 'Time64'].includes(base)) {
        if (count === 0n) return isNullableValueType(type) ? null : defaultAggregateValue(type!);
        const average = divideRoundHalfToEven(toBigInt(accumulator.sum), count);
        return base === 'Time64' || base === 'DateTime64' ? average : Number(average);
      }
      if (count === 0n) return isNullableValueType(argumentTypes[0]) ? null : NaN;
      const sum = accumulator.sum as number | bigint;
      const decimal = argumentTypes[0] === undefined ? undefined : decimalTypeInfo(argumentTypes[0]);
      if (decimal !== undefined) {
        if (typeof sum !== 'bigint') throw new Error('Decimal avg state contains a non-integer sum');
        return decimalToFloat64(sum, { width: Math.max(128, decimal.width), scale: decimal.scale }) / Number(count);
      }
      return Number(sum) / Number(count);
    }
    case 'avgweighted':
      if (accumulator.hasValue !== true && argumentTypes.some(isNullableValueType)) return null;
      return Number(accumulator.sum ?? 0) / Number(accumulator.weight ?? 0);
    case 'min':
    case 'max': return accumulator.value === null || accumulator.value === undefined
      ? argumentTypes[0] === undefined ? null : defaultAggregateValue(argumentTypes[0])
      : accumulator.value as ColumnValue;
    case 'any':
    case 'anylast':
    case 'anyheavy': return accumulator.hasValue === true
      ? accumulator.value as ColumnValue
      : argumentTypes[0] === undefined ? null : defaultAggregateValue(argumentTypes[0]);
    case 'argmin':
    case 'argmax': return accumulator.hasValue === true
      ? accumulator.argument as ColumnValue
      : argumentTypes[0] === undefined || argumentTypes.some(isNullableValueType)
        ? null : defaultAggregateValue(argumentTypes[0]);
    case 'argandmin':
    case 'argandmax': return accumulator.hasValue === true
      ? [accumulator.argument, accumulator.comparison] as ColumnValue
      : conditional === undefined && argumentTypes.some(isNullableValueType) ? null
        : [defaultAggregateValue(uniqExactArgumentType(argumentTypes[0]!)), defaultAggregateValue(uniqExactArgumentType(argumentTypes[1]!))];
    case 'grouparray':
    case 'grouparrayarray':
    case 'grouparraylast':
    case 'groupuniqarray': return accumulator.values as ColumnValue[];
    case 'grouparraysorted': return (accumulator.values as ColumnValue[])
      .sort((a, b) => compareSortedArrayValues(argumentTypes[0]!, a, b));
    case 'grouparrayinsertat': {
      const type = uniqExactArgumentType(argumentTypes[0]!);
      const parameter = parameters?.[0];
      // This function fills gaps with the default of the type itself, which for Date32 is the first day of its range.
      const fallback = parameter != null ? normalizeAggregateParameter(type, parameter)
        : baseDataType(type) === 'Date32' ? -25_567 : defaultAggregateValue(type);
      const values = accumulator.values as ColumnValue[];
      const length = Number(insertArrayLength(parameters)) || values.length;
      return Array.from({ length }, (_, index) => values[index] ?? fallback);
    }
    case 'grouparraymovingavg':
    case 'grouparraymovingsum': {
      const prefixes = accumulator.values as (number | bigint)[];
      if (prefixes.length === 0) return [];
      const layout = movingArrayNumericLayout(functionName, argumentTypes[0]!);
      const window = parameters?.[0] as bigint | undefined ?? BigInt(prefixes.length);
      return prefixes.map((prefix, index) => {
        const value = BigInt(index) < window ? prefix
          : movingArrayArithmetic(layout, prefix, prefixes[index - Number(window)], true);
        if (functionName === 'grouparraymovingsum') return value;
        return layout.kind === 'float' ? Number(value) / Number(window) : BigInt(value) / window;
      });
    }
    case 'uniqhll12': return toSafeCount(uniqHllSize(accumulator as UniqHllState));
    case 'uniqcombined':
    case 'uniqcombined64': {
      const state = accumulator as CombinedState;
      if (argumentTypes.some(isNullableValueType) && state.keys.size === 0 && state.ranks === undefined) return null;
      return toSafeCount(combinedSize(state, combinedConfig(functionName, argumentTypes, parameters)));
    }
    case 'uniqupto': return accumulator.overflow === true ? uniqUpToThreshold(parameters) + 1 : (accumulator.keys as Buffer[]).length;
    case 'uniq': return toSafeCount(uniqSketchSize(accumulator as UniqSketch));
    case 'uniqexact': return (accumulator.tuples as unknown[][]).length;
    default: throw new Error(`Unsupported AggregateFunction ${functionName}`);
  }
}

function appendUnique(values: unknown[], candidate: unknown): void {
  if (!values.some((value) => compareAggregateValues(value, candidate) === 0)) values.push(candidate);
}

function uniqueGroupArrayValues(values: readonly unknown[], type: DataType | undefined): unknown[] {
  const keyFor = type === undefined ? undefined : createGroupUniqArrayKeyEncoder(type);
  const unique = createFloatBitArray<unknown>();
  const keys = new Set<string>();
  for (const value of values) {
    if (keyFor === undefined) appendUnique(unique, value);
    else {
      const key = keyFor(value);
      if (!keys.has(key)) {
        keys.add(key);
        unique.push(value);
      }
    }
  }
  return unique;
}

function mergeUniqExactTuples(
  left: unknown[][],
  right: unknown[][],
  argumentTypes: readonly DataType[],
): unknown[][] {
  const merged = [...left];
  const layout = clickHouseStateLayout({ functionName: 'uniqexact', argumentTypes });
  if (layout?.kind === 'uniqExact') {
    const keys = new Set(left.map((tuple) => encodeUniqExactKey(layout.element, argumentTypes, tuple).toString('hex')));
    for (const candidate of right) {
      const key = encodeUniqExactKey(layout.element, argumentTypes, candidate).toString('hex');
      if (!keys.has(key)) {
        keys.add(key);
        merged.push(candidate);
      }
    }
    return merged;
  }
  for (const candidate of right) {
    const duplicate = merged.some((value) => compareAggregateValues(value, candidate) === 0);
    if (!duplicate) merged.push(candidate);
  }
  return merged;
}

function compareMergedAggregateValues(type: DataType, left: unknown, right: unknown, minimum: boolean): number {
  const valueType = uniqExactArgumentType(type);
  const compound = isArrayDataType(valueType) || isTupleDataType(valueType) || isMapDataType(valueType) || isJsonDataType(valueType);
  return compound ? compareTypedAggregateValues(type, left, right, 1, -1)
    : compareTypedAggregateValues(type, left, right, minimum ? 1 : -1);
}

export function compareTypedAggregateValues(
  type: DataType, left: unknown, right: unknown, nanDirection = 1, nullDirection = nanDirection,
): number {
  if (type === 'Dynamic' || isVariantDataType(type)) {
    const a = fieldDynamicValue(type, left);
    const b = fieldDynamicValue(type, right);
    const rank = (field: DynamicValue): number => {
      const t = field.type as DataType;
      if (t === 'Nothing') return 0;
      if (isArrayDataType(t)) return 17;
      const base = baseDataType(t);
      if (/^UInt(?:8|16|32|64)$/.test(base)) return 1;
      if (/^Int(?:8|16|32|64)$/.test(base) || base === 'Enum8' || base === 'Enum16') return 2;
      if (/^Float(?:32|64)$/.test(base) || base === 'BFloat16') return 3;
      if (base === 'UInt128') return 4;
      if (base === 'Int128') return 5;
      if (base === 'String' || isFixedStringDataType(base)) return 16;
      if (isTupleDataType(t)) return 18;
      if (base === 'Decimal32') return 19;
      if (base === 'Decimal64' || base === 'DateTime64') return 20;
      if (base === 'Decimal128') return 21;
      if (base === 'Decimal256') return 23;
      if (base === 'UInt256') return 24;
      if (base === 'Int256') return 25;
      if (isMapDataType(t)) return 26;
      if (base === 'UUID') return 27;
      if (base === 'Bool') return 28;
      if (isJsonDataType(t)) return 29;
      if (base === 'IPv4') return 30;
      if (base === 'IPv6') return 31;
      throw new Error(`Unsupported aggregate field type ${t}`);
    };
    const x = rank(a), y = rank(b);
    if (x !== y) return x < y ? -1 : 1;
    if (x === 0) return 0;
    const aDecimal = decimalTypeInfo(a.type), bDecimal = decimalTypeInfo(b.type);
    if (aDecimal !== undefined && bDecimal !== undefined) {
      const scale = Math.max(aDecimal.scale, bDecimal.scale);
      const leftValue = BigInt(a.value as number | bigint) * 10n ** BigInt(scale - aDecimal.scale);
      const rightValue = BigInt(b.value as number | bigint) * 10n ** BigInt(scale - bDecimal.scale);
      return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
    }
    return compareTypedAggregateValues(a.type as DataType, a.value, b.value, nanDirection, nullDirection);
  }
  if (left === null || right === null) return left === right ? 0 : left === null ? nullDirection : -nullDirection;
  const leftNaN = typeof left === 'number' && Number.isNaN(left);
  const rightNaN = typeof right === 'number' && Number.isNaN(right);
  if (leftNaN || rightNaN) return leftNaN === rightNaN ? 0 : leftNaN ? nanDirection : -nanDirection;
  if (isLowCardinalityDataType(type)) return compareTypedAggregateValues(lowCardinalityElementDataType(type), left, right, nanDirection, nullDirection);
  if (isNullableValueType(type)) return compareTypedAggregateValues(type.slice(9, -1) as DataType, left, right, nanDirection, nullDirection);
  if (isJsonDataType(type) && isRecord(left) && isRecord(right)) {
    const options = parseJsonDataTypeOptions(type);
    const typed = new Map(options?.typedPaths.map((field) => [field.path, field.type]) ?? []);
    const entries = (value: JsonObject): JsonPathEntry[] => jsonObjectPathEntries(value, (path) => typed.has(path));
    const a = entries(left as JsonObject);
    const b = entries(right as JsonObject);
    const dynamic = (entry: JsonPathEntry): unknown => {
      const fieldType = typed.get(entry.path) ?? entry.type;
      return fieldType === undefined || fieldType === 'Dynamic'
        ? inferJsonDynamicValue(entry.value, entry.isFloat)
        : jsonDynamicValueForType(entry.value, fieldType, entry.isFloat);
    };
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const leftEntry = a[index]!;
      const rightEntry = b[index]!;
      const pathOrder = Buffer.compare(Buffer.from(leftEntry.path), Buffer.from(rightEntry.path));
      if (pathOrder !== 0) return pathOrder;
      const x = dynamic(leftEntry);
      const y = dynamic(rightEntry);
      if (isDynamicValue(x) && isDynamicValue(y)) {
        const typeOrder = Buffer.compare(Buffer.from(x.type), Buffer.from(y.type));
        if (typeOrder !== 0) return typeOrder;
        const valueOrder = compareTypedAggregateValues(x.type as DataType, x.value, y.value, nanDirection, nullDirection);
        if (valueOrder !== 0) return valueOrder;
      } else {
        const valueOrder = compareAggregateValues(x, y);
        if (valueOrder !== 0) return valueOrder;
      }
    }
    return a.length - b.length;
  }
  if (isMapDataType(type) && Array.isArray(left) && Array.isArray(right)) {
    const [key, value] = mapKeyValueDataTypes(type);
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const a = left[index];
      const b = right[index];
      if (!Array.isArray(a) || !Array.isArray(b)) throw new Error('Invalid aggregate map');
      const compared = compareTypedAggregateValues(key, a[0], b[0], nanDirection, nullDirection) ||
        compareTypedAggregateValues(value, a[1], b[1], nanDirection, nullDirection);
      if (compared !== 0) return compared;
    }
    return left.length - right.length;
  }
  if (Array.isArray(left) && Array.isArray(right) && (isArrayDataType(type) || isTupleDataType(type))) {
    const fields = isTupleDataType(type) ? tupleFields(type) : undefined;
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      const element = fields?.[index]?.type ?? (isArrayDataType(type) ? arrayElementDataType(type) : undefined);
      if (element === undefined) throw new Error('Invalid aggregate tuple');
      const result = compareTypedAggregateValues(element, left[index], right[index], nanDirection, nullDirection);
      if (result !== 0) return result;
    }
    return left.length - right.length;
  }
  return compareAggregateValues(left, right);
}

function heavyValuesEqual(left: unknown, right: unknown, type?: DataType, nanEqual = false): boolean {
  if (type !== undefined) {
    if (isLowCardinalityDataType(type) || isNullableValueType(type)) {
      return heavyValuesEqual(left, right, uniqExactArgumentType(type), nanEqual);
    }
    if (isJsonDataType(type)) return compareTypedAggregateValues(type, left, right) === 0;
    if (type === 'Dynamic' || isVariantDataType(type)) {
      if (left === null || right === null) return left === right;
      return isDynamicValue(left) && isDynamicValue(right) && left.type === right.type &&
        heavyValuesEqual(left.value, right.value, left.type as DataType, true);
    }
    if (isArrayDataType(type) && Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((value, index) =>
        heavyValuesEqual(value, right[index], arrayElementDataType(type), true));
    }
    if (isTupleDataType(type) && Array.isArray(left) && Array.isArray(right)) {
      const fields = tupleFields(type);
      return left.length === right.length && left.every((value, index) =>
        heavyValuesEqual(value, right[index], fields[index]?.type, true));
    }
    if (isMapDataType(type) && Array.isArray(left) && Array.isArray(right)) {
      const [key, value] = mapKeyValueDataTypes(type);
      return left.length === right.length && left.every((entry, index) => {
        const other = right[index];
        return Array.isArray(entry) && Array.isArray(other) &&
          heavyValuesEqual(entry[0], other[0], key, true) && heavyValuesEqual(entry[1], other[1], value, true);
      });
    }
  }
  if (nanEqual && typeof left === 'number' && typeof right === 'number' && Number.isNaN(left) && Number.isNaN(right)) return true;
  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    if (!(typeof left === 'string' || left instanceof Uint8Array) ||
        !(typeof right === 'string' || right instanceof Uint8Array)) return false;
    return Buffer.from(left).equals(Buffer.from(right));
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => heavyValuesEqual(value, right[index]));
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length &&
      keys.every((key) => Object.hasOwn(right, key) && heavyValuesEqual(left[key], right[key]));
  }
  return left === right;
}

function compareAggregateValues(left: unknown, right: unknown): number {
  if (left === null || left === undefined) return right === null || right === undefined ? 0 : -1;
  if (right === null || right === undefined) return 1;
  if (typeof left === 'boolean') left = Number(left);
  if (typeof right === 'boolean') right = Number(right);
  if (Array.isArray(left) && Array.isArray(right)) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const compared = compareAggregateValues(left[index], right[index]);
      if (compared !== 0) return compared;
    }
    return left.length - right.length;
  }
  if ((typeof left === 'number' || typeof left === 'bigint') &&
      (typeof right === 'number' || typeof right === 'bigint')) {
    if (typeof left === 'bigint' && typeof right === 'bigint') return left < right ? -1 : left > right ? 1 : 0;
    if (typeof left === 'bigint' && typeof right === 'number' && Number.isSafeInteger(right)) {
      const converted = BigInt(right);
      return left < converted ? -1 : left > converted ? 1 : 0;
    }
    if (typeof right === 'bigint' && typeof left === 'number' && Number.isSafeInteger(left)) {
      const converted = BigInt(left);
      return converted < right ? -1 : converted > right ? 1 : 0;
    }
    const a = Number(left);
    const b = Number(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if ((typeof left === 'string' || left instanceof Uint8Array) &&
      (typeof right === 'string' || right instanceof Uint8Array)) {
    return Buffer.compare(Buffer.from(left), Buffer.from(right));
  }
  if (typeof left !== typeof right) throw new Error(`Cannot compare ${typeof left} and ${typeof right} in an aggregate state`);
  if (typeof left === 'boolean' && typeof right === 'boolean') return left === right ? 0 : left ? 1 : -1;
  throw new Error(`Cannot compare aggregate state values ${String(left)} and ${String(right)}`);
}

function addNumbers(left: number | bigint, right: number | bigint): number | bigint {
  return typeof left === 'bigint' && typeof right === 'bigint'
    ? left + right
    : Number(left) + Number(right);
}

function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Aggregate state count must be an exact integer');
}

function toSafeCount(value: unknown): number | bigint {
  const count = toBigInt(value);
  return count <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(count) : count;
}

function isTruthy(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  return value !== null && value !== undefined && value !== '';
}

function defaultAggregateValue(type: DataType): ColumnValue {
  if (isNullableValueType(type)) return null;
  if (isVariantDataType(type)) return null;
  if (type === 'Dynamic') return new DynamicValue('Nothing', null);
  if (isJsonDataType(type)) return {};
  if (isLowCardinalityDataType(type)) return defaultAggregateValue(lowCardinalityElementDataType(type));
  if (isArrayDataType(type) || isMapDataType(type)) return [];
  if (isTupleDataType(type)) return tupleFields(type).map((field) => defaultAggregateValue(field.type));
  const base = baseDataType(type);
  if (isFixedStringDataType(base)) return Buffer.alloc(fixedStringLength(base));
  if (base === 'String') return '';
  if (base === 'Bool') return false;
  if (base === 'Nothing') return null;
  if (base === 'Enum8' || base === 'Enum16') return enumDefaultValue(type);
  if (base === 'IPv4') return normalizeAddressValue('IPv4', '0.0.0.0');
  if (base === 'IPv6' || base === 'UUID') return 0n;
  if (base === 'UInt64' || base === 'Int64' || isDynamicIntegerType(base) ||
      base === 'DateTime64' || base === 'Time64' || base.startsWith('Decimal')) return 0n;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type NumericStateLayout = {
  readonly kind: 'signed' | 'unsigned' | 'float' | 'bool';
  readonly width: number;
};

type SingleValueStateLayout = NumericStateLayout | { readonly kind: 'string' };
type AnySingleValueStateLayout = SingleValueStateLayout | { readonly kind: 'generic'; readonly type: DataType };
type GroupArrayElementStateLayout = NumericStateLayout | { readonly kind: 'string' }
  | { readonly kind: 'serialized'; readonly type: DataType }
  | { readonly kind: 'address'; readonly type: 'IPv4'; readonly width: 4 }
  | { readonly kind: 'enum'; readonly type: DataType; readonly width: 1 | 2 };
type UniqExactElementStateLayout = NumericStateLayout
  | { readonly kind: 'hash128'; readonly width: 16 }
  | { readonly kind: 'address'; readonly type: 'UUID' | 'IPv4'; readonly width: 4 | 16 };

class UniqExactHashKey {
  constructor(readonly bytes: Buffer) {}
}

export function createUniqExactKeyEncoder(types: readonly DataType[]): ((values: readonly unknown[]) => string) | undefined {
  const layout = uniqExactElementStateLayout(types);
  return layout === undefined ? undefined : (values) => encodeUniqExactKey(layout, types, values).toString('hex');
}

export function createGroupUniqArrayKeyEncoder(type: DataType): ((value: unknown) => string) | undefined {
  const elementType = uniqExactArgumentType(type);
  return !supportsUniqExactHashType(elementType) ? undefined
    : (value) => Buffer.concat(aggregateColumnValueParts(elementType, value)).toString('hex');
}

type ClickHouseStateLayout =
  | { readonly kind: 'movingArray'; readonly numeric: NumericStateLayout }
  | { readonly kind: 'sortedArray'; readonly config: { readonly elementType: DataType; readonly width?: number; readonly limit: number } }
  | { readonly kind: 'insertArray'; readonly elementType: DataType }
  | { readonly kind: 'groupConcat'; readonly limited: boolean }
  | { readonly kind: 'retention' }
  | { readonly kind: 'windowFunnel'; readonly width: number; readonly once: boolean; readonly order: boolean; readonly steps: number }
  | { readonly kind: 'sequence'; readonly width: number; readonly signed: boolean }
  | { readonly kind: 'bitmap'; readonly layout: BitmapIntegerLayout; readonly operation: BitmapAggregateOperation }
  | { readonly kind: 'numericIndexedVector'; readonly index: string; readonly value: string }
  | { readonly kind: 'timeSeriesMasks'; readonly name: MasksFunction }
  | { readonly kind: 'singleSerialized'; readonly type: DataType; readonly width: number }
  | { readonly kind: 'heavy'; readonly type: DataType; readonly value?: SingleValueStateLayout }
  | { readonly kind: 'legacyMap'; readonly config: { readonly keyType: DataType; readonly valueTypes: readonly DataType[] } }
  | { readonly kind: 'spaceSaving'; readonly config: SpaceSavingConfig }
  | { readonly kind: 'map'; readonly config: { readonly keyType: DataType; readonly nestedType: AggregateFunctionDataType } }
  | { readonly kind: 'quantileReservoir'; readonly numeric: NumericStateLayout }
  | { readonly kind: 'tdigest' }
  | { readonly kind: 'timing' }
  | { readonly kind: 'dd' }
  | { readonly kind: 'deterministic'; readonly numeric: NumericStateLayout }
  | { readonly kind: 'bivariate'; readonly width: 4 | 8; readonly correlation: boolean }
  | { readonly kind: 'bivariateStable'; readonly correlation: boolean }
  | { readonly kind: 'simpleLinearRegression' }
  | { readonly kind: 'timeSeriesGrid'; readonly layout: TimeSeriesGridLayout }
  | { readonly kind: 'timeSeriesSamples'; readonly layout: TimeSeriesSamplesLayout }
  | { readonly kind: 'variance'; readonly width: 4 | 8 }
  | { readonly kind: 'varianceStable' }
  | { readonly kind: 'count' }
  | { readonly kind: 'sum'; readonly numeric: NumericStateLayout }
  | { readonly kind: 'avg'; readonly numeric: NumericStateLayout }
  | { readonly kind: 'weightedAvg'; readonly numeric: NumericStateLayout }
  | { readonly kind: 'single'; readonly value: AnySingleValueStateLayout }
  | { readonly kind: 'argMinMax'; readonly result: AnySingleValueStateLayout; readonly comparison: AnySingleValueStateLayout }
  | { readonly kind: 'groupArray'; readonly element: GroupArrayElementStateLayout; readonly last?: boolean }
  | { readonly kind: 'groupUniqArray'; readonly element: GroupArrayElementStateLayout }
  | { readonly kind: 'uniqHll'; readonly keyWidth: number }
  | { readonly kind: 'combined'; readonly config: CombinedConfig }
  | { readonly kind: 'uniqUpTo'; readonly keyWidth: number; readonly threshold: number }
  | { readonly kind: 'kahan' }
  | { readonly kind: 'uniq' }
  | { readonly kind: 'uniqExact'; readonly element: UniqExactElementStateLayout }
  | { readonly kind: 'quantileExact'; readonly numeric: NumericStateLayout }
  | { readonly kind: 'gk'; readonly valueType: DataType; readonly width: number }
  | { readonly kind: 'bfloatQuantile' }
  | { readonly kind: 'prometheusHistogram'; readonly boundWidth: 4 | 8; readonly floatingCount: boolean }
  | { readonly kind: 'weightedQuantileExact'; readonly numeric: NumericStateLayout };

function spaceSavingScalar(type: DataType): DataType {
  const simple = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  return uniqExactArgumentType(simple);
}

function mapAggregateConfig(name: string, type: DataType): { keyType: DataType; nestedType: AggregateFunctionDataType } {
  if (!isMapDataType(type)) throw new Error(`${name} expects a Map`);
  const [keyType, valueType] = mapKeyValueDataTypes(type);
  return { keyType, nestedType: aggregateFunctionDataType(name.slice(0, -3), [valueType]) };
}

export function mapStateKeyWireKind(type: DataType): 'bytes' | 'uuid' | 'native' {
  const base = baseDataType(type);
  return base === 'IPv6' || isFixedStringDataType(base) ? 'bytes' : base === 'UUID' ? 'uuid' : 'native';
}

export function encodeMapStateKey(type: DataType, value: ColumnValue): Buffer {
  const bytes = encodeNativeValue(type, value);
  const kind = mapStateKeyWireKind(type);
  if (kind === 'bytes') return Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(bytes.length)), bytes]);
  return bytes;
}

export function decodeMapStateKey(type: DataType, bytes: Buffer, offset: number): { value: ColumnValue; nextOffset: number } {
  const kind = mapStateKeyWireKind(type);
  if (kind === 'bytes') {
    const length = decodeAggregateFunctionVarUInt(bytes, offset);
    if (length.value > 0x00ff_ffffn) throw new Error('Oversized map aggregate key');
    const start = offset + length.byteLength;
    const end = start + Number(length.value);
    if (end > bytes.length) throw new Error('Incomplete map aggregate key');
    const decoded = decodeNativeValue(type, bytes.subarray(start, end));
    if (decoded.nextOffset !== end - start) throw new Error('Invalid map aggregate key length');
    return { value: decoded.value, nextOffset: end };
  }
  if (kind === 'uuid') {
    if (offset + 16 > bytes.length) throw new Error('Incomplete UUID map aggregate key');
    return { value: decodeNativeValue(type, bytes, offset).value,
      nextOffset: offset + 16 };
  }
  return decodeNativeValue(type, bytes, offset);
}

export function mapStateKeyId(type: DataType, value: ColumnValue): string {
  const normalized = typeof value === 'number' && (value === 0 || Number.isNaN(value))
    ? value === 0 ? 0 : NaN : value;
  return encodeMapStateKey(type, normalized).toString('hex');
}

export function compareMapStateKeys(type: DataType, left: unknown, right: unknown): number {
  const leftNaN = typeof left === 'number' && Number.isNaN(left);
  const rightNaN = typeof right === 'number' && Number.isNaN(right);
  if (leftNaN || rightNaN) return leftNaN === rightNaN ? 0 : leftNaN ? 1 : -1;
  return compareTypedAggregateValues(type, left, right);
}

function legacyMapConfig(info: AggregateFunctionInfo): { keyType: DataType; valueTypes: readonly DataType[] } | undefined {
  const conditional = conditionalAggregateBase(info.functionName);
  const types = legacyMapAggregateTypes(conditional ?? info.functionName,
    conditional === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1));
  if (types === undefined) return undefined;
  return { keyType: types.keyType, valueTypes: types.valueTypes.map((type) => legacyMapValueSerializationType(type, info.version ?? 0)) };
}

export function spaceSavingConfig(types: readonly DataType[], parameters?: readonly AggregateFunctionParameter[]): SpaceSavingConfig {
  const type = spaceSavingScalar(types[0]!);
  const size = Number(parameters?.[0] ?? 10);
  const capacity = size * Number(parameters?.[1] ?? 3);
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type)) return { capacity };
  const base = baseDataType(type);
  if (/^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|BFloat16|Bool|Date|DateTime|IPv4)$/.test(base)) {
    if (base === 'IPv4') return { capacity, keyWidth: 4 };
    const layout = singleValueStateLayout(type);
    if (layout === undefined || layout.kind === 'string') throw new Error(`Unsupported topK type ${type}`);
    return { capacity, keyWidth: layout.width, ...(/^(?:Float(?:32|64)|BFloat16)$/.test(base) ? { floating: true } : {}) };
  }
  return { capacity };
}

function contiguousTopKArrayElement(type: DataType): { type: DataType; width: number } | undefined {
  if (!isArrayDataType(type)) return undefined;
  const element = arrayElementDataType(type);
  if (isNullableValueType(element) || isLowCardinalityDataType(element) ||
      isArrayDataType(element) || isTupleDataType(element) || isMapDataType(element)) return undefined;
  const base = baseDataType(element);
  if (base === 'UUID' || base === 'IPv6') return { type: element, width: 16 };
  if (base === 'IPv4') return { type: element, width: 4 };
  if (isFixedStringDataType(base)) return { type: element, width: fixedStringLength(base) };
  if (base === 'Enum8' || base === 'Enum16') return { type: element, width: base === 'Enum8' ? 1 : 2 };
  const layout = singleValueStateLayout(element);
  return layout === undefined || layout.kind === 'string' ? undefined : { type: element, width: layout.width };
}

export function encodeSpaceSavingKey(type: DataType, value: unknown): Buffer {
  if (type === 'String') {
    if (typeof value !== 'string') throw new Error('topK expects a string key');
    return Buffer.from(value, 'utf8');
  }
  const contiguous = contiguousTopKArrayElement(type);
  if (contiguous !== undefined) {
    if (!Array.isArray(value)) throw new Error('topK expects an array key');
    return Buffer.concat(value.map((item) => uniqExactScalarBytes(contiguous.type, item)));
  }
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type) ||
      isVariantDataType(type) || isJsonDataType(type) || type === 'Dynamic') {
    return Buffer.concat(aggregateColumnValueParts(type, value));
  }
  return uniqExactScalarBytes(type, value);
}

export function decodeSpaceSavingKey(type: DataType, key: Buffer): unknown {
  if (type === 'String') return key.toString('utf8');
  const contiguous = contiguousTopKArrayElement(type);
  if (contiguous !== undefined) {
    if (key.length % contiguous.width !== 0) throw new Error('Invalid topK array key');
    const values: unknown[] = [];
    for (let offset = 0; offset < key.length; offset += contiguous.width) {
      values.push(decodeAggregateColumnValue(contiguous.type, key, offset, offset + contiguous.width).value);
    }
    return values;
  }
  const decoded = decodeAggregateColumnValue(type, key, 0, key.length);
  if (decoded.nextOffset !== key.length) throw new Error('Invalid topK key length');
  return decoded.value;
}

const nullableModeCache = new WeakMap<AggregateFunctionInfo, 'always' | 'presence' | undefined>();

function aggregateStateNullableMode(info: AggregateFunctionInfo): 'always' | 'presence' | undefined {
  if (nullableModeCache.has(info)) return nullableModeCache.get(info);
  const mode = computeAggregateStateNullableMode(info);
  nullableModeCache.set(info, mode);
  return mode;
}

function computeAggregateStateNullableMode(info: AggregateFunctionInfo): 'always' | 'presence' | undefined {
  const conditional = conditionalAggregateBase(info.functionName);
  const base = conditional ?? info.functionName;
  if (conditional === 'argandmin' || conditional === 'argandmax') return undefined;
  if (conditional !== undefined && base.startsWith('quantiles') &&
      isBFloat16QuantileFunction(base) && base.endsWith('weighted') &&
      info.argumentTypes.some(isNullableValueType)) return 'presence';
  if (base.startsWith('quantiles') &&
      (isExactQuantileFunction(base) || isWeightedQuantileFunction(base) || isReservoirQuantileFunction(base) || isTDigestQuantileFunction(base) || isTimingQuantileFunction(base) || isDeterministicQuantileFunction(base) || isDDQuantileFunction(base) || isGKQuantileFunction(base) || isBFloat16QuantileFunction(base) || isPrometheusHistogramQuantileFunction(base)) &&
      info.argumentTypes.some(isNullableValueType)) return 'always';
  if (base === 'sumcount') return undefined;
  if (base === 'retention') return conditional === undefined && info.argumentTypes.some(isNullableValueType) ? 'always' : undefined;
  if (isTimeSeriesGridFunction(base)) return conditional === undefined && info.argumentTypes.some(isNullableValueType) ? 'always' : undefined;
  if (isTimeSeriesSamplesFunction(base) || isMasksFunction(base)) return conditional === undefined && info.argumentTypes.some(isNullableValueType) ? 'always' : undefined;
  if (base === 'sequencematchevents') return conditional === undefined && info.argumentTypes.some(isNullableValueType) ? 'always' : undefined;
  if (base === 'grouparrayinsertat') return info.argumentTypes.some(isNullableValueType) ? 'always' : undefined;
  if (base === 'grouparray' || base === 'grouparrayarray' || base === 'grouparraylast' || base === 'grouparraysorted' ||
      base === 'grouparraymovingavg' || base === 'grouparraymovingsum' ||
      base === 'groupuniqarray' || base === 'topk' || base === 'topkweighted' || base === 'count' && conditional === undefined) return undefined;
  if (base === 'uniqcombined' || base === 'uniqcombined64') {
    return (conditional === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1)).some(isNullableValueType) ? 'presence' : undefined;
  }
  if (base === 'count' || base === 'uniq' || base === 'uniqhll12' || base === 'uniqupto' || base === 'uniqexact') {
    return info.argumentTypes.some(isNullableValueType) ? 'always' : undefined;
  }
  const arguments_ = conditional === undefined ? info.argumentTypes : info.argumentTypes.slice(0, -1);
  return arguments_.some(isNullableValueType) ? 'presence' : undefined;
}

const stateLayoutCache = new WeakMap<AggregateFunctionInfo, ClickHouseStateLayout | undefined>();

function clickHouseStateLayout(info: AggregateFunctionInfo): ClickHouseStateLayout | undefined {
  if (stateLayoutCache.has(info)) return stateLayoutCache.get(info);
  const layout = createClickHouseStateLayout(info);
  stateLayoutCache.set(info, layout);
  return layout;
}

function bitmapLayoutForAggregate(operation: BitmapAggregateOperation, types: readonly DataType[]): BitmapIntegerLayout {
  const type = operation === 'build' ? types[0] : aggregateFunctionInfo(types[0] ?? '')?.argumentTypes[0];
  const layout = type === undefined ? undefined : bitmapIntegerLayout(uniqExactArgumentType(type));
  if (layout === undefined) throw new Error('groupBitmap expects a native integer');
  return layout;
}

function vectorLayoutForAggregate(types: readonly DataType[]): { readonly index: string; readonly value: string } {
  const [index, value] = types.map(uniqExactArgumentType);
  if (index === undefined || value === undefined) throw new Error('groupNumericIndexedVector expects two arguments');
  return { index, value };
}

function createClickHouseStateLayout(info: AggregateFunctionInfo): ClickHouseStateLayout | undefined {
  const conditional = conditionalAggregateBase(info.functionName);
  if (conditional !== undefined) {
    const argumentTypes = info.argumentTypes.slice(0, -1).map((type) =>
      type.startsWith('Nullable(') ? type.slice('Nullable('.length, -1) as DataType : type);
    return clickHouseStateLayout({ functionName: conditional, argumentTypes,
      ...(info.version === undefined ? {} : { version: info.version }),
      ...(info.parameters === undefined ? {} : { parameters: info.parameters }) });
  }
  if (info.argumentTypes.some((type) => type.startsWith('Nullable('))) {
    const argumentTypes = info.argumentTypes.map((type) =>
      type.startsWith('Nullable(') ? type.slice('Nullable('.length, -1) as DataType : type);
    return clickHouseStateLayout({ functionName: info.functionName, argumentTypes,
      ...(info.version === undefined ? {} : { version: info.version }), ...(info.parameters === undefined ? {} : { parameters: info.parameters }) });
  }
  if (info.functionName === 'count' || info.functionName === 'countif') return { kind: 'count' };
  const legacyMap = legacyMapConfig(info);
  if (legacyMap !== undefined) return { kind: 'legacyMap', config: legacyMap };
  const argumentType = info.argumentTypes[0];
  if (argumentType === undefined) return undefined;
  if (info.functionName === 'avgweighted') {
    const kind = info.argumentTypes[1] === undefined ? undefined : weightedAverageKind(info.argumentTypes[1]);
    return kind === undefined ? undefined : { kind: 'weightedAvg', numeric: { kind, width: 8 } };
  }
  if (info.functionName === 'grouparraymovingavg' || info.functionName === 'grouparraymovingsum') {
    return { kind: 'movingArray', numeric: movingArrayNumericLayout(info.functionName, argumentType) };
  }
  if (info.functionName === 'grouparrayinsertat') return { kind: 'insertArray', elementType: uniqExactArgumentType(argumentType) };
  if (info.functionName === 'groupconcat') return { kind: 'groupConcat', limited: groupConcatLimited(info.parameters) };
  if (info.functionName === 'retention') return { kind: 'retention' };
  const bitmap = bitmapAggregateOperation(info.functionName);
  if (bitmap !== undefined) return { kind: 'bitmap', layout: bitmapLayoutForAggregate(bitmap, info.argumentTypes), operation: bitmap };
  if (info.functionName === 'groupnumericindexedvector') return { kind: 'numericIndexedVector', ...vectorLayoutForAggregate(info.argumentTypes) };
  if (isMasksFunction(info.functionName)) return { kind: 'timeSeriesMasks', name: info.functionName };
  if (info.functionName === 'windowfunnel') return { kind: 'windowFunnel', width: windowFunnelTimestampWidth(argumentType)!,
    ...windowFunnelModes(info.parameters), steps: info.argumentTypes.length - 1 };
  if (isSequenceFunction(info.functionName)) return { kind: 'sequence', ...sequenceTimestampLayout(argumentType)! };
  if (info.functionName === 'grouparraysorted') {
    const elementType = uniqExactArgumentType(argumentType);
    const width = sortedArrayNumericWidth(elementType);
    return { kind: 'sortedArray', config: { elementType, limit: Number(info.parameters?.[0]),
      ...(width === undefined ? {} : { width }) } };
  }
  if (/^(?:sum|min|max|avg|sumwithoverflow)map$/.test(info.functionName)) {
    return { kind: 'map', config: mapAggregateConfig(info.functionName, argumentType) };
  }
  if (info.functionName === 'topk' || info.functionName === 'topkweighted') {
    return { kind: 'spaceSaving', config: spaceSavingConfig(info.argumentTypes, info.parameters) };
  }
  if (info.functionName === 'sumkahan') {
    if (decimalTypeInfo(uniqExactArgumentType(argumentType)) === undefined) return { kind: 'kahan' };
    const numeric = numericStateLayout(argumentType, false);
    return numeric === undefined ? undefined : { kind: 'sum', numeric };
  }
  if (info.functionName === 'sumwithoverflow' || /^groupbit(?:and|or|xor)$/.test(info.functionName)) return { kind: 'sum', numeric: overflowLayout(argumentType) };
  if (info.functionName === 'sumcount') {
    const numeric = numericStateLayout(argumentType, false);
    return numeric === undefined ? undefined : { kind: 'avg', numeric };
  }
  if (isDDQuantileFunction(info.functionName)) return { kind: 'dd' };
  if (isBFloat16QuantileFunction(info.functionName)) return { kind: 'bfloatQuantile' };
  if (isPrometheusHistogramQuantileFunction(info.functionName)) return { kind: 'prometheusHistogram',
    boundWidth: baseDataType(argumentType) === 'Float32' ? 4 : 8,
    floatingCount: /^Float(?:32|64)$/.test(baseDataType(info.argumentTypes[1]!)) };
  if (isGKQuantileFunction(info.functionName)) {
    const valueType = uniqExactArgumentType(argumentType);
    return { kind: 'gk', valueType, width: quantileGKValueWidth(valueType) };
  }
  if (isDeterministicQuantileFunction(info.functionName)) {
    const numeric = singleValueStateLayout(uniqExactArgumentType(argumentType));
    return numeric === undefined || numeric.kind === 'string' ? undefined : { kind: 'deterministic', numeric };
  }
  if (isTimingQuantileFunction(info.functionName)) return { kind: 'timing' };
  if (isTDigestQuantileFunction(info.functionName)) return { kind: 'tdigest' };
  if (isReservoirQuantileFunction(info.functionName)) {
    const numeric = singleValueStateLayout(uniqExactArgumentType(argumentType));
    return numeric === undefined || numeric.kind === 'string' ? undefined : { kind: 'quantileReservoir', numeric };
  }
  if (info.functionName === 'simplelinearregression') return { kind: 'simpleLinearRegression' };
  if (isTimeSeriesGridFunction(info.functionName)) return { kind: 'timeSeriesGrid',
    layout: timeSeriesGridLayout(info.functionName, info.argumentTypes, info.parameters)! };
  if (isTimeSeriesSamplesFunction(info.functionName)) return { kind: 'timeSeriesSamples',
    layout: timeSeriesSamplesLayout(info.functionName, info.argumentTypes)! };
  if (isBivariateStatisticFunction(info.functionName)) {
    const correlation = info.functionName.startsWith('corr');
    return info.functionName.endsWith('stable') ? { kind: 'bivariateStable', correlation }
      : { kind: 'bivariate', width: bivariateFloat32(info.argumentTypes) ? 4 : 8, correlation };
  }
  if (isVarianceFunction(info.functionName)) return info.functionName.endsWith('stable')
    ? { kind: 'varianceStable' } : { kind: 'variance', width: varianceFloat32(argumentType) ? 4 : 8 };
  if (info.functionName === 'anyheavy') {
    const value = singleValueStateLayout(argumentType);
    return { kind: 'heavy', type: argumentType, ...(value === undefined ? {} : { value }) };
  }
  if (['min', 'max', 'any', 'anylast'].includes(info.functionName)) {
    const singleValue = singleValueStateLayout(argumentType);
    if (singleValue !== undefined) return { kind: 'single', value: singleValue };
    if (isArrayDataType(argumentType) || isTupleDataType(argumentType) || isMapDataType(argumentType) ||
        isVariantDataType(argumentType) || isJsonDataType(argumentType) || argumentType === 'Dynamic') {
      return { kind: 'single', value: { kind: 'generic', type: argumentType } };
    }
    const base = baseDataType(argumentType);
    const width = base === 'UUID' || base === 'IPv6' ? 16 : base === 'IPv4' ? 4
      : base === 'Enum8' ? 1 : base === 'Enum16' ? 2 : isFixedStringDataType(base) ? fixedStringLength(base) : undefined;
    return width === undefined ? { kind: 'single', value: { kind: 'generic', type: argumentType } }
      : { kind: 'singleSerialized', type: argumentType, width };
  }
  if (['argmin', 'argmax', 'argandmin', 'argandmax'].includes(info.functionName)) {
    if (info.argumentTypes.length !== 2) return undefined;
    const result = singleValueStateLayout(argumentType) ?? { kind: 'generic' as const, type: argumentType };
    const comparisonType = info.argumentTypes[1];
    const comparison = comparisonType === undefined ? undefined :
      singleValueStateLayout(comparisonType) ?? { kind: 'generic' as const, type: comparisonType };
    return comparison === undefined
      ? undefined
      : { kind: 'argMinMax', result, comparison };
  }
  if (info.functionName === 'grouparrayarray') {
    if (!isArrayDataType(argumentType)) return undefined;
    const element = groupArrayElementStateLayout(arrayElementDataType(argumentType));
    return element === undefined ? undefined : { kind: 'groupArray', element };
  }
  if (info.functionName === 'grouparray' || info.functionName === 'grouparraylast' || info.functionName === 'groupuniqarray') {
    const element = groupArrayElementStateLayout(argumentType);
    return element === undefined
      ? undefined
      : info.functionName === 'groupuniqarray' ? { kind: 'groupUniqArray', element }
        : { kind: 'groupArray', element, ...(info.functionName === 'grouparraylast' ? { last: true } : {}) };
  }
  if (isWeightedQuantileFunction(info.functionName)) {
    const numeric = singleValueStateLayout(argumentType);
    return numeric === undefined || numeric.kind === 'string' ? undefined : { kind: 'weightedQuantileExact', numeric };
  }
  if (isExactQuantileFunction(info.functionName)) {
    const numeric = singleValueStateLayout(argumentType);
    return numeric === undefined || numeric.kind === 'string' ? undefined : { kind: 'quantileExact', numeric };
  }
  if (info.functionName === 'uniqhll12') return { kind: 'uniqHll', keyWidth: uniqHllKeyWidth(info.argumentTypes) };
  if (info.functionName === 'uniqcombined' || info.functionName === 'uniqcombined64') {
    return { kind: 'combined', config: combinedConfig(info.functionName, info.argumentTypes, info.parameters) };
  }
  if (info.functionName === 'uniqupto') return { kind: 'uniqUpTo', keyWidth: uniqUpToKeyWidth(info.argumentTypes),
    threshold: uniqUpToThreshold(info.parameters) };
  if (info.functionName === 'uniq') return { kind: 'uniq' };
  if (info.functionName === 'uniqexact') {
    const element = uniqExactElementStateLayout(info.argumentTypes);
    return element === undefined ? undefined : { kind: 'uniqExact', element };
  }
  const numeric = numericStateLayout(argumentType, info.functionName === 'avg' || info.functionName === 'avgif');
  if (numeric === undefined) return undefined;
  if (info.functionName === 'sum' || info.functionName === 'sumif') return { kind: 'sum', numeric };
  if (info.functionName === 'avg' || info.functionName === 'avgif') return { kind: 'avg', numeric };
  return undefined;
}

function groupArrayElementStateLayout(argumentType: DataType): GroupArrayElementStateLayout | undefined {
  const type = uniqExactArgumentType(argumentType);
  if (!supportsUniqExactHashType(type)) return undefined;
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type) ||
      isVariantDataType(type) || isJsonDataType(type) || type === 'Dynamic') return { kind: 'serialized', type };
  const base = baseDataType(type);
  if (base === 'String') return { kind: 'string' };
  if (base === 'IPv4') return { kind: 'address', type: base, width: 4 };
  if (base === 'Enum8' || base === 'Enum16') return { kind: 'enum', type, width: base === 'Enum8' ? 1 : 2 };
  if (base === 'UUID' || base === 'IPv6' || base === 'Date32' || base === 'DateTime64' ||
      base === 'Time' || base === 'Time64' ||
      isFixedStringDataType(base) || decimalTypeInfo(type) !== undefined) return { kind: 'serialized', type };
  const numeric = singleValueStateLayout(type);
  return numeric === undefined || numeric.kind === 'string' ? undefined : numeric;
}

function uniqExactArgumentType(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) return uniqExactArgumentType(lowCardinalityElementDataType(type));
  if (type.startsWith('Nullable(')) return uniqExactArgumentType(type.slice('Nullable('.length, -1) as DataType);
  return type;
}

function uniqExactElementStateLayout(types: readonly DataType[]): UniqExactElementStateLayout | undefined {
  if (types.length === 0 || !types.every(supportsUniqExactHashType)) return undefined;
  if (types.length !== 1) return { kind: 'hash128', width: 16 };
  const type = uniqExactArgumentType(types[0]!);
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type)) return { kind: 'hash128', width: 16 };
  const base = baseDataType(type);
  if (base === 'UUID' || base === 'IPv4') return { kind: 'address', type: base, width: base === 'UUID' ? 16 : 4 };
  if (base === 'Enum8' || base === 'Enum16') return { kind: 'signed', width: base === 'Enum8' ? 1 : 2 };
  if (![
    'UInt8', 'UInt16', 'UInt32', 'UInt64', 'Int8', 'Int16', 'Int32', 'Int64',
    'UInt128', 'UInt256', 'UInt512', 'Int128', 'Int256', 'Int512',
    'Float32', 'Float64', 'BFloat16', 'Bool', 'Date', 'Date32', 'DateTime',
  ].includes(base)) return { kind: 'hash128', width: 16 };
  const numeric = singleValueStateLayout(type);
  return numeric === undefined || numeric.kind === 'string' ? undefined : numeric;
}

function supportsUniqExactHashType(type: DataType): boolean {
  if (isLowCardinalityDataType(type)) return supportsUniqExactHashType(lowCardinalityElementDataType(type));
  if (type.startsWith('Nullable(')) return supportsUniqExactHashType(type.slice('Nullable('.length, -1) as DataType);
  if (isArrayDataType(type)) return supportsUniqExactHashType(arrayElementDataType(type));
  if (isTupleDataType(type)) return tupleFields(type).every((field) => supportsUniqExactHashType(field.type));
  if (isMapDataType(type)) return mapKeyValueDataTypes(type).every(supportsUniqExactHashType);
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) return true;
  const base = baseDataType(type);
  return base === 'UUID' || base === 'IPv4' || base === 'IPv6' || base === 'Enum8' || base === 'Enum16' ||
    isFixedStringDataType(base) || singleValueStateLayout(type) !== undefined;
}

function encodeUniqExactKey(
  layout: UniqExactElementStateLayout,
  argumentTypes: readonly DataType[],
  tuple: readonly unknown[],
): Buffer {
  if (layout.kind === 'hash128' && tuple.length === 1 && tuple[0] instanceof UniqExactHashKey) {
    return tuple[0].bytes;
  }
  const types = argumentTypes;
  if (tuple.length !== types.length) throw new Error('AggregateFunction uniqExact state has an invalid key');
  const type = types[0]!;
  const scalar = uniqExactArgumentType(type);
  const base = isArrayDataType(scalar) ? undefined : baseDataType(scalar);
  if (layout.kind === 'address') return encodeAddressValue(layout.type, tuple[0]);
  if (layout.kind !== 'hash128') {
    const value = base === 'Enum8' || base === 'Enum16' ? enumCodeForValue(scalar, tuple[0]) : tuple[0];
    return encodeNumericState(layout, value);
  }
  if (types.length === 1 && base === 'String') {
    if (tuple[0] instanceof Uint8Array) return sipHash128(tuple[0]);
    if (typeof tuple[0] !== 'string') throw new Error('AggregateFunction uniqExact String state requires a string');
    return sipHash128(Buffer.from(tuple[0], 'utf8'));
  }
  if (types.length === 1 && (base === 'IPv6' || base !== undefined && isFixedStringDataType(base))) {
    return sipHash128(uniqExactScalarBytes(scalar, tuple[0]));
  }
  return sipHash128(Buffer.concat(types.flatMap((item, index) =>
    aggregateHashValueParts(uniqExactArgumentType(item), tuple[index]))));
}

export function aggregateHashValueParts(type: DataType, value: unknown): Buffer[] {
  if (isLowCardinalityDataType(type)) return aggregateHashValueParts(lowCardinalityElementDataType(type), value);
  if (type === 'Dynamic') {
    const dynamic = isDynamicValue(value) ? value : decodeRowBinaryDynamicValue(encodeRowBinaryDynamicValue(value));
    if (dynamic.type === 'Nothing') return [Buffer.from([255])];
    return [Buffer.from(dynamic.type), ...aggregateHashValueParts(dynamic.type as DataType, dynamic.value)];
  }
  if (isVariantDataType(type)) {
    if (value === null) return [Buffer.from([255])];
    if (!isDynamicValue(value)) throw new Error(`Invalid ${type} aggregate value`);
    const variants = variantDataTypes(type);
    const index = variants.indexOf(value.type as DataType);
    if (index < 0) throw new Error(`Invalid ${type} aggregate value`);
    return [Buffer.from([index]), ...aggregateHashValueParts(variants[index]!, value.value)];
  }
  if (isJsonDataType(type)) {
    const options = parseJsonDataTypeOptions(type);
    if (options === undefined) throw new Error(`Invalid ${type} aggregate value`);
    const row = encodeRowBinaryValue(type, value);
    const count = decodeAggregateFunctionVarUInt(row);
    if (count.value > BigInt(MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized aggregate JSON value');
    const hints = new Map(options.typedPaths.map((hint) => [hint.path, hint.type as DataType]));
    const typed = new Map<string, Buffer[]>();
    const dynamic: { path: Buffer; parts: Buffer[] }[] = [];
    let offset = count.byteLength;
    for (let index = 0; index < Number(count.value); index++) {
      const size = decodeAggregateFunctionVarUInt(row, offset);
      offset += size.byteLength;
      if (size.value > BigInt(row.length - offset)) throw new Error('Invalid aggregate JSON path');
      const path = row.subarray(offset, offset + Number(size.value));
      offset += path.length;
      const name = path.toString('utf8');
      const hint = hints.get(name);
      const decoded = decodeRowBinaryValue(hint ?? 'Dynamic', row, offset);
      const parts = aggregateHashValueParts(hint ?? 'Dynamic', decoded.value);
      if (hint === undefined) dynamic.push({ path, parts });
      else typed.set(name, parts);
      offset = decoded.nextOffset;
    }
    if (offset !== row.length || typed.size !== hints.size) throw new Error('Invalid aggregate JSON value');
    const parts: Buffer[] = [];
    for (const name of [...hints.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) parts.push(...typed.get(name)!);
    for (const entry of dynamic.sort((a, b) => Buffer.compare(a.path, b.path))) parts.push(entry.path, ...entry.parts);
    return parts;
  }
  if (type.startsWith('Nullable(')) {
    return value === null ? [Buffer.from([1])] :
      [Buffer.from([0]), ...aggregateHashValueParts(type.slice(9, -1) as DataType, value)];
  }
  if (isArrayDataType(type) || isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`Invalid ${type} aggregate value`);
    const parts = [aggregateArenaSize(value.length)];
    if (isArrayDataType(type)) {
      const element = arrayElementDataType(type);
      for (const item of value) parts.push(...aggregateHashValueParts(element, item));
    } else {
      const [key, item] = mapKeyValueDataTypes(type);
      for (const pair of value) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error(`Invalid ${type} aggregate value`);
        parts.push(...aggregateHashValueParts(key, pair[0]), ...aggregateHashValueParts(item, pair[1]));
      }
    }
    return parts;
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    if (!Array.isArray(value) || value.length !== fields.length) throw new Error(`Invalid ${type} aggregate value`);
    return fields.flatMap((field, index) => aggregateHashValueParts(field.type, value[index]));
  }
  return aggregateColumnValueParts(type, value);
}

export function aggregateColumnValueParts(type: DataType, value: unknown): Buffer[] {
  if (isLowCardinalityDataType(type)) return aggregateColumnValueParts(lowCardinalityElementDataType(type), value);
  if (type === 'Dynamic') {
    if (value === null || isDynamicValue(value) && value.type === 'Nothing') return [Buffer.from([1])];
    const encoded = encodeRowBinaryDynamicValue(value);
    return [Buffer.from([0]), aggregateArenaSize(encoded.length), encoded];
  }
  if (isVariantDataType(type)) {
    if (value === null) return [Buffer.from([255])];
    if (!isDynamicValue(value)) throw new Error(`Invalid ${type} aggregate value`);
    const variants = variantDataTypes(type);
    const index = variants.indexOf(value.type as DataType);
    if (index < 0) throw new Error(`Invalid ${type} aggregate value`);
    return [Buffer.from([index]), ...aggregateColumnValueParts(variants[index]!, value.value)];
  }
  if (isJsonDataType(type)) return encodeAggregateJsonValue(type, value);
  if (type.startsWith('Nullable(')) {
    if (value === null) return [Buffer.from([1])];
    return [Buffer.from([0]), ...aggregateColumnValueParts(type.slice('Nullable('.length, -1) as DataType, value)];
  }
  if (isArrayDataType(type) || isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error(`AggregateFunction uniqExact requires an array for ${type}`);
    const size = Buffer.allocUnsafe(8);
    size.writeBigUInt64LE(BigInt(value.length));
    if (isArrayDataType(type)) {
      const element = arrayElementDataType(type);
      return [size, ...value.flatMap((item) => aggregateColumnValueParts(element, item))];
    }
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return [size, ...value.flatMap((entry: unknown) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error(`Invalid ${type} key/value pair`);
      return [...aggregateColumnValueParts(keyType, entry[0]), ...aggregateColumnValueParts(valueType, entry[1])];
    })];
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    if (!Array.isArray(value) || value.length !== fields.length) throw new Error(`Invalid ${type} tuple`);
    return fields.flatMap((field, index) => aggregateColumnValueParts(field.type, value[index]));
  }
  if (baseDataType(type) === 'String') {
    if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new Error('AggregateFunction requires a string');
    const bytes = Buffer.from(value);
    const size = Buffer.allocUnsafe(8);
    size.writeBigUInt64LE(BigInt(bytes.length + 1));
    return [size, bytes, Buffer.from([0])];
  }
  return [uniqExactScalarBytes(type, value)];
}

function aggregateArenaSize(size: number): Buffer {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeBigUInt64LE(BigInt(size));
  return bytes;
}

function encodeAggregateJsonValue(type: DataType, value: unknown): Buffer[] {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error(`Invalid ${type} aggregate value`);
  const row = encodeRowBinaryValue(type, value);
  const count = decodeAggregateFunctionVarUInt(row, 0);
  const hints = new Map(options.typedPaths.map((hint) => [hint.path, hint.type as DataType]));
  const typed = new Map<string, Buffer[]>();
  const dynamic: { path: Buffer; value: Buffer }[] = [];
  let offset = count.byteLength;
  if (count.value > BigInt(MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized aggregate JSON value');
  for (let index = 0; index < Number(count.value); index++) {
    const size = decodeAggregateFunctionVarUInt(row, offset);
    offset += size.byteLength;
    if (size.value > BigInt(row.length - offset)) throw new Error('Invalid aggregate JSON path');
    const path = row.subarray(offset, offset + Number(size.value));
    offset += path.length;
    const name = path.toString('utf8');
    const hint = hints.get(name);
    const decoded = decodeRowBinaryValue(hint ?? 'Dynamic', row, offset);
    if (hint === undefined) dynamic.push({ path, value: row.subarray(offset, decoded.nextOffset) });
    else typed.set(name, aggregateColumnValueParts(hint, decoded.value));
    offset = decoded.nextOffset;
  }
  if (offset !== row.length || typed.size !== hints.size) throw new Error('Invalid aggregate JSON value');
  const parts: Buffer[] = [];
  for (const name of [...hints.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) parts.push(...typed.get(name)!);
  parts.push(aggregateArenaSize(dynamic.length));
  for (const entry of dynamic.sort((a, b) => Buffer.compare(a.path, b.path))) {
    parts.push(aggregateArenaSize(entry.path.length), entry.path, aggregateArenaSize(entry.value.length), entry.value);
  }
  return parts;
}

export function distinctNumericWidth(types: readonly DataType[]): number | undefined {
  if (types.length !== 1) return undefined;
  const type = types[0]!;
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type) || type.startsWith('Nullable(')) return undefined;
  const base = baseDataType(type);
  if (base === 'Enum8' || base === 'Enum16') return base === 'Enum8' ? 1 : 2;
  if (!/^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|BFloat16|Bool)$/.test(base)) return undefined;
  const layout = singleValueStateLayout(type);
  return layout === undefined || layout.kind === 'string' ? undefined : layout.width;
}

function distinctPlainType(type: DataType): boolean {
  if (isLowCardinalityDataType(type)) return distinctPlainType(lowCardinalityElementDataType(type));
  if (type.startsWith('Nullable(') || isTupleDataType(type) || isMapDataType(type) || isJsonDataType(type) ||
      isVariantDataType(type) || type === 'Dynamic') return false;
  if (isArrayDataType(type)) return distinctFixedType(arrayElementDataType(type));
  return distinctFixedType(type) || baseDataType(type) === 'String';
}

function distinctFixedType(type: DataType): boolean {
  if (isLowCardinalityDataType(type)) return distinctFixedType(lowCardinalityElementDataType(type));
  if (type.startsWith('Nullable(') || isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type) ||
      isJsonDataType(type) || isVariantDataType(type) || type === 'Dynamic') return false;
  const base = baseDataType(type);
  return base === 'UUID' || base === 'IPv4' || base === 'IPv6' || base === 'Enum8' || base === 'Enum16' ||
    isFixedStringDataType(base) || decimalTypeInfo(type) !== undefined ||
    (singleValueStateLayout(type)?.kind ?? 'string') !== 'string';
}

export function encodeDistinctKey(types: readonly DataType[], row: readonly unknown[]): Buffer {
  if (types.length !== row.length) throw new Error('Invalid distinct aggregate argument count');
  const type = types[0];
  if (types.length === 1 && type !== undefined && distinctPlainType(type)) {
    const value = row[0];
    if (baseDataType(isArrayDataType(type) ? arrayElementDataType(type) : type) === 'String' && !isArrayDataType(type)) {
      if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new Error('Invalid distinct String value');
      return Buffer.from(value);
    }
    if (isArrayDataType(type)) {
      if (!Array.isArray(value)) throw new Error('Invalid distinct Array value');
      return Buffer.concat(value.map((item: ColumnValue) => encodeNativeValue(arrayElementDataType(type), item)));
    }
    return encodeNativeValue(type, value as ColumnValue);
  }
  return Buffer.concat(types.flatMap((item, index) => aggregateColumnValueParts(item, row[index])));
}

export function decodeDistinctKey(types: readonly DataType[], key: Buffer): readonly unknown[] {
  const type = types[0];
  if (types.length === 1 && type !== undefined && distinctPlainType(type)) {
    if (baseDataType(isArrayDataType(type) ? arrayElementDataType(type) : type) === 'String' && !isArrayDataType(type)) {
      return [decodeByteString(key)];
    }
    if (isArrayDataType(type)) {
      const values: ColumnValue[] = [];
      let offset = 0;
      while (offset < key.length) {
        const decoded = decodeNativeValue(arrayElementDataType(type), key, offset);
        if (decoded.nextOffset <= offset) throw new Error('Invalid distinct Array element');
        values.push(decoded.value);
        offset = decoded.nextOffset;
      }
      return [values];
    }
    const decoded = decodeNativeValue(type, key);
    if (decoded.nextOffset !== key.length) throw new Error('Invalid distinct aggregate key length');
    return [decoded.value];
  }
  let offset = 0;
  const row = types.map((item) => {
    const decoded = decodeAggregateColumnValue(item, key, offset, key.length);
    offset = decoded.nextOffset;
    return decoded.value;
  });
  if (offset !== key.length) throw new Error('Invalid distinct aggregate key length');
  return row;
}

function encodeDistinctHistory(types: readonly DataType[], keys: readonly Buffer[]): Buffer {
  if (keys.length > MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS) throw new Error('Oversized distinct aggregate state');
  const width = distinctNumericWidth(types);
  const parts = [encodeAggregateFunctionVarUInt(BigInt(keys.length))];
  for (const key of distinctKeysInHashOrder(keys, width === undefined ? undefined : baseDataType(types[0]!))) {
    if (width !== undefined && key.length !== width) throw new Error('Invalid distinct numeric key width');
    if (width === undefined) parts.push(encodeAggregateFunctionVarUInt(BigInt(key.length)));
    parts.push(key);
  }
  return Buffer.concat(parts);
}

function readDistinctHistory(types: readonly DataType[], bytes: Uint8Array, offset = 0): {
  entries: Map<string, { key: Buffer; row: readonly unknown[] }>; byteLength: number;
} {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = decodeAggregateFunctionVarUInt(data, offset);
  if (count.value > BigInt(MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS)) throw new Error('Oversized distinct aggregate state');
  const width = distinctNumericWidth(types);
  const entries = new Map<string, { key: Buffer; row: readonly unknown[] }>();
  let cursor = offset + count.byteLength;
  for (let index = 0; index < Number(count.value); index++) {
    let length = width;
    if (length === undefined) {
      const size = decodeAggregateFunctionVarUInt(data, cursor);
      if (size.value > 0x00ff_ffffn) throw new Error('Oversized distinct aggregate key');
      length = Number(size.value);
      cursor += size.byteLength;
    }
    if (cursor + length > data.length) throw new Error('Incomplete distinct aggregate state');
    const key = data.subarray(cursor, cursor + length);
    const id = key.toString('hex');
    if (entries.has(id)) throw new Error('Duplicate distinct aggregate key');
    entries.set(id, { key, row: decodeDistinctKey(types, key) });
    cursor += length;
  }
  return { entries, byteLength: cursor - offset };
}

function distinctHistory(plan: Extract<AggregateCombinatorStatePlan, { kind: 'distinct' }>, value: unknown):
  ReturnType<typeof readDistinctHistory> {
  if (!(value instanceof Uint8Array)) throw new Error('AggregateFunction requires opaque state bytes');
  const result = readDistinctHistory(aggregateFunctionInfo(plan.nestedType)!.argumentTypes, value);
  if (result.byteLength !== value.byteLength) throw new Error('Distinct aggregate state has trailing bytes');
  return result;
}

function uniqUpToThreshold(parameters?: readonly AggregateFunctionParameter[]): number {
  return Math.floor(Number(parameters?.[0] ?? 5));
}

function uniqUpToKeyWidth(types: readonly DataType[]): number {
  if (types.length !== 1) return 8;
  const type = uniqExactArgumentType(types[0]!);
  if (isArrayDataType(type) || isMapDataType(type) || isTupleDataType(type)) return 8;
  const base = baseDataType(type);
  if (base === 'UUID' || base === 'Int128') return 16;
  if (base === 'Enum8' || base === 'Enum16') return base === 'Enum8' ? 1 : 2;
  if (/^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|BFloat16|Bool|Date|Date32|DateTime)$/.test(base)) {
    const layout = singleValueStateLayout(type);
    if (layout !== undefined && layout.kind !== 'string') return layout.width;
  }
  return 8;
}

function uniqUpToKey(types: readonly DataType[], values: readonly unknown[]): Buffer {
  const key = Buffer.alloc(uniqUpToKeyWidth(types));
  const type = types.length === 1 ? uniqExactArgumentType(types[0]!) : undefined;
  if (type !== undefined && (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type))) {
    key.writeBigUInt64LE(hashUniqValues(types, values));
    return key;
  }
  const scalar = type !== undefined && !isArrayDataType(type) && !isMapDataType(type) && !isTupleDataType(type);
  if (scalar) {
    const base = baseDataType(type);
    if (base === 'String') {
      if (typeof values[0] !== 'string') throw new Error('Invalid uniqUpTo string');
      key.writeBigUInt64LE(cityHash64(Buffer.from(values[0])));
      return key;
    }
    const raw = uniqExactScalarBytes(type, values[0]);
    if (base === 'UUID' || base === 'Int128' || /^(?:U?Int(?:8|16|32|64)|Float(?:32|64)|BFloat16|Bool|Date|Date32|DateTime|Enum8|Enum16)$/.test(base)) return raw;
    if (base === 'UInt128' || base === 'UInt256' || base === 'Int256') {
      const hash = sipHash128(raw);
      key.writeBigUInt64LE(hash.readBigUInt64LE(0) ^ hash.readBigUInt64LE(8));
      return key;
    }
    key.writeBigUInt64LE(cityHash64(raw));
    return key;
  }
  key.writeBigUInt64LE(hashUniqValues(types, values));
  return key;
}

function insertUniqUpTo(state: AggregateState, key: Buffer, threshold: number, types: readonly DataType[]): void {
  if (state.overflow === true) return;
  const keys = state.keys as Buffer[];
  const type = types.length === 1 ? uniqExactArgumentType(types[0]!) : undefined;
  const base = type === undefined || isArrayDataType(type) || isMapDataType(type) || isTupleDataType(type) ? '' : baseDataType(type);
  const equal = base === 'BFloat16' ? (a: Buffer, b: Buffer) => bfloat16Value(a.readUInt16LE()) === bfloat16Value(b.readUInt16LE())
    : base === 'Float32' ? (a: Buffer, b: Buffer) => a.readFloatLE() === b.readFloatLE()
    : base === 'Float64' ? (a: Buffer, b: Buffer) => a.readDoubleLE() === b.readDoubleLE()
      : (a: Buffer, b: Buffer) => a.equals(b);
  if (keys.some((existing) => equal(existing, key))) return;
  if (keys.length === threshold) { state.overflow = true; return; }
  keys.push(key);
}

function encodeUniqUpTo(state: AggregateState, threshold: number): Buffer {
  const keys = state.keys as Buffer[];
  return state.overflow === true ? Buffer.from([threshold + 1]) : Buffer.concat([Buffer.from([keys.length]), ...keys]);
}

function decodeUniqUpTo(bytes: Buffer, offset: number, keyWidth: number, threshold: number): { state: AggregateState; length: number } {
  const count = bytes[offset];
  if (count === undefined || count > threshold + 1) throw new Error('Invalid uniqUpTo state count');
  const length = count > threshold ? 1 : 1 + count * keyWidth;
  if (offset < 0 || offset + length > bytes.length) throw new Error('Incomplete uniqUpTo state');
  const keys = count > threshold ? [] : Array.from({ length: count }, (_, i) =>
    Buffer.from(bytes.subarray(offset + 1 + i * keyWidth, offset + 1 + (i + 1) * keyWidth)));
  return { state: { keys, overflow: count > threshold }, length };
}

function combinedConfig(name: string, types: readonly DataType[], parameters?: readonly AggregateFunctionParameter[]): CombinedConfig {
  const scalar = types.length === 1 ? uniqExactArgumentType(types[0]!) : undefined;
  const base = scalar === undefined || isArrayDataType(scalar) || isMapDataType(scalar) || isTupleDataType(scalar)
    ? undefined : baseDataType(scalar);
  const hashBits = name === 'uniqcombined64' || base === 'String' || base === 'IPv6' ||
    (base !== undefined && isFixedStringDataType(base)) ? 64 : 32;
  const keyBytes = hashBits === 64 ? 8 : 4;
  return { precision: Number(parameters?.[0] ?? 17), hashBits, keyBytes };
}

function combinedKey(types: readonly DataType[], values: readonly unknown[]): bigint {
  const type = uniqHllScalarType(types);
  if (type === undefined) return hashUniqValues(types, values);
  const base = baseDataType(type), value = values[0];
  if (base === 'String' || base === 'IPv6' || isFixedStringDataType(base)) {
    return cityHash64(base === 'String' && typeof value === 'string' ? Buffer.from(value) : uniqExactScalarBytes(type, value));
  }
  const bytes = uniqExactScalarBytes(type, value);
  if (base === 'UInt128') {
    const hash = sipHash128(bytes);
    return hash.readBigUInt64LE(0) ^ hash.readBigUInt64LE(8);
  }
  let word = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) word = (word << 8n) | BigInt(bytes[i]!);
  if (bytes.length > 8) {
    let folded = (word & MAX_UINT64) ^ ((word >> 64n) & MAX_UINT64);
    if (bytes.length >= 32) folded ^= (word >> 128n) & MAX_UINT64;
    if (bytes.length > 32) {
      folded = word & MAX_UINT64;
      for (let i = 1; i < bytes.length / 8; i++) folded = combineCityHash64(folded, (word >> BigInt(i * 64)) & MAX_UINT64);
    }
    return rawIntHash64(folded);
  }
  const signed = /^Int(?:8|16|32|64)$/.test(base) || base === 'Date32' || base === 'Enum8' || base === 'Enum16';
  return rawIntHash64(signed ? BigInt.asIntN(bytes.length * 8, word) : word);
}

function uniqHllScalarType(types: readonly DataType[]): DataType | undefined {
  if (types.length !== 1) return undefined;
  const type = uniqExactArgumentType(types[0]!);
  if (isArrayDataType(type) || isMapDataType(type) || isTupleDataType(type)) return undefined;
  const base = baseDataType(type);
  return /^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64)|BFloat16|Bool|Date|Date32|DateTime|String|UUID|IPv4|IPv6|Enum8|Enum16)$/.test(base) ||
    isFixedStringDataType(base) ? type : undefined;
}

function uniqHllTrivial(types: readonly DataType[]): boolean {
  return uniqHllScalarType(types) === undefined;
}

function uniqHllKeyWidth(types: readonly DataType[]): number {
  const type = uniqHllScalarType(types);
  if (type === undefined) return 8;
  const base = baseDataType(type);
  if (base === 'String' || base === 'UUID' || base === 'IPv6' || isFixedStringDataType(base)) return 8;
  if (base === 'IPv4') return 4;
  if (base === 'Enum8' || base === 'Enum16') return base === 'Enum8' ? 1 : 2;
  const layout = singleValueStateLayout(type);
  return layout === undefined || layout.kind === 'string' ? 8 : layout.width;
}

function uniqHllKey(types: readonly DataType[], values: readonly unknown[]): Buffer {
  const type = uniqHllScalarType(types);
  if (type === undefined) {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(hashUniqValues(types, values));
    return bytes;
  }
  const base = baseDataType(type), value = values[0];
  if (base === 'String' || base === 'IPv6' || isFixedStringDataType(base)) {
    const raw = base === 'String' && typeof value === 'string' ? Buffer.from(value) : uniqExactScalarBytes(type, value);
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(cityHash64(raw));
    return bytes;
  }
  const raw = uniqExactScalarBytes(type, value);
  if (base === 'UUID' || raw.length > 8) {
    let word = 0n;
    for (let i = raw.length - 1; i >= 0; i--) word = (word << 8n) | BigInt(raw[i]!);
    let folded = (word & MAX_UINT64) ^ ((word >> 64n) & MAX_UINT64);
    if (raw.length >= 32) folded ^= (word >> 128n) & MAX_UINT64;
    if (raw.length > 32) {
      folded = word & MAX_UINT64;
      for (let i = 1; i < raw.length / 8; i++) folded = combineCityHash64(folded, (word >> BigInt(i * 64)) & MAX_UINT64);
    }
    const bytes = Buffer.alloc(base === 'UUID' ? 8 : raw.length);
    bytes.writeBigUInt64LE(rawIntHash64(folded));
    return bytes;
  }
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
    let word = 0n;
    for (let i = raw.length - 1; i >= 0; i--) word = (word << 8n) | BigInt(raw[i]!);
    const bytes = Buffer.alloc(raw.length);
    if (base === 'BFloat16') bytes.writeUInt16LE(bfloat16Bits(Number(word)));
    else if (base === 'Float32') bytes.writeFloatLE(Number(word));
    else bytes.writeDoubleLE(Number(word));
    return bytes;
  }
  return raw;
}

export function hashUniqValues(types: readonly DataType[], values: readonly unknown[]): bigint {
  if (types.length === 1 && isTupleDataType(uniqExactArgumentType(types[0]!))) {
    const fields = tupleFields(uniqExactArgumentType(types[0]!));
    if (!Array.isArray(values[0])) throw new Error('Invalid uniq tuple');
    return hashUniqVariadic(fields.map((field) => field.type), values[0], true);
  }
  if (types.length !== 1) return hashUniqVariadic(types, values);
  const type = uniqExactArgumentType(types[0]!);
  const value = values[0];
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) {
    return sipHash128(Buffer.concat(aggregateHashValueParts(type, value))).readBigUInt64LE(0);
  }
  if (isArrayDataType(type) || isMapDataType(type)) return hashUniqVariadic([type], [value]);
  const base = baseDataType(type);
  if (base === 'String') {
    if (typeof value !== 'string') throw new Error('Invalid uniq string');
    return rawIntHash64(cityHash64(Buffer.from(value)));
  }
  const bytes = uniqExactScalarBytes(type, value);
  if (isFixedStringDataType(base) || base === 'IPv6') return rawIntHash64(cityHash64(bytes));
  if (decimalTypeInfo(type) !== undefined || base === 'DateTime64') return cityHash64(bytes);
  let word = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) word = (word << 8n) | BigInt(bytes[i]!);
  if (bytes.length <= 8) {
    const signed = /^Int(8|16|32|64)$/.test(base) || base === 'Date32' || base === 'Enum8' || base === 'Enum16';
    return rawIntHash64(signed ? BigInt.asIntN(bytes.length * 8, word) : word);
  }
  let folded = (word & MAX_UINT64) ^ ((word >> 64n) & MAX_UINT64);
  if (bytes.length >= 32) folded ^= (word >> 128n) & MAX_UINT64;
  if (bytes.length > 32) {
    folded = word & MAX_UINT64;
    for (let i = 1; i < bytes.length / 8; i++) folded = combineCityHash64(folded, (word >> BigInt(i * 64)) & MAX_UINT64);
  }
  return rawIntHash64(rawIntHash64(folded));
}

function hashUniqVariadic(types: readonly DataType[], values: readonly unknown[], nested = false): bigint {
  const normalized = nested ? types : types.map(uniqExactArgumentType);
  const contiguous = normalized.every(isUniqContiguousType);
  if (!contiguous) {
    const bytes = Buffer.concat(types.flatMap((type, index) => aggregateHashValueParts(type, values[index])));
    const hash = sipHash128(bytes);
    return hash.readBigUInt64LE(0);
  }
  let hash = 0n;
  normalized.forEach((type, index) => {
    const value = values[index];
    const bytes = uniqContiguousBytes(type, value);
    const part = cityHash64(bytes);
    hash = index === 0 ? part : combineCityHash64(part, hash);
  });
  return hash;
}

function isUniqContiguousType(type: DataType): boolean {
  if (type.startsWith('Nullable(') || isMapDataType(type) || isTupleDataType(type) ||
      type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) return false;
  if (isArrayDataType(type)) {
    const element = arrayElementDataType(type);
    return !isArrayDataType(element) && !isMapDataType(element) && !isTupleDataType(element) &&
      !element.startsWith('Nullable(') && baseDataType(element) !== 'String' && isUniqContiguousType(element);
  }
  return true;
}

function uniqContiguousBytes(type: DataType, value: unknown): Buffer {
  if (isArrayDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Invalid uniq array');
    const element = arrayElementDataType(type);
    return Buffer.concat(value.map((item) => uniqContiguousBytes(element, item)));
  }
  if (baseDataType(type) === 'String') {
    if (typeof value !== 'string') throw new Error('Invalid uniq string');
    return Buffer.from(value);
  }
  return uniqExactScalarBytes(type, value);
}

export function uniqExactScalarBytes(type: DataType, value: unknown): Buffer {
  const base = baseDataType(type);
  if (base === 'UUID' || base === 'IPv4' || base === 'IPv6') return encodeAddressValue(base, value);
  if (isFixedStringDataType(base)) return encodeFixedStringValue(base, value);
  if (base === 'Enum8' || base === 'Enum16') {
    return encodeNumericState({ kind: 'signed', width: base === 'Enum8' ? 1 : 2 }, enumCodeForValue(type, value));
  }
  const layout = singleValueStateLayout(type);
  if (layout === undefined || layout.kind === 'string') throw new Error(`Unsupported uniqExact key type ${type}`);
  return encodeNumericState(layout, value);
}

export function decodeAggregateColumnValue(
  type: DataType,
  bytes: Buffer,
  offset: number,
  end: number,
): { readonly value: unknown; readonly nextOffset: number } {
  if (isLowCardinalityDataType(type)) {
    return decodeAggregateColumnValue(lowCardinalityElementDataType(type), bytes, offset, end);
  }
  const requireBytes = (length: number): void => {
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > end) {
      throw new Error(`AggregateFunction ${type} element ended before its value was complete`);
    }
  };
  if (type === 'Dynamic') {
    requireBytes(1);
    if (bytes[offset] === 1) return { value: new DynamicValue('Nothing', null), nextOffset: offset + 1 };
    if (bytes[offset] !== 0) throw new Error('Invalid aggregate Dynamic flag');
    requireBytes(9);
    const size = bytes.readBigUInt64LE(offset + 1);
    if (size > BigInt(end - offset - 9)) throw new Error('Invalid aggregate Dynamic size');
    const nextOffset = offset + 9 + Number(size);
    return { value: decodeRowBinaryDynamicValue(bytes.subarray(offset + 9, nextOffset)), nextOffset };
  }
  if (isVariantDataType(type)) {
    requireBytes(1);
    const index = bytes[offset]!;
    if (index === 255) return { value: null, nextOffset: offset + 1 };
    const variant = variantDataTypes(type)[index];
    if (variant === undefined) throw new Error(`Invalid ${type} aggregate discriminator`);
    const decoded = decodeAggregateColumnValue(variant, bytes, offset + 1, end);
    return { value: new DynamicValue(variant, decoded.value), nextOffset: decoded.nextOffset };
  }
  if (isJsonDataType(type)) return decodeAggregateJsonValue(type, bytes, offset, end);
  if (type.startsWith('Nullable(')) {
    requireBytes(1);
    const flag = bytes[offset];
    if (flag === 1) return { value: null, nextOffset: offset + 1 };
    if (flag !== 0) throw new Error(`AggregateFunction ${type} element has an invalid nullable flag`);
    return decodeAggregateColumnValue(type.slice('Nullable('.length, -1) as DataType, bytes, offset + 1, end);
  }
  if (isArrayDataType(type) || isMapDataType(type)) {
    requireBytes(8);
    const count = bytes.readBigUInt64LE(offset);
    let cursor = offset + 8;
    if (count > BigInt(end - cursor) || count > BigInt(MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS)) {
      throw new Error(`AggregateFunction ${type} element has an invalid array size`);
    }
    const values = createFloatBitArray<unknown>();
    const elementTypes = isArrayDataType(type) ? [arrayElementDataType(type)] : mapKeyValueDataTypes(type);
    for (let index = 0; index < Number(count); index += 1) {
      const elements = createFloatBitArray<unknown>();
      for (const elementType of elementTypes) {
        const decoded = decodeAggregateColumnValue(elementType, bytes, cursor, end);
        elements.push(decoded.value);
        cursor = decoded.nextOffset;
      }
      values.push(isArrayDataType(type) ? elements[0] : elements);
    }
    return { value: values, nextOffset: cursor };
  }
  if (isTupleDataType(type)) {
    let cursor = offset;
    const values = mapPreservingFloatBits(tupleFields(type), (field) => {
      const decoded = decodeAggregateColumnValue(field.type, bytes, cursor, end);
      cursor = decoded.nextOffset;
      return decoded.value;
    });
    return { value: values, nextOffset: cursor };
  }
  const base = baseDataType(type);
  if (base === 'String') {
    requireBytes(8);
    const size = bytes.readBigUInt64LE(offset);
    if (size < 1n || size > BigInt(end - offset - 8)) throw new Error('AggregateFunction String element has an invalid size');
    const nextOffset = offset + 8 + Number(size);
    if (bytes[nextOffset - 1] !== 0) throw new Error('AggregateFunction String element has an invalid terminator');
    return { value: decodeByteString(bytes.subarray(offset + 8, nextOffset - 1)), nextOffset };
  }
  if (base === 'UUID' || base === 'IPv4' || base === 'IPv6') {
    requireBytes(base === 'IPv4' ? 4 : 16);
    return decodeAddressValue(base, bytes, offset);
  }
  if (isFixedStringDataType(base)) {
    const width = fixedStringLength(base);
    requireBytes(width);
    return { value: Buffer.from(bytes.subarray(offset, offset + width)), nextOffset: offset + width };
  }
  const layout = base === 'Enum8' || base === 'Enum16'
    ? { kind: 'signed' as const, width: base === 'Enum8' ? 1 : 2 }
    : singleValueStateLayout(type);
  if (layout === undefined || layout.kind === 'string') throw new Error(`Unsupported AggregateFunction element type ${type}`);
  requireBytes(layout.width);
  const value = decodeNumericState(layout, bytes, offset);
  const numberValue = typeof value === 'bigint' && layout.width <= 4 && decimalTypeInfo(type) === undefined
    ? Number(value) : value;
  if (base === 'Enum8' || base === 'Enum16') enumCodeForValue(type, numberValue);
  return { value: numberValue, nextOffset: offset + layout.width };
}

function decodeAggregateJsonValue(
  type: DataType, bytes: Buffer, offset: number, end: number,
): { readonly value: unknown; readonly nextOffset: number } {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error(`Invalid ${type} aggregate value`);
  const hints = [...options.typedPaths].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const typed: Buffer[] = [];
  let cursor = offset;
  for (const hint of hints) {
    const path = Buffer.from(hint.path);
    const decoded = decodeAggregateColumnValue(hint.type as DataType, bytes, cursor, end);
    typed.push(encodeAggregateFunctionVarUInt(BigInt(path.length)), path, encodeRowBinaryValue(hint.type as DataType, decoded.value));
    cursor = decoded.nextOffset;
  }
  const readSize = (): number => {
    if (cursor + 8 > end) throw new Error('Invalid aggregate JSON size');
    const size = bytes.readBigUInt64LE(cursor);
    cursor += 8;
    if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid aggregate JSON size');
    return Number(size);
  };
  const count = readSize();
  if (count > MAX_GROUP_UNIQ_ARRAY_STATE_ELEMENTS || count > Math.floor((end - cursor) / 16)) {
    throw new Error('Invalid aggregate JSON path count');
  }
  const dynamic: Buffer[] = [];
  const seen = new Set(hints.map((hint) => hint.path));
  for (let index = 0; index < count; index++) {
    const pathSize = readSize();
    if (pathSize > end - cursor) throw new Error('Invalid aggregate JSON path');
    const path = bytes.subarray(cursor, cursor + pathSize);
    cursor += pathSize;
    const name = path.toString('utf8');
    if (seen.has(name)) throw new Error('Duplicate aggregate JSON path');
    seen.add(name);
    const valueSize = readSize();
    if (valueSize > end - cursor) throw new Error('Invalid aggregate JSON value');
    dynamic.push(encodeAggregateFunctionVarUInt(BigInt(pathSize)), path, bytes.subarray(cursor, cursor + valueSize));
    cursor += valueSize;
  }
  const row = Buffer.concat([encodeAggregateFunctionVarUInt(BigInt(hints.length + count)), ...typed, ...dynamic]);
  const decoded = decodeRowBinaryValue(type, row);
  if (decoded.nextOffset !== row.length) throw new Error('Invalid aggregate JSON value');
  return { value: decoded.value, nextOffset: cursor };
}

export function singleValueStateLayout(type: DataType): SingleValueStateLayout | undefined {
  if (isLowCardinalityDataType(type) || type.startsWith('Nullable(')) return undefined;
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return { kind: 'signed', width: decimal.width / 8 };
  let base: ReturnType<typeof baseDataType>;
  try {
    base = baseDataType(type);
  } catch {
    return undefined;
  }
  if (base === 'String') return { kind: 'string' };
  if (base === 'UInt8' || base === 'Bool') return { kind: base === 'Bool' ? 'bool' : 'unsigned', width: 1 };
  if (base === 'UInt16' || base === 'Date') return { kind: 'unsigned', width: 2 };
  if (base === 'UInt32' || base === 'DateTime') return { kind: 'unsigned', width: 4 };
  if (base === 'UInt64') return { kind: 'unsigned', width: 8 };
  if (base === 'UInt128') return { kind: 'unsigned', width: 16 };
  if (base === 'UInt256') return { kind: 'unsigned', width: 32 };
  if (base === 'UInt512') return { kind: 'unsigned', width: 64 };
  if (base === 'Int8') return { kind: 'signed', width: 1 };
  if (base === 'Int16') return { kind: 'signed', width: 2 };
  if (base === 'Int32' || base === 'Date32' || base === 'Time') return { kind: 'signed', width: 4 };
  if (base === 'Int64' || base === 'DateTime64' || base === 'Time64') return { kind: 'signed', width: 8 };
  if (base === 'Int128') return { kind: 'signed', width: 16 };
  if (base === 'Int256') return { kind: 'signed', width: 32 };
  if (base === 'Int512') return { kind: 'signed', width: 64 };
  if (base === 'Float32') return { kind: 'float', width: 4 };
  if (base === 'BFloat16') return { kind: 'float', width: 2 };
  if (base === 'Float64') return { kind: 'float', width: 8 };
  return undefined;
}

function numericStateLayout(type: DataType, allowDateTypes: boolean): NumericStateLayout | undefined {
  let scalarType = type;
  while (isLowCardinalityDataType(scalarType)) scalarType = lowCardinalityElementDataType(scalarType);
  if (scalarType.startsWith('Nullable(')) scalarType = scalarType.slice('Nullable('.length, -1) as DataType;

  const decimal = decimalTypeInfo(scalarType);
  if (decimal !== undefined) return { kind: 'signed', width: Math.max(128, decimal.width) / 8 };
  let base: ReturnType<typeof baseDataType>;
  try {
    base = baseDataType(scalarType);
  } catch {
    return undefined;
  }
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') return { kind: 'float', width: 8 };
  if (base === 'Bool' || base === 'UInt8' || base === 'UInt16' || base === 'UInt32' || base === 'UInt64') {
    return { kind: 'unsigned', width: 8 };
  }
  if (base === 'UInt128') return { kind: 'unsigned', width: 16 };
  if (base === 'UInt256') return { kind: 'unsigned', width: 32 };
  if (base === 'UInt512') return { kind: 'unsigned', width: 64 };
  if (base === 'Int8' || base === 'Int16' || base === 'Int32' || base === 'Int64' ||
      base === 'Enum8' || base === 'Enum16') return { kind: 'signed', width: 8 };
  if (base === 'Int128') return { kind: 'signed', width: 16 };
  if (base === 'Int256') return { kind: 'signed', width: 32 };
  if (base === 'Int512') return { kind: 'signed', width: 64 };
  if (allowDateTypes) {
    if (base === 'Date' || base === 'DateTime') return { kind: 'unsigned', width: 8 };
    if (base === 'Date32' || base === 'Time') return { kind: 'signed', width: 8 };
    if (base === 'DateTime64' || base === 'Time64') return { kind: 'signed', width: 16 };
  }
  return undefined;
}

function movingArrayNumericLayout(name: string, type: DataType): NumericStateLayout {
  const resultType = movingArrayResultType(name, type);
  const layout = resultType === undefined ? undefined : numericStateLayout(resultType, false);
  if (layout === undefined) throw new Error(`Unsupported ${name} argument type ${type}`);
  return layout;
}

function movingArrayArithmetic(layout: NumericStateLayout, left: unknown, right: unknown, subtract: boolean): number | bigint {
  if (layout.kind === 'float') return subtract ? Number(left) - Number(right) : Number(left) + Number(right);
  const integer = (value: unknown): bigint => typeof value === 'boolean' ? BigInt(Number(value)) : toBigInt(value);
  const value = subtract ? integer(left) - integer(right) : integer(left) + integer(right);
  return layout.kind === 'unsigned' ? BigInt.asUintN(layout.width * 8, value) : BigInt.asIntN(layout.width * 8, value);
}

function encodeNumericState(layout: NumericStateLayout, value: unknown): Buffer {
  if (layout.kind === 'bool') {
    return Buffer.from([encodeBoolByte(value)]);
  }
  if (layout.kind === 'float') {
    if (value !== null && typeof value !== 'number' && typeof value !== 'bigint') {
      throw new Error('AggregateFunction floating state requires a numeric accumulator');
    }
    const bytes = Buffer.allocUnsafe(layout.width);
    if (layout.width === 2) bytes.writeUInt16LE(bfloat16Bits(value === null ? 0 : Number(value)));
    else if (layout.width === 4) writeFloat32LE(bytes, value === null ? 0 : Number(value));
    else bytes.writeDoubleLE(value === null ? 0 : Number(value));
    return bytes;
  }
  const integer = value === null ? 0n : toBigInt(value);
  const bitWidth = layout.width * 8;
  if (layout.kind === 'unsigned') {
    let encoded = BigInt.asUintN(bitWidth, integer);
    const bytes = Buffer.allocUnsafe(layout.width);
    for (let index = 0; index < layout.width; index += 1) {
      bytes[index] = Number(encoded & 0xffn);
      encoded >>= 8n;
    }
    return bytes;
  }
  return encodeSignedBigIntLE(BigInt.asIntN(bitWidth, integer), layout.width);
}

function decodeNumericState(layout: NumericStateLayout, bytes: Buffer, offset: number): number | bigint | boolean {
  if (layout.kind === 'bool') return decodeBoolByte(bytes.readUInt8(offset));
  if (layout.kind === 'float') return layout.width === 2 ? bfloat16Value(bytes.readUInt16LE(offset)) :
    layout.width === 4 ? readFloat32LE(bytes, offset) : bytes.readDoubleLE(offset);
  if (layout.kind === 'signed') return decodeSignedBigIntLE(bytes, offset, layout.width);
  let value = 0n;
  for (let index = layout.width - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  }
  return value;
}

export { convertVersionedNativeState as convertUniqNativeState };

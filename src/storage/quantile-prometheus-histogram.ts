import { clickHouseHashMapValues } from './clickhouse-hash-map.js';
import { floatBitsKey, readFloat32LE } from './float-bits.js';
import { baseDataType, type DataType } from './types.js';

interface Bucket {
  bound: number;
  cumulative: number | bigint;
}

export interface QuantilePrometheusHistogram extends Record<string, unknown> {
  buckets: Map<string, Bucket>;
  hasInput: boolean;
}

export function emptyQuantilePrometheusHistogram(): QuantilePrometheusHistogram {
  return { buckets: new Map(), hasInput: false };
}

function addBucket(state: QuantilePrometheusHistogram, key: string, bucket: Bucket): void {
  const previous = state.buckets.get(key)?.cumulative;
  const cumulative = typeof bucket.cumulative === 'bigint'
    ? BigInt.asUintN(64, (typeof previous === 'bigint' ? previous : 0n) + bucket.cumulative)
    : (typeof previous === 'number' ? previous : 0) + bucket.cumulative;
  state.buckets.set(key, { bound: bucket.bound, cumulative });
}

export function addQuantilePrometheusHistogram(
  state: QuantilePrometheusHistogram, input: unknown, weight: unknown, types: readonly DataType[],
): void {
  if (input === null || weight === null) return;
  if (typeof input !== 'number' || typeof weight !== 'number' && typeof weight !== 'bigint' && typeof weight !== 'boolean') {
    throw new Error('Prometheus histograms expect a floating bound and an unsigned or floating count');
  }
  state.hasInput = true;
  if (Number.isNaN(input)) return;
  const boundWidth = baseDataType(types[0]!) === 'Float32' ? 32 : 64;
  const weightType = baseDataType(types[1]!);
  const bound = boundWidth === 32 ? Math.fround(input) : input;
  const cumulative = weightType === 'Float32' ? Math.fround(Number(weight))
    : weightType === 'Float64' ? Number(weight) : BigInt.asUintN(64, BigInt(weight));
  addBucket(state, floatBitsKey(bound, boundWidth), { bound, cumulative });
}

export function quantilePrometheusHistogramEntries(state: QuantilePrometheusHistogram): [string, Bucket][] {
  return clickHouseHashMapValues(Array.from(state.buckets, ([key, bucket]) => [key, [key, bucket] as [string, Bucket]] as const));
}

export function decodeQuantilePrometheusHistogram(
  bytes: Buffer, count: number, offset: number, boundWidth: 4 | 8, floatingCount: boolean,
): QuantilePrometheusHistogram {
  const state = emptyQuantilePrometheusHistogram();
  for (let i = 0; i < count; i++) {
    const key = bytes.subarray(offset, offset + boundWidth).toString('hex');
    const bound = boundWidth === 4 ? readFloat32LE(bytes, offset) : bytes.readDoubleLE(offset);
    offset += boundWidth;
    const cumulative = floatingCount ? bytes.readDoubleLE(offset) : bytes.readBigUInt64LE(offset);
    state.buckets.set(key, { bound, cumulative });
    offset += 8;
  }
  state.hasInput = state.buckets.size > 0;
  return state;
}

export function mergeQuantilePrometheusHistogram(
  left: QuantilePrometheusHistogram, right: QuantilePrometheusHistogram,
): QuantilePrometheusHistogram {
  const result = { ...left, buckets: new Map(left.buckets), hasInput: left.hasInput || right.hasInput };
  const ordered = clickHouseHashMapValues(Array.from(right.buckets, ([key, bucket]) => [key, { key, bucket }] as const));
  for (const { key, bucket } of ordered) addBucket(result, key, bucket);
  return result;
}

export function quantilePrometheusHistogramValues(
  state: QuantilePrometheusHistogram, levels: readonly (number | bigint)[] | undefined, plural: boolean, type: DataType,
): unknown {
  const requested = levels ?? [0.5], width = baseDataType(type) === 'Float32' ? 32 : 64;
  const buckets = clickHouseHashMapValues(state.buckets).sort((a, b) => a.bound < b.bound ? -1 : a.bound > b.bound ? 1 : 0);
  const cast = (value: number): number => width === 32 ? Math.fround(value) : value;
  const valueAt = (level: number): number => {
    const size = buckets.length;
    if (size === 0) return 0;
    if (size < 2 || buckets[size - 1]!.bound !== Infinity) return NaN;
    const position = Number(buckets[size - 1]!.cumulative) * level;
    let start = 0, count = size;
    while (count > 0) {
      const step = Math.floor(count / 2), index = start + step;
      if (Number(buckets[index]!.cumulative) < position) {
        start = index + 1;
        count -= step + 1;
      } else count = step;
    }
    if (start === 0) {
      const first = buckets[0]!;
      return first.bound > 0 ? cast(first.bound * (position / Number(first.cumulative))) : first.bound;
    }
    if (start >= size - 1) return buckets[size - 2]!.bound;
    const lower = buckets[start - 1]!, upper = buckets[start]!;
    const boundWidth = width === 32 ? Math.fround(upper.bound - lower.bound) : upper.bound - lower.bound;
    const countWidth = typeof upper.cumulative === 'bigint' && typeof lower.cumulative === 'bigint'
      ? Number(BigInt.asUintN(64, upper.cumulative - lower.cumulative))
      : Number(upper.cumulative) - Number(lower.cumulative);
    return cast(lower.bound + boundWidth * (position - Number(lower.cumulative)) / countWidth);
  };
  const result = requested.map((level) => valueAt(Number(level)));
  return plural ? result : result[0];
}

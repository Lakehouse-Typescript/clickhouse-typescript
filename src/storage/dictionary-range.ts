import { decimalTypeInfo } from './decimal.js';
import { baseDataType, type DataType } from './types.js';

export type DictionaryRangeValue = number | bigint;

export interface DictionaryRangeInterval<T> {
  readonly min: DictionaryRangeValue;
  readonly max: DictionaryRangeValue;
  readonly value: T;
}

interface DictionaryRangeGroup<T> {
  readonly intervals: readonly DictionaryRangeInterval<T>[];
  readonly prefixMax: readonly DictionaryRangeValue[];
}

export type DictionaryRangeIndex<T> = ReadonlyMap<string, DictionaryRangeGroup<T>>;

export function dictionaryRangeBound(type: DataType, lower: boolean): DictionaryRangeValue {
  const base = baseDataType(type);
  if (base === 'BFloat16') return lower ? 2 ** -126 : (2 - 2 ** -7) * 2 ** 127;
  if (base === 'Float32') return lower ? 2 ** -126 : (2 - 2 ** -23) * 2 ** 127;
  if (base === 'Float64') return lower ? 2 ** -1022 : Number.MAX_VALUE;
  const decimal = decimalTypeInfo(type);
  const integer = /^(U?Int)(\d+)$/.exec(base);
  const width = decimal?.width ?? (integer === null ? undefined : Number(integer[2])) ??
    (base === 'Date' ? 16 : base === 'Date32' || base === 'DateTime' ? 32 :
      base === 'DateTime64' ? 64 : base === 'Enum8' ? 8 : base === 'Enum16' ? 16 : undefined);
  if (width === undefined) throw new Error('Invalid dictionary range type ' + type);
  const unsigned = integer?.[1] === 'UInt' || base === 'Date' || base === 'DateTime';
  const bits = BigInt(width);
  const bound = unsigned ? lower ? 0n : (1n << bits) - 1n :
    lower ? -(1n << (bits - 1n)) : (1n << (bits - 1n)) - 1n;
  return decimal !== undefined || width >= 64 ? bound : Number(bound);
}

export function dictionaryRangeValue(value: unknown): DictionaryRangeValue {
  if (typeof value === 'bigint' || typeof value === 'number') return value;
  throw new Error('Dictionary range values must be numeric');
}

export function buildDictionaryRangeIndex<T>(
  groups: ReadonlyMap<string, readonly DictionaryRangeInterval<T>[]>,
): DictionaryRangeIndex<T> {
  const index = new Map<string, DictionaryRangeGroup<T>>();
  for (const [key, entries] of groups) {
    const intervals = entries.filter(({ min, max }) => min <= max)
      .sort((a, b) => a.min < b.min ? -1 : a.min > b.min ? 1 : a.max < b.max ? -1 : a.max > b.max ? 1 : 0);
    const prefixMax: DictionaryRangeValue[] = [];
    for (const interval of intervals) {
      const previous = prefixMax[prefixMax.length - 1];
      prefixMax.push(previous === undefined || interval.max > previous ? interval.max : previous);
    }
    index.set(key, { intervals, prefixMax });
  }
  return index;
}

export function findDictionaryRange<T>(
  index: DictionaryRangeIndex<T>, key: string, point: DictionaryRangeValue, maximum: boolean,
): T | undefined {
  const group = index.get(key);
  if (group === undefined) return undefined;
  const { intervals, prefixMax } = group;
  let lo = 0;
  let hi = intervals.length;
  if (!maximum) {
    while (lo < hi) {
      const middle = (lo + hi) >>> 1;
      if (prefixMax[middle]! < point) lo = middle + 1;
      else hi = middle;
    }
    const interval = intervals[lo];
    return interval !== undefined && interval.min <= point ? interval.value : undefined;
  }
  while (lo < hi) {
    const middle = (lo + hi) >>> 1;
    if (intervals[middle]!.min <= point) lo = middle + 1;
    else hi = middle;
  }
  for (let position = lo - 1; position >= 0 && prefixMax[position]! >= point; position -= 1) {
    const interval = intervals[position]!;
    if (interval.max < point) continue;
    while (position > 0 && intervals[position - 1]!.min === interval.min &&
        intervals[position - 1]!.max === interval.max) position -= 1;
    return intervals[position]!.value;
  }
  return undefined;
}

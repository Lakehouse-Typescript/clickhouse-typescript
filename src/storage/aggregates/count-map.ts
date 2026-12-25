import { aggregateHashValueParts } from '../aggregate-state.js';
import { clickHouseHashMapValues } from '../clickhouse-hash-map.js';
import { combineCityHash64 } from '../cityhash.js';
import { sipHash128 } from '../siphash.js';
import type { DataType } from '../types.js';

export type CountKey = string | number | bigint;

/** Orders map entries like the hash tables of ClickHouse. `bytesOf` gives the key as ClickHouse stores it. */
export type EntryOrder<K> = (entries: Iterable<K>, bytesOf: (key: K) => Buffer) => K[];

function orderBy<K>(hash: ((hex: string) => number) | undefined): EntryOrder<K> {
  return (keys, bytesOf) => clickHouseHashMapValues(
    Array.from(keys, (key) => [bytesOf(key).toString('hex'), key] as const), hash === undefined ? undefined : { hash },
  );
}

/** CRC-32C of the first 8 bytes: the default for numbers. */
export const numberOrder: EntryOrder<CountKey> = orderBy(undefined);
/** The key is a hash value itself, so its low bits select the slot. */
export const trivialOrder: EntryOrder<CountKey> = orderBy((hex) => Buffer.from(hex.slice(0, 8), 'hex').readUInt32LE(0));
/** Pairs of 64-bit hashes. */
export const pairOrder: EntryOrder<CountKey> = orderBy((hex) => {
  const bytes = Buffer.from(hex, 'hex');
  return Number(combineCityHash64(bytes.readBigUInt64LE(0), bytes.readBigUInt64LE(8)) & 0xffff_ffffn);
});

export function increment(counts: Map<CountKey, number>, key: CountKey, by = 1): void {
  counts.set(key, (counts.get(key) ?? 0) + by);
}

const CACHE_LIMIT = 4096;

/** The 128-bit hash of a list of values, which ClickHouse uses as a key for values that are not plain numbers. */
export function valueHasher(types: readonly DataType[]): (values: readonly unknown[]) => string {
  const hash = (values: readonly unknown[]): string =>
    sipHash128(Buffer.concat(types.flatMap((type, index) => aggregateHashValueParts(type, values[index])))).toString('latin1');
  if (types.length !== 1) return hash;
  const cache = new Map<unknown, string>();
  return (values) => {
    const value = values[0];
    if (typeof value === 'object') return hash(values);
    let key = cache.get(value);
    if (key === undefined) {
      key = hash(values);
      if (cache.size >= CACHE_LIMIT) cache.clear();
      cache.set(value, key);
    }
    return key;
  };
}

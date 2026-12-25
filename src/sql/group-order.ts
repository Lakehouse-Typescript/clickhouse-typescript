import { stringBytes } from '../storage/aggregates/support.js';
import { StateWriter } from '../storage/aggregates/stream.js';
import { valueSetLayout } from '../storage/aggregates/value-set.js';
import type { DataType } from '../storage/types.js';

/** The capacity of the hash tables of a GROUP BY at the start. */
const INITIAL_CAPACITY = 256;

function fixedBytes(type: DataType, value: unknown): Buffer {
  const out = new StateWriter();
  out.value(type, value);
  return out.finish();
}

function asUnsigned(bytes: Buffer): bigint {
  return BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`);
}

const FIXED_TYPE = /^(?:U?Int\d+|B?Float\d+|Bool|Date|Date32|DateTime(?:64)?(?:\(.*\))?|Enum(?:8|16)\(.*\)|Decimal\(.*\)|IPv4|IPv6|UUID)$/s;

/**
 * Sorts groups the way the hash tables of a GROUP BY return them: small keys by value, other keys by their hash.
 * Groups whose table layout is not known here keep their order.
 */
export function groupsInTableOrder<T>(
  groups: readonly T[], types: readonly DataType[], keysOf: (group: T) => readonly unknown[],
): readonly T[] {
  if (groups.length < 2 || types.length === 0) return groups;
  if (types.length === 1 && types[0] === 'String') {
    return stringKeyOrder(groups, (group) => stringBytes(keysOf(group)[0] as string | Uint8Array));
  }
  if (!types.every((type) => FIXED_TYPE.test(type))) return groups;
  // Wider keys come first in the packed key.
  const packed = groups.map((group) => {
    const parts = keysOf(group).map((value, index) => fixedBytes(types[index]!, value));
    return { group, bytes: Buffer.concat(parts.sort((left, right) => right.length - left.length)) };
  });
  const size = packed[0]!.bytes.length;
  if (size > 32) return groups;
  const byKey = new Map(packed.map(({ group, bytes }) => [asUnsigned(bytes), group]));
  if (byKey.size !== groups.length) return groups;
  const width = [2, 4, 8, 16, 32].find((bytes) => size <= bytes)!;
  const keys = width === 2 ? [...byKey.keys()].sort((left, right) => left < right ? -1 : 1) : hashOrder(width * 8, byKey.keys());
  return keys.map((key) => byKey.get(key)!);
}

function hashOrder(bits: number, keys: Iterable<bigint>): bigint[] {
  const native = bits < 64;
  return valueSetLayout(`UInt${bits}` as DataType).order(Array.from(keys, (key) => native ? Number(key) : key), INITIAL_CAPACITY)
    .map((key) => BigInt(key as number | bigint));
}

/** Strings of up to 16 bytes are in tables of their own for each size class. */
function stringKeyOrder<T>(groups: readonly T[], keyOf: (group: T) => Buffer | Uint8Array): readonly T[] {
  const classes: { readonly bytes: Buffer; readonly group: T }[][] = [[], [], [], []];
  for (const group of groups) {
    const bytes = Buffer.from(keyOf(group));
    classes[bytes.length === 0 ? 0 : bytes.length <= 8 ? 1 : bytes.length <= 16 ? 2 : 3]!.push({ bytes, group });
  }
  return classes.flatMap((entries, size) => {
    if (size === 0 || size === 3) return entries.map(({ group }) => group);
    const byKey = new Map(entries.map(({ bytes, group }) => [asUnsigned(Buffer.concat([bytes], size * 8)), group]));
    return hashOrder(size * 64, byKey.keys()).map((key) => byKey.get(key)!);
  });
}

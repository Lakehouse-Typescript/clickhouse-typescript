import { cityHash64, combineCityHash64 } from '../cityhash.js';
import { clickHouseHashMapValues } from '../clickhouse-hash-map.js';
import { crc32c } from '../crc32c.js';
import type { DataType } from '../types.js';
import { arenaBytes, arenaCodec, isPlainElement, numberCodec, type ElementCodec } from './element-codec.js';
import { StateWriter } from './stream.js';

/** The finalizer of MurmurHash3 (public domain): ClickHouse's default hash for numbers. */
export function mixHash64(value: bigint): bigint {
  let hash = value ^ value >> 33n;
  hash = BigInt.asUintN(64, hash * 0xff51afd7ed558ccdn);
  hash ^= hash >> 33n;
  hash = BigInt.asUintN(64, hash * 0xc4ceb9fe1a85ec53n);
  return hash ^ hash >> 33n;
}

function numberHash(bytes: Buffer, wideUnsigned: boolean): number {
  const words: bigint[] = [];
  for (let offset = 0; offset < bytes.length; offset += 8) {
    const rest = Math.min(8, bytes.length - offset);
    words.push(rest === 8 ? bytes.readBigUInt64LE(offset) : BigInt(bytes.readUIntLE(offset, rest)));
  }
  let hash: bigint;
  if (wideUnsigned) {
    const [first, second] = words as [bigint, bigint];
    hash = combineCityHash64(first, second);
    if (words.length === 4) hash = combineCityHash64(hash, combineCityHash64(words[2]!, words[3]!));
  } else hash = mixHash64(words.slice(0, 3).reduce((mixed, word) => mixed ^ word, 0n)); // ClickHouse leaves out the top word of Int256.
  return Number(hash & 0xffff_ffffn);
}

/** ClickHouse's hash of a string in hash tables: CRC-32C over 8-byte words, where the last word can overlap the one before. */
export function stringHash(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  if (bytes.length < 8) return Number(cityHash64(bytes) & 0xffff_ffffn);
  let hash = 0xffff_ffff;
  let position = 0;
  do {
    hash = crc32c(bytes.subarray(position, position + 8), hash);
    position += 8;
  } while (position + 8 < bytes.length);
  return crc32c(bytes.subarray(bytes.length - 8), hash) >>> 0;
}

/** The stored form of the values of one type in a hash set, and the order in which ClickHouse visits such a set. */
export interface ValueSetLayout {
  readonly codec: ElementCodec;
  /** An identity for `Map` and `Set`: the value itself when that is enough. */
  key(value: unknown): unknown;
  /** `rawText` leaves out the length that aggregate states store before a String. */
  order(values: Iterable<unknown>, initialCapacity: number, rawText?: boolean): unknown[];
}

export function valueSetLayout(type: DataType, asBytes = false): ValueSetLayout {
  const plain = !asBytes && isPlainElement(type);
  const codec = plain ? numberCodec(type) : arenaCodec(type);
  const bytesOf = (value: unknown): Buffer => {
    if (!plain) return arenaBytes(type, value);
    const out = new StateWriter();
    codec.write(out, value);
    return out.finish();
  };
  const wideUnsigned = /^UInt(?:128|256)$/.test(type);
  const hash = plain ? (bytes: Buffer): number => numberHash(bytes, wideUnsigned) : stringHash;
  const simple = plain || type === 'String';
  return {
    codec,
    key: (value) => simple && typeof value !== 'object' ? value : bytesOf(value).toString('latin1'),
    order: (values, initialCapacity, rawText = false) => {
      const isRaw = rawText && type === 'String';
      const cells = Array.from(values, (value) =>
        [(isRaw ? Buffer.from(value as string | Uint8Array) : bytesOf(value)).toString('hex'), value] as const);
      return clickHouseHashMapValues(cells, {
        initialCapacity, hash: (key) => hash(Buffer.from(key, 'hex')), isZero: (key) => plain ? /^0*$/.test(key) : key === '',
      });
    },
  };
}

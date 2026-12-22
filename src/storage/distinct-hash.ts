import { clickHouseHashMapValues } from './clickhouse-hash-map.js';
import { cityHash64, combineCityHash64 } from './cityhash.js';
import { crc32c } from './crc32c.js';
import { rawIntHash64 } from './uniq-sketch.js';

function stringHash(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  if (bytes.length < 8) return Number(cityHash64(bytes) & 0xffff_ffffn);
  let hash = 0xffff_ffff;
  let offset = 0;
  do {
    hash = crc32c(bytes.subarray(offset, offset + 8), hash);
    offset += 8;
  } while (offset + 8 < bytes.length);
  return crc32c(bytes.subarray(bytes.length - 8), hash);
}

function numericHash(bytes: Buffer, type: string): number {
  if (type === 'UInt128' || type === 'UInt256') {
    let hash = combineCityHash64(bytes.readBigUInt64LE(0), bytes.readBigUInt64LE(8));
    if (type === 'UInt256') {
      hash = combineCityHash64(hash, combineCityHash64(bytes.readBigUInt64LE(16), bytes.readBigUInt64LE(24)));
    }
    return Number(hash & 0xffff_ffffn);
  }
  let value = bytes.length >= 8 ? bytes.readBigUInt64LE(0) : BigInt(bytes.readUIntLE(0, bytes.length));
  if (bytes.length >= 16) value ^= bytes.readBigUInt64LE(8);
  if (bytes.length >= 32) value ^= bytes.readBigUInt64LE(16);
  return Number(rawIntHash64(value) & 0xffff_ffffn);
}

export function distinctKeysInHashOrder(keys: readonly Buffer[], numericType?: string): Buffer[] {
  const entries = keys.map((key) => [key.toString('hex'), key] as const);
  return clickHouseHashMapValues(entries, {
    hash: (key) => numericType === undefined ? stringHash(Buffer.from(key, 'hex')) : numericHash(Buffer.from(key, 'hex'), numericType),
    isZero: (key) => numericType === undefined ? key.length === 0 : /^0+$/.test(key),
  });
}

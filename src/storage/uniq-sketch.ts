import { intHash64 } from './cityhash.js';

const HASH_SEED = 0x4cf2d2baae6da887n;
const WIDE_OFFSET = 0x9e3779b97f4a0000n;
const MAIN_LIMIT = 65536;
const WIDE_LIMIT = 16384;

export interface UniqSketch extends Record<string, unknown> {
  skip: number;
  hashes: Set<number>;
  incomplete: boolean;
  wideSkip: number;
  wide: Set<bigint>;
}

export function rawIntHash64(value: bigint): bigint {
  return intHash64(BigInt.asUintN(64, value) ^ HASH_SEED);
}

export function emptyUniqSketch(): UniqSketch {
  return { skip: 0, hashes: new Set(), incomplete: false, wideSkip: 18, wide: new Set() };
}

function accepts32(value: number, skip: number): boolean {
  return skip === 0 || (value >>> 0) % 2 ** skip === 0;
}

function addMain(state: UniqSketch, value: number): void {
  if (!accepts32(value, state.skip)) return;
  state.hashes.add(value);
  while (state.hashes.size > MAIN_LIMIT) {
    state.skip++;
    for (const hash of state.hashes) if (!accepts32(hash, state.skip)) state.hashes.delete(hash);
  }
}

function addWide(state: UniqSketch, value: bigint): void {
  if (state.incomplete || (value & ((1n << BigInt(state.wideSkip)) - 1n)) !== 0n) return;
  state.wide.add(value);
  while (state.wide.size > WIDE_LIMIT) {
    state.wideSkip++;
    const mask = (1n << BigInt(state.wideSkip)) - 1n;
    for (const hash of state.wide) if ((hash & mask) !== 0n) state.wide.delete(hash);
  }
}

export function insertUniqHash(state: UniqSketch, fullHash: bigint): void {
  const hash = Number(fullHash & 0xffff_ffffn);
  if (!accepts32(hash, state.skip)) return;
  addWide(state, fullHash ^ WIDE_OFFSET);
  addMain(state, hash);
}

export function mergeUniqSketch(left: UniqSketch, right: UniqSketch): UniqSketch {
  const result = { ...left, hashes: new Set(left.hashes), wide: new Set(left.wide) };
  if (right.incomplete) { result.incomplete = true; result.wide.clear(); }
  if (right.skip > result.skip) {
    result.skip = right.skip;
    for (const hash of result.hashes) if (!accepts32(hash, result.skip)) result.hashes.delete(hash);
  }
  for (const hash of right.hashes) addMain(result, hash);
  if (!result.incomplete) {
    if (right.wideSkip > result.wideSkip) {
      result.wideSkip = right.wideSkip;
      const mask = (1n << BigInt(result.wideSkip)) - 1n;
      for (const hash of result.wide) if ((hash & mask) !== 0n) result.wide.delete(hash);
    }
    for (const hash of right.wide) addWide(result, hash);
  }
  return result;
}

function crc32c(value: number): number {
  let crc = 0xffff_ffff;
  let word = BigInt(value);
  for (let byte = 0; byte < 8; byte++) {
    crc ^= Number(word & 255n);
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
    word >>= 8n;
  }
  return crc >>> 0;
}

export function uniqSketchSize(state: UniqSketch): bigint {
  if (!state.incomplete && state.wide.size >= 8192) {
    const scale = 1n << BigInt(state.wideSkip);
    return BigInt(state.wide.size) * scale + (BigInt(crc32c(state.wide.size)) & (scale - 1n));
  }
  if (state.skip === 0) return BigInt(state.hashes.size);
  const scale = 2 ** state.skip;
  const estimate = Math.min(2 ** 32 - 1, state.hashes.size * scale + (crc32c(state.hashes.size) % scale));
  return BigInt(Math.round(2 ** 32 * (Math.log(2 ** 32) - Math.log(2 ** 32 - estimate))));
}

function writeVarUInt(value: number): Buffer {
  const bytes: number[] = [];
  do { const byte = value & 127; value = Math.floor(value / 128); bytes.push(byte | (value ? 128 : 0)); } while (value);
  return Buffer.from(bytes);
}

function readVarUInt(bytes: Buffer, offset: number): { value: number; length: number } {
  let value = 0;
  for (let i = 0; i < 4; i++) {
    if (offset + i >= bytes.length) throw new Error('Incomplete uniq state count');
    const byte = bytes[offset + i]!;
    value += (byte & 127) * 2 ** (7 * i);
    if (!(byte & 128)) return { value, length: i + 1 };
  }
  throw new Error('Invalid uniq state count');
}

function ordered32(values: Set<number>): number[] {
  let table = new Uint32Array(16);
  let size = 0;
  let zero = false;
  const place = (value: number): number => (value >>> 15) & (table.length - 1);
  for (const value of values) {
    if (value === 0) { zero = true; size++; }
    else {
      let slot = place(value);
      while (table[slot] !== 0 && table[slot] !== value) slot = (slot + 1) & (table.length - 1);
      table[slot] = value;
      size++;
    }
    if (size <= table.length / 2) continue;
    const previousLength = table.length;
    const expanded = new Uint32Array(previousLength * 2);
    expanded.set(table);
    table = expanded;
    for (let index = 0; index < previousLength || (index < table.length && table[index] !== 0); index++) {
      const item = table[index]!;
      if (item === 0 || place(item) === index) continue;
      let slot = place(item);
      while (table[slot] !== 0 && table[slot] !== item) slot = (slot + 1) & (table.length - 1);
      if (table[slot] === item) continue;
      table[slot] = item;
      table[index] = 0;
    }
  }
  return [...(zero ? [0] : []), ...table.filter((value) => value !== 0)];
}

function ordered64(values: Set<bigint>): bigint[] {
  let table = new BigUint64Array(16);
  let size = 0;
  let zero = false;
  const place = (value: bigint): number => Number(value >> 47n) & (table.length - 1);
  for (const value of values) {
    if (value === 0n) { zero = true; size++; }
    else {
      let slot = place(value);
      while (table[slot] !== 0n && table[slot] !== value) slot = (slot + 1) & (table.length - 1);
      table[slot] = value;
      size++;
    }
    if (size <= table.length / 2) continue;
    const previousLength = table.length;
    const expanded = new BigUint64Array(previousLength * 2);
    expanded.set(table);
    table = expanded;
    for (let index = 0; index < previousLength || (index < table.length && table[index] !== 0n); index++) {
      const item = table[index]!;
      if (item === 0n || place(item) === index) continue;
      let slot = place(item);
      while (table[slot] !== 0n && table[slot] !== item) slot = (slot + 1) & (table.length - 1);
      if (table[slot] === item) continue;
      table[slot] = item;
      table[index] = 0n;
    }
  }
  return [...(zero ? [0n] : []), ...table.filter((value) => value !== 0n)];
}

export function encodeUniqSketch(state: UniqSketch, version: 0 | 1): Buffer {
  const main = ordered32(state.hashes);
  const chunks = [Buffer.from(version === 1 ? [(state.incomplete ? 2 : state.wide.size ? 1 : 0), state.skip] : [state.skip]), writeVarUInt(main.length)];
  const data = Buffer.alloc(main.length * 4);
  main.forEach((hash, index) => data.writeUInt32LE(hash, index * 4));
  chunks.push(data);
  if (version === 1 && !state.incomplete && state.wide.size) {
    const wide = ordered64(state.wide);
    const bytes = Buffer.alloc(wide.length * 8);
    wide.forEach((hash, index) => bytes.writeBigUInt64LE(hash, index * 8));
    chunks.push(Buffer.from([state.wideSkip]), writeVarUInt(wide.length), bytes);
  }
  return Buffer.concat(chunks);
}

export function decodeUniqSketch(bytes: Buffer, offset: number, version: 0 | 1): { state: UniqSketch; length: number } {
  const start = offset;
  const readByte = (): number => {
    if (offset >= bytes.length) throw new Error('Incomplete uniq state');
    return bytes[offset++]!;
  };
  const flags = version === 1 ? readByte() : 0;
  if (flags > 2) throw new Error('Invalid uniq state flags');
  const skip = readByte();
  if (skip > 16) throw new Error('Invalid uniq state skip degree');
  const count = readVarUInt(bytes, offset); offset += count.length;
  if (count.value > MAIN_LIMIT || offset + count.value * 4 > bytes.length) throw new Error('Invalid uniq state size');
  const state = emptyUniqSketch();
  state.skip = skip;
  state.incomplete = flags === 2 || version === 0 && count.value > 0;
  for (let i = 0; i < count.value; i++, offset += 4) state.hashes.add(bytes.readUInt32LE(offset));
  if (flags === 1) {
    state.wideSkip = readByte();
    if (state.wideSkip < 18 || state.wideSkip > 48) throw new Error('Invalid uniq wide skip degree');
    const wideCount = readVarUInt(bytes, offset); offset += wideCount.length;
    if (wideCount.value > WIDE_LIMIT || offset + wideCount.value * 8 > bytes.length) throw new Error('Invalid uniq wide state size');
    for (let i = 0; i < wideCount.value; i++, offset += 8) state.wide.add(bytes.readBigUInt64LE(offset));
  }
  return { state, length: offset - start };
}

export function convertUniqSketch(bytes: Buffer, from: 0 | 1, to: 0 | 1): Buffer {
  const decoded = decodeUniqSketch(bytes, 0, from);
  if (decoded.length !== bytes.length) throw new Error('Trailing bytes in uniq state');
  return encodeUniqSketch(decoded.state, to);
}

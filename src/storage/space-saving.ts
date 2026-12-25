import { bfloat16Value } from './bfloat16.js';
import { partialSort, selectNth } from './partial-sort.js';

const MASK64 = 0xffff_ffff_ffff_ffffn;
const MAX_ALPHA = 0xffff_ffffn;
const MAX_COUNTERS = 0xff_ffff;

export interface SpaceSavingConfig {
  readonly capacity: number;
  readonly keyWidth?: number;
  readonly floating?: boolean;
}

interface Counter {
  readonly key: Buffer;
  count: bigint;
  error: bigint;
}

export interface SpaceSavingState {
  initialized: boolean;
  counters: Map<string, Counter>;
  alpha: Map<number, bigint>;
}

export function emptySpaceSaving(): SpaceSavingState {
  return { initialized: false, counters: new Map(), alpha: new Map() };
}

export function spaceSavingAlphaSize(capacity: number): number {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > MAX_COUNTERS) throw new Error('Invalid topK capacity');
  return 2 ** (Math.floor(Math.log2(capacity * 6)) + 1);
}

function crc32c(bytes: Buffer, initial: number): number {
  let crc = initial >>> 0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
  }
  return crc >>> 0;
}

function hashLen16(a: bigint, b: bigint): bigint {
  const mul = 0x9ddfea08eb382d69n;
  let x = ((a ^ b) * mul) & MASK64;
  x ^= x >> 47n;
  let y = ((b ^ x) * mul) & MASK64;
  y ^= y >> 47n;
  return y * mul & MASK64;
}

function keyHash(key: Buffer, config: SpaceSavingConfig): bigint {
  if (config.keyWidth !== undefined) {
    if (config.floating && floatingKeyIsZero(key)) key = Buffer.alloc(key.length);
    const padded = key.length < 8 ? Buffer.concat([key, Buffer.alloc(8 - key.length)]) : key;
    return BigInt(crc32c(padded, 0xffff_ffff));
  }
  const size = key.length;
  if (size === 0) return 0n;
  if (size < 8) {
    if (size >= 4) return BigInt(Number(hashLen16(BigInt(size) + (BigInt(key.readUInt32LE(0)) << 3n),
      BigInt(key.readUInt32LE(size - 4))) & 0xffff_ffffn));
    const y = BigInt(key[0]! + (key[size >> 1]! << 8));
    const z = BigInt(size + (key[size - 1]! << 2));
    const mixed = (y * 0x9ae16a3b2f90404fn ^ z * 0xc949d7c7509e6557n) & MASK64;
    return ((mixed ^ (mixed >> 47n)) * 0x9ae16a3b2f90404fn) & 0xffff_ffffn;
  }
  let crc = 0xffff_ffff;
  let offset = 0;
  do {
    crc = crc32c(key.subarray(offset, offset + 8), crc);
    offset += 8;
  } while (offset + 8 < size);
  return BigInt(crc32c(key.subarray(size - 8), crc));
}

function keyId(key: Buffer, config: SpaceSavingConfig): string {
  if (config.floating && floatingKeyIsZero(key)) return 'zero';
  return key.toString('hex');
}

function floatingKeyIsZero(key: Buffer): boolean {
  const value = key.length === 2 ? bfloat16Value(key.readUInt16LE()) :
    key.length === 4 ? key.readFloatLE() : key.readDoubleLE();
  return value === 0;
}

function rank(a: Counter, b: Counter): number {
  const aLower = BigInt.asUintN(64, a.count - a.error);
  const bLower = BigInt.asUintN(64, b.count - b.error);
  return aLower !== bLower ? aLower > bLower ? -1 : 1 : a.count === b.count ? 0 : a.count > b.count ? -1 : 1;
}

function truncate(state: SpaceSavingState, config: SpaceSavingConfig): void {
  if (state.counters.size < Math.max(64, config.capacity * 2)) return;
  const sorted = [...state.counters.entries()];
  selectNth(sorted, config.capacity, (a, b) => rank(a[1], b[1]) < 0);
  state.counters = new Map(sorted.slice(0, config.capacity));
  const mask = BigInt(spaceSavingAlphaSize(config.capacity) - 1);
  for (const [, counter] of sorted.slice(config.capacity)) {
    const index = Number(keyHash(counter.key, config) & mask);
    const value = (state.alpha.get(index) ?? 0n) + BigInt.asUintN(64, counter.count - counter.error);
    state.alpha.set(index, value > MAX_ALPHA ? MAX_ALPHA : value);
  }
}

export function insertSpaceSaving(state: SpaceSavingState, key: Buffer, increment: bigint, config: SpaceSavingConfig): void {
  state.initialized = true;
  const id = keyId(key, config);
  const current = state.counters.get(id);
  if (current !== undefined) {
    current.count = BigInt.asUintN(64, current.count + increment);
    return;
  }
  const index = Number(keyHash(key, config) & BigInt(spaceSavingAlphaSize(config.capacity) - 1));
  const alpha = state.counters.size < config.capacity ? 0n : state.alpha.get(index) ?? 0n;
  state.counters.set(id, { key: Buffer.from(key), count: BigInt.asUintN(64, alpha + increment), error: alpha });
  truncate(state, config);
}

export function mergeSpaceSaving(left: SpaceSavingState, right: SpaceSavingState, config: SpaceSavingConfig): SpaceSavingState {
  if (right.counters.size === 0) return left;
  const clone = (state: SpaceSavingState): SpaceSavingState => ({
    initialized: state.initialized,
    counters: new Map([...state.counters].map(([key, value]) => [key, { ...value }])),
    alpha: new Map(state.alpha),
  });
  if (left.counters.size === 0) return clone(right);
  const result = clone(left);
  const maximum = (state: SpaceSavingState): bigint => {
    if (state.counters.size < config.capacity) return 0n;
    let value = 0n;
    for (const alpha of state.alpha.values()) if (alpha > value) value = alpha;
    return value;
  };
  const m1 = maximum(left), m2 = maximum(right);
  for (const value of result.counters.values()) {
    value.count = BigInt.asUintN(64, value.count + m2);
    value.error = BigInt.asUintN(64, value.error + m2);
  }
  for (const [id, value] of right.counters) {
    const current = result.counters.get(id);
    if (current !== undefined) {
      current.count = BigInt.asUintN(64, current.count + value.count - m2);
      current.error = BigInt.asUintN(64, current.error + value.error - m2);
    } else result.counters.set(id, { key: value.key, count: BigInt.asUintN(64, value.count + m1),
      error: BigInt.asUintN(64, value.error + m1) });
  }
  for (const [index, alpha] of right.alpha) {
    const sum = (result.alpha.get(index) ?? 0n) + alpha;
    result.alpha.set(index, sum > MAX_ALPHA ? MAX_ALPHA : sum);
  }
  truncate(result, config);
  return result;
}

export function topSpaceSaving(state: SpaceSavingState, count: number): readonly Counter[] {
  const counters = [...state.counters.values()];
  partialSort(counters, count, (a, b) => rank(a, b) < 0);
  return counters.slice(0, count);
}

function writeVar(value: bigint): Buffer {
  const bytes: number[] = [];
  do {
    const byte = Number(value & 127n);
    value >>= 7n;
    bytes.push(value === 0n ? byte : byte | 128);
  } while (value !== 0n);
  return Buffer.from(bytes);
}

function readVar(bytes: Buffer, offset: number): { value: bigint; next: number } {
  let value = 0n;
  for (let index = 0; index < 10; index += 1) {
    const byte = bytes[offset + index];
    if (byte === undefined || index === 9 && byte > 1) throw new Error('Invalid topK variable integer');
    value |= BigInt(byte & 127) << BigInt(index * 7);
    if ((byte & 128) === 0) return { value, next: offset + index + 1 };
  }
  throw new Error('Invalid topK variable integer');
}

export function encodeSpaceSaving(state: SpaceSavingState, config: SpaceSavingConfig): Buffer {
  if (!state.initialized) return Buffer.from([0, 0]);
  const counters = topSpaceSaving(state, config.capacity);
  const parts = [writeVar(BigInt(counters.length))];
  for (const counter of counters) {
    if (config.keyWidth === undefined) parts.push(writeVar(BigInt(counter.key.length)));
    parts.push(counter.key, writeVar(counter.count), writeVar(counter.error));
  }
  const size = spaceSavingAlphaSize(config.capacity);
  parts.push(writeVar(BigInt(size)));
  let position = 0;
  for (const [index, value] of [...state.alpha].sort((a, b) => a[0] - b[0])) {
    if (index >= size || value === 0n) continue;
    if (index > position) parts.push(Buffer.alloc(index - position));
    parts.push(writeVar(value));
    position = index + 1;
  }
  if (position < size) parts.push(Buffer.alloc(size - position));
  return Buffer.concat(parts);
}

export function decodeSpaceSaving(bytes: Buffer, offset: number, config: SpaceSavingConfig): { state: SpaceSavingState; length: number } {
  const start = offset;
  const count = readVar(bytes, offset);
  offset = count.next;
  if (count.value > BigInt(config.capacity)) throw new Error('Invalid topK counter count');
  const state = emptySpaceSaving();
  for (let index = 0; index < Number(count.value); index += 1) {
    let width = config.keyWidth;
    if (width === undefined) {
      const length = readVar(bytes, offset);
      if (length.value > 0x00ff_ffffn) throw new Error('Oversized topK key');
      width = Number(length.value);
      offset = length.next;
    }
    if (offset + width > bytes.length) throw new Error('Incomplete topK key');
    const key = Buffer.from(bytes.subarray(offset, offset + width));
    offset += width;
    const value = readVar(bytes, offset);
    const error = readVar(bytes, value.next);
    offset = error.next;
    state.counters.set(keyId(key, config), { key, count: value.value, error: error.value });
  }
  const alpha = readVar(bytes, offset);
  offset = alpha.next;
  if (alpha.value > BigInt(spaceSavingAlphaSize(config.capacity)) * 2n) throw new Error('Oversized topK alpha map');
  const expected = spaceSavingAlphaSize(config.capacity);
  if (count.value !== 0n && alpha.value < BigInt(expected)) throw new Error('Invalid topK alpha map');
  state.initialized = alpha.value !== 0n || count.value !== 0n;
  for (let index = 0; index < Number(alpha.value); index += 1) {
    const value = readVar(bytes, offset);
    offset = value.next;
    if (Number(alpha.value) === expected && value.value !== 0n) state.alpha.set(index, value.value);
  }
  return { state, length: offset - start };
}

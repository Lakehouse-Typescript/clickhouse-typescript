import { biases, raw_estimates } from './uniq-combined-bias.js';

export interface CombinedConfig {
  readonly precision: number;
  readonly hashBits: 32 | 64;
  readonly keyBytes: 4 | 8;
}
export interface CombinedState extends Record<string, unknown> {
  keys: Set<bigint>;
  medium: boolean;
  ranks?: Uint8Array;
}
export function emptyCombined(): CombinedState { return { keys: new Set(), medium: false }; }

function mediumLimit(config: CombinedConfig): number {
  return 2 ** (config.precision - 5 + (config.keyBytes === 4 ? 1 : 0));
}
function insertRank(ranks: Uint8Array, key: bigint, config: CombinedConfig): void {
  const hash = BigInt.asUintN(config.hashBits, key);
  const bucket = Number(hash & BigInt(ranks.length - 1));
  let tail = hash >> BigInt(config.precision), rank = tail === 0n ? config.hashBits - config.precision + 1 : 1;
  while (tail !== 0n && (tail & 1n) === 0n) { rank++; tail >>= 1n; }
  if (rank > ranks[bucket]!) ranks[bucket] = rank;
}
function promote(state: CombinedState, config: CombinedConfig): Uint8Array {
  if (state.ranks !== undefined) return state.ranks;
  const ranks = new Uint8Array(2 ** config.precision);
  for (const key of state.keys) insertRank(ranks, key, config);
  state.keys.clear();
  state.ranks = ranks;
  return ranks;
}
export function insertCombined(state: CombinedState, key: bigint, config: CombinedConfig): void {
  key = BigInt.asUintN(config.keyBytes * 8, key);
  if (state.ranks !== undefined) { insertRank(state.ranks, key, config); return; }
  if (!state.medium) {
    if (state.keys.has(key)) return;
    if (state.keys.size < 16) { state.keys.add(key); return; }
    state.medium = true;
  }
  if (state.keys.size < mediumLimit(config)) state.keys.add(key);
  else insertRank(promote(state, config), key, config);
}
export function mergeCombined(left: CombinedState, right: CombinedState, config: CombinedConfig): CombinedState {
  const result: CombinedState = { keys: new Set(left.keys), medium: left.medium,
    ...(left.ranks === undefined ? {} : { ranks: Uint8Array.from(left.ranks) }) };
  if (right.ranks !== undefined) {
    const ranks = promote(result, config);
    for (let i = 0; i < ranks.length; i++) if (right.ranks[i]! > ranks[i]!) ranks[i] = right.ranks[i]!;
  } else {
    if (right.medium && result.ranks === undefined) result.medium = true;
    for (const key of right.keys) insertCombined(result, key, config);
  }
  return result;
}
function rankCounts(ranks: Uint8Array, config: CombinedConfig): Uint32Array {
  const counts = new Uint32Array(config.hashBits - config.precision + 2);
  for (const rank of ranks) {
    if (rank >= counts.length) throw new Error('Invalid combined HLL rank');
    counts[rank] = counts[rank]! + 1;
  }
  return counts;
}
export function combinedSize(state: CombinedState, config: CombinedConfig): bigint {
  if (state.ranks === undefined) return BigInt(state.keys.size);
  const counts = rankCounts(state.ranks, config), m = state.ranks.length;
  let denominator = counts[counts.length - 1]!;
  for (let i = counts.length - 2; i >= 0; i--) denominator = denominator / 2 + counts[i]!;
  const raw = (0.7213 / (1 + 1.079 / m)) * m * m / denominator;
  const linear = counts[0] ? m * (Math.log(m) - Math.log(counts[0]!)) : raw;
  let estimate = raw;
  if (raw <= 2 ** 32 / 30) {
    if (config.precision === 17) {
      let bias = 0;
      if (raw <= 5 * m) {
        let lo = 0, hi = raw_estimates.length;
        while (lo < hi) { const mid = (lo + hi) >>> 1; if (raw_estimates[mid]! < raw) lo = mid + 1; else hi = mid; }
        if (lo === 0) bias = biases[0]!;
        else if (lo === raw_estimates.length) bias = biases[lo - 1]!;
        else {
          const a = raw_estimates[lo - 1]!, b = raw_estimates[lo]!;
          bias = biases[lo - 1]! + (biases[lo]! - biases[lo - 1]!) / (b - a) * (raw - a);
        }
      }
      estimate = linear < 177700 ? linear : raw - bias;
    } else if (raw <= 2.5 * m) estimate = linear;
  }
  return BigInt(Math.floor(estimate + 0.5));
}
function varUInt(value: number): Buffer {
  const bytes: number[] = [];
  do { const byte = value & 127; value = Math.floor(value / 128); bytes.push(byte | (value ? 128 : 0)); } while (value);
  return Buffer.from(bytes);
}
function readCount(bytes: Buffer, offset: number): { count: number; length: number } {
  let count = 0;
  for (let i = 0; i < 4; i++) {
    if (offset + i >= bytes.length) throw new Error('Incomplete combined state');
    const byte = bytes[offset + i]!;
    count += (byte & 127) * 2 ** (7 * i);
    if (!(byte & 128)) return { count, length: i + 1 };
  }
  throw new Error('Invalid combined state count');
}
function orderedKeys(keys: Set<bigint>): bigint[] {
  let table = new BigUint64Array(256), zero = false, size = 0;
  const place = (key: bigint): number => Number(key & BigInt(table.length - 1));
  const slotFor = (key: bigint): number => {
    let slot = place(key);
    while (table[slot] !== 0n && table[slot] !== key) slot = (slot + 1) & (table.length - 1);
    return slot;
  };
  for (const key of keys) {
    if (key === 0n) zero = true;
    else table[slotFor(key)] = key;
    size++;
    if (size <= table.length / 2) continue;
    const old = table, expanded = new BigUint64Array(old.length * 2);
    expanded.set(old); table = expanded;
    for (let i = 0; i < old.length || (i < table.length && table[i] !== 0n); i++) {
      const value = table[i]!;
      if (value === 0n || place(value) === i) continue;
      const slot = slotFor(value);
      if (table[slot] === value) continue;
      table[slot] = value; table[i] = 0n;
    }
  }
  return [...(zero ? [0n] : []), ...table.filter((key) => key !== 0n)];
}
export function combinedLargeLength(config: CombinedConfig): number {
  const width = config.hashBits === 32 ? 5 : 6;
  return 1 + Math.ceil(2 ** config.precision * width / 8) +
    (config.hashBits - config.precision + 2) * 4 + (config.precision >= 16 ? 4 : 2);
}
export function encodeCombined(state: CombinedState, config: CombinedConfig): Buffer {
  if (state.ranks === undefined) {
    const keys = state.medium ? orderedKeys(state.keys) : [...state.keys];
    const values = Buffer.alloc(keys.length * config.keyBytes);
    keys.forEach((key, i) => config.keyBytes === 4
      ? values.writeUInt32LE(Number(key), i * 4) : values.writeBigUInt64LE(key, i * 8));
    return Buffer.concat([Buffer.from([state.medium ? 2 : 1]), varUInt(keys.length), values]);
  }
  const width = config.hashBits === 32 ? 5 : 6;
  const rankBytes = Math.ceil(state.ranks.length * width / 8);
  const out = Buffer.alloc(combinedLargeLength(config)); out[0] = 3;
  for (let i = 0; i < state.ranks.length; i++) {
    const bit = i * width, offset = 1 + (bit >>> 3), shift = bit & 7;
    out.writeUInt16LE(out.readUInt16LE(offset) | (state.ranks[i]! << shift), offset);
  }
  const counts = rankCounts(state.ranks, config);
  counts.forEach((count, i) => out.writeUInt32LE(count, 1 + rankBytes + i * 4));
  if (config.precision >= 16) out.writeUInt32LE(counts[0]!, out.length - 4);
  else out.writeUInt16LE(counts[0]!, out.length - 2);
  return out;
}
export function decodeCombined(bytes: Buffer, offset: number, config: CombinedConfig): { state: CombinedState; length: number } {
  const flag = bytes[offset];
  if (flag === 1 || flag === 2) {
    const count = readCount(bytes, offset + 1);
    if (count.count > (flag === 1 ? 16 : mediumLimit(config))) throw new Error('Invalid combined state size');
    const start = offset + 1 + count.length, length = 1 + count.length + count.count * config.keyBytes;
    if (offset + length > bytes.length) throw new Error('Incomplete combined state');
    const state = emptyCombined(); state.medium = flag === 2;
    for (let i = 0; i < count.count; i++) state.keys.add(config.keyBytes === 4
      ? BigInt(bytes.readUInt32LE(start + i * 4)) : bytes.readBigUInt64LE(start + i * 8));
    return { state, length };
  }
  const length = combinedLargeLength(config);
  if (flag !== 3 || offset + length > bytes.length) throw new Error('Invalid combined HLL state');
  const width = config.hashBits === 32 ? 5 : 6, ranks = new Uint8Array(2 ** config.precision);
  for (let i = 0; i < ranks.length; i++) {
    const bit = i * width;
    ranks[i] = (bytes.readUInt16LE(offset + 1 + (bit >>> 3)) >>> (bit & 7)) & ((1 << width) - 1);
    if (ranks[i]! > config.hashBits - config.precision + 1) throw new Error('Invalid combined HLL rank');
  }
  return { state: { keys: new Set(), medium: true, ranks }, length };
}

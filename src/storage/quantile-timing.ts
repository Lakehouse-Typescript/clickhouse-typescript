import { intHash32 } from './cityhash.js';

export interface QuantileTiming extends Record<string, unknown> {
  kind: 'tiny' | 'medium' | 'large';
  values: number[];
  histogram: bigint[];
  count: bigint;
  hasInput: boolean;
}

const TINY_LIMIT = 31;
const MEDIUM_LIMIT = 5672;
const SMALL_LIMIT = 1024;
const MAX_VALUE = 30000;
const BIG_WIDTH = 16;
const BIN_COUNT = SMALL_LIMIT + (MAX_VALUE - SMALL_LIMIT) / BIG_WIDTH;
export const QUANTILE_TIMING_HISTOGRAM_BYTES = BIN_COUNT * 8;
export const QUANTILE_TIMING_BINS = BIN_COUNT;

export function emptyQuantileTiming(): QuantileTiming {
  return { kind: 'tiny', values: [], histogram: [], count: 0n, hasInput: false };
}

function insertLarge(state: QuantileTiming, value: number, weight: bigint): void {
  state.count = BigInt.asUintN(64, state.count + weight);
  const index = value < SMALL_LIMIT ? value : value < MAX_VALUE
    ? SMALL_LIMIT + Math.floor((value - SMALL_LIMIT) / BIG_WIDTH) : -1;
  if (index >= 0) state.histogram[index] = BigInt.asUintN(64, state.histogram[index]! + weight);
}

function toLarge(state: QuantileTiming): void {
  if (state.kind === 'large') return;
  const values = state.values;
  state.kind = 'large';
  state.values = [];
  state.histogram = Array<bigint>(BIN_COUNT).fill(0n);
  state.count = 0n;
  for (const value of values) insertLarge(state, value, 1n);
}

export function addQuantileTiming(state: QuantileTiming, input: unknown, weight?: unknown): void {
  if (input === null || weight === null) return;
  state.hasInput = true;
  const value = typeof input === 'boolean' ? Number(input) : input as number | bigint;
  if (typeof value === 'bigint' ? value < 0n || value > 0x7fff_ffff_ffff_ffffn
    : !Number.isFinite(value) || value < 0 || value > 2 ** 63) return;
  const time = Math.min(MAX_VALUE, Math.trunc(Number(value)));
  if (weight !== undefined) {
    const amount = BigInt.asUintN(64, BigInt(weight as number | bigint | boolean));
    if (state.kind === 'tiny' && amount < BigInt(TINY_LIMIT) &&
        BigInt(state.values.length) + amount <= BigInt(TINY_LIMIT)) {
      for (let i = 0; i < Number(amount); i++) state.values.push(time);
    } else {
      toLarge(state);
      insertLarge(state, time, amount);
    }
    return;
  }
  if (state.kind === 'tiny' && state.values.length < TINY_LIMIT) {
    state.values.push(time);
    return;
  }
  if (state.kind === 'tiny') state.kind = 'medium';
  if (state.kind === 'medium' && state.values.length >= MEDIUM_LIMIT) toLarge(state);
  if (state.kind === 'medium') state.values.push(time);
  else insertLarge(state, time, 1n);
}

export function mergeQuantileTiming(left: QuantileTiming, right: QuantileTiming): QuantileTiming {
  const result = { ...left, values: [...left.values], histogram: [...left.histogram],
    hasInput: left.hasInput || right.hasInput };
  if (result.kind === 'tiny' && right.kind === 'tiny' && result.values.length + right.values.length <= TINY_LIMIT) {
    result.values.push(...right.values);
    return result;
  }
  if (result.kind === 'tiny' && right.kind !== 'large') result.kind = 'medium';
  if (right.kind === 'large' || result.kind === 'large') {
    toLarge(result);
    if (right.kind === 'large') {
      result.count = BigInt.asUintN(64, result.count + right.count);
      for (let i = 0; i < BIN_COUNT; i++) result.histogram[i] = BigInt.asUintN(64, result.histogram[i]! + right.histogram[i]!);
    } else {
      for (const value of right.values) insertLarge(result, value, 1n);
    }
  } else {
    result.values.push(...right.values);
    if (result.values.length >= MEDIUM_LIMIT) toLarge(result);
  }
  return result;
}

export function quantileTimingIsDense(count: bigint): boolean {
  return BigInt.asUintN(64, count * 2n) > BigInt(BIN_COUNT);
}

export function encodeQuantileTiming(state: QuantileTiming): Buffer {
  if (state.kind !== 'large') {
    const tiny = state.kind === 'tiny';
    const bytes = Buffer.allocUnsafe(1 + (tiny ? 2 : 8) + state.values.length * 2);
    bytes[0] = tiny ? 1 : 2;
    if (tiny) bytes.writeUInt16LE(state.values.length, 1);
    else bytes.writeBigUInt64LE(BigInt(state.values.length), 1);
    const offset = tiny ? 3 : 9;
    state.values.forEach((value, index) => bytes.writeUInt16LE(value, offset + index * 2));
    return bytes;
  }
  if (quantileTimingIsDense(state.count)) {
    const bytes = Buffer.allocUnsafe(9 + BIN_COUNT * 8);
    bytes[0] = 3;
    bytes.writeBigUInt64LE(state.count, 1);
    state.histogram.forEach((count, index) => bytes.writeBigUInt64LE(count, 9 + index * 8));
    return bytes;
  }
  const parts = [Buffer.from([3]), Buffer.alloc(8)];
  parts[1]!.writeBigUInt64LE(state.count);
  state.histogram.forEach((count, index) => {
    if (count === 0n) return;
    const entry = Buffer.allocUnsafe(10);
    entry.writeUInt16LE(index);
    entry.writeBigUInt64LE(count, 2);
    parts.push(entry);
  });
  const end = Buffer.alloc(2);
  end.writeUInt16LE(MAX_VALUE);
  return Buffer.concat([...parts, end]);
}

export function quantileTimingStateLength(bytes: Uint8Array, offset = 0): number {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = offset;
  const requireBytes = (count: number): void => {
    if (offset < 0 || offset + count > data.length) throw new Error('Incomplete quantileTiming state');
    offset += count;
  };
  requireBytes(1);
  const kind = data[start];
  if (kind === 1) {
    requireBytes(2);
    const size = data.readUInt16LE(start + 1);
    if (size > TINY_LIMIT) throw new Error('Invalid quantileTiming tiny state');
    requireBytes(size * 2);
  } else if (kind === 2) {
    requireBytes(8);
    const size = data.readBigUInt64LE(start + 1);
    if (size > 10000n) throw new Error('Invalid quantileTiming medium state');
    requireBytes(Number(size) * 2);
  } else if (kind === 3) {
    requireBytes(8);
    if (quantileTimingIsDense(data.readBigUInt64LE(start + 1))) requireBytes(BIN_COUNT * 8);
    else {
      for (let entries = 0; ; entries++) {
        if (entries > BIN_COUNT) throw new Error('Oversized quantileTiming histogram');
        requireBytes(2);
        const index = data.readUInt16LE(offset - 2);
        if (index === MAX_VALUE) break;
        if (index >= BIN_COUNT) throw new Error('Invalid quantileTiming histogram index');
        requireBytes(8);
      }
    }
  } else throw new Error('Invalid quantileTiming state kind');
  return offset - start;
}

export function decodeQuantileTiming(bytes: Uint8Array): QuantileTiming {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (quantileTimingStateLength(data) !== data.length) throw new Error('Trailing quantileTiming state bytes');
  const state = emptyQuantileTiming();
  state.hasInput = true;
  if (data[0] === 1 || data[0] === 2) {
    const tiny = data[0] === 1;
    state.kind = tiny ? 'tiny' : 'medium';
    const count = tiny ? data.readUInt16LE(1) : Number(data.readBigUInt64LE(1));
    const offset = tiny ? 3 : 9;
    state.values = Array.from({ length: count }, (_, i) => data.readUInt16LE(offset + i * 2));
  } else {
    state.kind = 'large';
    state.count = data.readBigUInt64LE(1);
    state.histogram = Array<bigint>(BIN_COUNT).fill(0n);
    if (quantileTimingIsDense(state.count)) {
      for (let i = 0; i < BIN_COUNT; i++) state.histogram[i] = data.readBigUInt64LE(9 + i * 8);
    } else {
      for (let offset = 9; data.readUInt16LE(offset) !== MAX_VALUE; offset += 10) {
        state.histogram[data.readUInt16LE(offset)] = data.readBigUInt64LE(offset + 2);
      }
    }
  }
  return state;
}

export function quantileTimingValues(state: QuantileTiming, levels: readonly (number | bigint)[] | undefined,
  plural: boolean): unknown {
  const values = state.kind === 'large' ? undefined : [...state.values].sort((a, b) => a - b);
  const results = (levels ?? [0.5]).map((level) => {
    if (values !== undefined) {
      if (values.length === 0) return state.kind === 'tiny' ? NaN : 0;
      return values[Math.min(values.length - 1, Math.floor(Number(level) * values.length))]!;
    }
    const position = Math.ceil(Number(state.count) * Number(level));
    let accumulated = 0;
    for (let i = 0; i < BIN_COUNT; i++) {
      const count = state.histogram[i]!;
      if (count === 0n) continue;
      accumulated += Number(count);
      if (accumulated >= position) return i < SMALL_LIMIT ? i
        : SMALL_LIMIT + (i - SMALL_LIMIT) * BIG_WIDTH + intHash32(BigInt(i - SMALL_LIMIT)) % BIG_WIDTH - BIG_WIDTH / 2;
    }
    return MAX_VALUE;
  });
  return plural ? results : results[0];
}

import { baseDataType, type ColumnValue, type DataType } from './types.js';
import { decimalTypeInfo } from './decimal.js';
import { sortClickHouseFloats } from './clickhouse-float-sort.js';
import { createFloatBitArray, mapPreservingFloatBits } from './float-bits.js';

type GKValue = number | bigint | boolean;
interface Sample { value: GKValue; g: bigint; delta: bigint }

export interface QuantileGK extends Record<string, unknown> {
  relativeError: number;
  count: bigint;
  sampled: Sample[];
  head: GKValue[];
  compressed: boolean;
  hasInput: boolean;
  floatWidth?: 32 | 64;
}

const COMPRESS_THRESHOLD = 10000;
const HEAD_SIZE = 50000;
const MAX_SAMPLES = 100_000_000n;

export function quantileGKValueWidth(type: DataType): number {
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return decimal.width / 8;
  const base = baseDataType(type);
  if (base === 'Bool' || base === 'Int8' || base === 'UInt8') return 1;
  if (base === 'Date' || base === 'Int16' || base === 'UInt16') return 2;
  if (base === 'DateTime' || base === 'Float32' || base === 'Int32' || base === 'UInt32') return 4;
  if (base === 'DateTime64' || base === 'Float64' || base === 'Int64' || base === 'UInt64') return 8;
  if (base === 'Int128' || base === 'UInt128') return 16;
  if (base === 'Int256' || base === 'UInt256') return 32;
  throw new Error('Unsupported quantileGK value type ' + type);
}

export function emptyQuantileGK(accuracy: number | bigint): QuantileGK {
  if (BigInt(accuracy) <= 0n || BigInt(accuracy) > 0x7fff_ffff_ffff_ffffn) throw new Error('Invalid quantileGK accuracy');
  return { relativeError: 1 / Number(accuracy), count: 0n, sampled: [], head: createFloatBitArray<GKValue>(), compressed: false, hasInput: false };
}

function compare(left: GKValue, right: GKValue): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function copy(state: QuantileGK): QuantileGK {
  return { ...state, sampled: state.sampled.map((sample) => ({ ...sample })), head: mapPreservingFloatBits(state.head, (value) => value) };
}

function insertHead(state: QuantileGK): void {
  if (state.head.length === 0) return;
  if (state.floatWidth !== undefined && state.head.some((value) => typeof value === 'number' && (Number.isNaN(value) || Object.is(value, -0)))) {
    sortClickHouseFloats(state.head as number[], state.floatWidth);
  } else state.head.sort(compare);
  const merged: Sample[] = [];
  let index = 0, count = state.count;
  for (let i = 0; i < state.head.length; i++) {
    const value = state.head[i]!;
    while (index < state.sampled.length && state.sampled[index]!.value <= value) merged.push(state.sampled[index++]!);
    count++;
    const edge = merged.length === 0 || index === state.sampled.length && i === state.head.length - 1;
    const delta = edge ? 0n : BigInt(Math.floor(2 * state.relativeError * Number(count)));
    merged.push({ value, g: 1n, delta });
  }
  while (index < state.sampled.length) merged.push(state.sampled[index++]!);
  state.sampled = merged;
  state.head = createFloatBitArray<GKValue>();
  state.count = count;
}

function compressSamples(state: QuantileGK, threshold: number): void {
  const samples = state.sampled;
  if (samples.length === 0) return;
  const reversed: Sample[] = [];
  let head = { ...samples[samples.length - 1]! };
  for (let i = samples.length - 2; i >= 1; i--) {
    const sample = samples[i]!;
    if (Number(sample.g + head.g + head.delta) < threshold) head.g += sample.g;
    else {
      reversed.push(head);
      head = { ...sample };
    }
  }
  reversed.push(head);
  if (samples.length > 1 && samples[0]!.value <= head.value) reversed.push(samples[0]!);
  state.sampled = reversed.reverse();
}

function compress(state: QuantileGK): void {
  if (state.compressed) return;
  insertHead(state);
  compressSamples(state, 2 * state.relativeError * Number(state.count));
  state.compressed = true;
}

export function addQuantileGK(state: QuantileGK, value: unknown, type: DataType): void {
  if (value === null) return;
  if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') {
    throw new Error('quantileGK expects a numeric value');
  }
  if (state.floatWidth === undefined && (!state.hasInput || typeof value === 'number' && (Number.isNaN(value) || Object.is(value, -0)))) {
    const base = baseDataType(type);
    if (base === 'Float32' || base === 'Float64') state.floatWidth = base === 'Float32' ? 32 : 64;
  }
  state.hasInput = true;
  state.head.push(value);
  state.compressed = false;
  if (state.head.length >= HEAD_SIZE) {
    insertHead(state);
    if (state.sampled.length >= COMPRESS_THRESHOLD) compress(state);
  }
}

export function mergeQuantileGK(left: QuantileGK, right: QuantileGK): QuantileGK {
  const result = copy(left), other = copy(right);
  compress(result);
  compress(other);
  result.hasInput ||= other.hasInput;
  if (other.count === 0n) return result;
  if (result.count === 0n) return { ...other, hasInput: result.hasInput };
  const a = result.sampled, b = other.sampled, merged: Sample[] = [];
  const extraA = BigInt(Math.floor(2 * other.relativeError * Number(other.count)));
  const extraB = BigInt(Math.floor(2 * result.relativeError * Number(result.count)));
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i]!.value < b[j]!.value) {
      const sample = a[i++]!;
      merged.push({ ...sample, delta: sample.delta + (j > 0 ? extraA : 0n) });
    } else {
      const sample = b[j++]!;
      merged.push({ ...sample, delta: sample.delta + (i > 0 ? extraB : 0n) });
    }
  }
  while (i < a.length) merged.push(a[i++]!);
  while (j < b.length) merged.push(b[j++]!);
  result.sampled = merged;
  result.relativeError = Math.max(result.relativeError, other.relativeError);
  result.count += other.count;
  compressSamples(result, 2 * result.relativeError * Number(result.count));
  result.compressed = true;
  return result;
}

export function quantileGKValues(
  state: QuantileGK, levels: readonly (number | bigint)[] | undefined, plural: boolean, defaultValue: ColumnValue,
): unknown {
  const current = copy(state);
  compress(current);
  const samples = current.sampled, requested = levels ?? [0.5];
  const result: ColumnValue[] = Array.from({ length: requested.length }, () => defaultValue);
  if (samples.length === 0) return plural ? result : result[0];
  let maximum = 0n;
  for (const sample of samples) if (sample.g + sample.delta > maximum) maximum = sample.g + sample.delta;
  const error = Number(maximum / 2n);
  const order = requested.map((_, index) => index).sort((a, b) => Number(requested[a]) - Number(requested[b]));
  let index = 0, minRank = samples[0]!.g;
  for (const position of order) {
    const level = Number(requested[position]);
    if (level <= current.relativeError) result[position] = samples[0]!.value;
    else if (level >= 1 - current.relativeError) result[position] = samples[samples.length - 1]!.value;
    else {
      const rank = Math.ceil(level * Number(current.count));
      while (index < samples.length - 1) {
        const sample = samples[index]!;
        if (Number(minRank + sample.delta) - error <= rank && rank <= Number(minRank) + error) break;
        index++;
        minRank += samples[index]!.g;
      }
      result[position] = samples[index]!.value;
      if (index === samples.length - 1) minRank = 0n;
    }
  }
  return plural ? result : result[0];
}

export function quantileGKSampleCount(bytes: Uint8Array, offset = 0): number {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (offset < 0 || offset + 32 > data.length) throw new Error('Incomplete quantileGK header');
  if (data.readBigUInt64LE(offset) !== BigInt(COMPRESS_THRESHOLD)) throw new Error('Invalid quantileGK threshold');
  const error = data.readDoubleLE(offset + 8), count = data.readBigUInt64LE(offset + 24);
  if (!Number.isFinite(error) || error < 0 || error > 1 || count > MAX_SAMPLES) throw new Error('Invalid quantileGK header');
  return Number(count);
}

export function quantileGKStateLength(bytes: Uint8Array, offset: number, width: number): number {
  const count = quantileGKSampleCount(bytes, offset);
  const length = 32 + count * (width + 16);
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (offset + length > data.length) throw new Error('Incomplete quantileGK state');
  return length;
}

export function encodeQuantileGK(state: QuantileGK, width: number, encode: (value: ColumnValue) => Buffer): Buffer {
  const current = copy(state);
  compress(current);
  if (BigInt(current.sampled.length) > MAX_SAMPLES) throw new Error('Oversized quantileGK state');
  const bytes = Buffer.allocUnsafe(32 + current.sampled.length * (width + 16));
  bytes.writeBigUInt64LE(BigInt(COMPRESS_THRESHOLD), 0);
  bytes.writeDoubleLE(current.relativeError, 8);
  bytes.writeBigUInt64LE(current.count, 16);
  bytes.writeBigUInt64LE(BigInt(current.sampled.length), 24);
  let offset = 32;
  for (const sample of current.sampled) {
    const value = encode(sample.value);
    if (value.length !== width) throw new Error('Invalid quantileGK value width');
    value.copy(bytes, offset);
    bytes.writeBigInt64LE(sample.g, offset + width);
    bytes.writeBigInt64LE(sample.delta, offset + width + 8);
    offset += width + 16;
  }
  return bytes;
}

export function decodeQuantileGK(bytes: Buffer, width: number, decode: (bytes: Buffer, offset: number) => ColumnValue): QuantileGK {
  const length = quantileGKStateLength(bytes, 0, width);
  if (length !== bytes.length) throw new Error('Trailing quantileGK state bytes');
  const state: QuantileGK = { relativeError: bytes.readDoubleLE(8), count: bytes.readBigUInt64LE(16),
    sampled: [], head: [], compressed: true, hasInput: true };
  for (let offset = 32; offset < length; offset += width + 16) {
    const value = decode(bytes, offset);
    if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') throw new Error('Invalid quantileGK value');
    const g = bytes.readBigInt64LE(offset + width), delta = bytes.readBigInt64LE(offset + width + 8);
    if (g <= 0n || delta < 0n) throw new Error('Invalid quantileGK rank');
    state.sampled.push({ value, g, delta });
  }
  return state;
}

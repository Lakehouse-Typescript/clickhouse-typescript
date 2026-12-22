import { rawIntHash64 } from './uniq-sketch.js';

export interface QuantileDeterministic extends Record<string, unknown> {
  samples: { value: unknown; hash: number }[];
  total: bigint;
  skip: number;
  hasInput: boolean;
}

const SAMPLE_LIMIT = 8192;
const MAX_SKIP = 31;
const MAX_READ_SAMPLES = 1_048_576n;

export function emptyQuantileDeterministic(): QuantileDeterministic {
  return { samples: [], total: 0n, skip: 0, hasInput: false };
}

function accepts(hash: number, skip: number): boolean {
  return skip === 0 || (hash & (skip === MAX_SKIP ? 0xffff_ffff : 2 ** skip - 1)) === 0;
}

function setSkip(state: QuantileDeterministic, skip: number): void {
  if (skip > MAX_SKIP) throw new Error('quantileDeterministic skip degree exceeds its maximum');
  state.skip = skip;
  state.samples = state.samples.filter(({ hash }) => accepts(hash, skip));
}

function insertSample(state: QuantileDeterministic, value: unknown, hash: number): void {
  if (!accepts(hash, state.skip)) return;
  while (state.samples.length >= SAMPLE_LIMIT) {
    setSkip(state, state.skip + 1);
    if (!accepts(hash, state.skip)) return;
  }
  state.samples.push({ value, hash });
}

export function addQuantileDeterministic(state: QuantileDeterministic, value: unknown, determinator: unknown): void {
  if (value === null || determinator === null) return;
  state.hasInput = true;
  if (typeof value === 'number' && Number.isNaN(value)) return;
  const hash = Number(rawIntHash64(BigInt(determinator as number | bigint | boolean)) & 0xffff_ffffn);
  insertSample(state, value, hash);
  state.total = BigInt.asUintN(64, state.total + 1n);
}

export function mergeQuantileDeterministic(left: QuantileDeterministic, right: QuantileDeterministic): QuantileDeterministic {
  const result = { ...left, samples: [...left.samples], hasInput: left.hasInput || right.hasInput };
  if (result.skip < right.skip) setSkip(result, right.skip);
  for (const sample of right.samples) insertSample(result, sample.value, sample.hash);
  result.total = BigInt.asUintN(64, result.total + right.total);
  return result;
}

export function quantileDeterministicValues(
  state: QuantileDeterministic, levels: readonly (number | bigint)[] | undefined, plural: boolean, temporal: boolean,
): unknown {
  const number = (value: unknown): number | bigint => typeof value === 'boolean' ? Number(value) : value as number | bigint;
  const sorted = [...state.samples].sort((a, b) => {
    const x = number(a.value), y = number(b.value);
    return x < y ? -1 : x > y ? 1 : a.hash - b.hash;
  });
  const results = (levels ?? [0.5]).map((level) => {
    if (sorted.length === 0) return temporal ? 0 : NaN;
    const index = Math.max(0, Math.min(sorted.length - 1, Number(level) * (sorted.length - 1)));
    const left = Math.floor(index), a = Number(number(sorted[left]!.value));
    if (left + 1 === sorted.length) return temporal ? Math.trunc(a) : a;
    const b = Number(number(sorted[left + 1]!.value));
    const value = a * (left + 1 - index) + b * (index - left);
    return temporal ? Math.trunc(value) : value;
  });
  return plural ? results : results[0];
}

export function deterministicPairWidth(valueWidth: number): number {
  const hashOffset = Math.max(4, valueWidth);
  return valueWidth < 8 ? 8 : hashOffset + 8;
}

export function deterministicSampleCount(header: Buffer): number {
  if (header.length !== 16) throw new Error('Invalid quantileDeterministic state header');
  const size = header.readBigUInt64LE(0), total = header.readBigUInt64LE(8);
  const count = size < total ? size : total;
  if (count > MAX_READ_SAMPLES) throw new Error('Oversized quantileDeterministic state');
  return Number(count);
}

export function deterministicStateLength(bytes: Uint8Array, offset: number, valueWidth: number, version: 0 | 1): number {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (offset < 0 || offset + 16 > data.length) throw new Error('Incomplete quantileDeterministic state');
  const count = deterministicSampleCount(data.subarray(offset, offset + 16));
  const length = 16 + count * deterministicPairWidth(valueWidth) + version;
  if (offset + length > data.length) throw new Error('Incomplete quantileDeterministic state');
  if (version === 1 && data[offset + length - 1]! > MAX_SKIP) throw new Error('Invalid quantileDeterministic skip degree');
  return length;
}

export function encodeQuantileDeterministic(
  state: QuantileDeterministic, valueWidth: number, version: 0 | 1, encode: (value: unknown) => Buffer,
): Buffer {
  const width = deterministicPairWidth(valueWidth), hashOffset = Math.max(4, valueWidth);
  const bytes = Buffer.alloc(16 + state.samples.length * width + version);
  bytes.writeBigUInt64LE(BigInt(state.samples.length), 0);
  bytes.writeBigUInt64LE(state.total, 8);
  state.samples.forEach(({ value, hash }, index) => {
    const offset = 16 + index * width;
    encode(value).copy(bytes, offset);
    bytes.writeUInt32LE(hash, offset + hashOffset);
  });
  if (version === 1) bytes[bytes.length - 1] = state.skip;
  return bytes;
}

export function decodeQuantileDeterministic(
  bytes: Buffer, valueWidth: number, version: 0 | 1, decode: (bytes: Buffer, offset: number) => unknown,
): QuantileDeterministic {
  const length = deterministicStateLength(bytes, 0, valueWidth, version);
  if (length !== bytes.length) throw new Error('Trailing quantileDeterministic state bytes');
  const count = deterministicSampleCount(bytes.subarray(0, 16)), width = deterministicPairWidth(valueWidth);
  const state = emptyQuantileDeterministic();
  state.total = bytes.readBigUInt64LE(8);
  state.skip = version === 1 ? bytes[bytes.length - 1]! : 0;
  state.hasInput = true;
  for (let index = 0; index < count; index++) {
    const offset = 16 + index * width;
    state.samples.push({ value: decode(bytes, offset), hash: bytes.readUInt32LE(offset + Math.max(4, valueWidth)) });
  }
  return state;
}

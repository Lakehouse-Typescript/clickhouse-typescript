import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { splitNonAlpha, tokenizeText, type TextTokenizer } from './text-tokenizer.js';
import type { ColumnValue, SkippingIndexDefinition } from './types.js';

export interface BloomIndexBits {
  readonly bitCount: number;
  readonly hashCount: number;
  readonly data: string;
}

export interface SetIndexEntry {
  readonly granule: number;
  readonly values: readonly ColumnValue[] | null;
}

export interface BloomIndexEntry {
  readonly granule: number;
  readonly bloom: BloomIndexBits | null;
}

export interface TextIndexEntry {
  readonly granule: number;
  readonly postings: Readonly<Record<string, readonly number[]>> | null;
  readonly utf8Valid?: boolean;
  readonly tokenizerFingerprint?: string;
}

export type TextIndexTransformer = (
  index: SkippingIndexDefinition, phase: 'preprocessor' | 'postprocessor', value: ColumnValue,
) => ColumnValue;

export const DEFAULT_BLOOM_FALSE_POSITIVE_RATE = 0.025;
export const MAX_INDEX_DISTINCT_VALUES = 1_000_000;
const MAX_BLOOM_BITS = 8 * 1024 * 1024;

export function skippingIndexValueKey(value: ColumnValue): string | undefined {
  if (typeof value === 'string') return 'x:' + Buffer.from(value, 'utf8').toString('hex');
  if (typeof value === 'bigint') return 'i:' + value;
  if (typeof value === 'boolean') return 'b:' + value;
  if (typeof value === 'number') return Number.isNaN(value) ? undefined : 'n:' + (value === 0 ? 0 : value);
  if (value instanceof Uint8Array) return 'x:' + Buffer.from(value).toString('hex');
  if (Array.isArray(value)) {
    const elements = value.map(skippingIndexValueKey);
    return elements.some((element) => element === undefined) ? undefined : 't:' + JSON.stringify(elements);
  }
  return undefined;
}

function bloomPositions(key: string, bitCount: number, hashCount: number, seed?: number): number[] {
  const digest = createHash('sha256').update(seed === undefined ? key : seed + ':' + key).digest();
  const first = digest.readUInt32LE(0);
  const step = digest.readUInt32LE(4) | 1;
  const positions: number[] = [];
  for (let i = 0; i < hashCount; i += 1) {
    positions.push(((first + i * (step >>> 0)) % bitCount));
  }
  return positions;
}

export function buildBloomIndex(keys: Iterable<string>, count: number, rate: number): BloomIndexBits | null {
  const bitCount = Math.max(8, Math.ceil(-count * Math.log(rate) / Math.LN2 ** 2 / 8) * 8);
  if (!Number.isSafeInteger(bitCount) || bitCount > MAX_BLOOM_BITS) return null;
  const hashCount = Math.max(1, Math.min(32, Math.round(bitCount / Math.max(1, count) * Math.LN2)));
  return buildBloomBits(keys, bitCount, hashCount);
}

function buildBloomBits(
  keys: Iterable<string>, bitCount: number, hashCount: number, seed?: number,
): BloomIndexBits {
  const bits = Buffer.alloc(bitCount / 8);
  for (const key of keys) {
    for (const position of bloomPositions(key, bitCount, hashCount, seed)) {
      bits[position >>> 3] = bits[position >>> 3]! | 1 << (position & 7);
    }
  }
  return { bitCount, hashCount, data: bits.toString('base64') };
}

export function buildFixedBloomIndex(
  keys: Iterable<string>, sizeBytes: number, hashCount: number, seed: number,
): BloomIndexBits | null {
  const bitCount = sizeBytes * 8;
  if (bitCount > MAX_BLOOM_BITS || hashCount > 32) return null;
  return buildBloomBits(keys, bitCount, hashCount, seed);
}

export function bloomIndexMayContain(bloom: BloomIndexBits, key: string, seed?: number): boolean {
  const bits = Buffer.from(bloom.data, 'base64');
  return bloomPositions(key, bloom.bitCount, bloom.hashCount, seed).every((position) =>
    (bits[position >>> 3]! & 1 << (position & 7)) !== 0);
}

export function isBloomIndexBits(value: unknown): value is BloomIndexBits {
  if (typeof value !== 'object' || value === null) return false;
  const bits = value as Partial<BloomIndexBits>;
  return Number.isSafeInteger(bits.bitCount) && bits.bitCount! >= 8 && bits.bitCount! <= MAX_BLOOM_BITS &&
    bits.bitCount! % 8 === 0 && Number.isSafeInteger(bits.hashCount) && bits.hashCount! >= 1 &&
    bits.hashCount! <= 32 && typeof bits.data === 'string' &&
    Buffer.from(bits.data, 'base64').length === bits.bitCount! / 8;
}

export function likeBloomTokens(pattern: Buffer, tokenizer: TextTokenizer): Buffer[] {
  if (pattern.length > 4096 || !isUtf8(pattern) || pattern.includes(Buffer.from('\uFFFD'))) return [];
  const result: Buffer[] = [];
  let literal: number[] = [];
  let prefix = true;
  const flush = (suffix: boolean): void => {
    const part = Buffer.from(literal);
    if (tokenizer.kind === 'splitByNonAlpha') {
      for (const { token, start } of splitNonAlpha(part)) {
        if ((prefix || start > 0) && (suffix || start + token.length < part.length)) result.push(token);
      }
    } else {
      for (const token of tokenizeText(part, tokenizer)) result.push(token);
    }
    literal = [];
  };
  for (let i = 0; i < pattern.length; i++) {
    const byte = pattern[i]!;
    const next = pattern[i + 1];
    if (byte === 92 && (next === 37 || next === 95 || next === 92)) {
      literal.push(next);
      i++;
    } else if (byte === 37 || byte === 95) {
      flush(false);
      prefix = false;
    } else {
      literal.push(byte);
    }
  }
  flush(true);
  return result;
}

// MurmurHash 2 and 3 by Austin Appleby, public domain.
import {
  add64, high, multiply64, readWord, rotateLeft64, wordsToBigInt, xorShiftRight64,
} from './word64.js';

const M32 = 0x5bd1e995;
const M64_LOW = 0x5bd1e995;
const M64_HIGH = 0xc6a4a793 | 0;

export function murmurHash2x32(data: Uint8Array, seed = 0): number {
  const length = data.length;
  let hash = seed ^ length;
  let offset = 0;
  for (; offset <= length - 4; offset += 4) {
    let word = Math.imul(readWord(data, offset), M32);
    word = Math.imul(word ^ word >>> 24, M32);
    hash = Math.imul(hash, M32) ^ word;
  }
  if (offset < length) {
    for (let index = length - 1; index >= offset; index -= 1) hash ^= data[index]! << (index - offset) * 8;
    hash = Math.imul(hash, M32);
  }
  hash = Math.imul(hash ^ hash >>> 13, M32);
  return (hash ^ hash >>> 15) >>> 0;
}

/** MurmurHash64A with a 32-bit seed. */
export function murmurHash2x64(data: Uint8Array, seed = 0): bigint {
  const length = data.length;
  let low = multiply64(length, 0, M64_LOW, M64_HIGH) ^ seed;
  let upper = high;
  let offset = 0;
  for (; offset <= length - 8; offset += 8) {
    let wordLow = multiply64(readWord(data, offset), readWord(data, offset + 4), M64_LOW, M64_HIGH);
    wordLow = xorShiftRight64(wordLow, high, 47);
    wordLow = multiply64(wordLow, high, M64_LOW, M64_HIGH);
    low = multiply64(low ^ wordLow, upper ^ high, M64_LOW, M64_HIGH);
    upper = high;
  }
  if (offset < length) {
    for (let index = offset; index < length; index += 1) {
      const position = index - offset;
      if (position < 4) low ^= data[index]! << position * 8;
      else upper ^= data[index]! << (position - 4) * 8;
    }
    low = multiply64(low, upper, M64_LOW, M64_HIGH);
    upper = high;
  }
  low = xorShiftRight64(low, upper, 47);
  low = multiply64(low, high, M64_LOW, M64_HIGH);
  low = xorShiftRight64(low, high, 47);
  return wordsToBigInt(low, high);
}

function mix32(hash: number): number {
  hash = Math.imul(hash ^ hash >>> 16, 0x85ebca6b);
  hash = Math.imul(hash ^ hash >>> 13, 0xc2b2ae35);
  return hash ^ hash >>> 16;
}

export function murmurHash3x32(data: Uint8Array, seed = 0): number {
  const length = data.length;
  let hash = seed;
  let offset = 0;
  for (; offset <= length - 4; offset += 4) {
    let word = Math.imul(readWord(data, offset), 0xcc9e2d51);
    word = Math.imul(word << 15 | word >>> 17, 0x1b873593);
    hash ^= word;
    hash = Math.imul(hash << 13 | hash >>> 19, 5) + 0xe6546b64 | 0;
  }
  if (offset < length) {
    let word = 0;
    for (let index = offset; index < length; index += 1) word |= data[index]! << (index - offset) * 8;
    word = Math.imul(word, 0xcc9e2d51);
    hash ^= Math.imul(word << 15 | word >>> 17, 0x1b873593);
  }
  return mix32(hash ^ length) >>> 0;
}

const C1_LOW = 0x114253d5;
const C1_HIGH = 0x87c37b91 | 0;
const C2_LOW = 0x2745937f;
const C2_HIGH = 0x4cf5ad43;

/** The 64-bit finalizer of MurmurHash 3 on two words. */
export function mix64(low: number, upper: number): number {
  low = xorShiftRight64(low, upper, 33);
  low = multiply64(low, high, 0xed558ccd, 0xff51afd7);
  low = xorShiftRight64(low, high, 33);
  low = multiply64(low, high, 0x1a85ec53, 0xc4ceb9fe);
  return xorShiftRight64(low, high, 33);
}

/** The x64 variant with seed 0. Returns both 64-bit halves. */
export function murmurHash3x128(data: Uint8Array): readonly [bigint, bigint] {
  const length = data.length;
  let low1 = 0, high1 = 0, low2 = 0, high2 = 0;
  let offset = 0;
  const first = (wordLow: number, wordHigh: number): void => {
    wordLow = multiply64(wordLow, wordHigh, C1_LOW, C1_HIGH);
    wordLow = rotateLeft64(wordLow, high, 31);
    wordLow = multiply64(wordLow, high, C2_LOW, C2_HIGH);
    low1 ^= wordLow;
    high1 ^= high;
  };
  const second = (wordLow: number, wordHigh: number): void => {
    wordLow = multiply64(wordLow, wordHigh, C2_LOW, C2_HIGH);
    wordLow = rotateLeft64(wordLow, high, 33);
    wordLow = multiply64(wordLow, high, C1_LOW, C1_HIGH);
    low2 ^= wordLow;
    high2 ^= high;
  };
  for (; offset <= length - 16; offset += 16) {
    first(readWord(data, offset), readWord(data, offset + 4));
    low1 = rotateLeft64(low1, high1, 27);
    low1 = add64(low1, high, low2, high2);
    low1 = multiply64(low1, high, 5, 0);
    low1 = add64(low1, high, 0x52dce729, 0);
    high1 = high;
    second(readWord(data, offset + 8), readWord(data, offset + 12));
    low2 = rotateLeft64(low2, high2, 31);
    low2 = add64(low2, high, low1, high1);
    low2 = multiply64(low2, high, 5, 0);
    low2 = add64(low2, high, 0x38495ab5, 0);
    high2 = high;
  }
  if (offset < length) {
    const words = [0, 0, 0, 0];
    for (let index = offset; index < length; index += 1) {
      const position = index - offset;
      words[position >> 2]! |= data[index]! << (position & 3) * 8;
    }
    if (length - offset > 8) second(words[2]!, words[3]!);
    first(words[0]!, words[1]!);
  }
  low1 ^= length;
  low2 ^= length;
  low1 = add64(low1, high1, low2, high2);
  high1 = high;
  low2 = add64(low2, high2, low1, high1);
  high2 = high;
  low1 = mix64(low1, high1);
  high1 = high;
  low2 = mix64(low2, high2);
  high2 = high;
  low1 = add64(low1, high1, low2, high2);
  high1 = high;
  low2 = add64(low2, high2, low1, high1);
  return [wordsToBigInt(low1, high1), wordsToBigInt(low2, high)];
}

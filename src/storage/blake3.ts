// BLAKE3 in its plain hash mode, after the public reference implementation (CC0-1.0 / Apache-2.0).
import { readWord } from './word64.js';

const IV = Int32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19);
const PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const PARENT = 4;
const ROOT = 8;
const CHUNK_BYTES = 1024;

/** Message word order of each of the seven rounds. */
const SCHEDULE = new Uint8Array(7 * 16);
for (let index = 0; index < SCHEDULE.length; index += 1) {
  SCHEDULE[index] = index < 16 ? index : SCHEDULE[index - 16 - index % 16 + PERMUTATION[index % 16]!]!;
}

const state = new Int32Array(16);

function mix(a: number, b: number, c: number, d: number, first: number, second: number): void {
  let va = state[a]!, vb = state[b]!, vc = state[c]!, vd = state[d]!;
  va = va + vb + first | 0;
  vd ^= va;
  vd = vd >>> 16 | vd << 16;
  vc = vc + vd | 0;
  vb ^= vc;
  vb = vb >>> 12 | vb << 20;
  va = va + vb + second | 0;
  vd ^= va;
  vd = vd >>> 8 | vd << 24;
  vc = vc + vd | 0;
  vb ^= vc;
  state[a] = va;
  state[b] = vb >>> 7 | vb << 25;
  state[c] = vc;
  state[d] = vd;
}

function compress(chain: Int32Array, message: Int32Array, counter: number, length: number, flags: number): Int32Array {
  state.set(chain);
  state.set(IV.subarray(0, 4), 8);
  state[12] = counter;
  state[13] = Math.floor(counter / 0x1_0000_0000);
  state[14] = length;
  state[15] = flags;
  for (let round = 0; round < 112; round += 16) {
    const word = (index: number): number => message[SCHEDULE[round + index]!]!;
    mix(0, 4, 8, 12, word(0), word(1));
    mix(1, 5, 9, 13, word(2), word(3));
    mix(2, 6, 10, 14, word(4), word(5));
    mix(3, 7, 11, 15, word(6), word(7));
    mix(0, 5, 10, 15, word(8), word(9));
    mix(1, 6, 11, 12, word(10), word(11));
    mix(2, 7, 8, 13, word(12), word(13));
    mix(3, 4, 9, 14, word(14), word(15));
  }
  const result = new Int32Array(8);
  for (let index = 0; index < 8; index += 1) result[index] = state[index]! ^ state[index + 8]!;
  return result;
}

function chunkValue(data: Uint8Array, start: number, end: number, counter: number, root: number): Int32Array {
  let chain: Int32Array = IV;
  const message = new Int32Array(16);
  let offset = start;
  do {
    const length = Math.min(64, end - offset);
    const last = offset + length >= end;
    message.fill(0);
    const words = length >> 2;
    for (let index = 0; index < words; index += 1) message[index] = readWord(data, offset + index * 4);
    for (let index = words * 4; index < length; index += 1) message[words]! |= data[offset + index]! << (index & 3) * 8;
    chain = compress(chain, message, counter, length,
      (offset === start ? CHUNK_START : 0) | (last ? CHUNK_END | root : 0));
    offset += length;
  } while (offset < end);
  return chain;
}

function subtreeValue(data: Uint8Array, start: number, end: number, root: number): Int32Array {
  const length = end - start;
  if (length <= CHUNK_BYTES) return chunkValue(data, start, end, start / CHUNK_BYTES, root);
  // The left side is the largest power of two chunks that leaves at least one byte for the right side.
  const left = CHUNK_BYTES * 2 ** Math.floor(Math.log2(Math.ceil(length / CHUNK_BYTES) - 1));
  const message = new Int32Array(16);
  message.set(subtreeValue(data, start, start + left, 0));
  message.set(subtreeValue(data, start + left, end, 0), 8);
  return compress(IV, message, 0, 64, PARENT | root);
}

export function blake3(data: Uint8Array): Buffer {
  const hash = subtreeValue(data, 0, data.length, ROOT);
  const result = Buffer.allocUnsafe(32);
  hash.forEach((word, index) => result.writeInt32LE(word, index * 4));
  return result;
}

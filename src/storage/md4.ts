// MD4 as RFC 1320 describes it. Node's OpenSSL no longer offers it by default.
import { readWord } from './word64.js';

const SHIFTS = [3, 7, 11, 19, 3, 5, 9, 13, 3, 9, 11, 15];
const ORDERS = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15],
  [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15],
];

export function md4(data: Uint8Array): Buffer {
  const padded = Buffer.alloc((data.length + 72 >> 6) * 64);
  padded.set(data);
  padded[data.length] = 0x80;
  padded.writeUInt32LE(data.length * 8 >>> 0, padded.length - 8);
  padded.writeUInt32LE(Math.floor(data.length / 0x2000_0000), padded.length - 4);
  const state = Int32Array.of(0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476);
  for (let block = 0; block < padded.length; block += 64) {
    let [a, b, c, d] = state as unknown as [number, number, number, number];
    for (let step = 0; step < 48; step += 1) {
      const round = step >> 4;
      const mixed = round === 0 ? b & c | ~b & d : round === 1 ? b & c | b & d | c & d : b ^ c ^ d;
      const added = round === 0 ? 0 : round === 1 ? 0x5a827999 : 0x6ed9eba1;
      const sum = a + mixed + readWord(padded, block + ORDERS[round]![step & 15]! * 4) + added | 0;
      const shift = SHIFTS[round * 4 + (step & 3)]!;
      [a, b, c, d] = [d, sum << shift | sum >>> 32 - shift, b, c];
    }
    state[0]! += a;
    state[1]! += b;
    state[2]! += c;
    state[3]! += d;
  }
  const result = Buffer.allocUnsafe(16);
  state.forEach((word, index) => result.writeInt32LE(word, index * 4));
  return result;
}

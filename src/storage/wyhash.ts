// wyhash final version 3 by Wang Yi, public domain.
import { foldProduct64, high, readWord, wordsToBigInt } from './word64.js';

const P0_LOW = 0x78bd642f;
const P0_HIGH = 0xa0761d64;
const P1_LOW = 0xa0b428db;
const P1_HIGH = 0xe7037ed1;
const P2_LOW = 0x9c88c6e3;
const P2_HIGH = 0x8ebc6af0;
const P3_LOW = 0x75374cc3;
const P3_HIGH = 0x589965cc;

export function wyHash64(data: Uint8Array): bigint {
  const length = data.length;
  let low = P0_LOW | 0;
  let upper = P0_HIGH | 0;
  let aLow = 0, aHigh = 0, bLow = 0, bHigh = 0;
  if (length <= 16) {
    if (length >= 4) {
      const middle = length >>> 3 << 2;
      aHigh = readWord(data, 0);
      aLow = readWord(data, middle);
      bHigh = readWord(data, length - 4);
      bLow = readWord(data, length - 4 - middle);
    } else if (length > 0) aLow = data[0]! << 16 | data[length >>> 1]! << 8 | data[length - 1]!;
  } else {
    let offset = 0;
    const mix = (at: number, secretLow: number, secretHigh: number, stateLow: number, stateHigh: number): number =>
      foldProduct64(readWord(data, at) ^ secretLow, readWord(data, at + 4) ^ secretHigh,
        readWord(data, at + 8) ^ stateLow, readWord(data, at + 12) ^ stateHigh);
    let remaining = length;
    if (remaining > 48) {
      let low1 = low, high1 = upper, low2 = low, high2 = upper;
      do {
        low = mix(offset, P1_LOW, P1_HIGH, low, upper);
        upper = high;
        low1 = mix(offset + 16, P2_LOW, P2_HIGH, low1, high1);
        high1 = high;
        low2 = mix(offset + 32, P3_LOW, P3_HIGH, low2, high2);
        high2 = high;
        offset += 48;
        remaining -= 48;
      } while (remaining > 48);
      low ^= low1 ^ low2;
      upper ^= high1 ^ high2;
    }
    while (remaining > 16) {
      low = mix(offset, P1_LOW, P1_HIGH, low, upper);
      upper = high;
      offset += 16;
      remaining -= 16;
    }
    aLow = readWord(data, length - 16);
    aHigh = readWord(data, length - 12);
    bLow = readWord(data, length - 8);
    bHigh = readWord(data, length - 4);
  }
  low = foldProduct64(aLow ^ P1_LOW, aHigh ^ P1_HIGH, bLow ^ low, bHigh ^ upper);
  low = foldProduct64(P1_LOW ^ length, P1_HIGH, low, high);
  return wordsToBigInt(low, high);
}

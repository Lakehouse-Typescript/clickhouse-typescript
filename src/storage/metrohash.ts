// MetroHash 64 (variant 1) by J. Andrew Rogers, Apache-2.0.
import { add64, high, multiply64, readWord, rotateLeft64, wordsToBigInt } from './word64.js';

const K0 = 0xc83a91e1;
const K1 = 0x8648dbdb;
const K2 = 0x7bdec03b;
const K3 = 0x2f5870a5;

/** `rotateRight(value, bits) * factor`, or the bare rotation for factor 0. */
function rotated(low: number, upper: number, bits: number, factor: number): number {
  low = rotateLeft64(low, upper, 64 - bits);
  return factor === 0 ? low : multiply64(low, high, factor, 0);
}

export function metroHash64(data: Uint8Array): bigint {
  const length = data.length;
  let low = multiply64(K2, 0, K0, 0);
  low = add64(low, high, length, 0);
  let upper = high;
  let offset = 0;
  if (length >= 32) {
    const lows = [low, low, low, low];
    const uppers = [upper, upper, upper, upper];
    const factors = [K0, K1, K2, K3];
    do {
      for (let lane = 0; lane < 4; lane += 1) {
        let value = multiply64(readWord(data, offset), readWord(data, offset + 4), factors[lane]!, 0);
        value = add64(value, high, lows[lane]!, uppers[lane]!);
        value = rotateLeft64(value, high, 35);
        const other = lane ^ 2;
        lows[lane] = add64(value, high, lows[other]!, uppers[other]!);
        uppers[lane] = high;
        offset += 8;
      }
    } while (offset <= length - 32);
    const mix = (target: number, left: number, right: number, added: number, factor: number, last: number): void => {
      let value = add64(lows[left]!, uppers[left]!, lows[right]!, uppers[right]!);
      value = multiply64(value, high, factor, 0);
      value = add64(value, high, lows[added]!, uppers[added]!);
      lows[target]! ^= rotated(value, high, 33, last);
      uppers[target]! ^= high;
    };
    mix(2, 0, 3, 1, K0, K1);
    mix(3, 1, 2, 0, K1, K0);
    mix(0, 0, 2, 3, K0, K1);
    mix(1, 1, 3, 2, K1, K0);
    low = add64(low, upper, lows[0]! ^ lows[1]!, uppers[0]! ^ uppers[1]!);
    upper = high;
  }
  if (length - offset >= 16) {
    let low0 = multiply64(readWord(data, offset), readWord(data, offset + 4), K0, 0);
    low0 = add64(low0, high, low, upper);
    low0 = rotated(low0, high, 33, K1);
    let high0 = high;
    let low1 = multiply64(readWord(data, offset + 8), readWord(data, offset + 12), K1, 0);
    low1 = add64(low1, high, low, upper);
    low1 = rotated(low1, high, 33, K2);
    let high1 = high;
    offset += 16;
    let mixed = multiply64(low0, high0, K0, 0);
    mixed = rotated(mixed, high, 35, 0);
    low0 ^= add64(mixed, high, low1, high1);
    high0 ^= high;
    mixed = multiply64(low1, high1, K3, 0);
    mixed = rotated(mixed, high, 35, 0);
    low1 ^= add64(mixed, high, low0, high0);
    high1 ^= high;
    low = add64(low, upper, low1, high1);
    upper = high;
  }
  const append = (wordLow: number, wordHigh: number, bits: number): void => {
    wordLow = multiply64(wordLow, wordHigh, K3, 0);
    low = add64(low, upper, wordLow, high);
    upper = high;
    low ^= rotated(low, upper, bits, K1);
    upper ^= high;
  };
  if (length - offset >= 8) {
    append(readWord(data, offset), readWord(data, offset + 4), 33);
    offset += 8;
  }
  if (length - offset >= 4) {
    append(readWord(data, offset), 0, 15);
    offset += 4;
  }
  if (length - offset >= 2) {
    append(data[offset]! | data[offset + 1]! << 8, 0, 13);
    offset += 2;
  }
  if (length > offset) append(data[offset]!, 0, 25);
  low ^= rotated(low, upper, 33, 0);
  upper ^= high;
  low = multiply64(low, upper, K0, 0);
  upper = high;
  low ^= rotated(low, upper, 33, 0);
  return wordsToBigInt(low, upper ^ high);
}

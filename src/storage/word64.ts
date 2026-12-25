/*
 * 64-bit arithmetic on pairs of 32-bit words. Hash loops run about ten times faster with it than with BigInt.
 * Each function returns the low word of its result and leaves the high word in `high`.
 */

/** High word of the last result. Read it before the next call. */
export let high = 0;

const scratchWords = new Uint32Array(2);
const scratchValue = new BigUint64Array(scratchWords.buffer);

/** High half of the product of two unsigned 32-bit words. */
export function multiplyHigh32(left: number, right: number): number {
  left >>>= 0;
  right >>>= 0;
  return ((left * right - (Math.imul(left, right) >>> 0)) / 0x1_0000_0000 + 0.5) >>> 0;
}

export function multiply64(leftLow: number, leftHigh: number, rightLow: number, rightHigh: number): number {
  high = (multiplyHigh32(leftLow, rightLow) + Math.imul(leftLow, rightHigh) + Math.imul(leftHigh, rightLow)) | 0;
  return Math.imul(leftLow, rightLow);
}

export function add64(leftLow: number, leftHigh: number, rightLow: number, rightHigh: number): number {
  const low = (leftLow + rightLow) | 0;
  high = (leftHigh + rightHigh + ((low >>> 0) < (leftLow >>> 0) ? 1 : 0)) | 0;
  return low;
}

export function rotateLeft64(low: number, highWord: number, bits: number): number {
  if (bits >= 32) [low, highWord, bits] = [highWord, low, bits - 32];
  if (bits === 0) {
    high = highWord;
    return low;
  }
  high = (highWord << bits) | (low >>> (32 - bits));
  return (low << bits) | (highWord >>> (32 - bits));
}

/** `value ^ (value >> bits)` */
export function xorShiftRight64(low: number, highWord: number, bits: number): number {
  if (bits >= 32) {
    high = highWord;
    return low ^ (highWord >>> (bits - 32));
  }
  high = highWord ^ (highWord >>> bits);
  return low ^ ((low >>> bits) | (highWord << (32 - bits)));
}

/** Third and fourth word of the last wide product, from low to high. */
export let upperLow = 0;
export let upperHigh = 0;

/** The full 128-bit product. Its upper half is in `upperLow` and `upperHigh`. */
export function multiplyWide(leftLow: number, leftHigh: number, rightLow: number, rightHigh: number): number {
  const second = multiplyHigh32(leftLow, rightLow) + (Math.imul(leftLow, rightHigh) >>> 0) + (Math.imul(leftHigh, rightLow) >>> 0);
  const third = multiplyHigh32(leftLow, rightHigh) + multiplyHigh32(leftHigh, rightLow) + (Math.imul(leftHigh, rightHigh) >>> 0) +
    Math.floor(second / 0x1_0000_0000);
  high = second | 0;
  upperLow = third | 0;
  upperHigh = (multiplyHigh32(leftHigh, rightHigh) + Math.floor(third / 0x1_0000_0000)) | 0;
  return Math.imul(leftLow, rightLow);
}

/** The 128-bit product with its halves combined by XOR. */
export function foldProduct64(leftLow: number, leftHigh: number, rightLow: number, rightHigh: number): number {
  const low = multiplyWide(leftLow, leftHigh, rightLow, rightHigh);
  high ^= upperHigh;
  return low ^ upperLow;
}

export function wordsToBigInt(low: number, highWord: number): bigint {
  scratchWords[0] = low;
  scratchWords[1] = highWord;
  return scratchValue[0]!;
}

/** Splits a 64-bit value into words. */
export function splitBigInt(value: bigint): number {
  scratchValue[0] = value;
  high = scratchWords[1]! | 0;
  return scratchWords[0]! | 0;
}

export function readWord(data: Uint8Array, offset: number): number {
  return data[offset]! | data[offset + 1]! << 8 | data[offset + 2]! << 16 | data[offset + 3]! << 24;
}

export function byteSwap32(value: number): number {
  return (value << 24 | (value & 0xff00) << 8 | (value >>> 8 & 0xff00) | value >>> 24) | 0;
}

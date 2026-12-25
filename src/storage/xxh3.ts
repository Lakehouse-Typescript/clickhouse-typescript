// XXH3 by Yann Collet, BSD-2-Clause: the default secret and seed 0.
import {
  add64, byteSwap32, foldProduct64, high, multiply64, multiplyHigh32, multiplyWide, readWord, rotateLeft64,
  upperHigh, upperLow, wordsToBigInt, xorShiftRight64,
} from './word64.js';

const SECRET = Buffer.from(
  'b8fe6c3923a44bbe7c01812cf721ad1cded46de9839097db7240a4a4b7b3671fcb79e64eccc0e578825ad07dccff7221b8084674f743248e' +
  'e03590e6813a264c3c2852bb91c300cb88d0658b1b532ea371644897a20df94e3819ef46a9deacd8a8fa763fe39c343ff9dcbbc7c70b4f1d' +
  '8a51e04bcdb45931c89f7ec9d9787364eac5ac8334d3ebc3c581a0fffa1363eb170ddd51b7f0da49d316552629d4689e2b16be587d47a1fc' +
  '8ff8b8d17ad031ce45cb3a8f95160428afd7fbcabb4b407e', 'hex');

const PRIME32_1 = 0x9e3779b1;
const PRIME32_2 = 0x85ebca77;
const PRIME32_3 = 0xc2b2ae3d;
const P1_LOW = 0x85ebca87;
const P1_HIGH = 0x9e3779b1;
const P2_LOW = 0x27d4eb4f;
const P2_HIGH = 0xc2b2ae3d;
const P3_LOW = 0x9e3779f9;
const P3_HIGH = 0x165667b1;
const P4_LOW = 0xc2b2ae63;
const P4_HIGH = 0x85ebca77;
const P5_LOW = 0x165667c5;
const P5_HIGH = 0x27d4eb2f;
const MIX_LOW = 0x1e98df25;
const MIX_HIGH = 0x9fb21c65;

/** 32-bit words of the secret at every byte offset. */
const secretWords = Int32Array.from({ length: SECRET.length - 3 }, (_, offset) => readWord(SECRET, offset));

function secretXor(left: number, right: number): number {
  return secretWords[left]! ^ secretWords[right]!;
}

function avalanche(low: number, upper: number): number {
  low = xorShiftRight64(low, upper, 37);
  low = multiply64(low, high, 0x9e3779f9, 0x16566791);
  return xorShiftRight64(low, high, 32);
}

/** The final mix of XXH64. */
function avalanche64(low: number, upper: number): number {
  low = xorShiftRight64(low, upper, 33);
  low = multiply64(low, high, P2_LOW, P2_HIGH);
  low = xorShiftRight64(low, high, 29);
  low = multiply64(low, high, P3_LOW, P3_HIGH);
  return xorShiftRight64(low, high, 32);
}

function mix16(data: Uint8Array, offset: number, secret: number): number {
  return foldProduct64(
    readWord(data, offset) ^ secretWords[secret]!, readWord(data, offset + 4) ^ secretWords[secret + 4]!,
    readWord(data, offset + 8) ^ secretWords[secret + 8]!, readWord(data, offset + 12) ^ secretWords[secret + 12]!);
}

function shortBytes(data: Uint8Array): number {
  const length = data.length;
  return data[0]! << 16 | data[length >>> 1]! << 24 | data[length - 1]! | length << 8;
}

/** Accumulators of an input longer than 240 bytes, as pairs of a low and a high word. */
function accumulate(data: Uint8Array): Int32Array {
  const state = Int32Array.of(PRIME32_3, 0, P1_LOW, P1_HIGH, P2_LOW, P2_HIGH, P3_LOW, P3_HIGH, P4_LOW, P4_HIGH,
    PRIME32_2, 0, P5_LOW, P5_HIGH, PRIME32_1, 0);
  const stripe = (offset: number, secret: number): void => {
    for (let lane = 0; lane < 16; lane += 2) {
      const low = readWord(data, offset + lane * 4);
      const upper = readWord(data, offset + lane * 4 + 4);
      const other = lane ^ 2;
      state[other] = add64(state[other]!, state[other + 1]!, low, upper);
      state[other + 1] = high;
      const keyLow = low ^ secretWords[secret + lane * 4]!;
      const keyHigh = upper ^ secretWords[secret + lane * 4 + 4]!;
      state[lane] = add64(state[lane]!, state[lane + 1]!, Math.imul(keyLow, keyHigh), multiplyHigh32(keyLow, keyHigh));
      state[lane + 1] = high;
    }
  };
  const length = data.length;
  const blocks = Math.floor((length - 1) / 1024);
  for (let block = 0; block < blocks; block += 1) {
    for (let index = 0; index < 16; index += 1) stripe(block * 1024 + index * 64, index * 8);
    for (let lane = 0; lane < 16; lane += 2) {
      const low = xorShiftRight64(state[lane]!, state[lane + 1]!, 47);
      state[lane] = multiply64(low ^ secretWords[128 + lane * 4]!, high ^ secretWords[132 + lane * 4]!, PRIME32_1, 0);
      state[lane + 1] = high;
    }
  }
  const stripes = Math.floor((length - 1 - blocks * 1024) / 64);
  for (let index = 0; index < stripes; index += 1) stripe(blocks * 1024 + index * 64, index * 8);
  stripe(length - 64, 121);
  return state;
}

function mergeState(state: Int32Array, secret: number, low: number, upper: number): number {
  for (let lane = 0; lane < 16; lane += 4) {
    const at = secret + lane * 4;
    const mixed = foldProduct64(state[lane]! ^ secretWords[at]!, state[lane + 1]! ^ secretWords[at + 4]!,
      state[lane + 2]! ^ secretWords[at + 8]!, state[lane + 3]! ^ secretWords[at + 12]!);
    low = add64(low, upper, mixed, high);
    upper = high;
  }
  return avalanche(low, upper);
}

function hashWords(data: Uint8Array): number {
  const length = data.length;
  if (length === 0) return avalanche64(secretXor(56, 64), secretXor(60, 68));
  if (length <= 3) return avalanche64(shortBytes(data) ^ secretXor(0, 4), 0);
  if (length <= 8) {
    const low = readWord(data, length - 4) ^ secretXor(8, 16);
    const upper = readWord(data, 0) ^ secretXor(12, 20);
    const first = rotateLeft64(low, upper, 49);
    const firstHigh = high;
    const second = rotateLeft64(low, upper, 24);
    let value = multiply64(low ^ first ^ second, upper ^ firstHigh ^ high, MIX_LOW, MIX_HIGH);
    value = multiply64(value ^ (high >>> 3) + length, high, MIX_LOW, MIX_HIGH);
    return xorShiftRight64(value, high, 28);
  }
  if (length <= 16) {
    const low1 = readWord(data, 0) ^ secretXor(24, 32);
    const high1 = readWord(data, 4) ^ secretXor(28, 36);
    const low2 = readWord(data, length - 8) ^ secretXor(40, 48);
    const high2 = readWord(data, length - 4) ^ secretXor(44, 52);
    let low = foldProduct64(low1, high1, low2, high2);
    low = add64(low, high, length, 0);
    low = add64(low, high, byteSwap32(high1), byteSwap32(low1));
    low = add64(low, high, low2, high2);
    return avalanche(low, high);
  }
  let low = multiply64(length, 0, P1_LOW, P1_HIGH);
  let upper = high;
  const add = (offset: number, secret: number): void => {
    const mixed = mix16(data, offset, secret);
    low = add64(low, upper, mixed, high);
    upper = high;
  };
  if (length <= 128) {
    for (let index = (length - 1) >>> 5; index >= 0; index -= 1) {
      add(index * 16, index * 32);
      add(length - 16 - index * 16, index * 32 + 16);
    }
    return avalanche(low, upper);
  }
  if (length <= 240) {
    for (let index = 0; index < 8; index += 1) add(index * 16, index * 16);
    low = avalanche(low, upper);
    upper = high;
    const rounds = length >>> 4;
    for (let index = 8; index < rounds; index += 1) add(index * 16, (index - 8) * 16 + 3);
    add(length - 16, 119);
    return avalanche(low, upper);
  }
  return mergeState(accumulate(data), 11, low, upper);
}

export function xxh3(data: Uint8Array): bigint {
  const low = hashWords(data);
  return wordsToBigInt(low, high);
}

function pair(low1: number, high1: number, low2: number, high2: number): bigint {
  return wordsToBigInt(low2, high2) << 64n | wordsToBigInt(low1, high1);
}

export function xxh3Wide(data: Uint8Array): bigint {
  const length = data.length;
  if (length === 0) {
    const low = avalanche64(secretXor(64, 72), secretXor(68, 76));
    const lowHigh = high;
    const upper = avalanche64(secretXor(80, 88), secretXor(84, 92));
    return pair(low, lowHigh, upper, high);
  }
  if (length <= 3) {
    const bytes = shortBytes(data);
    const swapped = byteSwap32(bytes);
    const low = avalanche64(bytes ^ secretXor(0, 4), 0);
    const lowHigh = high;
    const upper = avalanche64((swapped << 13 | swapped >>> 19) ^ secretXor(8, 12), 0);
    return pair(low, lowHigh, upper, high);
  }
  if (length <= 8) {
    let low = multiplyWide(readWord(data, 0) ^ secretXor(16, 24), readWord(data, length - 4) ^ secretXor(20, 28),
      P1_LOW + length * 4, P1_HIGH);
    let lowHigh = high;
    const doubledHigh = lowHigh << 1 | low >>> 31;
    const upper = add64(upperLow, upperHigh, low << 1, doubledHigh);
    const upperTop = high;
    low ^= upper >>> 3 | upperTop << 29;
    lowHigh ^= upperTop >>> 3;
    low = xorShiftRight64(low, lowHigh, 35);
    low = multiply64(low, high, MIX_LOW, MIX_HIGH);
    low = xorShiftRight64(low, high, 28);
    lowHigh = high;
    const mixed = avalanche(upper, upperTop);
    return pair(low, lowHigh, mixed, high);
  }
  if (length <= 16) {
    const firstLow = readWord(data, 0);
    const firstHigh = readWord(data, 4);
    let lastLow = readWord(data, length - 8);
    let lastHigh = readWord(data, length - 4);
    let low = multiplyWide(firstLow ^ lastLow ^ secretXor(32, 40), firstHigh ^ lastHigh ^ secretXor(36, 44), P1_LOW, P1_HIGH);
    let lowHigh = high;
    let upper = upperLow;
    let upperTop = upperHigh;
    lowHigh = lowHigh + (length - 1 << 22) | 0;
    lastLow ^= secretXor(48, 56);
    lastHigh ^= secretXor(52, 60);
    upper = add64(upper, upperTop, lastLow, lastHigh);
    upper = add64(upper, high, Math.imul(lastLow, PRIME32_2 - 1), multiplyHigh32(lastLow, PRIME32_2 - 1));
    upperTop = high;
    low ^= byteSwap32(upperTop);
    lowHigh ^= byteSwap32(upper);
    low = multiplyWide(low, lowHigh, P2_LOW, P2_HIGH);
    lowHigh = high;
    const productLow = upperLow;
    const productHigh = upperHigh;
    upper = multiply64(upper, upperTop, P2_LOW, P2_HIGH);
    upper = add64(upper, high, productLow, productHigh);
    upperTop = high;
    low = avalanche(low, lowHigh);
    lowHigh = high;
    upper = avalanche(upper, upperTop);
    return pair(low, lowHigh, upper, high);
  }
  let low = multiply64(length, 0, P1_LOW, P1_HIGH);
  let lowHigh = high;
  if (length > 240) {
    const state = accumulate(data);
    let upper = multiply64(length, 0, P2_LOW, P2_HIGH);
    const upperTop = high;
    low = mergeState(state, 11, low, lowHigh);
    lowHigh = high;
    upper = mergeState(state, 117, ~upper, ~upperTop);
    return pair(low, lowHigh, upper, high);
  }
  let upper = 0;
  let upperTop = 0;
  const mix = (first: number, second: number, secret: number): void => {
    let mixed = mix16(data, first, secret);
    low = add64(low, lowHigh, mixed, high);
    lowHigh = high;
    mixed = add64(readWord(data, second), readWord(data, second + 4), readWord(data, second + 8), readWord(data, second + 12));
    low ^= mixed;
    lowHigh ^= high;
    mixed = mix16(data, second, secret + 16);
    upper = add64(upper, upperTop, mixed, high);
    upperTop = high;
    mixed = add64(readWord(data, first), readWord(data, first + 4), readWord(data, first + 8), readWord(data, first + 12));
    upper ^= mixed;
    upperTop ^= high;
  };
  if (length <= 128) {
    for (let index = (length - 1) >>> 5; index >= 0; index -= 1) mix(index * 16, length - 16 - index * 16, index * 32);
  } else {
    for (let offset = 0; offset < 128; offset += 32) mix(offset, offset + 16, offset);
    low = avalanche(low, lowHigh);
    lowHigh = high;
    upper = avalanche(upper, upperTop);
    upperTop = high;
    for (let offset = 128; offset + 32 <= length; offset += 32) mix(offset, offset + 16, offset - 128 + 3);
    mix(length - 16, length - 32, 103);
  }
  const sum = add64(low, lowHigh, upper, upperTop);
  const sumHigh = high;
  let total = multiply64(length, 0, P2_LOW, P2_HIGH);
  let totalHigh = high;
  const lowPart = multiply64(low, lowHigh, P1_LOW, P1_HIGH);
  total = add64(total, totalHigh, lowPart, high);
  totalHigh = high;
  const highPart = multiply64(upper, upperTop, P4_LOW, P4_HIGH);
  total = add64(total, totalHigh, highPart, high);
  totalHigh = high;
  low = avalanche(sum, sumHigh);
  lowHigh = high;
  total = avalanche(total, totalHigh);
  total = add64(~total, ~high, 1, 0);
  return pair(low, lowHigh, total, high);
}

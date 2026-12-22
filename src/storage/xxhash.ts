const P32_1 = 0x9e3779b1;
const P32_2 = 0x85ebca77;
const P32_3 = 0xc2b2ae3d;
const P32_4 = 0x27d4eb2f;
const P32_5 = 0x165667b1;

function rotate32(value: number, bits: number): number {
  return (value << bits) | (value >>> (32 - bits));
}

function round32(accumulator: number, lane: number): number {
  return Math.imul(rotate32(accumulator + Math.imul(lane, P32_2), 13), P32_1);
}

export function xxHash32(data: Buffer, seed = 0): number {
  let offset = 0;
  let hash: number;
  if (data.length >= 16) {
    let a = seed + P32_1 + P32_2;
    let b = seed + P32_2;
    let c = seed;
    let d = seed - P32_1;
    do {
      a = round32(a, data.readUInt32LE(offset));
      b = round32(b, data.readUInt32LE(offset + 4));
      c = round32(c, data.readUInt32LE(offset + 8));
      d = round32(d, data.readUInt32LE(offset + 12));
      offset += 16;
    } while (offset <= data.length - 16);
    hash = rotate32(a, 1) + rotate32(b, 7) + rotate32(c, 12) + rotate32(d, 18);
  } else hash = seed + P32_5;
  hash = (hash + data.length) | 0;
  while (offset <= data.length - 4) {
    hash = Math.imul(rotate32(hash + Math.imul(data.readUInt32LE(offset), P32_3), 17), P32_4);
    offset += 4;
  }
  while (offset < data.length) {
    hash = Math.imul(rotate32(hash + Math.imul(data[offset++]!, P32_5), 11), P32_1);
  }
  hash ^= hash >>> 15;
  hash = Math.imul(hash, P32_2);
  hash ^= hash >>> 13;
  hash = Math.imul(hash, P32_3);
  return (hash ^ (hash >>> 16)) >>> 0;
}

const P64_1 = 0x9e3779b185ebca87n;
const P64_2 = 0xc2b2ae3d27d4eb4fn;
const P64_3 = 0x165667b19e3779f9n;
const P64_4 = 0x85ebca77c2b2ae63n;
const P64_5 = 0x27d4eb2f165667c5n;

type Word64 = readonly [low: number, high: number];

function word64(value: bigint): Word64 {
  return [Number(BigInt.asUintN(32, value)), Number(BigInt.asUintN(32, value >> 32n))];
}

function addWords(left: Word64, right: Word64): Word64 {
  const low = (left[0] + right[0]) >>> 0;
  return [low, (left[1] + right[1] + Number(low < left[0])) >>> 0];
}

function xorWords(left: Word64, right: Word64): Word64 {
  return [(left[0] ^ right[0]) >>> 0, (left[1] ^ right[1]) >>> 0];
}

function multiplyWords(left: Word64, right: Word64): Word64 {
  const leftLow = left[0] & 0xffff;
  const leftHigh = left[0] >>> 16;
  const rightLow = right[0] & 0xffff;
  const rightHigh = right[0] >>> 16;
  const low = leftLow * rightLow;
  const middle = leftHigh * rightLow + (low >>> 16);
  const middleLow = leftLow * rightHigh + (middle & 0xffff);
  const high = (leftHigh * rightHigh + (middle >>> 16) + (middleLow >>> 16) +
    Math.imul(left[0], right[1]) + Math.imul(left[1], right[0])) >>> 0;
  return [Math.imul(left[0], right[0]) >>> 0, high];
}

function rotateWord(value: Word64, bits: number): Word64 {
  return [((value[0] << bits) | (value[1] >>> (32 - bits))) >>> 0,
    ((value[1] << bits) | (value[0] >>> (32 - bits))) >>> 0];
}

function shiftWordRight(value: Word64, bits: number): Word64 {
  if (bits >= 32) return [value[1] >>> (bits - 32), 0];
  return [((value[0] >>> bits) | (value[1] << (32 - bits))) >>> 0, value[1] >>> bits];
}

const WORD_P1 = word64(P64_1);
const WORD_P2 = word64(P64_2);
const WORD_P3 = word64(P64_3);
const WORD_P4 = word64(P64_4);
const WORD_P5 = word64(P64_5);
const WORD_NEG_P1 = word64(-P64_1);
const ZERO_WORD: Word64 = [0, 0];

function readWord(data: Buffer, offset: number): Word64 {
  return [data.readUInt32LE(offset), data.readUInt32LE(offset + 4)];
}

function roundWord(accumulator: Word64, lane: Word64): Word64 {
  return multiplyWords(rotateWord(addWords(accumulator, multiplyWords(lane, WORD_P2)), 31), WORD_P1);
}

function mergeWord(accumulator: Word64, lane: Word64): Word64 {
  return addWords(multiplyWords(xorWords(accumulator, roundWord(ZERO_WORD, lane)), WORD_P1), WORD_P4);
}

// BigInt avoids allocating word pairs for the shortest inputs.
function hashShort(data: Buffer, seed: bigint): bigint {
  const unsigned = (value: bigint): bigint => BigInt.asUintN(64, value);
  const rotate = (value: bigint, bits: bigint): bigint => {
    value = unsigned(value);
    return unsigned((value << bits) | (value >> (64n - bits)));
  };
  let hash = unsigned(seed + P64_5 + BigInt(data.length));
  let offset = 0;
  if (data.length >= 4) {
    hash = unsigned(rotate(hash ^ (BigInt(data.readUInt32LE(0)) * P64_1), 23n) * P64_2 + P64_3);
    offset = 4;
  }
  while (offset < data.length) {
    hash = unsigned(rotate(hash ^ (BigInt(data[offset++]!) * P64_5), 11n) * P64_1);
  }
  hash ^= hash >> 33n;
  hash = unsigned(hash * P64_2);
  hash ^= hash >> 29n;
  hash = unsigned(hash * P64_3);
  return unsigned(hash ^ (hash >> 32n));
}

export function xxHash64(data: Buffer, seed = 0n): bigint {
  if (data.length < 8) return hashShort(data, seed);
  const initial = word64(seed);
  let offset = 0;
  let hash: Word64;
  if (data.length >= 32) {
    let a = addWords(addWords(initial, WORD_P1), WORD_P2);
    let b = addWords(initial, WORD_P2);
    let c = initial;
    let d = addWords(initial, WORD_NEG_P1);
    do {
      a = roundWord(a, readWord(data, offset));
      b = roundWord(b, readWord(data, offset + 8));
      c = roundWord(c, readWord(data, offset + 16));
      d = roundWord(d, readWord(data, offset + 24));
      offset += 32;
    } while (offset <= data.length - 32);
    hash = addWords(addWords(rotateWord(a, 1), rotateWord(b, 7)), addWords(rotateWord(c, 12), rotateWord(d, 18)));
    hash = mergeWord(mergeWord(mergeWord(mergeWord(hash, a), b), c), d);
  } else hash = addWords(initial, WORD_P5);
  hash = addWords(hash, [data.length >>> 0, Math.floor(data.length / 0x1_0000_0000) >>> 0]);
  while (offset <= data.length - 8) {
    hash = addWords(multiplyWords(rotateWord(xorWords(hash, roundWord(ZERO_WORD, readWord(data, offset))), 27),
      WORD_P1), WORD_P4);
    offset += 8;
  }
  if (offset <= data.length - 4) {
    hash = addWords(multiplyWords(rotateWord(xorWords(hash, multiplyWords([data.readUInt32LE(offset), 0], WORD_P1)), 23),
      WORD_P2), WORD_P3);
    offset += 4;
  }
  while (offset < data.length) {
    hash = multiplyWords(rotateWord(xorWords(hash, multiplyWords([data[offset++]!, 0], WORD_P5)), 11), WORD_P1);
  }
  hash = xorWords(hash, shiftWordRight(hash, 33));
  hash = multiplyWords(hash, WORD_P2);
  hash = xorWords(hash, shiftWordRight(hash, 29));
  hash = multiplyWords(hash, WORD_P3);
  hash = xorWords(hash, shiftWordRight(hash, 32));
  return (BigInt(hash[1]) << 32n) | BigInt(hash[0]);
}

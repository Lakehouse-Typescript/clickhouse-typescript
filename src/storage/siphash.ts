/*
 * SipHash-2-4 with a 128-bit result, in the variant of ClickHouse and in the reference variant. The 64-bit words are kept as
 * pairs of 32-bit integers, because arithmetic on bigint values is many times slower.
 */

/** Low and high halves of v0, v1, v2 and v3. */
const state = new Int32Array(8);

export function sipHash128(data: Uint8Array, key0 = 0n, key1 = 0n): Buffer {
  return sipHash(data, key0, key1, false);
}

export function sipHash64(data: Uint8Array, key0 = 0n, key1 = 0n): bigint {
  const hash = sipHash(data, key0, key1, false);
  return hash.readBigUInt64LE(0) ^ hash.readBigUInt64LE(8);
}

export function sipHash128Reference(data: Uint8Array, key0 = 0n, key1 = 0n): Buffer {
  return sipHash(data, key0, key1, true);
}

function sipHash(bytes: Uint8Array, key0: bigint, key1: bigint, reference: boolean): Buffer {
  const low0 = key0 === 0n ? 0 : Number(BigInt.asIntN(32, key0));
  const high0 = key0 === 0n ? 0 : Number(BigInt.asIntN(32, key0 >> 32n));
  const low1 = key1 === 0n ? 0 : Number(BigInt.asIntN(32, key1));
  const high1 = key1 === 0n ? 0 : Number(BigInt.asIntN(32, key1 >> 32n));
  state[0] = 0x70736575 ^ low0;
  state[1] = 0x736f6d65 ^ high0;
  state[2] = 0x6e646f6d ^ low1 ^ (reference ? 0xee : 0);
  state[3] = 0x646f7261 ^ high1;
  state[4] = 0x6e657261 ^ low0;
  state[5] = 0x6c796765 ^ high0;
  state[6] = 0x79746573 ^ low1;
  state[7] = 0x74656462 ^ high1;

  const { byteLength } = bytes;
  const end = byteLength - byteLength % 8;
  for (let offset = 0; offset <= end; offset += 8) {
    let low = 0;
    let high = 0;
    if (offset < end) {
      low = bytes[offset]! | bytes[offset + 1]! << 8 | bytes[offset + 2]! << 16 | bytes[offset + 3]! << 24;
      high = bytes[offset + 4]! | bytes[offset + 5]! << 8 | bytes[offset + 6]! << 16 | bytes[offset + 7]! << 24;
    } else {
      for (let index = 0; offset + index < byteLength; index += 1) {
        if (index < 4) low |= bytes[offset + index]! << index * 8;
        else high |= bytes[offset + index]! << (index - 4) * 8;
      }
      high |= (byteLength & 0xff) << 24;
    }
    state[6]! ^= low;
    state[7]! ^= high;
    sipRounds(2);
    state[0]! ^= low;
    state[1]! ^= high;
  }
  state[4]! ^= reference ? 0xee : 0xff;
  sipRounds(4);

  const hash = Buffer.allocUnsafe(16);
  if (reference) {
    hash.writeInt32LE(state[0]! ^ state[2]! ^ state[4]! ^ state[6]!, 0);
    hash.writeInt32LE(state[1]! ^ state[3]! ^ state[5]! ^ state[7]!, 4);
    state[2]! ^= 0xdd;
    sipRounds(4);
    hash.writeInt32LE(state[0]! ^ state[2]! ^ state[4]! ^ state[6]!, 8);
    hash.writeInt32LE(state[1]! ^ state[3]! ^ state[5]! ^ state[7]!, 12);
  } else {
    hash.writeInt32LE(state[0]! ^ state[2]!, 0);
    hash.writeInt32LE(state[1]! ^ state[3]!, 4);
    hash.writeInt32LE(state[4]! ^ state[6]!, 8);
    hash.writeInt32LE(state[5]! ^ state[7]!, 12);
  }
  return hash;
}

function sipRounds(count: number): void {
  let a0 = state[0]!;
  let a1 = state[1]!;
  let b0 = state[2]!;
  let b1 = state[3]!;
  let c0 = state[4]!;
  let c1 = state[5]!;
  let d0 = state[6]!;
  let d1 = state[7]!;
  for (let round = 0; round < count; round += 1) {
    let sum = (a0 >>> 0) + (b0 >>> 0);
    a1 = a1 + b1 + (sum > 0xffff_ffff ? 1 : 0) | 0;
    a0 = sum | 0;
    let swap = b0 << 13 | b1 >>> 19;
    b1 = (b1 << 13 | b0 >>> 19) ^ a1;
    b0 = swap ^ a0;
    swap = a0;
    a0 = a1;
    a1 = swap;

    sum = (c0 >>> 0) + (d0 >>> 0);
    c1 = c1 + d1 + (sum > 0xffff_ffff ? 1 : 0) | 0;
    c0 = sum | 0;
    swap = d0 << 16 | d1 >>> 16;
    d1 = (d1 << 16 | d0 >>> 16) ^ c1;
    d0 = swap ^ c0;

    sum = (a0 >>> 0) + (d0 >>> 0);
    a1 = a1 + d1 + (sum > 0xffff_ffff ? 1 : 0) | 0;
    a0 = sum | 0;
    swap = d0 << 21 | d1 >>> 11;
    d1 = (d1 << 21 | d0 >>> 11) ^ a1;
    d0 = swap ^ a0;

    sum = (c0 >>> 0) + (b0 >>> 0);
    c1 = c1 + b1 + (sum > 0xffff_ffff ? 1 : 0) | 0;
    c0 = sum | 0;
    swap = b0 << 17 | b1 >>> 15;
    b1 = (b1 << 17 | b0 >>> 15) ^ c1;
    b0 = swap ^ c0;
    swap = c0;
    c0 = c1;
    c1 = swap;
  }
  state[0] = a0;
  state[1] = a1;
  state[2] = b0;
  state[3] = b1;
  state[4] = c0;
  state[5] = c1;
  state[6] = d0;
  state[7] = d1;
}

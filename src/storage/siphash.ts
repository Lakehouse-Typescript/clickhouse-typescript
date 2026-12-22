const MASK_64 = 0xffff_ffff_ffff_ffffn;

type SipHashState = [bigint, bigint, bigint, bigint];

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

function sipHash(data: Uint8Array, key0: bigint, key1: bigint, reference: boolean): Buffer {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const state: SipHashState = [
    0x736f6d6570736575n ^ key0,
    0x646f72616e646f6dn ^ key1 ^ (reference ? 0xeen : 0n),
    0x6c7967656e657261n ^ key0,
    0x7465646279746573n ^ key1,
  ];
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const word = bytes.readBigUInt64LE(offset);
    state[3] = state[3]! ^ word;
    sipRound(state);
    sipRound(state);
    state[0] = state[0]! ^ word;
    offset += 8;
  }

  let lastWord = BigInt(bytes.byteLength & 0xff) << 56n;
  for (let index = offset; index < bytes.byteLength; index += 1) {
    lastWord |= BigInt(bytes[index] ?? 0) << BigInt((index - offset) * 8);
  }
  state[3] = state[3]! ^ lastWord;
  sipRound(state);
  sipRound(state);
  state[0] = state[0]! ^ lastWord;
  state[2] = state[2]! ^ (reference ? 0xeen : 0xffn);
  sipRound(state);
  sipRound(state);
  sipRound(state);
  sipRound(state);

  const hash = Buffer.allocUnsafe(16);
  if (reference) {
    hash.writeBigUInt64LE(state[0]! ^ state[1]! ^ state[2]! ^ state[3]!, 0);
    state[1] = state[1]! ^ 0xddn;
    sipRound(state);
    sipRound(state);
    sipRound(state);
    sipRound(state);
    hash.writeBigUInt64LE(state[0]! ^ state[1]! ^ state[2]! ^ state[3]!, 8);
  } else {
    hash.writeBigUInt64LE(state[0]! ^ state[1]!, 0);
    hash.writeBigUInt64LE(state[2]! ^ state[3]!, 8);
  }
  return hash;
}

function sipRound(state: SipHashState): void {
  let [v0, v1, v2, v3] = state;
  v0 = add64(v0, v1);
  v1 = rotate64(v1, 13) ^ v0;
  v0 = rotate64(v0, 32);
  v2 = add64(v2, v3);
  v3 = rotate64(v3, 16) ^ v2;
  v0 = add64(v0, v3);
  v3 = rotate64(v3, 21) ^ v0;
  v2 = add64(v2, v1);
  v1 = rotate64(v1, 17) ^ v2;
  v2 = rotate64(v2, 32);
  state[0] = v0;
  state[1] = v1;
  state[2] = v2;
  state[3] = v3;
}

function add64(left: bigint, right: bigint): bigint {
  return (left + right) & MASK_64;
}

function rotate64(value: bigint, shift: number): bigint {
  const amount = BigInt(shift);
  return (value << amount | value >> (64n - amount)) & MASK_64;
}

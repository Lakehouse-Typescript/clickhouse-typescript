/*
 * CityHash 1.0.2, compatible with ClickHouse's cityhash102 implementation.
 * Copyright 2011 Google Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to
 * deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or
 * sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
 * IN THE SOFTWARE.
 */

const MASK_64 = 0xffff_ffff_ffff_ffffn;
const K0 = 0xc3a5c85c97cb3127n;
const K1 = 0xb492b66fbe98f273n;
const K2 = 0x9ae16a3b2f90404fn;
const K3 = 0xc949d7c7509e6557n;
const KMUL = 0x9ddfea08eb382d69n;
const INT_HASH64_SEED = 0x4cf2d2baae6da887n;

interface Hash128 {
  readonly low: bigint;
  readonly high: bigint;
}

export function cityHash64(data: Buffer): bigint {
  const length = data.byteLength;
  if (length <= 16) return hashLen0to16(data);
  if (length <= 32) return hashLen17to32(data);
  if (length <= 64) return hashLen33to64(data);

  let x = fetch64(data, 0);
  let y = fetch64(data, length - 16) ^ K1;
  let z = fetch64(data, length - 56) ^ K0;
  let v = weakHash32(data, length - 64, BigInt(length), y);
  let w = weakHash32(data, length - 32, BigInt(length) * K1 & MASK_64, K0);

  z = add(z, multiply(shiftMix(v.high), K1));
  x = multiply(rotate64(add(z, x), 39), K1);
  y = multiply(rotate64(y, 33), K1);

  let offset = 0;
  let remaining = Math.floor((length - 1) / 64) * 64;
  do {
    x = multiply(rotate64(add(x, y, v.low, fetch64(data, offset + 16)), 37), K1);
    y = multiply(rotate64(add(y, v.high, fetch64(data, offset + 48)), 42), K1);
    x ^= w.high;
    y ^= v.low;
    z = rotate64(z ^ w.low, 33);
    v = weakHash32(data, offset, multiply(v.high, K1), add(x, w.low));
    w = weakHash32(data, offset + 32, add(z, w.high), y);
    [z, x] = [x, z];
    offset += 64;
    remaining -= 64;
  } while (remaining > 0);

  return hashLen16(
    add(hashLen16(v.low, w.low), multiply(shiftMix(y), K1), z),
    add(hashLen16(v.high, w.high), x),
  );
}

export function intHash64(value: bigint): bigint {
  let hash = BigInt.asUintN(64, value ^ INT_HASH64_SEED);
  hash ^= hash >> 33n;
  hash = multiply(hash, 0xff51afd7ed558ccdn);
  hash ^= hash >> 33n;
  hash = multiply(hash, 0xc4ceb9fe1a85ec53n);
  hash ^= hash >> 33n;
  return hash;
}

export function intHash32(value: bigint, salt = 0n): number {
  let key = BigInt.asUintN(64, value ^ salt);
  key = BigInt.asUintN(64, ~key + (key << 18n));
  key ^= rotate64(key, 31);
  key = multiply(key, 21n);
  key ^= rotate64(key, 11);
  key = add(key, key << 6n);
  return Number(BigInt.asUintN(32, key ^ rotate64(key, 22)));
}

export function combineCityHash64(left: bigint, right: bigint): bigint {
  return hashLen16(left, right);
}

export function cityHash128(data: Buffer): Buffer {
  const length = data.byteLength;
  let hash: Hash128;
  if (length >= 16) {
    hash = cityHash128WithSeed(data.subarray(16), {
      low: fetch64(data, 0) ^ K3,
      high: fetch64(data, 8),
    });
  } else if (length >= 8) {
    hash = cityHash128WithSeed(Buffer.alloc(0), {
      low: fetch64(data, 0) ^ (BigInt(length) * K0 & MASK_64),
      high: fetch64(data, length - 8) ^ K1,
    });
  } else {
    hash = cityHash128WithSeed(data, { low: K0, high: K1 });
  }

  const bytes = Buffer.allocUnsafe(16);
  bytes.writeBigUInt64LE(hash.low, 0);
  bytes.writeBigUInt64LE(hash.high, 8);
  return bytes;
}

function cityHash128WithSeed(data: Buffer, seed: Hash128): Hash128 {
  if (data.byteLength < 128) return cityMurmur(data, seed);

  let x = seed.low;
  let y = seed.high;
  let z = BigInt(data.byteLength) * K1 & MASK_64;
  let position = 0;
  let remaining = data.byteLength;
  let v: Hash128 = {
    low: add(multiply(rotate64(y ^ K1, 49), K1), fetch64(data, 0)),
    high: 0n,
  };
  v = { ...v, high: add(multiply(rotate64(v.low, 42), K1), fetch64(data, 8)) };
  let w: Hash128 = {
    low: add(multiply(rotate64(add(y, z), 35), K1), x),
    high: multiply(rotate64(add(x, fetch64(data, 88)), 53), K1),
  };

  do {
    [x, y, z, v, w] = hash128Chunk(data, position, x, y, z, v, w);
    position += 64;
    [x, y, z, v, w] = hash128Chunk(data, position, x, y, z, v, w);
    position += 64;
    remaining -= 128;
  } while (remaining >= 128);

  y = add(y, multiply(rotate64(w.low, 37), K0), z);
  x = add(x, multiply(rotate64(add(v.low, z), 49), K0));
  let tailDone = 0;
  while (tailDone < remaining) {
    tailDone += 32;
    y = add(multiply(rotate64(subtract(y, x), 42), K0), v.high);
    w = { ...w, low: add(w.low, fetch64(data, position + remaining - tailDone + 16)) };
    x = add(multiply(rotate64(x, 49), K0), w.low);
    w = { ...w, low: add(w.low, v.low) };
    v = weakHash32(data, position + remaining - tailDone, v.low, v.high);
  }

  x = hashLen16(x, v.low);
  y = hashLen16(y, w.low);
  return {
    low: add(hashLen16(add(x, v.high), w.high), y),
    high: hashLen16(add(x, w.high), add(y, v.high)),
  };
}

function hash128Chunk(
  data: Buffer,
  offset: number,
  x: bigint,
  y: bigint,
  z: bigint,
  v: Hash128,
  w: Hash128,
): [bigint, bigint, bigint, Hash128, Hash128] {
  x = multiply(rotate64(add(x, y, v.low, fetch64(data, offset + 16)), 37), K1);
  y = multiply(rotate64(add(y, v.high, fetch64(data, offset + 48)), 42), K1);
  x ^= w.high;
  y ^= v.low;
  z = rotate64(z ^ w.low, 33);
  v = weakHash32(data, offset, v.high * K1 & MASK_64, add(x, w.low));
  w = weakHash32(data, offset + 32, add(z, w.high), y);
  return [z, y, x, v, w];
}

function cityMurmur(data: Buffer, seed: Hash128): Hash128 {
  let a = seed.low;
  let b = seed.high;
  let c = 0n;
  let d = 0n;
  let offset = 0;
  let remaining = data.byteLength - 16;

  if (remaining <= 0) {
    a = multiply(shiftMix(multiply(a, K1)), K1);
    c = add(multiply(b, K1), hashLen0to16(data));
    d = shiftMix(add(a, data.byteLength >= 8 ? fetch64(data, 0) : c));
  } else {
    c = hashLen16(add(fetch64(data, data.byteLength - 8), K1), a);
    d = hashLen16(add(b, BigInt(data.byteLength)), add(c, fetch64(data, data.byteLength - 16)));
    a = add(a, d);
    do {
      a ^= multiply(shiftMix(multiply(fetch64(data, offset), K1)), K1);
      a = multiply(a, K1);
      b ^= a;
      c ^= multiply(shiftMix(multiply(fetch64(data, offset + 8), K1)), K1);
      c = multiply(c, K1);
      d ^= c;
      offset += 16;
      remaining -= 16;
    } while (remaining > 0);
  }

  a = hashLen16(a, c);
  b = hashLen16(d, b);
  return { low: a ^ b, high: hashLen16(b, a) };
}

function hashLen0to16(data: Buffer): bigint {
  const length = data.byteLength;
  if (length > 8) {
    const a = fetch64(data, 0);
    const b = fetch64(data, length - 8);
    return hashLen16(a, rotate64(add(b, BigInt(length)), length)) ^ b;
  }
  if (length >= 4) {
    const a = BigInt(data.readUInt32LE(0));
    const b = BigInt(data.readUInt32LE(length - 4));
    return hashLen16(add(BigInt(length), a << 3n), b);
  }
  if (length > 0) {
    const a = BigInt(data[0] ?? 0);
    const b = BigInt(data[length >> 1] ?? 0);
    const c = BigInt(data[length - 1] ?? 0);
    const y = a + (b << 8n);
    const z = BigInt(length) + (c << 2n);
    return multiply(shiftMix(multiply(y, K2) ^ multiply(z, K3)), K2);
  }
  return K2;
}

function hashLen17to32(data: Buffer): bigint {
  const length = data.byteLength;
  const a = multiply(fetch64(data, 0), K1);
  const b = fetch64(data, 8);
  const c = multiply(fetch64(data, length - 8), K2);
  const d = multiply(fetch64(data, length - 16), K0);
  return hashLen16(
    add(rotate64(subtract(a, b), 43), rotate64(c, 30), d),
    add(subtract(add(a, rotate64(b ^ K3, 20)), c), BigInt(length)),
  );
}

function hashLen33to64(data: Buffer): bigint {
  const length = data.byteLength;
  let z = fetch64(data, 24);
  let a = add(fetch64(data, 0), multiply(add(BigInt(length), fetch64(data, length - 16)), K0));
  let b = rotate64(add(a, z), 52);
  let c = rotate64(a, 37);
  a = add(a, fetch64(data, 8));
  c = add(c, rotate64(a, 7));
  a = add(a, fetch64(data, 16));
  const vf = add(a, z);
  const vs = add(b, rotate64(a, 31), c);

  a = add(fetch64(data, 16), fetch64(data, length - 32));
  z = fetch64(data, length - 8);
  b = rotate64(add(a, z), 52);
  c = rotate64(a, 37);
  a = add(a, fetch64(data, length - 24));
  c = add(c, rotate64(a, 7));
  a = add(a, fetch64(data, length - 16));
  const wf = add(a, z);
  const ws = add(b, rotate64(a, 31), c);

  const mixed = shiftMix(add(multiply(add(vf, ws), K2), multiply(add(wf, vs), K0)));
  return multiply(shiftMix(add(multiply(mixed, K0), vs)), K2);
}

function weakHash32(data: Buffer, offset: number, seedA: bigint, seedB: bigint): Hash128 {
  const w = fetch64(data, offset);
  const x = fetch64(data, offset + 8);
  const y = fetch64(data, offset + 16);
  const z = fetch64(data, offset + 24);
  let a = add(seedA, w);
  let b = rotate64(add(seedB, a, z), 21);
  const c = a;
  a = add(a, x, y);
  b = add(b, rotate64(a, 44));
  return { low: add(a, z), high: add(b, c) };
}

function hashLen16(u: bigint, v: bigint): bigint {
  let a = multiply(u ^ v, KMUL);
  a ^= a >> 47n;
  let b = multiply(v ^ a, KMUL);
  b ^= b >> 47n;
  return multiply(b, KMUL);
}

function fetch64(data: Buffer, offset: number): bigint {
  return data.readBigUInt64LE(offset);
}

function rotate64(value: bigint, shift: number): bigint {
  const amount = BigInt(shift);
  return (value >> amount | value << (64n - amount)) & MASK_64;
}

function shiftMix(value: bigint): bigint {
  return value ^ value >> 47n;
}

function add(...values: bigint[]): bigint {
  return values.reduce((sum, value) => sum + value, 0n) & MASK_64;
}

function subtract(left: bigint, right: bigint): bigint {
  return (left - right) & MASK_64;
}

function multiply(left: bigint, right: bigint): bigint {
  return left * right & MASK_64;
}

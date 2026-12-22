/*
 * FarmHash algorithms, Copyright (c) 2014 Google, Inc.
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */

const K0 = 0xc3a5c85c97cb3127n;
const K1 = 0xb492b66fbe98f273n;
const K2 = 0x9ae16a3b2f90404fn;
const KMUL = 0x9ddfea08eb382d69n;
const MASK32 = 0xffff_ffffn;
const u64 = (value: bigint): bigint => BigInt.asUintN(64, value);
const rotate = (value: bigint, bits: number): bigint => {
  const word = u64(value);
  return u64((word >> BigInt(bits)) | (word << BigInt(64 - bits)));
};
const mix = (value: bigint): bigint => { const word = u64(value); return word ^ (word >> 47n); };

function hash16(a: bigint, b: bigint, mul = KMUL): bigint {
  const x = mix((a ^ b) * mul);
  return u64(mix((b ^ x) * mul) * mul);
}

function small(data: Buffer): bigint {
  const n = data.length, mul = K2 + BigInt(n * 2);
  if (n >= 8) {
    const a = u64(data.readBigUInt64LE(0) + K2), b = data.readBigUInt64LE(n - 8);
    return hash16(rotate(b, 37) * mul + a, (rotate(a, 25) + b) * mul, mul);
  }
  if (n >= 4) return hash16(BigInt(n) + (BigInt(data.readUInt32LE(0)) << 3n), BigInt(data.readUInt32LE(n - 4)), mul);
  if (n === 0) return K2;
  const y = BigInt(data[0]! + (data[n >> 1]! << 8));
  const z = BigInt(n + (data[n - 1]! << 2));
  return u64(mix(u64(y * K2) ^ u64(z * K0)) * K2);
}

function medium(data: Buffer): bigint {
  const n = data.length, mul = K2 + BigInt(n * 2);
  const a = u64(data.readBigUInt64LE(0) * K1), b = data.readBigUInt64LE(8);
  const c = u64(data.readBigUInt64LE(n - 8) * mul), d = u64(data.readBigUInt64LE(n - 16) * K2);
  return hash16(rotate(a + b, 43) + rotate(c, 30) + d, a + rotate(b + K2, 18) + c, mul);
}

type Pair = readonly [bigint, bigint];

function weak(data: Buffer, offset: number, a: bigint, b: bigint): Pair {
  const w = data.readBigUInt64LE(offset), x = data.readBigUInt64LE(offset + 8);
  const y = data.readBigUInt64LE(offset + 16), z = data.readBigUInt64LE(offset + 24);
  a = u64(a + w);
  b = rotate(b + a + z, 21);
  const c = a;
  a = u64(a + x + y);
  b = u64(b + rotate(a, 44));
  return [u64(a + z), u64(b + c)];
}

function fingerprint(data: Buffer): bigint {
  const n = data.length;
  if (n <= 16) return small(data);
  if (n <= 32) return medium(data);
  if (n <= 64) {
    const mul = K2 + BigInt(n * 2);
    const a = u64(data.readBigUInt64LE(0) * K2), b = data.readBigUInt64LE(8);
    const c = u64(data.readBigUInt64LE(n - 8) * mul), d = u64(data.readBigUInt64LE(n - 16) * K2);
    const y = u64(rotate(a + b, 43) + rotate(c, 30) + d);
    const z = hash16(y, a + rotate(b + K2, 18) + c, mul);
    const e = u64(data.readBigUInt64LE(16) * mul), f = data.readBigUInt64LE(24);
    const g = u64((y + data.readBigUInt64LE(n - 32)) * mul);
    const h = u64((z + data.readBigUInt64LE(n - 24)) * mul);
    return hash16(rotate(e + f, 43) + rotate(g, 30) + h, e + rotate(f + a, 18) + g, mul);
  }
  let x = 81n, y = u64(81n * K1 + 113n), z = u64(mix(y * K2 + 113n) * K2);
  let v: Pair = [0n, 0n], w: Pair = [0n, 0n];
  x = u64(x * K2 + data.readBigUInt64LE(0));
  const end = Math.floor((n - 1) / 64) * 64;
  for (let offset = 0; offset < end; offset += 64) {
    x = u64(rotate(x + y + v[0] + data.readBigUInt64LE(offset + 8), 37) * K1);
    y = u64(rotate(y + v[1] + data.readBigUInt64LE(offset + 48), 42) * K1);
    x ^= w[1];
    y = u64(y + v[0] + data.readBigUInt64LE(offset + 40));
    z = u64(rotate(z + w[0], 33) * K1);
    v = weak(data, offset, v[1] * K1, x + w[0]);
    w = weak(data, offset + 32, z + w[1], y + data.readBigUInt64LE(offset + 16));
    [z, x] = [x, z];
  }
  const offset = n - 64, mul = u64(K1 + ((z & 255n) << 1n));
  let w0 = u64(w[0] + BigInt((n - 1) & 63));
  const v0 = u64(v[0] + w0);
  w0 = u64(w0 + v0);
  x = u64(rotate(x + y + v0 + data.readBigUInt64LE(offset + 8), 37) * mul);
  y = u64(rotate(y + v[1] + data.readBigUInt64LE(offset + 48), 42) * mul);
  x ^= u64(w[1] * 9n);
  y = u64(y + v0 * 9n + data.readBigUInt64LE(offset + 40));
  z = u64(rotate(z + w0, 33) * mul);
  v = weak(data, offset, v[1] * mul, x + w0);
  w = weak(data, offset + 32, z + w[1], y + data.readBigUInt64LE(offset + 16));
  [z, x] = [x, z];
  return hash16(hash16(v[0], w[0], mul) + mix(y) * K0 + z, hash16(v[1], w[1], mul) + x, mul);
}

function hash32(data: Buffer, mul: bigint, seed0 = 0n, seed1 = 0n): bigint {
  const n = data.length;
  const a = u64(data.readBigUInt64LE(0) * K1), b = data.readBigUInt64LE(8);
  const c = u64(data.readBigUInt64LE(n - 8) * mul), d = u64(data.readBigUInt64LE(n - 16) * K2);
  const u = u64(rotate(a + b, 43) + rotate(c, 30) + d + seed0);
  const v = u64(a + rotate(b + K2, 18) + c + seed1);
  return mix((v ^ mix((u ^ v) * mul)) * mul);
}

function h(x: bigint, y: bigint, mul: bigint, bits: number): bigint {
  const a = mix((x ^ y) * mul);
  return u64(rotate((y ^ a) * mul, bits) * mul);
}

function hashLongScalar(data: Buffer): bigint {
  const n = data.length;
  let x = 81n, y = 113n, z = u64(mix(113n * K2) * K2);
  let v0 = 81n, v1 = 0n, w0 = 0n, w1 = 0n, u = u64(x - z);
  x = u64(x * K2);
  const mul = u64(K2 + (u & 0x82n)), end = Math.floor((n - 1) / 64) * 64;
  for (let offset = 0; offset < end; offset += 64) {
    const a = Array.from({ length: 8 }, (_, i) => data.readBigUInt64LE(offset + i * 8));
    x = u64(x + a[0]! + a[1]!); y = u64(y + a[2]!); z = u64(z + a[3]!);
    v0 = u64(v0 + a[4]!); v1 = u64(v1 + a[5]! + a[1]!);
    w0 = u64(w0 + a[6]!); w1 = u64(w1 + a[7]!);
    x = u64(rotate(x, 26) * 9n); y = rotate(y, 29); z = u64(z * mul);
    v0 = rotate(v0, 33); v1 = rotate(v1, 30); w0 = u64((w0 ^ x) * 9n);
    z = u64(rotate(z, 32) + w1); w1 = u64(w1 + z); z = u64(z * 9n);
    [u, y] = [y, u];
    z = u64(z + a[0]! + a[6]!); v0 = u64(v0 + a[2]!); v1 = u64(v1 + a[3]!);
    w0 = u64(w0 + a[4]!); w1 = u64(w1 + a[5]! + a[6]!);
    x = u64(x + a[1]!); y = u64(y + a[7]! + v0);
    v0 = u64(v0 + x - y); v1 = u64(v1 + w0); w0 = u64(w0 + v1);
    w1 = u64(w1 + x - y); x = u64(x + w1); w1 = rotate(w1, 34);
    [u, z] = [z, u];
  }
  const offset = n - 64;
  u = u64(u * 9n); v1 = rotate(v1, 28); v0 = rotate(v0, 20);
  w0 = u64(w0 + BigInt((n - 1) & 63)); u = u64(u + y); y = u64(y + u);
  x = u64(rotate(y - x + v0 + data.readBigUInt64LE(offset + 8), 37) * mul);
  y = u64(rotate(y ^ v1 ^ data.readBigUInt64LE(offset + 48), 42) * mul);
  x ^= u64(w1 * 9n); y = u64(y + v0 + data.readBigUInt64LE(offset + 40));
  z = u64(rotate(z + w0, 33) * mul);
  const v = weak(data, offset, v1 * mul, x + w0);
  const w = weak(data, offset + 32, z + w1, y + data.readBigUInt64LE(offset + 16));
  return h(hash16(v[0] + x, w[0] ^ y, mul) + z - u, h(v[1] + y, w[1] + z, K2, 30) ^ x, K2, 31);
}

function xo(data: Buffer): bigint {
  const n = data.length;
  if (n <= 16) return small(data);
  if (n <= 32) return medium(data);
  if (n <= 64) {
    const mul = K2 - 30n + BigInt(n * 2);
    return u64((hash32(data.subarray(n - 32), mul) * mul + hash32(data.subarray(0, 32), K2 - 30n)) * mul);
  }
  if (n <= 96) {
    const mul = K2 - 114n + BigInt(n * 2);
    const h0 = hash32(data.subarray(0, 32), K2 - 114n), h1 = hash32(data.subarray(32, 64), mul);
    const h2 = hash32(data.subarray(n - 32), mul, h0, h1);
    return u64((h2 * 9n + (h0 >> 17n) + (h1 >> 21n)) * mul);
  }
  return n <= 256 ? fingerprint(data) : hashLongScalar(data);
}

const MASK128 = (1n << 128n) - 1n;
const SHUFFLE = [1, 3, 7, 0, 13, 14, 2, 12, 9, 6, 15, 8, 5, 10, 11, 4] as const;
const MULTIPLIER = 0xbdd633394554fa03343e33edcc9e2d51n;

function vectorAdd(a: bigint, b: bigint): bigint {
  return u64(u64(a) + u64(b)) | (u64((a >> 64n) + (b >> 64n)) << 64n);
}

function vectorMultiply(a: bigint, b: bigint): bigint {
  let result = 0n;
  for (let shift = 0n; shift < 128n; shift += 32n) {
    result |= (((a >> shift) * (b >> shift)) & MASK32) << shift;
  }
  return result;
}

function shuffle(value: bigint): bigint {
  let result = 0n;
  for (let i = 0; i < 16; i++) result |= ((value >> BigInt(SHUFFLE[i]! * 8)) & 255n) << BigInt(i * 8);
  return result;
}

function vectorRead(data: Buffer, offset: number): bigint {
  return data.readBigUInt64LE(offset) | (data.readBigUInt64LE(offset + 8) << 64n);
}

function broadcast32(value: bigint): bigint {
  const word = value & MASK32;
  return word | (word << 32n) | (word << 64n) | (word << 96n);
}

function hashLongVector(data: Buffer): bigint {
  const n = data.length, seed0 = K2, seed1 = K1;
  const seed2 = u64((seed0 + 113n) * (seed1 + 9n));
  const seed3 = u64((rotate(seed0, 23) + 27n) * (rotate(seed1, 30) + 111n));
  let d0 = seed0, d1 = seed1, d2 = shuffle(d0), d3 = shuffle(d1);
  let d4 = d0 ^ d1, d5 = d1 ^ d2, d6 = d2 ^ d4;
  let d7 = broadcast32(seed2 >> 32n), d8 = vectorMultiply(MULTIPLIER, d2);
  let d9 = broadcast32(seed3 >> 32n), d10 = broadcast32(seed3), d11 = vectorAdd(d2, broadcast32(seed2));
  let offset = 0, z = 0n;
  for (; offset + 256 <= n; offset += 256) {
    z = vectorRead(data, offset);
    d0 = vectorAdd(d0, z); d1 = shuffle(d1); d2 ^= d0; d4 ^= z ^ d1;
    [d0, d6] = [d6, d0];
    z = vectorRead(data, offset + 16);
    d5 = vectorAdd(d5, z); d6 = shuffle(d6); d8 = shuffle(d8); d7 ^= d5; d0 ^= z ^ d6;
    [d5, d11] = [d11, d5];
    z = vectorRead(data, offset + 32);
    d1 = vectorAdd(d1, z); d2 = shuffle(d2); d4 = shuffle(d4); d5 ^= z ^ d2;
    [d10, d4] = [d4, d10];
    z = vectorRead(data, offset + 48);
    d6 = vectorAdd(d6, z); d7 = shuffle(d7); d0 = shuffle(d0); d8 ^= d6; d1 = vectorAdd(d1 ^ z, d7);
    z = vectorRead(data, offset + 64);
    d2 = vectorAdd(d2, z); d5 = shuffle(d5); d4 = vectorAdd(d4, d2); d6 ^= z ^ d11;
    [d8, d2] = [d2, d8];
    z = vectorRead(data, offset + 80);
    d7 ^= z; d8 = shuffle(d8); d1 = shuffle(d1); d0 = vectorAdd(d0, d7);
    d2 = vectorAdd(vectorAdd(d2, z), d8);
    [d1, d7] = [d7, d1];
    z = vectorRead(data, offset + 96);
    d4 = shuffle(d4); d6 = shuffle(d6); d8 = vectorMultiply(MULTIPLIER, d8);
    d5 ^= d11; d7 = vectorAdd(d7 ^ z, d4);
    [d6, d0] = [d0, d6];
    z = vectorRead(data, offset + 112);
    d8 = vectorAdd(d8, z); d0 = shuffle(d0); d2 = shuffle(d2); d1 ^= d8; d10 ^= z ^ d0;
    [d11, d5] = [d5, d11];
    z = vectorRead(data, offset + 128);
    d4 = vectorAdd(d4, z); d5 = shuffle(d5); d7 = shuffle(d7); d6 = vectorAdd(d6, d4); d8 ^= z ^ d5;
    [d4, d10] = [d10, d4];
    z = vectorRead(data, offset + 144);
    d0 = vectorAdd(d0, z); d1 = shuffle(d1); d2 = vectorAdd(d2, d0); d4 ^= z ^ d1;
    z = vectorRead(data, offset + 160);
    d5 = vectorAdd(d5, z); d6 = shuffle(d6); d8 = shuffle(d8); d7 ^= d5; d0 ^= z ^ d6;
    [d2, d8] = [d8, d2];
    z = vectorRead(data, offset + 176);
    d1 = vectorAdd(d1, z); d2 = shuffle(d2); d4 = shuffle(d4);
    d5 = vectorMultiply(MULTIPLIER, d5) ^ z ^ d2;
    [d7, d1] = [d1, d7];
    z = vectorRead(data, offset + 192);
    d6 = vectorAdd(d6, z); d7 = shuffle(d7); d0 = shuffle(d0); d8 = vectorAdd(d8, d6); d1 ^= z ^ d7;
    [d0, d6] = [d6, d0];
    z = vectorRead(data, offset + 208);
    d2 = vectorAdd(d2, z); d5 = shuffle(d5); d4 ^= d2; d6 ^= z ^ d9;
    [d5, d11] = [d11, d5];
    z = vectorRead(data, offset + 224);
    d7 = vectorAdd(d7, z); d8 = shuffle(d8); d1 = shuffle(d1); d0 ^= d7; d2 ^= z ^ d8;
    [d10, d4] = [d4, d10];
    z = vectorRead(data, offset + 240);
    d3 = vectorAdd(d3, z); d4 = shuffle(d4); d6 = shuffle(d6);
    d7 = vectorMultiply(MULTIPLIER, d7) ^ z ^ d4; d5 = vectorAdd(d5, d3);
    [d3, d9] = [d9, d3];
  }
  d6 = vectorAdd(vectorMultiply(MULTIPLIER, d6), BigInt(n));
  if (offset !== n) {
    const rotated = ((d8 >> 32n) | ((d8 & MASK32) << 96n)) & MASK128;
    d7 = vectorAdd(rotated, d7);
    d8 = vectorAdd(vectorMultiply(MULTIPLIER, d8), xo(data.subarray(offset)));
  }
  const finish = (value: bigint): bigint =>
    vectorMultiply(MULTIPLIER, shuffle(vectorMultiply(MULTIPLIER, value)));
  d0 = vectorAdd(d11, finish(d0)); d3 = d7 ^ finish(d3); d9 = vectorAdd(d8, finish(d9));
  d1 = vectorAdd(d10, finish(d1)); d4 = vectorAdd(d3, d4); d5 = vectorAdd(d9, d5);
  d6 ^= d1; d2 = vectorAdd(d0, d2);
  const bytes = Buffer.allocUnsafe(128);
  [d0, d3, d9, d1, d4, d5, d6, d2].forEach((value, index) => {
    bytes.writeBigUInt64LE(u64(value), index * 16);
    bytes.writeBigUInt64LE(u64(value >> 64n), index * 16 + 8);
  });
  return xo(bytes);
}

export function farmHash64(data: Buffer): bigint {
  return data.length >= 512 ? hashLongVector(data) : xo(data);
}

export function farmFingerprint64(data: Buffer): bigint {
  return fingerprint(data);
}

export function combineFarmFingerprint64(low: bigint, high: bigint): bigint {
  const a = mix((low ^ high) * KMUL);
  let b = u64((high ^ a) * KMUL);
  b ^= b >> 44n;
  b = u64(b * KMUL);
  b ^= b >> 41n;
  return u64(b * KMUL);
}

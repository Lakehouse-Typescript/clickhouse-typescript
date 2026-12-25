// Base32 (RFC 4648), Base58 (Bitcoin alphabet) and Bech32/Bech32m (BIP-173 and BIP-350).

function digitTable(alphabet: string, ignoreCase: boolean): Int8Array {
  const table = new Int8Array(256).fill(-1);
  for (let digit = 0; digit < alphabet.length; digit += 1) {
    table[alphabet.charCodeAt(digit)] = digit;
    if (!ignoreCase) continue;
    table[alphabet[digit]!.toLowerCase().charCodeAt(0)] = digit;
    table[alphabet[digit]!.toUpperCase().charCodeAt(0)] = digit;
  }
  return table;
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_DIGITS = digitTable(BASE32, true);
const BASE32_PADDING = [0, 6, 4, 3, 1];

export function encodeBase32(data: Uint8Array): string {
  let text = '';
  let bits = 0;
  let buffer = 0;
  for (const byte of data) {
    buffer = (buffer & 0xff) << 8 | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += BASE32[buffer >>> bits & 31]!;
    }
  }
  if (bits > 0) text += BASE32[buffer << 5 - bits & 31]!;
  return text + '='.repeat(BASE32_PADDING[data.length % 5]!);
}

/** Decodes padded Base32 in either case. Leftover bits must be zero. */
export function decodeBase32(text: Uint8Array): Buffer | undefined {
  if (text.length % 8 !== 0) return undefined;
  let length = text.length;
  while (length > 0 && text[length - 1] === 0x3d) length -= 1;
  const padding = text.length - length;
  if (padding === 2 || padding === 5 || padding > 6) return undefined;
  const result = Buffer.allocUnsafe(Math.floor(length * 5 / 8));
  let bits = 0;
  let buffer = 0;
  let offset = 0;
  for (let index = 0; index < length; index += 1) {
    const digit = BASE32_DIGITS[text[index]!]!;
    if (digit < 0) return undefined;
    buffer = (buffer & 0xff) << 5 | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      result[offset] = buffer >>> bits & 0xff;
      offset += 1;
    }
  }
  return (buffer & (1 << bits) - 1) === 0 ? result : undefined;
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_DIGITS = digitTable(BASE58, false);
const BASE58_LIMB = 58 ** 5;

export function encodeBase58(data: Uint8Array): string {
  let zeros = 0;
  while (zeros < data.length && data[zeros] === 0) zeros += 1;
  // Each limb holds five digits. Two bytes at a time keep the products exact.
  const limbs: number[] = [];
  let index = zeros;
  while (index < data.length) {
    const pair = (data.length - index) % 2 === 0;
    let carry = pair ? data[index]! << 8 | data[index + 1]! : data[index]!;
    const factor = pair ? 0x10000 : 0x100;
    index += pair ? 2 : 1;
    for (let limb = 0; limb < limbs.length; limb += 1) {
      const value = limbs[limb]! * factor + carry;
      carry = Math.floor(value / BASE58_LIMB);
      limbs[limb] = value - carry * BASE58_LIMB;
    }
    if (carry > 0) limbs.push(carry);
  }
  let text = '';
  for (let limb = 0; limb < limbs.length; limb += 1) {
    let value = limbs[limb]!;
    for (let digit = 0; digit < 5 && (value > 0 || limb < limbs.length - 1); digit += 1) {
      text = BASE58[value % 58]! + text;
      value = Math.floor(value / 58);
    }
  }
  return '1'.repeat(zeros) + text;
}

export function decodeBase58(text: Uint8Array): Buffer | undefined {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === 0x31) zeros += 1;
  const limbs: number[] = [];
  let index = zeros;
  while (index < text.length) {
    let factor = 1;
    let carry = 0;
    do {
      const digit = BASE58_DIGITS[text[index]!]!;
      if (digit < 0) return undefined;
      carry = carry * 58 + digit;
      factor *= 58;
      index += 1;
    } while (index < text.length && factor < 58 ** 4);
    for (let limb = 0; limb < limbs.length; limb += 1) {
      const value = limbs[limb]! * factor + carry;
      carry = Math.floor(value / 0x100_0000);
      limbs[limb] = value - carry * 0x100_0000;
    }
    if (carry > 0) limbs.push(carry);
  }
  const top = limbs.at(-1) ?? 0;
  const topBytes = top === 0 ? 0 : top < 0x100 ? 1 : top < 0x10000 ? 2 : 3;
  const result = Buffer.alloc(zeros + Math.max(0, limbs.length - 1) * 3 + topBytes);
  let offset = result.length;
  limbs.forEach((limb, position) => {
    const size = position === limbs.length - 1 ? topBytes : 3;
    offset -= size;
    result.writeUIntBE(limb, offset, size);
  });
  return result;
}

const BECH32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_DIGITS = digitTable(BECH32, true);
const BECH32_GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32_LIMIT = 90;
const CHECKSUM_LENGTH = 6;

export type Bech32Variant = 'bech32' | 'bech32m';

const FINAL_CONSTANT: Readonly<Record<Bech32Variant, number>> = { bech32: 1, bech32m: 0x2bc8_30a3 };

function checksumStep(state: number, value: number): number {
  const top = state >>> 25;
  state = (state & 0x1ff_ffff) << 5 ^ value;
  for (let bit = 0; bit < 5; bit += 1) if (top >>> bit & 1) state ^= BECH32_GENERATOR[bit]!;
  return state;
}

function checksum(prefix: Uint8Array, values: readonly number[]): number {
  let state = 1;
  for (const byte of prefix) state = checksumStep(state, byte >>> 5);
  state = checksumStep(state, 0);
  for (const byte of prefix) state = checksumStep(state, byte & 31);
  for (const value of values) state = checksumStep(state, value);
  return state;
}

/** Repacks bits into groups of another size. Returns `undefined` when decoding leaves an invalid rest. */
function convertBits(data: Iterable<number>, from: number, to: number, pad: boolean): number[] | undefined {
  const result: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const value of data) {
    buffer = (buffer << from | value) & 0xfff;
    bits += from;
    while (bits >= to) {
      bits -= to;
      result.push(buffer >>> bits & (1 << to) - 1);
    }
  }
  const rest = buffer << to - bits & (1 << to) - 1;
  if (pad) {
    if (bits > 0) result.push(rest);
  } else if (bits >= from || rest !== 0) return undefined;
  return result;
}

/** Encodes an address, or returns `undefined` when the parts do not form a valid one. */
export function encodeBech32(
  prefix: Uint8Array, data: Uint8Array, variant: Bech32Variant, witnessVersion: number | undefined,
): Buffer | undefined {
  if (prefix.length === 0 || prefix.some((byte) => byte >= 0x41 && byte <= 0x5a)) return undefined;
  // Skips the work for data that can never fit.
  if (data.length > BECH32_LIMIT) return undefined;
  const values = convertBits(data, 8, 5, true)!;
  if (witnessVersion !== undefined) values.unshift(witnessVersion);
  if (prefix.length + 1 + values.length + CHECKSUM_LENGTH > BECH32_LIMIT) return undefined;
  const state = checksum(prefix, [...values, 0, 0, 0, 0, 0, 0]) ^ FINAL_CONSTANT[variant];
  for (let index = 0; index < CHECKSUM_LENGTH; index += 1) values.push(state >>> 5 * (5 - index) & 31);
  return Buffer.concat([prefix, Buffer.from('1' + values.map((value) => BECH32[value]!).join(''))]);
}

export interface Bech32Address {
  readonly prefix: Buffer;
  readonly data: Buffer;
}

/** Decodes an address. `raw` keeps the first value as data instead of a witness version. */
export function decodeBech32(address: Uint8Array, raw: boolean): Bech32Address | undefined {
  if (address.length > BECH32_LIMIT) return undefined;
  let lower = false;
  let upper = false;
  for (const byte of address) {
    if (byte < 33 || byte > 126) return undefined;
    if (byte >= 0x61 && byte <= 0x7a) lower = true;
    if (byte >= 0x41 && byte <= 0x5a) upper = true;
  }
  if (lower && upper) return undefined;
  const separator = address.lastIndexOf(0x31);
  if (separator < 1 || separator + 1 + CHECKSUM_LENGTH > address.length) return undefined;
  const values: number[] = [];
  for (let index = separator + 1; index < address.length; index += 1) {
    const digit = BECH32_DIGITS[address[index]!]!;
    if (digit < 0) return undefined;
    values.push(digit);
  }
  const prefix = Buffer.from(address.subarray(0, separator)).map((byte) => byte >= 0x41 && byte <= 0x5a ? byte + 32 : byte) as Buffer;
  const state = checksum(prefix, values);
  const variant = state === FINAL_CONSTANT.bech32 ? 'bech32' : state === FINAL_CONSTANT.bech32m ? 'bech32m' : undefined;
  if (variant === undefined) return undefined;
  const body = values.slice(0, -CHECKSUM_LENGTH);
  if (!raw) {
    const version = body.shift();
    if (version === undefined || (version === 0) !== (variant === 'bech32')) return undefined;
  }
  const data = convertBits(body, 5, 8, false);
  return data === undefined || data.length === 0 ? undefined : { prefix, data: Buffer.from(data) };
}

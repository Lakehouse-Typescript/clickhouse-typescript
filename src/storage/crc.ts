import { crc32cByte } from './crc32c.js';

/** Table for a reflected CRC-32 polynomial. */
const crc32Table = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) !== 0 ? crc >>> 1 ^ 0xedb88320 : crc >>> 1;
  return crc;
});

/** CRC-32 with the IEEE polynomial, but without the usual inversion before and after. */
export function crc32Plain(data: Uint8Array): number {
  let crc = 0;
  for (let index = 0; index < data.length; index += 1) crc = crc32Table[(crc ^ data[index]!) & 255]! ^ crc >>> 8;
  return crc >>> 0;
}

/** Low and high words of the reflected ECMA-182 table. */
const crc64Table = new Int32Array(512);
for (let value = 0; value < 256; value += 1) {
  let low = value;
  let high = 0;
  for (let bit = 0; bit < 8; bit += 1) {
    const carry = low & 1;
    low = low >>> 1 | high << 31;
    high >>>= 1;
    if (carry !== 0) {
      low ^= 0xd7870f42;
      high ^= 0xc96c5795;
    }
  }
  crc64Table[value * 2] = low;
  crc64Table[value * 2 + 1] = high;
}

const words = new Uint32Array(2);
const wide = new BigUint64Array(words.buffer);

/** CRC-64 with the ECMA-182 polynomial, without inversion. */
export function crc64Plain(data: Uint8Array): bigint {
  let low = 0;
  let high = 0;
  for (let index = 0; index < data.length; index += 1) {
    const entry = ((low ^ data[index]!) & 255) * 2;
    low = (low >>> 8 | high << 24) ^ crc64Table[entry]!;
    high = high >>> 8 ^ crc64Table[entry + 1]!;
  }
  words[0] = low;
  words[1] = high;
  return wide[0]!;
}

/** ClickHouse's updateWeakHash32: CRC-32C of eight-byte words, with the length of a short word in a free byte. */
export function weakHash32(data: Uint8Array, crc = 0): number {
  const length = data.length;
  if (length < 8) {
    for (let index = 0; index < 7; index += 1) crc = crc32cByte(crc, index < length ? data[index]! : 0);
    return crc32cByte(crc, length);
  }
  const full = length - length % 8;
  for (let index = 0; index < full; index += 1) crc = crc32cByte(crc, data[index]!);
  const rest = length - full;
  if (rest === 0) return crc;
  crc = crc32cByte(crc, rest);
  for (let index = 1; index < 8 - rest; index += 1) crc = crc32cByte(crc, 0);
  for (let index = full; index < length; index += 1) crc = crc32cByte(crc, data[index]!);
  return crc;
}

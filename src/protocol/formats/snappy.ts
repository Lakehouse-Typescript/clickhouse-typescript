/**
 * Snappy block format, written after the public format description of google/snappy (BSD-3-Clause): a varint with the
 * uncompressed length, then literals and back references inside independent 64 KiB fragments.
 */

const FRAGMENT = 1 << 16;
const HASH_BITS = 14;

function putLength(output: Buffer, position: number, length: number): number {
  let rest = length;
  for (; rest >= 0x80; rest = Math.floor(rest / 128)) output[position++] = (rest % 128) | 0x80;
  output[position++] = rest;
  return position;
}

function putLiteral(output: Buffer, start: number, input: Uint8Array, from: number, to: number): number {
  let position = start;
  const size = to - from - 1;
  if (size < 0) return position;
  if (size < 60) output[position++] = size << 2;
  else if (size < 0x100) {
    output[position++] = 60 << 2;
    output[position++] = size;
  } else {
    output[position++] = 61 << 2;
    output[position++] = size & 0xff;
    output[position++] = size >> 8;
  }
  output.set(input.subarray(from, to), position);
  return position + size + 1;
}

function putCopy(output: Buffer, start: number, offset: number, total: number): number {
  let position = start;
  let length = total;
  const wide = (count: number): void => {
    output[position++] = ((count - 1) << 2) | 2;
    output[position++] = offset & 0xff;
    output[position++] = offset >> 8;
  };
  if (length < 12 && offset < 2048) {
    output[position++] = ((offset >> 8) << 5) | ((length - 4) << 2) | 1;
    output[position++] = offset & 0xff;
    return position;
  }
  for (; length >= 68; length -= 64) wide(64);
  if (length > 64) {
    wide(60);
    length -= 60;
  }
  if (length < 12 && offset < 2048) {
    output[position++] = ((offset >> 8) << 5) | ((length - 4) << 2) | 1;
    output[position++] = offset & 0xff;
  } else wide(length);
  return position;
}

export function snappyCompress(source: Uint8Array): Buffer {
  const input = Buffer.from(source.buffer, source.byteOffset, source.byteLength);
  const output = Buffer.allocUnsafe(32 + input.length + Math.ceil(input.length / 6));
  let position = putLength(output, 0, input.length);
  const table = new Int32Array(1 << HASH_BITS);
  for (let base = 0; base < input.length; base += FRAGMENT) {
    const end = Math.min(input.length, base + FRAGMENT);
    table.fill(-1);
    let literal = base;
    let index = base;
    while (index + 4 <= end) {
      const word = input.readUInt32LE(index);
      const slot = Math.imul(word, 0x1e35a7bd) >>> (32 - HASH_BITS);
      const candidate = table[slot]!;
      table[slot] = index;
      if (candidate < base || input.readUInt32LE(candidate) !== word) {
        // Data without matches is skipped faster and faster.
        index += 1 + ((index - literal) >> 5);
        continue;
      }
      let length = 4;
      while (index + length < end && input[candidate + length] === input[index + length]) length += 1;
      position = putLiteral(output, position, input, literal, index);
      position = putCopy(output, position, index - candidate, length);
      index += length;
      literal = index;
    }
    position = putLiteral(output, position, input, literal, end);
  }
  return Buffer.from(output.subarray(0, position));
}

export function snappyUncompress(input: Uint8Array): Buffer {
  let position = 0;
  let size = 0;
  for (let scale = 1; ; scale *= 128) {
    const byte = input[position++];
    if (byte === undefined || scale > 2 ** 28) throw new Error('Invalid snappy length');
    size += (byte & 0x7f) * scale;
    if (byte < 0x80) break;
  }
  if (size > input.length * 64 + 64) throw new Error('Invalid snappy length');
  const output = Buffer.allocUnsafe(size);
  let written = 0;
  const take = (count: number): number => {
    let value = 0;
    for (let index = 0; index < count; index += 1) value += (input[position++] ?? 0) * 256 ** index;
    return value;
  };
  while (position < input.length) {
    const tag = input[position++]!;
    if ((tag & 3) === 0) {
      let length = tag >> 2;
      if (length >= 60) length = take(length - 59);
      length += 1;
      if (position + length > input.length || written + length > size) throw new Error('Invalid snappy literal');
      output.set(input.subarray(position, position + length), written);
      position += length;
      written += length;
      continue;
    }
    const length = (tag & 3) === 1 ? ((tag >> 2) & 7) + 4 : (tag >> 2) + 1;
    const offset = (tag & 3) === 1 ? ((tag >> 5) << 8) + take(1) : take((tag & 3) === 2 ? 2 : 4);
    if (offset === 0 || offset > written || written + length > size) throw new Error('Invalid snappy copy');
    for (let index = 0; index < length; index += 1, written += 1) output[written] = output[written - offset]!;
  }
  if (written !== size) throw new Error('Snappy data ended too early');
  return output;
}

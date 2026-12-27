import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { ClickHouseError } from '../error-definitions.js';
import { cityHash128 } from '../storage/cityhash.js';

/** Every block starts with a checksum of 16 bytes, the method, and both sizes. */
export const BLOCK_PREFIX_BYTES = 25;
const MAX_BLOCK_BYTES = 1024 * 1024 * 1024;
/** Larger data is split, so that a reader does not need all of it at once. */
const TARGET_BLOCK_BYTES = 1024 * 1024;
const METHOD_NONE = 0x02;
const METHOD_LZ4 = 0x82;
const METHOD_ZSTD = 0x90;
const ZSTD_LEVEL = 3;

export type BlockCompression = 'lz4' | 'zstd';

/** Writes data in the compressed blocks of the Native protocol and of the HTTP parameter `compress=1`. */
export function encodeCompressedBlocks(data: Buffer, method: BlockCompression): Buffer {
  const blocks: Buffer[] = [];
  for (let start = 0; start === 0 || start < data.byteLength; start += TARGET_BLOCK_BYTES) {
    blocks.push(...encodeBlock(data.subarray(start, start + TARGET_BLOCK_BYTES), method));
  }
  return Buffer.concat(blocks);
}

function encodeBlock(data: Buffer, method: BlockCompression): Buffer[] {
  const payload = method === 'lz4' ? compressLz4Block(data)
    : zstdCompressSync(data, { params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(method === 'lz4' ? METHOD_LZ4 : METHOD_ZSTD, 0);
  header.writeUInt32LE(payload.byteLength + 9, 1);
  header.writeUInt32LE(data.byteLength, 5);
  const frame = Buffer.concat([header, payload]);
  return [cityHash128(frame), frame];
}

/** Reads how many bytes follow the prefix of a block. */
export function compressedPayloadLength(prefix: Buffer, maxBytes = MAX_BLOCK_BYTES): number {
  const compressed = prefix.readUInt32LE(17);
  const uncompressed = prefix.readUInt32LE(21);
  if (compressed < 9 || compressed > maxBytes || uncompressed > maxBytes) {
    throw new ClickHouseError('TOO_LARGE_SIZE_COMPRESSED', 'Too large size_compressed_without_checksum: ' +
      `${compressed}. Most likely corrupted data`);
  }
  return compressed - 9;
}

/** Checks and decompresses one block. */
export function decodeCompressedBlock(prefix: Buffer, payload: Buffer): Buffer {
  const header = prefix.subarray(16, BLOCK_PREFIX_BYTES);
  if (!prefix.subarray(0, 16).equals(cityHash128(Buffer.concat([header, payload])))) {
    throw new ClickHouseError('CHECKSUM_DOESNT_MATCH', "Checksum doesn't match: corrupted data. The compressed block checksum does not match");
  }
  const method = header.readUInt8(0);
  const size = header.readUInt32LE(5);
  let data: Buffer;
  if (method === METHOD_NONE) data = payload;
  else if (method === METHOD_LZ4) data = decompressLz4Block(payload, size);
  else if (method === METHOD_ZSTD) {
    data = zstdDecompressSync(payload, { maxOutputLength: Math.max(1, size), params: { [constants.ZSTD_d_windowLogMax]: 26 } });
  } else throw new ClickHouseError('UNKNOWN_COMPRESSION_METHOD', `Unknown compression method: 0x${method.toString(16)}`);
  if (data.byteLength !== size) {
    throw new ClickHouseError('CANNOT_DECOMPRESS', `Compressed block decoded ${data.byteLength} bytes; expected ${size}`);
  }
  return data;
}

/** Reads a whole body that consists of compressed blocks. */
export function decodeCompressedBlocks(body: Buffer, maxBytes: number): Buffer {
  const blocks: Buffer[] = [];
  let total = 0;
  for (let offset = 0; offset < body.byteLength;) {
    const prefix = readExactly(body, offset, BLOCK_PREFIX_BYTES);
    const length = compressedPayloadLength(prefix);
    offset += BLOCK_PREFIX_BYTES;
    if (prefix.readUInt32LE(21) > maxBytes - total) {
      throw new ClickHouseError('QUERY_IS_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`);
    }
    const block = decodeCompressedBlock(prefix, readExactly(body, offset, length));
    offset += length;
    total += block.byteLength;
    blocks.push(block);
  }
  return blocks.length === 1 ? blocks[0]! : Buffer.concat(blocks, total);
}

function readExactly(body: Buffer, offset: number, length: number): Buffer {
  if (offset + length > body.byteLength) {
    throw new ClickHouseError('CANNOT_READ_ALL_DATA',
      `Cannot read all data. Bytes read: ${body.byteLength - offset}. Bytes expected: ${length}`);
  }
  return body.subarray(offset, offset + length);
}

const MIN_MATCH = 4;
/** The format demands that a block ends with literals. */
const LAST_LITERALS = 5;
const MATCH_FIND_LIMIT = 12;
const HASH_BITS = 14;

/** Compresses one LZ4 block with a table of the last position of every four bytes. */
export function compressLz4Block(data: Uint8Array): Buffer {
  const size = data.length;
  const output = Buffer.allocUnsafe(size + Math.ceil(size / 255) + 16);
  const table = new Int32Array(1 << HASH_BITS).fill(-1);
  let written = 0;
  let anchor = 0;
  const writeLength = (length: number): void => {
    for (; length >= 255; length -= 255) output[written++] = 255;
    output[written++] = length;
  };
  const writeSequence = (literals: number, offset: number, match: number): void => {
    output[written++] = Math.min(literals, 15) << 4 | (match === 0 ? 0 : Math.min(match - MIN_MATCH, 15));
    if (literals >= 15) writeLength(literals - 15);
    output.set(data.subarray(anchor, anchor + literals), written);
    written += literals;
    if (match === 0) return;
    output[written++] = offset & 255;
    output[written++] = offset >>> 8;
    if (match - MIN_MATCH >= 15) writeLength(match - MIN_MATCH - 15);
  };
  const last = size - MATCH_FIND_LIMIT;
  const matchEnd = size - LAST_LITERALS;
  let misses = 0;
  for (let position = 0; position <= last;) {
    const word = data[position]! | data[position + 1]! << 8 | data[position + 2]! << 16 | data[position + 3]! << 24;
    const slot = Math.imul(word, 0x9e3779b1) >>> 32 - HASH_BITS;
    const candidate = table[slot]!;
    table[slot] = position;
    if (candidate < 0 || position - candidate > 65_535 || data[candidate] !== data[position] ||
        data[candidate + 1] !== data[position + 1] || data[candidate + 2] !== data[position + 2] ||
        data[candidate + 3] !== data[position + 3]) {
      // Data that does not compress is skipped faster and faster.
      position += 1 + (misses++ >> 6);
      continue;
    }
    misses = 0;
    let length = MIN_MATCH;
    while (position + length < matchEnd && data[candidate + length] === data[position + length]) length += 1;
    writeSequence(position - anchor, position - candidate, length);
    position += length;
    anchor = position;
  }
  writeSequence(size - anchor, 0, 0);
  return output.subarray(0, written);
}

export function decompressLz4Block(data: Buffer, size: number): Buffer {
  const output = Buffer.allocUnsafe(size);
  if (readLz4Block(data, output, 0, 0, size) !== size) {
    throw new ClickHouseError('CANNOT_DECOMPRESS', 'Unexpected LZ4 block length');
  }
  return output;
}

/** With no output, measure the block before allocating space for a frame of unknown length. */
export function readLz4Block(
  data: Buffer, output: Buffer | undefined, written: number, historyStart: number, limit: number,
): number {
  const invalid = (): ClickHouseError => new ClickHouseError('CANNOT_DECOMPRESS', 'Cannot decompress LZ4-encoded data');
  let read = 0;
  const readLength = (start: number): number => {
    let length = start;
    if (start !== 15) return length;
    let next: number;
    do {
      if (read >= data.byteLength) throw invalid();
      next = data[read++]!;
      length += next;
    } while (next === 255);
    return length;
  };
  while (read < data.byteLength) {
    const token = data[read++]!;
    const literals = readLength(token >> 4);
    if (read + literals > data.byteLength || written + literals > limit) throw invalid();
    if (output !== undefined) data.copy(output, written, read, read + literals);
    read += literals;
    written += literals;
    if (read === data.byteLength) break;
    if (read + 2 > data.byteLength) throw invalid();
    const offset = data[read]! | data[read + 1]! << 8;
    read += 2;
    if (offset === 0 || offset > written - historyStart) throw invalid();
    const length = readLength(token & 15) + MIN_MATCH;
    if (written + length > limit) throw invalid();
    if (output !== undefined) {
      // Once one period is available, copy the whole repeated prefix on each step.
      for (let copied = 0; copied < length;) {
        const take = Math.min(offset + copied, length - copied);
        output.copyWithin(written + copied, written - offset, written - offset + take);
        copied += take;
      }
    }
    written += length;
  }
  return written;
}

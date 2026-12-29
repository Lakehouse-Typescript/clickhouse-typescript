import { constants as bufferConstants } from 'node:buffer';
import { zstdDecompressSync } from 'node:zlib';
import { xxHash32 } from '../storage/xxhash.js';
import { compressLz4Block, readLz4Block } from './compressed-block.js';

function checkSize(size: number, maxBytes: number): void {
  if (size > maxBytes) {
    throw Object.assign(new RangeError(`Decoded data exceeds ${maxBytes} bytes`), { code: 'ERR_BUFFER_TOO_LARGE' });
  }
}

/** Both formats reserve the same range of magic numbers for metadata between frames. */
function skipMetadata(data: Buffer, start: number): number {
  const magic = data.readUInt32LE(start);
  if (magic < 0x184d2a50 || magic > 0x184d2a5f) return start;
  const end = start + 8 + data.readUInt32LE(start + 4);
  if (end > data.length) throw new Error('Truncated skippable frame');
  return end;
}

/** Node can stop at the first frame or return partial output for incomplete input. Locate each end marker first. */
export function decompressZstdFrames(data: Buffer, maxBytes = bufferConstants.MAX_LENGTH): Buffer {
  const parts: Buffer[] = [];
  let total = 0;
  for (let pos = 0; pos < data.length;) {
    const start = pos;
    pos = skipMetadata(data, start);
    if (pos !== start) continue;
    if (data.readUInt32LE(pos) !== 0xfd2fb528) throw new Error('Invalid Zstandard frame');
    const descriptor = data.readUInt8(pos + 4);
    const singleSegment = (descriptor & 32) !== 0;
    const dictionary = descriptor & 3;
    const sizeFlag = descriptor >>> 6;
    pos += 5 + (singleSegment ? 0 : 1) + (dictionary === 3 ? 4 : dictionary);
    pos += sizeFlag === 0 ? Number(singleSegment) : 1 << sizeFlag;
    for (;;) {
      const block = data.readUIntLE(pos, 3);
      const type = (block >> 1) & 3;
      if (type === 3) throw new Error('Invalid Zstandard block type');
      pos += 3 + (type === 1 ? 1 : block >>> 3);
      if (block & 1) break;
    }
    if (descriptor & 4) pos += 4;
    if (pos > data.length) throw new Error('Truncated Zstandard frame');
    const part = zstdDecompressSync(data.subarray(start, pos), { maxOutputLength: Math.max(1, maxBytes - total) });
    total += part.length;
    checkSize(total, maxBytes);
    if (part.length > 0) parts.push(part);
  }
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, total);
}

// Version 1, independent 64 KiB blocks. The checksum covers FLG and BD.
const lz4Header = Buffer.from([0x04, 0x22, 0x4d, 0x18, 0x60, 0x40, 0]);
lz4Header[6] = (xxHash32(lz4Header.subarray(4, 6)) >>> 8) & 255;
const lz4End = Buffer.alloc(4);

export function compressLz4Frame(data: Buffer): Buffer {
  const parts: Buffer[] = [lz4Header];
  const blockSize = 64 * 1024;
  for (let pos = 0; pos < data.length; pos += blockSize) {
    const block = data.subarray(pos, pos + blockSize);
    const encoded = block.length < 13 ? block : compressLz4Block(block);
    const raw = encoded.length >= block.length;
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32LE(raw ? 0x80000000 + block.length : encoded.length);
    parts.push(header, raw ? block : encoded);
  }
  parts.push(lz4End);
  return Buffer.concat(parts);
}

/** LZ4 block capacities can be several MiB even for tiny queries. Allocate only the actual decoded length. */
export function decompressLz4Frames(data: Buffer, maxBytes: number): Buffer {
  const size = readFrames(data, maxBytes, undefined);
  const output = Buffer.allocUnsafe(size);
  readFrames(data, maxBytes, output);
  return output;
}

function readFrames(data: Buffer, maxBytes: number, output: Buffer | undefined): number {
  let written = 0;
  for (let pos = 0; pos < data.length;) {
    const start = pos;
    pos = skipMetadata(data, start);
    if (pos !== start) continue;
    if (data.readUInt32LE(pos) !== 0x184d2204) throw new Error('Invalid LZ4 frame');
    const flags = data.readUInt8(pos + 4);
    const descriptor = data.readUInt8(pos + 5);
    if ((flags & 0xc2) !== 0x40 || (descriptor & 0x8f) !== 0 || descriptor < 0x40) throw new Error('Invalid LZ4 descriptor');
    if (flags & 1) throw new Error('LZ4 frame requires a dictionary');
    const blockSize = 1 << (8 + 2 * (descriptor >>> 4));
    const frameStart = written;
    pos += 6;
    const expected = flags & 8 ? data.readBigUInt64LE(pos) : undefined;
    if (expected !== undefined) pos += 8;
    if (data.readUInt8(pos) !== ((xxHash32(data.subarray(start + 4, pos)) >>> 8) & 255)) throw new Error('Invalid LZ4 header checksum');
    pos++;
    for (;;) {
      const header = data.readUInt32LE(pos);
      pos += 4;
      if (header === 0) break;
      const length = header & 0x7fffffff;
      if (length > blockSize || pos + length > data.length) throw new Error('Invalid LZ4 block length');
      const block = data.subarray(pos, pos + length);
      pos += length;
      if (flags & 16) {
        if (output && data.readUInt32LE(pos) !== xxHash32(block)) throw new Error('Invalid LZ4 block checksum');
        pos += 4;
      }
      if (header & 0x80000000) {
        if (output) block.copy(output, written);
        written += length;
      } else {
        written = readLz4Block(block, output, written, flags & 32 ? written : frameStart, written + blockSize);
      }
      checkSize(written, maxBytes);
    }
    if (expected !== undefined && BigInt(written - frameStart) !== expected) throw new Error('Invalid LZ4 content length');
    if (flags & 4) {
      const checksum = data.readUInt32LE(pos);
      if (output && checksum !== xxHash32(output.subarray(frameStart, written))) throw new Error('Invalid LZ4 content checksum');
      pos += 4;
    }
  }
  return written;
}

import { constants, zstdCompressSync } from 'node:zlib';
import type { ErrorName } from '../error-codes.js';
import { ClickHouseError } from '../error-definitions.js';

/** The part of a column type that the codecs look at. */
export interface CodecTarget {
  readonly name: string;
  /** The bytes of one value, or undefined for types without a fixed size. */
  readonly size?: number;
  /** Numbers, dates and decimals. */
  readonly numeric: boolean;
  /** The T64 codec takes integers up to 64 bits and the types that are stored like them. */
  readonly t64?: { readonly signed: boolean; readonly typeCode: number };
}

export interface BlockCodec {
  readonly code: number;
  compress(data: Buffer): Buffer;
}

const BLOCK_HEADER = 9;
const CHECKSUM = 16;

const codecError = (name: ErrorName, message: string): ClickHouseError => new ClickHouseError(name, message);

/** The size of a compressed block in a data file, with its checksum. */
export function compressedBlockSize(codec: BlockCodec, data: Buffer): number {
  return CHECKSUM + BLOCK_HEADER + codec.compress(data).length;
}

/** Parses a codec list like `Delta(4), ZSTD(3)` for a column type. */
export function parseBlockCodec(text: string, target: CodecTarget): BlockCodec {
  const pattern = /\s*([A-Za-z_]\w*)\s*(?:\(\s*([^()]*?)\s*\))?\s*(,|$)/gy;
  const codecs: BlockCodec[] = [];
  let end = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const parameters = match[2] === undefined || match[2] === '' ? [] : match[2].split(',').map((item) => Number(item.trim()));
    codecs.push(namedCodec(match[1]!, parameters, match[2] !== undefined, target));
    end = pattern.lastIndex;
    if (match[3] === '') break;
    if (end === text.length) end = -1;
  }
  if (codecs.length === 0 || end !== text.length) throw codecError('SYNTAX_ERROR', `Syntax error (codec): failed at the codec list ${text}`);
  return codecs.length === 1 ? codecs[0]! : multiple(codecs);
}

function namedCodec(name: string, parameters: readonly number[], parentheses: boolean, target: CodecTarget): BlockCodec {
  const key = name.toUpperCase();
  const noParameters = (): void => {
    if (parentheses) throw codecError('DATA_TYPE_CANNOT_HAVE_ARGUMENTS', `Compression codec ${key} cannot have arguments`);
  };
  const width = (kind: string): number => {
    if (parameters.length > 1) {
      throw codecError('ILLEGAL_SYNTAX_FOR_CODEC_TYPE', `${kind} codec must have 1 parameter, given ${parameters.length}`);
    }
    const [given] = parameters;
    if (given === undefined) {
      if (target.size !== undefined && [1, 2, 4, 8].includes(target.size)) return target.size;
      throw codecError('BAD_ARGUMENTS',
        `Codec ${kind} is only applicable for data types of size 1, 2, 4, 8 bytes. Given type ${target.name}`);
    }
    if ([1, 2, 4, 8].includes(given)) return given;
    const what = kind === 'Delta' ? 'Delta value for delta' : `Argument value for ${kind}`;
    throw codecError('ILLEGAL_CODEC_PARAMETER', `${what} codec can be 1, 2, 4 or 8, given ${given}`);
  };
  const requireNumeric = (kind: string): void => {
    if (!target.numeric) {
      throw codecError('BAD_ARGUMENTS', `Codec ${kind} is not applicable for ${target.name} because the data type is not numeric`);
    }
  };
  switch (key) {
    case 'NONE': noParameters(); return { code: 0x02, compress: (data) => data };
    case 'LZ4': noParameters(); return { code: 0x82, compress: compressLz4 };
    case 'DEFAULT': noParameters(); return zstd(3);
    case 'ZSTD': return zstd(...parameters);
    case 'DELTA': {
      if (target.size === undefined) {
        throw codecError('BAD_ARGUMENTS', `Codec Delta is not applicable for ${target.name} because the data type is not of fixed size`);
      }
      const bytes = width('Delta');
      return { code: 0x92, compress: (data) => compressDelta(data, bytes) };
    }
    case 'DOUBLEDELTA': {
      requireNumeric('DoubleDelta');
      const bytes = width('DoubleDelta');
      return { code: 0x94, compress: (data) => compressDoubleDelta(data, bytes) };
    }
    case 'GORILLA': {
      requireNumeric('Gorilla');
      const bytes = width('Gorilla');
      return { code: 0x95, compress: (data) => compressGorilla(data, bytes) };
    }
    case 'T64': {
      const { t64, size } = target;
      if (t64 === undefined || size === undefined) {
        throw codecError('ILLEGAL_SYNTAX_FOR_CODEC_TYPE', `T64 codec is not supported for specified type ${target.name}`);
      }
      if (parentheses) throw codecError('NOT_IMPLEMENTED', 'Parameters of the T64 codec are not supported');
      return { code: 0x93, compress: (data) => compressT64(data, size, t64.signed, t64.typeCode) };
    }
    case 'LZ4HC': case 'GCD': case 'FPC': case 'ALP': case 'PCO': case 'SZ3': case 'ZXC': case 'QUANTIZED':
    case 'AES_128_GCM_SIV': case 'AES_256_GCM_SIV':
      throw codecError('NOT_IMPLEMENTED', `The codec ${name} is not supported`);
    default: throw codecError('UNKNOWN_CODEC', `Unknown codec family: ${name}`);
  }
}

function zstd(level = 1, windowLog?: number): BlockCodec {
  if (level > 22) throw codecError('ILLEGAL_CODEC_PARAMETER', `ZSTD codec can't have level more than 22, given ${level}`);
  if (windowLog !== undefined && windowLog !== 0 && !(windowLog >= 10 && windowLog <= 31)) {
    throw codecError('ILLEGAL_CODEC_PARAMETER', `ZSTD codec can't have window log more than 31 and lower than 10, given ${windowLog}`);
  }
  const params: Record<number, number> = { [constants.ZSTD_c_compressionLevel]: level };
  if (windowLog !== undefined) {
    params[constants.ZSTD_c_enableLongDistanceMatching] = 1;
    params[constants.ZSTD_c_windowLog] = windowLog;
  }
  return { code: 0x90, compress: (data) => zstdCompressSync(data, { pledgedSrcSize: data.length, params }) };
}

/** Each codec compresses the whole block of the one before it, including its header. */
function multiple(codecs: readonly BlockCodec[]): BlockCodec {
  return {
    code: 0x91,
    compress: (data) => {
      let block = data;
      for (const codec of codecs) {
        const payload = codec.compress(block);
        const header = Buffer.allocUnsafe(BLOCK_HEADER);
        header[0] = codec.code;
        header.writeUInt32LE(payload.length + BLOCK_HEADER, 1);
        header.writeUInt32LE(block.length, 5);
        block = Buffer.concat([header, payload]);
      }
      return Buffer.concat([Buffer.from([codecs.length, ...codecs.map((codec) => codec.code)]), block]);
    },
  };
}

/** The start of the codecs for fixed-width values: the width, and the bytes before the first whole value. */
function valueHeader(data: Buffer, width: number): Buffer {
  const skipped = data.length % width;
  return Buffer.concat([Buffer.from([width, skipped]), data.subarray(0, skipped)]);
}

function compressDelta(data: Buffer, width: number): Buffer {
  const output = Buffer.allocUnsafe(data.length);
  const start = data.length % width;
  let previous = 0n;
  for (let at = start; at < data.length; at += width) {
    const value = readUnsigned(data, at, width);
    writeUnsigned(output, at, width, value - previous);
    previous = value;
  }
  return Buffer.concat([valueHeader(data, width), output.subarray(start)]);
}

function readUnsigned(data: Buffer, at: number, width: number): bigint {
  return width === 8 ? data.readBigUInt64LE(at) : BigInt(data.readUIntLE(at, width));
}

function writeUnsigned(data: Buffer, at: number, width: number, value: bigint): void {
  if (width === 8) data.writeBigUInt64LE(BigInt.asUintN(64, value), at);
  else data.writeUIntLE(Number(BigInt.asUintN(width * 8, value)), at, width);
}

/** Collects bits, the highest first. */
class BitWriter {
  private readonly bytes: number[] = [];
  private current = 0;
  private used = 0;

  write(bits: number, value: bigint): void {
    for (let left = bits; left > 0;) {
      const count = Math.min(left, 8 - this.used);
      const part = Number(value >> BigInt(left - count) & (1n << BigInt(count)) - 1n);
      this.current |= part << 8 - this.used - count;
      this.used += count;
      left -= count;
      if (this.used === 8) this.flush();
    }
  }

  private flush(): void {
    this.bytes.push(this.current);
    this.current = this.used = 0;
  }

  finish(): Buffer {
    if (this.used > 0) this.flush();
    return Buffer.from(this.bytes);
  }
}

const DOUBLE_DELTA_RANGES = [
  { limit: 63n, prefixBits: 2, prefix: 0b10n, bits: 7 },
  { limit: 255n, prefixBits: 3, prefix: 0b110n, bits: 9 },
  { limit: 2047n, prefixBits: 4, prefix: 0b1110n, bits: 12 },
  { limit: 2147483647n, prefixBits: 5, prefix: 0b11110n, bits: 32 },
] as const;

function compressDoubleDelta(data: Buffer, width: number): Buffer {
  const start = data.length % width;
  const count = (data.length - start) / width;
  const head = Buffer.alloc(4 + Math.min(count, 2) * width);
  head.writeUInt32LE(count);
  const bits = new BitWriter();
  let previous = 0n;
  let previousDelta = 0n;
  for (let index = 0; index < count; index += 1) {
    const value = readUnsigned(data, start + index * width, width);
    const delta = value - previous;
    if (index < 2) writeUnsigned(head, 4 + index * width, width, delta);
    else {
      const change = BigInt.asIntN(width * 8, delta - previousDelta);
      if (change === 0n) bits.write(1, 0n);
      else {
        const range = DOUBLE_DELTA_RANGES.find(({ limit }) => change > -limit && change <= limit);
        bits.write(range?.prefixBits ?? 5, range?.prefix ?? 0b11111n);
        bits.write(1, change < 0n ? 1n : 0n);
        bits.write((range?.bits ?? 64) - 1, (change < 0n ? -change : change) - 1n);
      }
    }
    previousDelta = index === 0 ? 0n : delta;
    previous = value;
  }
  return Buffer.concat([valueHeader(data, width), head, bits.finish()]);
}

function compressGorilla(data: Buffer, width: number): Buffer {
  const start = data.length % width;
  const count = (data.length - start) / width;
  const head = Buffer.alloc(4 + Math.min(count, 1) * width);
  head.writeUInt32LE(count);
  const total = width * 8;
  const lengthBits = Math.log2(total);
  const bits = new BitWriter();
  let previous = 0n;
  let leading = 0;
  let trailing = 0;
  let size = 0;
  for (let index = 0; index < count; index += 1) {
    const value = readUnsigned(data, start + index * width, width);
    const changed = value ^ previous;
    previous = value;
    if (index === 0) {
      writeUnsigned(head, 4, width, value);
      continue;
    }
    if (changed === 0n) {
      bits.write(1, 0n);
      continue;
    }
    const text = changed.toString(2);
    const newLeading = total - text.length;
    const newTrailing = text.length - text.lastIndexOf('1') - 1;
    if (size > 0 && leading <= newLeading && trailing <= newTrailing) bits.write(2, 0b10n);
    else {
      leading = newLeading;
      trailing = newTrailing;
      size = total - leading - trailing;
      bits.write(2, 0b11n);
      bits.write(lengthBits, BigInt(leading));
      bits.write(lengthBits + 1, BigInt(size));
    }
    bits.write(size, changed >> BigInt(trailing));
  }
  return Buffer.concat([valueHeader(data, width), head, bits.finish()]);
}

/** Cuts the bits that all values share and stores groups of 64 values byte by byte, with the last bits as bit planes. */
function compressT64(data: Buffer, width: number, signed: boolean, typeCode: number): Buffer {
  if (data.length % width !== 0) {
    throw codecError('CANNOT_COMPRESS', `Cannot compress with codec T64, data size ${data.length} is not aligned to ${width}`);
  }
  const count = data.length / width;
  const read = (index: number): bigint => {
    const value = readUnsigned(data, index * width, width);
    return signed ? BigInt.asIntN(width * 8, value) : value;
  };
  let lowest = read(0);
  let highest = lowest;
  for (let index = 1; index < count; index += 1) {
    const value = read(index);
    if (value < lowest) lowest = value;
    if (value > highest) highest = value;
  }
  const bitLength = (value: bigint): number => value === 0n ? 0 : BigInt.asUintN(64, value).toString(2).length;
  const bits = lowest < 0n && highest >= 0n ? bitLength(lowest + highest >= 0n ? highest : -1n - lowest) + 1 : bitLength(lowest ^ highest);
  const output = Buffer.alloc(17 + Math.ceil(count / 64) * bits * 8);
  output[0] = typeCode;
  writeUnsigned(output, 1, 8, lowest);
  writeUnsigned(output, 9, 8, highest);
  const wholeBytes = bits >> 3;
  let at = 17;
  for (let first = 0; bits > 0 && first < count; first += 64, at += bits * 8) {
    const size = Math.min(64, count - first);
    for (let index = 0; index < size; index += 1) {
      const source = (first + index) * width;
      for (let byte = 0; byte < wholeBytes; byte += 1) output[at + byte * 64 + index] = data[source + byte]!;
      const rest = bits & 7;
      if (rest === 0) continue;
      const value = data[source + wholeBytes]!;
      const planes = at + wholeBytes * 64;
      for (let bit = 0; bit < rest; bit += 1) if ((value >> bit & 1) !== 0) output[planes + bit * 8 + (index >> 3)]! |= 1 << (index & 7);
    }
  }
  return output;
}

const MATCH_START_MARGIN = 12;
const LAST_LITERALS = 5;
const MAX_DISTANCE = 65_535;

/** The fast compressor of LZ4 (BSD 2-Clause, Yann Collet), written for the same output as `LZ4_compress_default`. */
function compressLz4(data: Buffer): Buffer {
  const size = data.length;
  const output = Buffer.allocUnsafe(size + Math.floor(size / 255) + 16);
  let at = 0;
  const length = (value: number): void => {
    let left = value - 15;
    for (; left >= 255; left -= 255) output[at++] = 255;
    output[at++] = left;
  };
  const literals = (from: number, to: number): number => {
    const token = at++;
    const count = to - from;
    output[token] = Math.min(count, 15) << 4;
    if (count >= 15) length(count);
    at += data.copy(output, at, from, to);
    return token;
  };
  const small = size < 65_547;
  const table = new Uint32Array(small ? 8192 : 4096);
  const hash = small ? (position: number): number => Math.imul(data.readUInt32LE(position), 2_654_435_761) >>> 19
    : (position: number): number => {
      const low = data.readUIntLE(position, 3) & 0xf_ffff;
      return hash40(low, data.readUIntLE(position + 2, 3) >>> 4);
    };
  const equal = (left: number, right: number): boolean => data.readInt32LE(left) === data.readInt32LE(right);
  const startLimit = size - MATCH_START_MARGIN + 1;
  const matchLimit = size - LAST_LITERALS;
  let anchor = 0;
  if (size > MATCH_START_MARGIN) {
    let position = 1;
    table[hash(0)] = 0;
    let nextHash = hash(position);
    search: for (;;) {
      let next = position;
      let step = 1;
      let attempts = 64;
      let match: number;
      do {
        const slot = nextHash;
        position = next;
        next += step;
        step = attempts++ >> 6;
        if (next > startLimit) break search;
        match = table[slot]!;
        nextHash = hash(next);
        table[slot] = position;
      } while (!small && match + MAX_DISTANCE < position || !equal(match, position));
      while (position > anchor && match > 0 && data[position - 1] === data[match - 1]) {
        position -= 1;
        match -= 1;
      }
      let token = literals(anchor, position);
      for (;;) {
        output.writeUInt16LE(position - match, at);
        at += 2;
        let matched = position + 4;
        for (let other = match + 4; matched < matchLimit && data[matched] === data[other]; other += 1) matched += 1;
        const count = matched - position - 4;
        output[token]! |= Math.min(count, 15);
        if (count >= 15) length(count);
        position = anchor = matched;
        if (position >= startLimit) break search;
        table[hash(position - 2)] = position - 2;
        const slot = hash(position);
        match = table[slot]!;
        table[slot] = position;
        if (!small && match + MAX_DISTANCE < position || !equal(match, position)) break;
        token = at++;
        output[token] = 0;
      }
      position += 1;
      nextHash = hash(position);
    }
  }
  literals(anchor, size);
  return output.subarray(0, at);
}

const PRIME_LOW = 889_523_592_379 % 0x10_0000;
const PRIME_HIGH = Math.floor(889_523_592_379 / 0x10_0000);

/** The highest 12 of the lowest 40 bits of a product with LZ4's prime. The arguments are the 20-bit halves of 5 bytes. */
function hash40(low: number, high: number): number {
  const upper = (low * PRIME_HIGH + high * PRIME_LOW) % 0x10_0000;
  return Math.floor((low * PRIME_LOW + upper * 0x10_0000) % 0x100_0000_0000 / 0x1000_0000);
}

import { Transform } from 'node:stream';
import { brotliCompressSync, constants, createBrotliCompress, createDeflate, createGzip, createZstdCompress, deflateSync, gzipSync, unzipSync,
  brotliDecompressSync, inflateSync, zstdCompressSync } from 'node:zlib';
import lz4 from 'lz4js';
import { decompressLz4Frames, decompressZstdFrames } from '../protocol/compression-frames.js';
import { ClickHouseError } from '../error-definitions.js';

interface Method {
  compress(data: Buffer, level: number): Buffer;
  /** Compresses an answer whose size is not known yet. */
  stream(level: number): Transform;
  decompress(data: Buffer, maxBytes: number): Buffer;
}

/** In the order in which the server prefers them when a client accepts several. */
const METHODS: Readonly<Record<string, Method>> = {
  zstd: {
    compress: (data, level) => zstdCompressSync(data, { params: { [constants.ZSTD_c_compressionLevel]: level } }),
    stream: (level) => createZstdCompress({ params: { [constants.ZSTD_c_compressionLevel]: level } }),
    decompress: decompressZstdFrames,
  },
  br: {
    compress: (data, level) => brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: Math.min(level, 11) } }),
    stream: (level) => createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: Math.min(level, 11) } }),
    decompress: (data, maxOutputLength) => brotliDecompressSync(data, { maxOutputLength }),
  },
  lz4: {
    compress: (data) => Buffer.from(lz4.compress(data)),
    // Several frames one after the other are one LZ4 file.
    stream: () => new Transform({
      transform: (chunk: Buffer, _encoding, done) => { done(null, Buffer.from(lz4.compress(chunk))); },
    }),
    decompress: decompressLz4Frames,
  },
  gzip: {
    compress: (data, level) => gzipSync(data, { level: Math.min(level, 9) }),
    stream: (level) => createGzip({ level: Math.min(level, 9) }),
    decompress: (data, maxOutputLength) => unzipSync(data, { maxOutputLength }),
  },
  deflate: {
    compress: (data, level) => deflateSync(data, { level: Math.min(level, 9) }),
    stream: (level) => createDeflate({ level: Math.min(level, 9) }),
    decompress: (data, maxOutputLength) => inflateSync(data, { maxOutputLength }),
  },
};
const KNOWN_METHODS = ['auto', 'none', 'gzip', 'deflate', 'br', 'xz', 'zstd', 'lz4', 'bz2', 'snappy'];

function tooLarge(maxBytes: number): ClickHouseError {
  return new ClickHouseError('QUERY_IS_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`);
}

/** Chooses how to compress an answer. Clients that accept none of the supported methods get it uncompressed. */
export function chooseContentEncoding(acceptEncoding: string | undefined): string | undefined {
  if (acceptEncoding === undefined) return undefined;
  const weights = new Map<string, number>();
  for (const part of acceptEncoding.split(',')) {
    const match = /^\s*([\w*-]+)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(part);
    if (!match) continue;
    const name = match[1]!.toLowerCase();
    weights.set(name, Math.max(weights.get(name) ?? 0, Number(match[2] ?? 1)));
  }
  let selected: string | undefined;
  let best = 0;
  for (const name of Object.keys(METHODS)) {
    // An explicit exclusion also takes precedence over a wildcard.
    const weight = weights.get(name) ?? weights.get('*') ?? 0;
    if (weight > best) {
      selected = name;
      best = weight;
    }
  }
  return (weights.get('identity') ?? 0) > best ? undefined : selected;
}

/** The names of the setting `compression` for the methods whose files are called differently. */
const FILE_METHODS: Readonly<Record<string, string>> = { gz: 'gzip', zst: 'zstd', brotli: 'br' };
const FILE_ENDINGS: Readonly<Record<string, string>> = { gzip: 'gz', zstd: 'zst' };

/** Reads the setting `compression`, which makes the answer a compressed file. */
export function fileCompression(setting: unknown): { readonly method: string; readonly ending: string } | undefined {
  const name = String(setting ?? '').toLowerCase();
  if (name === '' || name === 'none' || name === 'auto') return undefined;
  const method = FILE_METHODS[name] ?? name;
  if (METHODS[method] === undefined) throw unknownMethod(String(setting), 'Answers');
  return { method, ending: FILE_ENDINGS[method] ?? name };
}

function unknownMethod(name: string, what: string): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', KNOWN_METHODS.includes(name) ? `${what} compressed with ${name} are not supported`
    : `Unknown compression method '${name}'. Only ${KNOWN_METHODS.map((known) => `'${known}'`).join(', ')} are supported as compression methods`);
}

export function compressContent(data: Buffer, encoding: string, level: number): Buffer {
  return METHODS[encoding]!.compress(data, Math.max(1, level));
}

export function compressionStream(encoding: string, level: number): Transform {
  return METHODS[encoding]!.stream(Math.max(1, level));
}

export function decompressContent(data: Buffer, encoding: string | undefined, maxBytes: number): Buffer {
  const name = encoding?.trim().toLowerCase() ?? '';
  if (name === '' || name === 'none' || name === 'identity' || name === 'auto' || data.byteLength === 0) return data;
  const method = METHODS[name];
  if (method === undefined) throw unknownMethod(name, 'Request bodies');
  try {
    return method.decompress(data, maxBytes);
  } catch (error) {
    if (error instanceof ClickHouseError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw tooLarge(maxBytes);
    throw new ClickHouseError(name === 'gzip' || name === 'deflate' ? 'ZLIB_INFLATE_FAILED' : name === 'zstd' ? 'ZSTD_DECODER_FAILED'
      : name === 'br' ? 'BROTLI_READ_FAILED' : 'LZ4_DECODER_FAILED',
    `Cannot decompress the request body as ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

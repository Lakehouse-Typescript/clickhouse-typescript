import { ClickHouseError } from '../error-definitions.js';
import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  brotliCompressSync, brotliDecompressSync, deflateSync, inflateSync, gzipSync, gunzipSync,
  zstdCompressSync,
} from 'node:zlib';
import lz4 from 'lz4js';
import { decompressLz4Frames, decompressZstdFrames } from '../protocol/compression-frames.js';
import type { FileTableFunction } from './ast.js';

const formats: Readonly<Record<string, string>> = {
  csv: 'CSV', tsv: 'TSV', tab: 'TSV', jsonl: 'JSONEachRow', ndjson: 'JSONEachRow',
  json: 'JSON', parquet: 'Parquet', arrow: 'Arrow', arrows: 'ArrowStream',
  native: 'Native', bin: 'RowBinary',
};
const compressionExtensions: Readonly<Record<string, string>> = {
  gz: 'gzip', gzip: 'gzip', br: 'brotli', zst: 'zstd', zstd: 'zstd', deflate: 'deflate', lz4: 'lz4',
};

export interface FileTableFormat {
  readonly format: string;
  readonly compression: string;
}

export function fileTableFormat(file: FileTableFunction, path: string): FileTableFormat {
  const extensions = basename(path).split('.').slice(1);
  const last = extensions.at(-1)?.toLowerCase() ?? '';
  const inferredCompression = compressionExtensions[last];
  if (inferredCompression !== undefined) extensions.pop();
  const compression = file.compression === undefined || file.compression.toLowerCase() === 'auto'
    ? inferredCompression ?? 'none' : file.compression.toLowerCase();
  const normalized = ({ gz: 'gzip', br: 'brotli', zst: 'zstd' } as Record<string, string>)[compression] ?? compression;
  if (!['none', 'gzip', 'brotli', 'zstd', 'deflate', 'lz4'].includes(normalized)) {
    throw new Error('Unsupported file compression ' + compression);
  }
  const format = file.format === undefined || file.format.toLowerCase() === 'auto'
    ? formats[extensions.at(-1)?.toLowerCase() ?? ''] : file.format;
  if (format === undefined) throw new Error('Cannot determine the file format for ' + path);
  return { format, compression: normalized };
}

export function decompressFile(data: Buffer, compression: string): Buffer {
  switch (compression) {
    case 'none': return data;
    case 'gzip': return gunzipSync(data);
    case 'brotli': return brotliDecompressSync(data);
    case 'zstd': return decompressZstdFrames(data);
    case 'deflate': return inflateSync(data);
    case 'lz4': return decompressLz4Frames(data, 512 * 1024 * 1024);
    default: throw new Error('Unsupported file compression ' + compression);
  }
}

export function compressFile(data: Buffer, compression: string): Buffer {
  switch (compression) {
    case 'none': return data;
    case 'gzip': return gzipSync(data);
    case 'brotli': return brotliCompressSync(data);
    case 'zstd': return zstdCompressSync(data);
    case 'deflate': return deflateSync(data);
    case 'lz4': return Buffer.from(lz4.compress(data));
    default: throw new Error('Unsupported file compression ' + compression);
  }
}

function validatePath(path: string): void {
  if (path.length === 0 || isAbsolute(path) || path.includes('\\') || path.includes('\0') ||
      path.split('/').includes('..')) {
    throw new ClickHouseError('DATABASE_ACCESS_DENIED', 'File paths must be relative to user_files_path');
  }
}

function contained(root: string, path: string): void {
  const part = relative(root, path);
  if (part === '..' || part.startsWith('..' + sep) || isAbsolute(part)) {
    throw new Error('File path is outside user_files_path');
  }
}

function expandBraces(pattern: string): string[] {
  const result: string[] = [];
  const expand = (part: string, depth: number): void => {
    if (depth > 64 || result.length >= 10000) throw new Error('Too many file path alternatives');
    const match = /\{([^{}]+)\}/.exec(part);
    if (match === null) {
      result.push(part);
      return;
    }
    const range = /^(\d+)\.\.(\d+)$/.exec(match[1]!);
    let choices: string[];
    if (range === null) choices = match[1]!.split(',');
    else {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start > 10000) {
        throw new Error('Invalid file path range');
      }
      choices = Array.from({ length: end - start + 1 }, (_, index) => String(start + index));
    }
    if (choices.length < 2) throw new Error('Invalid file path alternatives');
    for (const choice of choices) {
      expand(part.slice(0, match.index) + choice + part.slice(match.index + match[0].length), depth + 1);
    }
  };
  expand(pattern, 0);
  return result;
}

function matchesSegment(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let retry = 0;
  while (n < name.length) {
    if (pattern[p] === '*') { star = p++; retry = n; }
    else if (pattern[p] === '?' || pattern[p] === name[n]) { p++; n++; }
    else if (star >= 0) { p = star + 1; n = ++retry; }
    else return false;
  }
  while (pattern[p] === '*') p++;
  return p === pattern.length;
}

async function openDirectory(root: string, path: string): Promise<FileHandle> {
  const canonical = await realpath(path);
  contained(root, canonical);
  const handle = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (process.platform === 'linux') contained(root, await realpath('/proc/self/fd/' + handle.fd));
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function directoryEntries(root: string, path: string) {
  const handle = await openDirectory(root, path);
  try {
    const directory = process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : await realpath(path);
    return await readdir(directory, { withFileTypes: true });
  } finally {
    await handle.close();
  }
}

async function verifiedHandle(root: string, path: string, flags: number): Promise<FileHandle> {
  const canonicalRoot = await realpath(root);
  const parent = await realpath(dirname(resolve(canonicalRoot, path)));
  const directory = await openDirectory(canonicalRoot, parent);
  let handle: FileHandle;
  try {
    const target = process.platform === 'linux' ? '/proc/self/fd/' + directory.fd + '/' + basename(path) :
      resolve(parent, basename(path));
    handle = await open(target, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } finally {
    await directory.close();
  }
  try {
    const canonical = process.platform === 'linux' ? await realpath('/proc/self/fd/' + handle.fd) :
      await realpath(resolve(parent, basename(path)));
    contained(canonicalRoot, canonical);
    if (!(await handle.stat()).isFile()) throw new Error('File table requires a regular file');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function fileTablePaths(root: string, pattern: string): Promise<readonly string[]> {
  validatePath(pattern);
  const canonicalRoot = await realpath(root);
  const matches = new Set<string>();
  const walk = async (directory: string, parts: readonly string[], index: number): Promise<void> => {
    const segment = parts[index];
    if (segment === undefined) return;
    const entries = await directoryEntries(canonicalRoot, resolve(canonicalRoot, directory));
    if (segment === '**') {
      if (index + 1 < parts.length) await walk(directory, parts, index + 1);
      for (const entry of entries) {
        const path = directory === '' ? entry.name : directory + '/' + entry.name;
        if (entry.isDirectory()) await walk(path, parts, index);
        else if (entry.isFile() && index === parts.length - 1) matches.add(path);
      }
      return;
    }
    for (const entry of entries) {
      if (!matchesSegment(segment, entry.name)) continue;
      const path = directory === '' ? entry.name : directory + '/' + entry.name;
      if (entry.isFile() && index === parts.length - 1) matches.add(path);
      else if (entry.isDirectory()) {
        if (index + 1 === parts.length) {
          const children = await directoryEntries(canonicalRoot, resolve(canonicalRoot, path));
          for (const child of children) if (child.isFile()) matches.add(path + '/' + child.name);
        } else await walk(path, parts, index + 1);
      }
    }
  };
  for (const expanded of expandBraces(pattern)) {
    validatePath(expanded);
    const parts = expanded.split('/').filter((part) => part !== '' && part !== '.');
    await walk('', parts, 0);
  }
  return [...matches].sort();
}

export async function readFileTable(root: string, path: string): Promise<{
  readonly data: Buffer; readonly size: number; readonly modified: number;
}> {
  validatePath(path);
  const handle = await verifiedHandle(root, path, constants.O_RDONLY);
  try {
    const info = await handle.stat();
    return { data: await handle.readFile(), size: info.size, modified: Math.floor(info.mtimeMs / 1000) };
  } finally {
    await handle.close();
  }
}

const writes = new Map<string, Promise<void>>();

async function writeBuffer(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, offset);
    if (bytesWritten === 0) throw new Error('Unable to write file table data');
    offset += bytesWritten;
  }
}

export async function writeFileTable(
  root: string, path: string, data: (first: boolean) => Buffer, appendable: boolean, truncate: boolean, compression: string,
): Promise<void> {
  validatePath(path);
  if (/[*?{}]/.test(path)) throw new Error('File table INSERT requires a single path');
  await mkdir(root, { recursive: true });
  const key = resolve(root, path);
  const previous = writes.get(key) ?? Promise.resolve();
  const pending = previous.catch(() => undefined).then(async () => {
    // Gzip, LZ4 and Zstandard readers concatenate frames, so only the new rows need encoding.
    const recompress = (compression === 'brotli' || compression === 'deflate') && appendable && !truncate;
    const handle = await verifiedHandle(root, path, (recompress ? constants.O_RDWR : constants.O_WRONLY) | constants.O_CREAT |
      (appendable && !truncate && !recompress ? constants.O_APPEND : 0));
    try {
      const size = (await handle.stat()).size;
      if (size > 0 && !truncate && !appendable) throw new Error('This file format does not support appending');
      const addition = data(size === 0 || truncate);
      if (recompress && size > 0) {
        const previousData = decompressFile(await handle.readFile(), compression);
        const combined = compressFile(Buffer.concat([previousData, addition]), compression);
        await handle.truncate(0);
        await writeBuffer(handle, combined);
      } else {
        const encoded = compressFile(addition, compression);
        if (truncate) {
          await handle.truncate(0);
          await writeBuffer(handle, encoded);
        } else await handle.writeFile(encoded);
      }
    } finally {
      await handle.close();
    }
  });
  writes.set(key, pending);
  try {
    await pending;
  } finally {
    if (writes.get(key) === pending) writes.delete(key);
  }
}

import type { Dirent } from 'node:fs';
import { open, readdir, type FileHandle } from 'node:fs/promises';
import { MAX_QUICK_BYTES, readData, statPath, writeData } from './quick-disk.js';

const MAX_CACHED_BYTES = 64 * 1024 * 1024;
/** What an entry costs besides its data. */
const ENTRY_BYTES = 512;
/**
 * File systems count time in steps of up to ten milliseconds. A file that was changed so recently could change again without a
 * new time, so its data is not kept.
 */
const SETTLED_MILLISECONDS = 50;

interface FileState {
  readonly inode: number;
  readonly size: number;
  readonly modified: number;
  readonly changed: number;
}

interface Entry<Value> {
  readonly state: FileState;
  readonly value: Value;
  readonly bytes: number;
}

/** Reads a range of the bytes of a file. */
export interface StoredFile {
  readonly size: number;
  read(start: number, end: number): Promise<Buffer>;
  close(): Promise<void>;
}

async function stateOf(path: string): Promise<FileState> {
  const stats = await statPath(path);
  if (stats === undefined) {
    throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: 'ENOENT', errno: -2, syscall: 'open', path });
  }
  return { inode: stats.ino, size: stats.size, modified: stats.mtimeMs, changed: stats.ctimeMs };
}

function isSame(left: FileState, right: FileState): boolean {
  return left.inode === right.inode && left.size === right.size && left.modified === right.modified && left.changed === right.changed;
}

/**
 * Keeps small files of the data folder in memory, up to MAX_QUICK_BYTES each. Every use compares the state of the file on disk first, so a file that was
 * replaced, also by another program, is read again. The returned data belongs to the cache and must not be changed.
 */
export class FileCache {
  private readonly entries = new Map<string, Entry<Buffer> | Entry<readonly Dirent[]>>();
  private bytes = 0;

  async read(path: string): Promise<Buffer> {
    const state = await stateOf(path);
    const known = this.find<Buffer>(path, state);
    if (known !== undefined) return known;
    const data = await readData(path, state.size);
    if (data.byteLength === state.size && data.byteLength <= MAX_QUICK_BYTES) this.keep(path, state, data, data.byteLength);
    return data;
  }

  async text(path: string): Promise<string> {
    return (await this.read(path)).toString('utf8');
  }

  async list(path: string): Promise<readonly Dirent[]> {
    const state = await stateOf(path);
    const known = this.find<readonly Dirent[]>(path, state);
    if (known !== undefined) return known;
    const entries = await readdir(path, { withFileTypes: true });
    this.keep(path, state, entries, entries.length * ENTRY_BYTES);
    return entries;
  }

  /** Opens a file for reading ranges. Small files are read at once. */
  async open(path: string): Promise<StoredFile> {
    const { size } = await stateOf(path);
    if (size <= MAX_QUICK_BYTES) {
      const data = await this.read(path);
      return {
        size: data.byteLength,
        read: async (start, end) => {
          checkRange(start, end);
          if (end > data.byteLength) throw endedEarly();
          return data.subarray(start, end);
        },
        close: async () => {},
      };
    }
    const handle = await open(path, 'r');
    try {
      return { size: (await handle.stat()).size, read: (start, end) => readRange(handle, start, end), close: () => handle.close() };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  private find<Value>(path: string, state: FileState): Value | undefined {
    const entry = this.entries.get(path);
    if (entry === undefined) return undefined;
    this.entries.delete(path);
    if (isSame(entry.state, state)) {
      // The entries are in the order of their last use.
      this.entries.set(path, entry);
      return entry.value as Value;
    }
    this.bytes -= entry.bytes;
    return undefined;
  }

  private keep(path: string, state: FileState, value: Buffer | readonly Dirent[], size: number): void {
    if (Date.now() - Math.max(state.modified, state.changed) < SETTLED_MILLISECONDS) return;
    const bytes = size + ENTRY_BYTES;
    this.bytes += bytes - (this.entries.get(path)?.bytes ?? 0);
    this.entries.delete(path);
    this.entries.set(path, { state, value, bytes } as Entry<Buffer> | Entry<readonly Dirent[]>);
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= MAX_CACHED_BYTES) break;
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }
}

function checkRange(start: number, end: number): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new Error(`Invalid column byte range ${start}..${end}`);
  }
}

function endedEarly(): Error {
  return new Error('Column data ended before the mark range was complete');
}

async function readRange(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  checkRange(start, end);
  const length = end - start;
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const result = await handle.read(buffer, read, length - read, start + read);
    if (result.bytesRead === 0) throw endedEarly();
    read += result.bytesRead;
  }
  return buffer;
}

const MAX_PENDING_FILES = 16;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;

/** Writes the files of a part next to each other. */
export class FileWrites {
  private pending: Promise<void>[] = [];
  private bytes = 0;

  /** Starts to write a file, and waits first while too much is under way. */
  async add(path: string, data: Buffer): Promise<void> {
    if (this.pending.length >= MAX_PENDING_FILES || this.bytes >= MAX_PENDING_BYTES) await this.finish();
    this.bytes += data.byteLength;
    const write = writeData(path, data);
    // The error is reported by finish().
    write.catch(() => {});
    this.pending.push(write);
  }

  /** Waits for all files. */
  async finish(): Promise<void> {
    const { pending } = this;
    this.pending = [];
    this.bytes = 0;
    const failed = (await Promise.allSettled(pending)).find((result) => result.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }
}

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';

/** More data than this goes through the thread pool. */
export const MAX_QUICK_BYTES = 256 * 1024;
/** A step that takes longer than this on average is worth the detour through the thread pool. */
const QUICK_MILLISECONDS = 1;
/** One long pause, for example of the garbage collector, says little about the disk. */
const MAX_COUNTED_MILLISECONDS = 5;
const WEIGHT = 0.1;
const SLOW_MILLISECONDS = 10_000;

let average = 0;
let slowUntil = 0;

/**
 * Runs a short step on files directly while the disk answers quickly. Then the step takes some microseconds, but the way through
 * the thread pool would have to wait until all other queries had their turn. A slow disk must not hold up the other queries.
 */
async function onDisk<Result>(direct: () => Result, pooled: () => Promise<Result>): Promise<Result> {
  const start = performance.now();
  if (start < slowUntil) return pooled();
  try {
    return direct();
  } finally {
    const end = performance.now();
    average += (Math.min(end - start, MAX_COUNTED_MILLISECONDS) - average) * WEIGHT;
    if (average > QUICK_MILLISECONDS) {
      slowUntil = end + SLOW_MILLISECONDS;
      average = 0;
    }
  }
}

export function makeDirectory(path: string): Promise<unknown> {
  return onDisk(() => mkdirSync(path, { recursive: true }), () => mkdir(path, { recursive: true }));
}

export function renamePath(from: string, to: string): Promise<void> {
  return onDisk(() => { renameSync(from, to); }, () => rename(from, to));
}

/** The state of a file or folder, or undefined if there is none. */
export function statPath(path: string): Promise<Stats | undefined> {
  return onDisk(() => statSync(path, { throwIfNoEntry: false }), async () => {
    try {
      return await stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  });
}

export function writeData(path: string, data: string | Buffer, flag: 'w' | 'wx' = 'w'): Promise<void> {
  const pooled = (): Promise<void> => writeFile(path, data, { flag });
  return data.length > MAX_QUICK_BYTES ? pooled() : onDisk(() => { writeFileSync(path, data, { flag }); }, pooled);
}

export function readData(path: string, size: number): Promise<Buffer> {
  return size > MAX_QUICK_BYTES ? readFile(path) : onDisk(() => readFileSync(path), () => readFile(path));
}

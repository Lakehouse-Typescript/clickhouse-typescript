import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ClickHouseError } from '../error-definitions.js';

const STATUS_FILE = 'status';

interface Owner {
  readonly pid: number;
  /** When the process started, in the clock ticks of the system. It tells a process from a later one with the same number. */
  readonly started: string | undefined;
}

/**
 * Keeps other servers away from a data directory, which only one process can write to. The file `status` names the process that
 * has it. The file of a process that is gone does not count. Returns what gives the directory back.
 */
export function lockDataDirectory(directory: string): () => void {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, STATUS_FILE);
  const started = startOf(process.pid);
  const text = `PID: ${process.pid}\n${started === undefined ? '' : `Start: ${started}\n`}Started at: ${new Date().toISOString()}\n` +
    `Lock: ${randomUUID()}\n`;
  // Publish a complete record in one operation. Contenders can never mistake a partial write for a stale lock.
  const candidate = `${path}.${randomUUID()}`;
  writeFileSync(candidate, text, { flag: 'wx' });
  try {
    return acquire(path, candidate, text, 0);
  } finally {
    rmSync(candidate, { force: true });
  }
}

function acquire(path: string, candidate: string, text: string, depth: number): () => void {
  if (depth >= 10) throw alreadyRunning(path);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      linkSync(candidate, path);
      return () => { if (read(path) === text) rmSync(path, { force: true }); };
    } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw error;
    }
    const found = read(path);
    if (found === undefined) continue;
    if (isRunning(ownerOf(found))) throw alreadyRunning(path);
    // Serialize stale-file removal. A crash here can leave the recovery lock stale too.
    const release = acquire(`${path}.recovery`, candidate, text, depth + 1);
    try {
      if (read(path) === found) rmSync(path, { force: true });
    } finally {
      release();
    }
  }
  throw alreadyRunning(path);
}

function alreadyRunning(path: string): ClickHouseError {
  return new ClickHouseError('CANNOT_OPEN_FILE', `Cannot lock file ${path}. Another server instance in same directory is already running.`);
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

function ownerOf(text: string): Owner | undefined {
  const pid = Number(/^PID: (\d+)$/m.exec(text)?.[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? { pid, started: /^Start: (\d+)$/m.exec(text)?.[1] } : undefined;
}

function isRunning(owner: Owner | undefined): boolean {
  if (owner === undefined) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (codeOf(error) === 'ESRCH') return false;
  }
  // A restarted container can reuse a PID. Keep a live lock when the process start time is unavailable.
  const started = startOf(owner.pid);
  return owner.started === undefined || started === undefined || started === owner.started;
}

/** Only Linux tells it. The name of a process stands in parentheses and can hold spaces. */
function startOf(pid: number): string | undefined {
  try {
    const status = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return status.slice(status.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

function codeOf(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

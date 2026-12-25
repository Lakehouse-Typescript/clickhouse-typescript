import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (tryWrite(path, text)) {
      return () => { if (read(path) === text) rmSync(path, { force: true }); };
    }
    const found = read(path);
    if (found === undefined) continue;
    if (isRunning(ownerOf(found))) throw alreadyRunning(path);
    const aside = `${path}.${randomUUID()}`;
    try {
      renameSync(path, aside);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') continue;
      throw error;
    }
    // Another server that starts at the same moment can have written its own file since this one was read.
    const isOther = read(aside) !== found;
    if (isOther) {
      try {
        linkSync(aside, path);
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') throw error;
      }
    }
    rmSync(aside, { force: true });
    if (isOther) throw alreadyRunning(path);
  }
  throw alreadyRunning(path);
}

function alreadyRunning(path: string): ClickHouseError {
  return new ClickHouseError('CANNOT_OPEN_FILE', `Cannot lock file ${path}. Another server instance in same directory is already running.`);
}

function tryWrite(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: 'wx' });
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') return false;
    throw error;
  }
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
  // The first process of a container always has the same number, so this number in the file is one of an earlier run.
  if (owner === undefined || owner.pid === process.pid) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (codeOf(error) === 'ESRCH') return false;
  }
  return owner.started === undefined || startOf(owner.pid) === owner.started;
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

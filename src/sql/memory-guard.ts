import { totalmem } from 'node:os';
import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { ClickHouseError } from '../error-definitions.js';
import { readableSize } from './readable-size.js';

const MEBIBYTE = 2 ** 20;
/** The limit that V8 reports includes the space for new objects, which cannot hold anything else. */
const NEW_OBJECT_SPACE = 192 * MEBIBYTE;
/** V8 ends the process when it cannot double a hash table. The largest one of all needs this much for its last growth. */
const LARGEST_GROWTH = 480 * MEBIBYTE;
/** Garbage may fill this share of the memory before the guard asks for a collection. */
const GARBAGE_SHARE = 0.08;
/** Queries below this share are never stopped for the sake of the server: that would not help it. */
const NEGLIGIBLE_SHARE = 0.02;
/** ClickHouse, too, leaves a tenth of the memory of the machine to others. */
const MACHINE_SHARE = 0.9;
/** A collection for the limit of one query may take up to a fifth of the time. */
const COLLECTION_INTERVAL = 4;

/** The most memory that background work, such as a merge, should ask for. */
const BACKGROUND_SHARE = 1 / 3;

/** A query as the guard sees it. */
export interface MemoryUser {
  readonly finished: Promise<void>;
  /** The largest number of bytes that the query may use, or 0. */
  readonly memoryLimit: number;
  /** Bytes that were allocated while the query was working and that may still be in use. */
  memory: number;
  peakMemory: number;
  stop(reason: ClickHouseError): void;
}

let collectGarbage: (() => void) | undefined;

function collect(): void {
  if (collectGarbage === undefined) {
    setFlagsFromString('--expose-gc');
    collectGarbage = runInNewContext('gc') as () => void;
  }
  collectGarbage();
}

/**
 * JavaScript cannot say how much memory a query uses, and a process that runs out of memory ends with all its queries.
 * The guard therefore looks at the memory of the process between the steps of its queries. What was added during a step counts
 * for the query of that step. When memory becomes scarce, the query that holds the most of it is stopped.
 */
class MemoryGuard {
  private readonly users = new Set<MemoryUser>();
  private nextCollection = 0;
  /** What the server needs without any query, as far as it is known. */
  private idle = Infinity;
  private readonly machineLimit: number;
  /** What the objects on the heap may use. The rest is room for growing tables and for work that cannot be interrupted. */
  private readonly heapLimit: number;

  constructor() {
    const allowed = process.constrainedMemory?.() ?? 0;
    this.machineLimit = MACHINE_SHARE * (allowed > 0 ? Math.min(allowed, totalmem()) : totalmem());
    const reported = getHeapStatistics().heap_size_limit;
    const heap = Math.max(reported - NEW_OBJECT_SPACE, reported / 2);
    this.heapLimit = heap - Math.max(heap / 4, Math.min(LARGEST_GROWTH, heap * 0.6));
  }

  /** The bytes that the process uses now. */
  used(): number {
    const { used_heap_size: heap, external_memory: external } = getHeapStatistics();
    return heap + external;
  }

  /** How many bytes the rows of a background merge may use. */
  get backgroundLimit(): number { return this.heapLimit * BACKGROUND_SHARE; }

  add(user: MemoryUser): void {
    if (this.users.size === 0) this.idle = Math.min(this.idle, this.used());
    this.users.add(user);
  }

  remove(user: MemoryUser): void { this.users.delete(user); }

  /** Counts what a step of a query has added. Throws when the query has to end, and waits when another one has to. */
  async account(user: MemoryUser, usedBefore: number): Promise<void> {
    const { heapLimit, machineLimit } = this;
    const { used_heap_size: heap, external_memory: external } = getHeapStatistics();
    const used = heap + external;
    if (used > usedBefore) {
      user.memory += used - usedBefore;
      user.peakMemory = Math.max(user.peakMemory, user.memory);
    }
    const isScarce = heap > heapLimit * (1 + GARBAGE_SHARE) || used > machineLimit;
    const isOverLimit = user.memoryLimit > 0 && user.memory > user.memoryLimit;
    if (!isScarce && !isOverLimit) return;
    const isWaiting = performance.now() < this.nextCollection;
    if (isWaiting && (!isScarce || user.memory < heapLimit * NEGLIGIBLE_SHARE)) return;

    const startedAt = performance.now();
    collect();
    const finishedAt = performance.now();
    this.nextCollection = finishedAt + (finishedAt - startedAt) * COLLECTION_INTERVAL;
    const after = getHeapStatistics();
    const remaining = after.used_heap_size + after.external_memory;
    // What was collected no longer counts.
    for (const other of this.users) other.memory = Math.min(other.memory, Math.max(0, remaining - this.idle));
    if (user.memoryLimit > 0 && user.memory > user.memoryLimit) {
      throw new ClickHouseError('MEMORY_LIMIT_EXCEEDED',
        `Query memory limit exceeded: would use ${readableSize(user.memory)}, maximum: ${readableSize(user.memoryLimit)}`);
    }
    if (after.used_heap_size > heapLimit) await this.stopLargest(user, after.used_heap_size, heapLimit);
    else if (remaining > machineLimit * (1 - GARBAGE_SHARE)) await this.stopLargest(user, remaining, machineLimit);
  }

  private async stopLargest(current: MemoryUser, used: number, limit: number): Promise<void> {
    let largest: MemoryUser | undefined;
    for (const user of this.users) if (largest === undefined || user.memory > largest.memory) largest = user;
    if (largest === undefined || largest.memory < limit * NEGLIGIBLE_SHARE) return;
    const reason = new ClickHouseError('MEMORY_LIMIT_EXCEEDED', `(total) memory limit exceeded: would use ${readableSize(used)}, ` +
      `maximum: ${readableSize(limit)}. The query that uses the most memory (${readableSize(largest.memory)}) was stopped`);
    if (largest === current) throw reason;
    largest.stop(reason);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([largest.finished, new Promise((resolve) => { timer = setTimeout(resolve, 2000); })]);
    clearTimeout(timer);
  }
}

export const memoryGuard = new MemoryGuard();

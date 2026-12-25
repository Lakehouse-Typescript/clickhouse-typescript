import { AsyncLocalStorage } from 'node:async_hooks';

import { ClickHouseError } from '../error-definitions.js';
import type { BufferLimits, BufferTableDefinition, ColumnValue, TableMetadata } from '../storage/types.js';
import type { SqlExpression } from './create-table.js';

type StoredRow = Readonly<Record<string, ColumnValue>>;

/** Reads the arguments of the engine Buffer. `name` returns the text of a name argument, or an empty text for currentDatabase(). */
export function parseBufferArguments(
  args: readonly SqlExpression[], currentDatabase: string, name: (argument: SqlExpression) => string,
): BufferTableDefinition {
  if (args.length < 9 || args.length > 12) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Storage Buffer requires from 9 to 12 parameters: destination_database, ' +
      'destination_table, num_buckets, min_time, max_time, min_rows, max_rows, min_bytes, max_bytes[, flush_time, flush_rows, flush_bytes].');
  }
  const number = (index: number): number => {
    const value = args[index]!.expression.kind === 'literal' ? (args[index]!.expression as { value: unknown }).value : undefined;
    if (typeof value === 'string') throw new ClickHouseError('CANNOT_CONVERT_TYPE', 'Cannot convert String to long.');
    const result = typeof value === 'bigint' ? Number(value) : value;
    if (typeof result !== 'number' || !Number.isInteger(result) || result < 0) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Argument ${index + 1} of the engine Buffer must be an unsigned integer, got ${args[index]!.sql}`);
    }
    return result;
  };
  const limits = (first: number, step: number): BufferLimits =>
    ({ seconds: number(first), rows: number(first + step), bytes: number(first + 2 * step) });
  const layers = number(2);
  if (layers < 1) throw new ClickHouseError('BAD_ARGUMENTS', `Argument 'num_buckets' must be a positive integer, got '${layers}'.`);
  const isCurrent = args[0]!.expression.kind === 'function';
  const flush = [9, 10, 11].map((index) => args[index] === undefined ? 0 : number(index));
  return {
    database: isCurrent ? currentDatabase : name(args[0]!), table: name(args[1]!), layers, minimum: limits(3, 2), maximum: limits(4, 2),
    ...(args.length === 9 ? {} : { flush: { seconds: flush[0]!, rows: flush[1]!, bytes: flush[2]! }, flushArguments: args.length - 9 }),
  };
}

/** The arguments of the engine as numbers and quoted names. */
export function bufferArguments(buffer: BufferTableDefinition, quote: (text: string) => string): readonly string[] {
  const { minimum, maximum, flush, flushArguments = 0 } = buffer;
  return [quote(buffer.database), quote(buffer.table), ...[buffer.layers, minimum.seconds, maximum.seconds, minimum.rows, maximum.rows, minimum.bytes,
    maximum.bytes, ...(flush === undefined ? [] : [flush.seconds, flush.rows, flush.bytes].slice(0, flushArguments))].map(String)];
}

interface BufferState {
  rows: number;
  bytes: number;
  firstWrite: number;
  timer?: NodeJS.Timeout | undefined;
  lifetimeRows: number;
  lifetimeBytes: number;
  queue: Promise<unknown>;
}

export interface BufferHost {
  /** Removes the rows of a Buffer table from its memory and returns them. */
  take(database: string, table: string): Promise<readonly StoredRow[]>;
  /** Puts rows back that could not be written. */
  restore(database: string, table: string, rows: readonly StoredRow[]): Promise<void>;
  /** Writes rows to the destination. */
  write(metadata: TableMetadata, rows: readonly StoredRow[]): Promise<void>;
  describe(database: string, table: string): Promise<TableMetadata>;
  onError(error: unknown): void;
}

/** Moves the rows of Buffer tables to their destinations when the limits of the tables say so. The rows of all layers are kept together. */
export class BufferTables {
  private readonly states = new Map<string, BufferState>();
  /** The buffers that the current statement has locked already. */
  private readonly locked = new AsyncLocalStorage<readonly BufferState[]>();

  constructor(private readonly host: BufferHost) {}

  /** Runs an action while no rows move from a buffer to its destination, so that none are seen twice or not at all. */
  async exclusive<Result>(metadata: Pick<TableMetadata, 'database' | 'name'>, action: () => Promise<Result>): Promise<Result> {
    const state = this.state(metadata.database, metadata.name);
    const locked = this.locked.getStore() ?? [];
    if (locked.includes(state)) return action();
    const run = () => this.locked.run([...locked, state], action);
    const result = state.queue.then(run, run);
    state.queue = result.catch(() => undefined);
    return result;
  }

  lifetime(database: string, table: string): { readonly rows: number; readonly bytes: number } {
    const state = this.states.get(key(database, table));
    return { rows: state?.lifetimeRows ?? 0, bytes: state?.lifetimeBytes ?? 0 };
  }

  /** Counts rows that an INSERT has added and flushes the buffer if it is full. */
  async inserted(metadata: TableMetadata, inserted: readonly StoredRow[]): Promise<void> {
    const rows = inserted.length;
    const bytes = inserted.reduce((sum, row) => sum + Object.values(row).reduce<number>((size, value) => size + valueSize(value), 0), 0);
    const { minimum, maximum, flush } = metadata.bufferTable!;
    const state = this.state(metadata.database, metadata.name);
    if (state.rows === 0) state.firstWrite = Date.now();
    state.rows += rows;
    state.bytes += bytes;
    state.lifetimeRows += rows;
    state.lifetimeBytes += bytes;
    const seconds = (Date.now() - state.firstWrite) / 1000;
    if (state.rows > maximum.rows || state.bytes > maximum.bytes || seconds > maximum.seconds ||
        state.rows > minimum.rows && state.bytes > minimum.bytes && seconds > minimum.seconds) {
      await this.flush(metadata.database, metadata.name);
      return;
    }
    // A buffer that meets the other minimums waits only for the minimum time.
    const reached = (limits: BufferLimits) => state.rows > limits.rows && state.bytes > limits.bytes;
    const flushSeconds = flush === undefined || flush.seconds === 0 ? Infinity : flush.seconds;
    const wait = Math.min(maximum.seconds, flushSeconds, reached(minimum) ? minimum.seconds : Infinity);
    this.schedule(metadata.database, metadata.name, state, state.firstWrite + wait * 1000 - Date.now());
  }

  private schedule(database: string, table: string, state: BufferState, delay: number): void {
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      void this.flush(database, table).catch(this.host.onError);
    }, Math.min(2 ** 31 - 1, Math.max(0, delay)));
    state.timer.unref();
  }

  async flush(database: string, table: string): Promise<void> {
    await this.exclusive({ database, name: table }, async () => {
      const state = this.state(database, table);
      if (state.timer !== undefined) clearTimeout(state.timer);
      state.timer = undefined;
      const metadata = await this.host.describe(database, table);
      const rows = await this.host.take(database, table);
      const { rows: count, bytes } = state;
      state.rows = 0;
      state.bytes = 0;
      if (rows.length === 0) return;
      try {
        await this.host.write(metadata, rows);
      } catch (error) {
        await this.host.restore(database, table, rows);
        state.rows += count;
        state.bytes += bytes;
        throw error;
      }
    });
  }

  /** Flushes the buffers with rows of one database, or all before the server stops. */
  async flushAll(only?: string): Promise<void> {
    for (const [name, state] of this.states) {
      const [database, table] = JSON.parse(name) as [string, string];
      if (state.rows === 0 || only !== undefined && database !== only) continue;
      await this.flush(database, table).catch(this.host.onError);
    }
  }

  /** Follows tables to their new names. */
  move(moves: readonly { readonly from: { readonly database: string; readonly name: string }; readonly to: { readonly database: string; readonly name: string } }[]): void {
    const moved = moves.map(({ from, to }) => ({ from, to, state: this.states.get(key(from.database, from.name)) }));
    for (const { from } of moved) this.forget(from.database, from.name);
    for (const { to, state } of moved) {
      if (state === undefined) continue;
      this.states.set(key(to.database, to.name), state);
      if (state.rows > 0) this.schedule(to.database, to.name, state, 0);
    }
  }

  forget(database: string, table: string): void {
    const name = key(database, table);
    const timer = this.states.get(name)?.timer;
    if (timer !== undefined) clearTimeout(timer);
    this.states.delete(name);
  }

  forgetDatabase(only: string): void {
    for (const name of this.states.keys()) {
      const [database, table] = JSON.parse(name) as [string, string];
      if (database === only) this.forget(database, table);
    }
  }

  private state(database: string, table: string): BufferState {
    const name = key(database, table);
    let state = this.states.get(name);
    if (state === undefined) {
      state = { rows: 0, bytes: 0, firstWrite: 0, lifetimeRows: 0, lifetimeBytes: 0, queue: Promise.resolve() };
      this.states.set(name, state);
    }
    return state;
  }
}

/** The approximate size of a value in memory. */
function valueSize(value: ColumnValue): number {
  if (typeof value === 'string' || value instanceof Uint8Array) return value.length + 8;
  if (Array.isArray(value)) return value.reduce<number>((size, item) => size + valueSize(item as ColumnValue), 8);
  return typeof value === 'number' ? 4 : typeof value === 'bigint' ? 8 : 1;
}

function key(database: string, table: string): string {
  return JSON.stringify([database, table]);
}

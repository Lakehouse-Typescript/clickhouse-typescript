import { AsyncLocalStorage } from 'node:async_hooks';
import { ClickHouseError } from '../error-definitions.js';
import { memoryGuard, type MemoryUser } from './memory-guard.js';
import { readableSize } from './readable-size.js';
import type { SettingValue } from './settings-catalog.js';
import type { Statement } from './ast.js';

/** How long a query may keep the event loop to itself before other clients get their turn. */
const SLICE_MILLISECONDS = 8;
/** Reading the clock for every row would cost more than most expressions. */
const TICKS_PER_CLOCK = 64;

export interface QueryOrigin {
  readonly interface?: 'TCP' | 'HTTP';
  readonly address?: string;
  readonly port?: number;
  readonly httpMethod?: string;
  readonly userAgent?: string;
  readonly referer?: string;
  readonly forwardedFor?: string;
  readonly clientName?: string;
  readonly quotaKey?: string;
}

interface Limits {
  readonly executionMilliseconds: number;
  readonly stopAtTimeout: boolean;
  readonly rowsToRead: number;
  readonly bytesToRead: number;
  readonly stopAtReadLimit: boolean;
  /** The limits for one server of a distributed query, which hold here as well. */
  readonly leafRowsToRead: number;
  readonly leafBytesToRead: number;
  readonly stopAtLeafLimit: boolean;
  /** Whether any of the limits for reading is set, because reading reports every row. */
  readonly limitsReading: boolean;
}

const READ_LIMITS = ['max_rows_to_read', 'max_bytes_to_read', 'max_rows_to_read_leaf', 'max_bytes_to_read_leaf'];
const NO_LIMITS: Limits = {
  executionMilliseconds: 0, stopAtTimeout: false, rowsToRead: 0, bytesToRead: 0, stopAtReadLimit: false,
  leafRowsToRead: 0, leafBytesToRead: 0, stopAtLeafLimit: false, limitsReading: false,
};

/** One running query: what it may use, how far it is, and whether somebody has cancelled it. */
export class QueryControl implements MemoryUser {
  readonly startedAt = performance.now();
  readonly startTime = Date.now();
  readRows = 0;
  readBytes = 0;
  totalRows = 0;
  writtenRows = 0;
  writtenBytes = 0;
  resultRows = 0;
  resultBytes = 0;
  memory = 0;
  peakMemory = 0;
  memoryLimit = 0;
  kind = '';
  /** The format of the result, if the query has one. */
  format: string | undefined;
  settings: ReadonlyMap<string, SettingValue> = new Map();
  /** How many rows went into GROUP BY and aggregate functions, for queries that count them. */
  groupedRows: number | undefined;
  readonly finished: Promise<void>;
  private limits = NO_LIMITS;
  private stopReason: ClickHouseError | undefined;
  private sliceStart = performance.now();
  private sliceMemory = memoryGuard.used();
  private ticks = 0;
  private resolveFinished!: () => void;

  constructor(
    readonly id: string,
    readonly user: string,
    readonly query: string,
    readonly database: string,
    readonly origin: QueryOrigin,
  ) {
    this.finished = new Promise((resolve) => { this.resolveFinished = resolve; });
  }

  get isCancelled(): boolean { return this.stopReason !== undefined; }

  get elapsedMilliseconds(): number { return performance.now() - this.startedAt; }

  cancel(): void { this.stop(new ClickHouseError('QUERY_WAS_CANCELLED', 'Query was cancelled')); }

  /** Ends the query with an error as soon as it looks. */
  stop(reason: ClickHouseError): void { this.stopReason ??= reason; }

  finish(): void { this.resolveFinished(); }

  setLimits(settings: ReadonlyMap<string, SettingValue>): void {
    const number = (name: string): number => {
      const value = settings.get(name);
      return value === undefined || typeof value === 'boolean' ? 0 : Number(value) || 0;
    };
    this.memoryLimit = number('max_memory_usage');
    this.limits = {
      executionMilliseconds: number('max_execution_time') * 1000,
      stopAtTimeout: settings.get('timeout_overflow_mode') === 'break',
      rowsToRead: number('max_rows_to_read'),
      bytesToRead: number('max_bytes_to_read'),
      stopAtReadLimit: settings.get('read_overflow_mode') === 'break',
      leafRowsToRead: number('max_rows_to_read_leaf'),
      leafBytesToRead: number('max_bytes_to_read_leaf'),
      stopAtLeafLimit: settings.get('read_overflow_mode_leaf') === 'break',
      limitsReading: READ_LIMITS.some((name) => number(name) > 0),
    };
  }

  /** Whether reading should end early, because a limit was reached that allows incomplete results. */
  shouldStop(): boolean {
    const { limits } = this;
    return limits.stopAtTimeout && limits.executionMilliseconds > 0 && this.elapsedMilliseconds > limits.executionMilliseconds ||
      limits.stopAtReadLimit && (limits.rowsToRead > 0 && this.readRows > limits.rowsToRead ||
        limits.bytesToRead > 0 && this.readBytes > limits.bytesToRead) ||
      limits.stopAtLeafLimit && (limits.leafRowsToRead > 0 && this.readRows > limits.leafRowsToRead ||
        limits.leafBytesToRead > 0 && this.readBytes > limits.leafBytesToRead);
  }

  recordRead(rows: number, bytes: number): void {
    this.readRows += rows;
    this.readBytes += bytes;
    const { limits } = this;
    if (!limits.limitsReading) return;
    this.checkRowsToRead(this.readRows);
    const checkBytes = (maximum: number, place: string): void => {
      if (maximum === 0 || this.readBytes <= maximum) return;
      throw new ClickHouseError('TOO_MANY_BYTES', `Limit for rows or bytes to read${place} exceeded, max bytes: ` +
        `${readableSize(maximum)}, current bytes: ${readableSize(this.readBytes)}`);
    };
    if (!limits.stopAtReadLimit) checkBytes(limits.bytesToRead, '');
    if (!limits.stopAtLeafLimit) checkBytes(limits.leafBytesToRead, ' on leaf node');
  }

  recordWritten(rows: number, bytes: number): void {
    this.writtenRows += rows;
    this.writtenBytes += bytes;
  }

  /** Reports a table that has too many rows before any of them is read. */
  announceRows(rows: number): void {
    this.totalRows += rows;
    if (this.limits.limitsReading) this.checkRowsToRead(this.totalRows);
  }

  private checkRowsToRead(rows: number): void {
    const { limits } = this;
    const check = (maximum: number, setting: string): void => {
      if (maximum === 0 || rows <= maximum) return;
      throw new ClickHouseError('TOO_MANY_ROWS', `Limit for rows (controlled by '${setting}' setting) exceeded, max rows: ` +
        `${readableQuantity(maximum)}, current rows: ${readableQuantity(rows)}`);
    };
    if (!limits.stopAtReadLimit) check(limits.rowsToRead, 'max_rows_to_read');
    if (!limits.stopAtLeafLimit) check(limits.leafRowsToRead, 'max_rows_to_read_leaf');
  }

  /** Throws when the query was cancelled or has run for too long. */
  check(): void {
    if (this.stopReason !== undefined) throw this.stopReason;
    const { executionMilliseconds, stopAtTimeout } = this.limits;
    if (executionMilliseconds === 0 || stopAtTimeout) return;
    const elapsed = this.elapsedMilliseconds;
    if (elapsed > executionMilliseconds) {
      throw new ClickHouseError('TIMEOUT_EXCEEDED',
        `Timeout exceeded: elapsed ${elapsed.toFixed(3)} ms, maximum: ${executionMilliseconds.toFixed(3)} ms`);
    }
  }

  /** Counts a small step of work. True means that the query has to pause() now. */
  tick(): boolean {
    this.ticks += 1;
    return this.ticks % TICKS_PER_CLOCK === 0 && performance.now() - this.sliceStart > SLICE_MILLISECONDS;
  }

  /** Pauses when a slice is over. For steps that take longer than reading the clock. */
  async rest(): Promise<void> {
    if (performance.now() - this.sliceStart > SLICE_MILLISECONDS) await this.pause();
  }

  /** Lets other queries run, and then checks whether this one may go on. */
  async pause(): Promise<void> {
    await memoryGuard.account(this, this.sliceMemory);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    this.sliceStart = performance.now();
    this.sliceMemory = memoryGuard.used();
    this.check();
  }
}

const activeQuery = new AsyncLocalStorage<QueryControl>();
/** Used where code runs outside of any query, such as in background work. */
const unlimited = new QueryControl('', '', '', '', {});

export function currentQuery(): QueryControl {
  return activeQuery.getStore() ?? unlimited;
}

/** Runs work that belongs to no query, such as a merge, so that it can be stopped when memory is scarce. */
export async function runInBackground<Result>(action: () => Promise<Result>): Promise<Result> {
  const control = new QueryControl('', '', '', '', {});
  memoryGuard.add(control);
  try {
    return await activeQuery.run(control, action);
  } finally {
    memoryGuard.remove(control);
    control.finish();
  }
}

/** The queries that a server is working on. */
export class RunningQueries {
  private readonly queries = new Map<string, QueryControl>();

  get list(): readonly QueryControl[] { return [...this.queries.values()]; }

  /** Runs a query from a client. A query that another one starts belongs to the first one. */
  async run<Result>(create: () => QueryControl, action: (control: QueryControl) => Promise<Result>): Promise<Result> {
    const active = activeQuery.getStore();
    if (active !== undefined) return action(active);
    const control = create();
    if (this.queries.has(control.id)) {
      throw new ClickHouseError('QUERY_WITH_SAME_ID_IS_ALREADY_RUNNING', `Query with id = ${control.id} is already running.`);
    }
    this.queries.set(control.id, control);
    memoryGuard.add(control);
    try {
      return await activeQuery.run(control, () => action(control));
    } finally {
      this.queries.delete(control.id);
      memoryGuard.remove(control);
      control.finish();
    }
  }
}

const READING_STATEMENTS: ReadonlySet<Statement['kind']> = new Set<Statement['kind']>([
  'select', 'explain', 'explainAst', 'explainSyntax', 'describeTable', 'setSettings', 'show', 'showAccess', 'showCreateTable',
  'showFunctions', 'use', 'existsObject', 'checkTable',
]);
const DATA_STATEMENTS: ReadonlySet<Statement['kind']> = new Set<Statement['kind']>([
  'insert', 'insertSelect', 'mutateTable', 'optimizeTable', 'killMutation', 'killQuery', 'systemAction', 'syncReplica', 'replicaAction', 'viewAction',
  'reloadDictionary', 'grant', 'revoke', 'createUser', 'dropUser', 'alterUserPassword', 'createRole', 'dropRole',
]);

/** Whether a statement leaves everything on the server as it was. */
export function isReadingStatement(statement: Statement): boolean {
  return READING_STATEMENTS.has(statement.kind);
}

/** Applies the settings `readonly` and `allow_ddl` to a statement. */
export function checkStatementAllowed(
  statement: Statement, settings: ReadonlyMap<string, SettingValue>, user: string, httpGet: boolean,
): void {
  const readonly = Number(settings.get('readonly') ?? 0);
  if (isReadingStatement(statement)) return;
  if (readonly > 0) {
    const allowed = readonly === 2 && ('temporary' in statement && statement.temporary === true ||
      'tableFunction' in statement && statement.tableFunction !== undefined);
    if (!allowed) {
      throw new ClickHouseError('READONLY', `${user}: Cannot execute query in readonly mode.` + (httpGet
        ? ' For queries over HTTP, method GET implies readonly. You should use method POST for modifying queries.' : ''));
    }
  }
  if (settings.get('allow_ddl') === false && !DATA_STATEMENTS.has(statement.kind)) {
    throw new ClickHouseError('QUERY_IS_PROHIBITED',
      `Cannot execute query. DDL queries are prohibited for the user ${user}.`);
  }
}

/** Checks whether a query may change a setting while `readonly` is active. */
export function checkSettingChange(name: string, settings: ReadonlyMap<string, SettingValue>): void {
  const readonly = Number(settings.get('readonly') ?? 0);
  if (readonly === 1 || readonly === 2 && name.toLowerCase() === 'readonly') {
    throw new ClickHouseError('READONLY', `Cannot modify '${name}' setting in readonly mode.`);
  }
}

/**
 * Checks the size of a result. With the overflow mode `break` the result ends with the block that reaches the limit, and the
 * number of rows to keep is returned.
 */
export function limitedResultRows(
  rows: number, estimateBytes: () => number, settings: ReadonlyMap<string, SettingValue>,
): number {
  const maxRows = Number(settings.get('max_result_rows') ?? 0);
  const maxBytes = Number(settings.get('max_result_bytes') ?? 0);
  const tooManyRows = maxRows > 0 && rows > maxRows;
  if (settings.get('result_overflow_mode') === 'break') {
    if (!tooManyRows) return rows;
    const block = Number(settings.get('max_block_size') ?? 65_409) || 65_409;
    return Math.min(rows, Math.ceil(maxRows / block) * block);
  }
  if (tooManyRows) {
    throw new ClickHouseError('TOO_MANY_ROWS_OR_BYTES',
      `Limit for result exceeded, max rows: ${readableQuantity(maxRows)}, current rows: ${readableQuantity(rows)}`);
  }
  if (maxBytes > 0) {
    const bytes = estimateBytes();
    if (bytes > maxBytes) {
      throw new ClickHouseError('TOO_MANY_ROWS_OR_BYTES',
        `Limit for result exceeded, max bytes: ${readableSize(maxBytes)}, current bytes: ${readableSize(bytes)}`);
    }
  }
  return rows;
}

/** Writes a number of rows the way ClickHouse does in its messages. */
export function readableQuantity(value: number): string {
  const units = ['', ' thousand', ' million', ' billion', ' trillion', ' quadrillion'];
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return value.toFixed(2) + units[unit]!;
}

import type { QueryResult, RowsResult } from './engine.js';
import type { QueryControl } from './query-control.js';

type Row = Readonly<Record<string, unknown>>;

/** Receives the rows of a large result while the query still runs. Small results do not come here. */
export interface ResultStream {
  /** The size at which rows are handed over. */
  readonly rows: number;
  readonly bytes: number;
  /** Whether a query without an end may run until it is cancelled. */
  readonly allowsEndless: boolean;
  /** Whether results of a format can be written in parts. */
  accepts(format: string | undefined): boolean;
  /** Takes the next rows. The query goes on when there is room for more. */
  write(part: RowsResult): Promise<void>;
}

/** The size of the blocks that ClickHouse sends. */
export const RESULT_BLOCK_ROWS = 65_409;
export const RESULT_BLOCK_BYTES = 16 * 2 ** 20;
/** INSERT SELECT writes parts of this size. */
export const INSERT_BLOCK_ROWS = 1_048_449;
export const INSERT_BLOCK_BYTES = 64 * 2 ** 20;
/** While a batch is small, more of its rows are measured. */
const MEASURED_ROWS = 256;
const VALUE_BYTES = 8;

function valueBytes(value: unknown): number {
  if (typeof value === 'string') return VALUE_BYTES + value.length;
  if (typeof value !== 'object' || value === null) return VALUE_BYTES;
  if (value instanceof Uint8Array) return VALUE_BYTES + value.length;
  // The elements of an array are alike.
  if (Array.isArray(value)) return VALUE_BYTES + value.length * (value.length === 0 ? 0 : valueBytes(value[0]));
  let bytes = VALUE_BYTES;
  for (const child of Object.values(value)) bytes += valueBytes(child);
  return bytes;
}

/** Says when collected rows are enough for one batch. It estimates their size from some of them. */
export class BatchSize<Measured extends Row = Row> {
  private rows = 0;
  private bytes = 0;
  private measured = 0;

  /** A row can stand for several stored ones, which hold only the columns that were read. */
  constructor(
    private readonly limits: Pick<ResultStream, 'rows' | 'bytes'>,
    private readonly storedRows: (row: Measured) => readonly (Row | undefined)[] = (row) => [row],
  ) {}

  /** Counts a row. True means that the batch is complete. */
  add(row: Measured): boolean {
    this.rows += 1;
    const { rows } = this;
    if (rows % MEASURED_ROWS === 0 || (rows & rows - 1) === 0) {
      let bytes = 0;
      for (const stored of this.storedRows(row)) for (const name in stored) bytes += valueBytes(stored[name]);
      this.bytes += bytes * (rows - this.measured);
      this.measured = rows;
    }
    return rows >= this.limits.rows || this.bytes >= this.limits.bytes;
  }

  clear(): void {
    this.rows = 0;
    this.bytes = 0;
    this.measured = 0;
  }
}

/** The steps that turn a row of the source into rows of the result. */
export interface StreamedQuery<Source extends Row> {
  /** The stored rows that a row of the source consists of. */
  storedRows(row: Source): readonly (Row | undefined)[];
  /** Applies ARRAY JOIN. */
  expand(row: Source): Iterable<Source>;
  /** Applies the filters that need the result of ARRAY JOIN. */
  accepts(row: Source): boolean;
  project(row: Source): Row;
  result(rows: readonly Row[]): Promise<RowsResult>;
}

/** Turns the rows that a query reads into parts of its result, one batch after the other. */
export class StreamedOutput<Source extends Row> {
  /** Rows of the source that are already part of the result. */
  consumed = 0;
  /** Rows of the result before LIMIT and OFFSET. */
  produced = 0;
  streamed = 0;
  private rows: Row[] = [];
  private readonly sourceSize: BatchSize<Source>;
  private readonly resultSize: BatchSize;
  private readonly end: number;

  constructor(
    private readonly stream: ResultStream,
    private readonly query: StreamedQuery<Source>,
    private readonly control: QueryControl,
    private readonly offset: number,
    limit: number | undefined,
  ) {
    this.sourceSize = new BatchSize(stream, query.storedRows);
    this.resultSize = new BatchSize(stream);
    this.end = limit === undefined ? Infinity : offset + limit;
  }

  /** Counts a row that was read. True means that the rows collected so far should be consumed. */
  isBatch(row: Source): boolean { return this.sourceSize.add(row); }

  /** Takes all collected rows away. Returns true when the result has reached its LIMIT. */
  async consume(rows: Source[]): Promise<boolean> {
    const { control, query, resultSize } = this;
    this.sourceSize.clear();
    for (const source of rows) {
      if (control.tick()) await control.pause();
      for (const row of query.expand(source)) {
        if (control.tick()) await control.pause();
        if (this.produced >= this.end) break;
        if (!query.accepts(row)) continue;
        this.produced += 1;
        if (this.produced <= this.offset) continue;
        const projected = query.project(row);
        this.rows.push(projected);
        if (!resultSize.add(projected)) continue;
        await this.stream.write(await query.result(this.rows));
        this.streamed += this.rows.length;
        this.rows = [];
        resultSize.clear();
      }
      if (this.produced >= this.end) break;
    }
    this.consumed += rows.length;
    rows.length = 0;
    return this.produced >= this.end;
  }

  /** The rows that did not fill another part. */
  async rest(): Promise<QueryResult> {
    const result = await this.query.result(this.rows);
    return this.streamed === 0 ? result : { ...result, kind: 'streamed', rowsStreamed: this.streamed };
  }
}

/** Runs a query and gives its result in parts. The query waits while a part is used. */
export async function* resultParts(
  limits: Pick<ResultStream, 'rows' | 'bytes'>, run: (stream: ResultStream) => Promise<QueryResult>,
): AsyncGenerator<QueryResult, void, void> {
  let deliver!: (part: QueryResult) => void;
  let goOn: { resolve(): void; reject(reason: Error): void } | undefined;
  let next = new Promise<QueryResult>((resolve) => { deliver = resolve; });
  let isFinished = false;
  const finished = run({
    ...limits, allowsEndless: false, accepts: () => true,
    write: (part) => new Promise((resolve, reject) => {
      goOn = { resolve, reject };
      deliver(part);
    }),
  }).finally(() => { isFinished = true; });
  try {
    for (;;) {
      const part = await Promise.race([next, finished]);
      yield part;
      if (isFinished) return;
      next = new Promise((resolve) => { deliver = resolve; });
      goOn!.resolve();
    }
  } finally {
    if (!isFinished) {
      goOn?.reject(new Error('The rest of the result is not needed'));
      await finished.catch(() => undefined);
    }
  }
}

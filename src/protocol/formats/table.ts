import type { QueryResult } from '../../sql/engine.js';
import { isDynamicValue, normalizeDynamicValue } from '../../storage/types.js';

/** A query result as the output formats see it. */
export interface FormatTable {
  readonly columns: readonly string[];
  readonly types: readonly string[];
  readonly rowCount: number;
  readonly value: (row: number, column: number) => unknown;
  readonly totals?: readonly unknown[];
  readonly extremes?: { readonly min: readonly unknown[]; readonly max: readonly unknown[] };
  readonly rowsBeforeLimit?: number | undefined;
  readonly rowsBeforeAggregation?: number | undefined;
  readonly rowsRead: number;
  readonly bytesRead: number;
  readonly elapsedSeconds: number;
  /** Set while the query is still running: more rows can follow the ones that are here. */
  readonly isGrowing?: boolean;
}

/** What a writer returns that can write the first rows of a result before the last ones are known. */
export type FormatSteps = Generator<void, void, void>;

/** Waits until a row is here. Returns false when the result ends before that row. */
export function* hasRow(table: FormatTable, row: number): Generator<void, boolean, void> {
  while (row >= table.rowCount && table.isGrowing === true) yield;
  return row < table.rowCount;
}

/** Commands such as SHOW return rows without types; the first values decide. */
function inferColumnType(value: (row: number) => unknown, rowCount: number): string {
  let nullable = false;
  for (let row = 0; row < rowCount; row += 1) {
    const item = value(row);
    if (item === null || item === undefined) {
      nullable = true;
      continue;
    }
    let type = 'String';
    if (typeof item === 'bigint') type = normalizeDynamicValue(item).type;
    else if (typeof item === 'number') type = Number.isInteger(item) ? 'Int64' : 'Float64';
    else if (typeof item === 'boolean') type = 'Bool';
    else if (isDynamicValue(item) || Array.isArray(item)) type = 'Dynamic';
    return nullable && type !== 'Dynamic' ? `Nullable(${type})` : type;
  }
  return nullable ? 'Nullable(Nothing)' : 'String';
}

export function formatTable(result: QueryResult, elapsedSeconds: number): FormatTable {
  const { columns, rows, columnValues } = result;
  const value = columnValues === undefined
    ? (row: number, column: number): unknown => rows[row]![columns[column]!]
    : (row: number, column: number): unknown => columnValues[row]![column];
  const types = columns.map((_name, index) => {
    const type = result.columnTypes?.[index];
    return type !== undefined ? type : inferColumnType((row) => value(row, index), rows.length);
  });
  const record = (source: Readonly<Record<string, unknown>>, values: readonly unknown[] | undefined): readonly unknown[] =>
    values ?? columns.map((name) => source[name]);
  const statistics = result.statistics ?? { rowsRead: 0, bytesRead: 0 };
  return {
    columns, types, rowCount: rows.length, value,
    ...(result.totals === undefined ? {} : { totals: record(result.totals, result.totalValues) }),
    ...(result.extremes === undefined ? {} : { extremes: {
      min: record(result.extremes.min, result.extremeValues?.min), max: record(result.extremes.max, result.extremeValues?.max),
    } }),
    ...(result.rowsBeforeLimit === undefined ? {} : { rowsBeforeLimit: result.rowsBeforeLimit }),
    ...(result.rowsBeforeAggregation === undefined ? {} : { rowsBeforeAggregation: result.rowsBeforeAggregation }),
    rowsRead: statistics.rowsRead, bytesRead: statistics.bytesRead, elapsedSeconds,
  };
}

/** The table of a result that arrives in parts. Only the rows of the last part are kept. */
export class GrowingTable implements FormatTable {
  readonly columns: readonly string[];
  readonly types: readonly string[];
  isGrowing = true;
  private part: FormatTable;
  private rowsBefore = 0;

  constructor(first: QueryResult) {
    this.part = formatTable(first, 0);
    this.columns = this.part.columns;
    this.types = this.part.types;
  }

  get rowCount(): number { return this.rowsBefore + this.part.rowCount; }
  get rowsBeforeLimit(): number | undefined { return this.part.rowsBeforeLimit; }
  get rowsRead(): number { return this.part.rowsRead; }
  get bytesRead(): number { return this.part.bytesRead; }
  get elapsedSeconds(): number { return this.part.elapsedSeconds; }

  readonly value = (row: number, column: number): unknown => this.part.value(row - this.rowsBefore, column);

  add(part: QueryResult): void {
    this.rowsBefore = this.rowCount;
    this.part = formatTable(part, 0);
  }

  /** Adds the last rows together with what is known about the whole result. */
  end(last: QueryResult, elapsedSeconds: number): void {
    this.rowsBefore = this.rowCount;
    this.part = formatTable(last, elapsedSeconds);
    this.isGrowing = false;
  }
}

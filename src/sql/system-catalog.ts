import { readFileSync } from 'node:fs';
import type { StoredView } from '../storage/merge-tree.js';
import { defaultValueForType } from '../storage/merge-tree.js';
import type { ColumnValue, DataType } from '../storage/types.js';

type CatalogColumn = readonly [name: string, type: DataType, comment: string, kind?: string, expression?: string];

interface CatalogTable {
  readonly name: string;
  readonly engine: string;
  readonly comment: string;
  readonly columns: readonly CatalogColumn[];
}

type CatalogRow = Readonly<Record<string, ColumnValue>>;

/** The system tables of ClickHouse with their columns, and the rows of those that are the same on every server. */
interface SystemCatalog {
  readonly tables: readonly CatalogTable[];
  readonly informationSchema: readonly { readonly name: string; readonly query: string; readonly columns: readonly [string, DataType][] }[];
  readonly rows: Readonly<Record<string, readonly CatalogRow[]>>;
}

export interface SystemColumn {
  readonly name: string;
  readonly type: DataType;
  readonly comment: string;
  /** The column that an ALIAS column repeats, or its expression. */
  readonly alias?: string;
  /** SELECT * leaves out ALIAS columns. */
  readonly virtual?: true;
}

export const INFORMATION_SCHEMA_DATABASES: readonly string[] = ['INFORMATION_SCHEMA', 'information_schema'];

let catalog: SystemCatalog | undefined;
let tablesByName: ReadonlyMap<string, CatalogTable> | undefined;
const schemas = new Map<string, readonly SystemColumn[]>();

function systemCatalog(): SystemCatalog {
  catalog ??= JSON.parse(readFileSync(new URL('./system-catalog.json', import.meta.url), 'utf8')) as SystemCatalog;
  return catalog;
}

export function systemCatalogTable(name: string): CatalogTable | undefined {
  tablesByName ??= new Map(systemCatalog().tables.map((table) => [table.name, table]));
  return tablesByName.get(name);
}

/** The columns of a system table of ClickHouse. */
export function systemTableColumns(name: string): readonly SystemColumn[] | undefined {
  const known = schemas.get(name);
  if (known !== undefined) return known;
  const table = systemCatalogTable(name);
  if (table === undefined) return undefined;
  const schema = table.columns.map(([column, type, comment, kind, expression]) => ({
    name: column, type, comment, ...(kind === 'ALIAS' ? { alias: expression!, virtual: true as const } : {}),
  }));
  schemas.set(name, schema);
  return schema;
}

export function catalogRows(name: string): readonly CatalogRow[] {
  return constantSystemRows(name) ?? [];
}

export function constantSystemRows(name: string): readonly CatalogRow[] | undefined {
  return systemCatalog().rows[name];
}

/**
 * Adds the ALIAS columns to rows, and the columns that a server without the feature behind them leaves empty.
 * The rows can have getters for columns that take long to compute, so they are extended instead of copied.
 */
export function completeSystemRows(
  name: string, rows: readonly Readonly<Record<string, ColumnValue>>[],
): readonly Record<string, ColumnValue>[] {
  const columns = systemTableColumns(name)!;
  const empty = new Map(columns.filter((column) => column.alias === undefined)
    .map((column) => [column.name, defaultValueForType(column.type)]));
  const aliases = columns.filter((column) => column.alias !== undefined);
  for (const row of rows as readonly Record<string, ColumnValue>[]) {
    for (const [column, value] of empty) if (!(column in row)) row[column] = value;
    for (const { name: column, alias } of aliases) {
      if (column in row) continue;
      const map = /^map(Keys|Values)\((\w+)\)$/.exec(alias!);
      Object.defineProperty(row, column, { enumerable: true, configurable: true, get: () => map === null ? row[alias!] :
        (row[map[2]!] as readonly (readonly ColumnValue[])[]).map((pair) => pair[map[1] === 'Keys' ? 0 : 1]!) });
    }
  }
  return rows;
}

/** The views of `information_schema`. Both spellings of the database exist, each with views in both cases. */
export function informationSchemaView(database: string, name: string): StoredView | undefined {
  if (!INFORMATION_SCHEMA_DATABASES.includes(database)) return undefined;
  const view = systemCatalog().informationSchema.find((candidate) => candidate.name === name);
  return view === undefined ? undefined : {
    database, name, query: view.query, queryDatabase: 'system', security: 'INVOKER',
    columns: view.columns.map(([column, type]) => ({ name: column, type })),
  };
}

export function informationSchemaViews(database: string): readonly string[] | undefined {
  return INFORMATION_SCHEMA_DATABASES.includes(database) ? systemCatalog().informationSchema.map((view) => view.name) : undefined;
}

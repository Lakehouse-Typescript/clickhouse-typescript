import type { ColumnDefinition, ColumnValue, DataType, PartMetadata, TableMetadata } from './types.js';

type Row = Readonly<Record<string, ColumnValue>>;

/** What ALTER TABLE makes of a table. */
export interface TableAlteration {
  /** The whole definition after the change. The storage names of its columns do not matter. */
  readonly metadata: TableMetadata;
  /** The former names of the columns that the table already had. */
  readonly origins: ReadonlyMap<string, string>;
  /** The names of the indexes whose files in the parts stay valid. */
  readonly keptIndexes: ReadonlySet<string>;
  /** The new columns that parts have to store because their values depend on other columns. */
  readonly added?: ReadonlySet<string>;
  /** Whether the TTL clause is a new one. Without this it can differ in the names of renamed columns. */
  readonly changesTtl?: boolean;
  /** Replicas do not share such a change, as in ClickHouse. */
  readonly onlyComments?: true;
  /** Converts a stored value to the new type of its column. */
  readonly convert: (column: ColumnDefinition, value: ColumnValue, row: Row) => ColumnValue;
}

/** The columns whose values parts get, lose or compute anew when they are written again. */
export interface PartRewrite extends Pick<TableAlteration, 'origins' | 'convert'> {
  readonly compute: ReadonlySet<string>;
  /** The parts lose these columns, so that reading gives the default values. */
  readonly omit: ReadonlySet<string>;
  /** The parts get these columns even if they do not have them yet. */
  readonly store: ReadonlySet<string>;
}

/** A part outside of the active parts of its table, with the definition that its files were written with. */
export interface StoredPart {
  readonly metadata: TableMetadata;
  readonly name: string;
  readonly path: string;
  /** The file with the rows that a lightweight DELETE has removed. */
  readonly deleteMask?: string;
}

/** A change of the definition together with the parts that belong to it, so that a crash cannot separate them. */
export interface AlterationJournal {
  readonly metadata: TableMetadata;
  readonly parts: readonly string[];
}

export const ALTERATION_JOURNAL = 'alteration.json';

export const isStored = (column: ColumnDefinition): boolean => column.defaultKind !== 'ALIAS';

export const storageNameOf = (column: ColumnDefinition): string => column.storageName ?? column.name;

/** Adds the names of the files. Columns keep their files under any name, and new columns do not get the files of dropped ones. */
export function withStorageNames(
  metadata: TableMetadata, alteration: Pick<TableAlteration, 'metadata' | 'origins'>, newName: () => string,
): readonly ColumnDefinition[] {
  const former = new Map(metadata.columns.map((column) => [column.name, column]));
  return alteration.metadata.columns.map((column) => {
    const origin = alteration.origins.get(column.name);
    const source = origin === undefined ? undefined : former.get(origin);
    const { storageName: _storageName, ...rest } = column;
    // The values of a column that was or becomes an alias are not converted, so they cannot stay under a new type.
    if (source === undefined || source.type !== column.type && !(isStored(source) && isStored(column))) return { ...rest, storageName: newName() };
    const storageName = source.storageName ?? (source.name === column.name ? undefined : source.name);
    return storageName === undefined ? rest : { ...rest, storageName };
  });
}

/** The stored columns whose values need another type. */
export function convertedColumns(metadata: TableMetadata, next: TableMetadata, origins: ReadonlyMap<string, string>): ReadonlySet<string> {
  const former = new Map(metadata.columns.map((column) => [column.name, column]));
  return new Set(next.columns.filter((column) => {
    const source = former.get(origins.get(column.name) ?? '');
    return source !== undefined && isStored(column) && isStored(source) && source.type !== column.type;
  }).map((column) => column.name));
}

/** The hidden columns that hold the values of key and index expressions. */
export function expressionColumns(metadata: TableMetadata): ReadonlySet<string> {
  return new Set([
    ...(metadata.keyExpressions ?? []).map((key) => key.column),
    ...metadata.skipIndexes.filter((index) => index.expression !== undefined).map((index) => index.column),
  ]);
}

export interface RewritePlan {
  /** The new names of the columns whose values the part already has, with their old names. */
  readonly read: ReadonlyMap<string, string>;
  /** The names of the stored columns that the new part does not have. */
  readonly omitted: ReadonlySet<string>;
}

/** Decides which columns a part has after it is written again. */
export function planRewrite(metadata: TableMetadata, next: TableMetadata, part: PartMetadata, rewrite: PartRewrite): RewritePlan {
  const former = new Map(metadata.columns.filter(isStored).map((column) => [column.name, column]));
  const read = new Map<string, string>();
  const omitted = new Set<string>();
  const stored = next.columns.filter(isStored);
  for (const { name } of stored) {
    const source = former.get(rewrite.origins.get(name) ?? '');
    const exists = source !== undefined && part.columns.includes(storageNameOf(source));
    if (exists && !rewrite.omit.has(name) && !rewrite.compute.has(name)) read.set(name, source.name);
    if (rewrite.omit.has(name) || !exists && !rewrite.store.has(name)) omitted.add(name);
  }
  // A part needs at least one column.
  return { read, omitted: omitted.size < stored.length ? omitted : new Set() };
}

export function emptyRow(columns: readonly ColumnDefinition[], defaultValue: (type: DataType) => ColumnValue): Record<string, ColumnValue> {
  return Object.fromEntries(columns.map((column) => [column.name, defaultValue(column.type)]));
}

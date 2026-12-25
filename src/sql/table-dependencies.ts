import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { unlessDropped } from '../storage/concurrent-drop.js';
import type { MergeTreeStore } from '../storage/merge-tree.js';
import type { TableName } from '../storage/table-moves.js';
import type { TableMetadata } from '../storage/types.js';
import { lookupsOf } from './definition-lookups.js';
import { type Token, tokenize } from './lexer.js';

/**
 * The tables and dictionaries that a table needs from its start on: the source of a dictionary and what the expressions of
 * defaults and constraints read. ClickHouse refuses to drop them.
 */
export function loadingDependencies(metadata: TableMetadata): readonly TableName[] {
  const found = new Map<string, TableName>();
  const add = (table: TableName) => { found.set(JSON.stringify([table.database, table.name]), table); };
  const source = metadata.dictionary?.source;
  if (source !== undefined) {
    const database = source.resolvedDatabase ?? source.database ?? metadata.database;
    if (source.table !== undefined) add({ database, name: source.table });
    if (source.query !== undefined) for (const table of queriedTables(source.query, database)) add(table);
  }
  const expressions = [
    ...metadata.columns.flatMap((column) => column.defaultExpression ?? []),
    ...(metadata.description?.constraints ?? []).map((constraint) => constraint.expression),
  ];
  for (const sql of expressions) {
    // A name after IN without a database is a column of a table that an older version made.
    for (const { kind, database, name } of lookupsOf(sql)) {
      if (kind !== 'set' || database !== undefined) add({ database: database ?? metadata.database, name });
    }
  }
  // The names in TTL clauses are stored as they are.
  for (const { condition = '' } of metadata.description?.ttl ?? []) {
    for (const { database = 'default', name } of lookupsOf(condition)) add({ database, name });
  }
  return [...found.values()];
}

/** Puts the tables whose definition is the newest first, as ClickHouse lists the tables that depend on another one. */
export async function newestFirst<Item extends { readonly table: TableName; readonly file?: string }>(items: readonly Item[], store: MergeTreeStore): Promise<readonly Item[]> {
  if (items.length < 2) return items;
  const dated = await Promise.all(items.map(async (item) => ({ item,
    time: (await unlessDropped(stat(item.file ?? join(store.objectPath(item.table.database, item.table.name), 'metadata.json'))))?.mtimeMs ?? 0 })));
  return dated.sort((left, right) => right.time - left.time).map(({ item }) => item);
}

const isName = (token: Token | undefined): token is Token => token?.kind === 'word' || token?.kind === 'quotedIdentifier';

function nameAt(tokens: readonly Token[], index: number, database: string): TableName | undefined {
  const first = tokens[index];
  if (!isName(first)) return undefined;
  const second = tokens[index + 1]?.text === '.' ? tokens[index + 2] : undefined;
  const last = second === undefined ? index + 1 : index + 3;
  if (tokens[last]?.text === '(') return undefined;
  return isName(second) ? { database: first.text, name: second.text } : { database, name: first.text };
}

/** The tables after FROM and JOIN. */
export function queriedTables(sql: string, database: string): readonly TableName[] {
  const tokens = tokenize(sql);
  return tokens.flatMap((token, index) =>
    token.kind === 'word' && ['FROM', 'JOIN'].includes(token.text.toUpperCase()) ? nameAt(tokens, index + 1, database) ?? [] : []);
}

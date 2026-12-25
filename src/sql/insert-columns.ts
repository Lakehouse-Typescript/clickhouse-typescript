import { ClickHouseError } from '../error-definitions.js';
import type { ColumnDefinition } from '../storage/types.js';
import { expressionSetting } from './expression-settings.js';
import type { StatementCursor } from './statement-cursor.js';

/** A part of the column list of INSERT: a name, or a group of columns such as `* EXCEPT(a)` and `COLUMNS('^a')`. */
export type InsertColumn = string | {
  readonly qualifier?: readonly string[];
  readonly pattern?: string;
  readonly names?: readonly string[];
  readonly except: readonly { readonly names?: readonly string[]; readonly pattern?: string; readonly strict: boolean }[];
};

/** Reads the column list of INSERT after its opening parenthesis. */
export function parseInsertColumns(cursor: StatementCursor): readonly InsertColumn[] {
  const columns: InsertColumn[] = [];
  do columns.push(insertColumn(cursor)); while (cursor.symbol(',') && cursor.peek().text !== ')');
  cursor.expectSymbol(')');
  return columns;
}

function insertColumn(cursor: StatementCursor): InsertColumn {
  if (cursor.operator('*')) return { except: exceptions(cursor) };
  if (cursor.peek().kind === 'word' && /^COLUMNS$/i.test(cursor.peek().text) && cursor.peek(1).text === '(') {
    cursor.word('COLUMNS');
    cursor.expectSymbol('(');
    const list = cursor.peek().kind === 'string' ? { pattern: cursor.string() } : { names: nameList(cursor) };
    cursor.expectSymbol(')');
    return { ...list, except: exceptions(cursor) };
  }
  const path = [cursor.identifier()];
  while (cursor.symbol('.')) {
    if (cursor.operator('*')) return { qualifier: path, except: exceptions(cursor) };
    path.push(cursor.identifier());
  }
  return path.join('.');
}

function nameList(cursor: StatementCursor): readonly string[] {
  const names = [cursor.identifier()];
  while (cursor.symbol(',')) names.push(cursor.identifier());
  return names;
}

function exceptions(cursor: StatementCursor): Exclude<InsertColumn, string>['except'] {
  const except: { names?: readonly string[]; pattern?: string; strict: boolean }[] = [];
  while (cursor.word('EXCEPT')) {
    const strict = cursor.word('STRICT');
    if (!cursor.symbol('(')) except.push({ names: [cursor.identifier()], strict });
    else {
      except.push(cursor.peek().kind === 'string' ? { pattern: cursor.string(), strict } : { names: nameList(cursor), strict });
      cursor.expectSymbol(')');
    }
  }
  return except;
}

/** The names of the columns that an INSERT fills, in the order of its values. */
export function insertColumnNames(
  list: readonly InsertColumn[] | undefined, columns: readonly ColumnDefinition[], database: string, table: string,
): readonly string[] {
  const insertable = columns.filter((column) => column.defaultKind !== 'MATERIALIZED' && column.defaultKind !== 'ALIAS').map(({ name }) => name);
  if (list === undefined) return insertable;
  const names = list.flatMap((item) => typeof item === 'string' ? [plainName(item, columns, database, table)]
    : groupNames(item, insertable, database, table));
  if (names.length === 0) throw new ClickHouseError('EMPTY_LIST_OF_COLUMNS_PASSED', 'Empty list of columns to insert.');
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new ClickHouseError('DUPLICATE_COLUMN', `Column ${name} in table ${database}.${table} specified more than once.`);
    seen.add(name);
  }
  return names;
}

function plainName(name: string, columns: readonly ColumnDefinition[], database: string, table: string): string {
  const candidates = [name, ...[`${table}.`, `${database}.${table}.`].filter((prefix) => name.startsWith(prefix))
    .map((prefix) => name.slice(prefix.length))];
  const column = columns.find((candidate) => candidates.includes(candidate.name));
  if (column === undefined || column.defaultKind === 'ALIAS' && column.ephemeral !== true) {
    throw new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', `No such column ${name} in table ${database}.${table}.`);
  }
  if (column.defaultKind === 'MATERIALIZED' && expressionSetting('insert_allow_materialized_columns') !== true) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Cannot insert column ${column.name}, because it is MATERIALIZED column.`);
  }
  return column.name;
}

function groupNames(
  { qualifier, pattern, names, except }: Exclude<InsertColumn, string>, insertable: readonly string[], database: string, table: string,
): readonly string[] {
  if (qualifier !== undefined && ![table, `${database}.${table}`].includes(qualifier.join('.'))) {
    throw new ClickHouseError('UNKNOWN_IDENTIFIER', `Unknown qualified identifier: ${qualifier.join('.')}.`);
  }
  let result = names === undefined ? insertable.filter(matcher(pattern)) : names.map((name) => {
    if (!insertable.includes(name)) throw new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', `No such column ${name} in table ${database}.${table}.`);
    return name;
  });
  for (const exception of except) {
    const missing = exception.strict ? exception.names?.filter((name) => !result.includes(name)) ?? [] : [];
    if (missing.length > 0) {
      throw new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', `Columns transformer EXCEPT expects following column(s) : ${missing.join(', ')}.`);
    }
    const isExcluded = exception.names === undefined ? matcher(exception.pattern) : (name: string) => exception.names!.includes(name);
    result = result.filter((name) => !isExcluded(name));
  }
  return result;
}

function matcher(pattern: string | undefined): (name: string) => boolean {
  if (pattern === undefined) return () => true;
  let expression: RegExp;
  try {
    expression = new RegExp(pattern);
  } catch {
    throw new ClickHouseError('CANNOT_COMPILE_REGEXP', `COLUMNS pattern ${pattern} cannot be compiled.`);
  }
  return (name) => expression.test(name);
}

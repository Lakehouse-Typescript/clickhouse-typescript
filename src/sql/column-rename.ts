import type { TableDefinition } from '../storage/types.js';
import type { TableParts } from './table-builder.js';
import type { StorageDeclaration } from './create-table.js';
import { expressionText, quoteName } from './definition-text.js';
import { tokenize } from './lexer.js';

/** Replaces the name of a column in an expression. Subcolumns such as `t.a` get the new name of the column `t`. */
export function renameInExpression(sql: string, oldName: string, newName: string): string {
  const tokens = tokenize(sql);
  let result = '';
  let position = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const isName = (at: number) => tokens[at]?.kind === 'word' || tokens[at]?.kind === 'quotedIdentifier';
    if (!isName(index)) continue;
    const start = tokens[index]!.position;
    let name = '';
    let end: number | undefined;
    // The name of a column can have several parts, such as `n.a`.
    for (let last = index; ; last += 2) {
      name += tokens[last]!.text;
      if (name === oldName) end = tokens[last]!.end;
      index = last;
      if (tokens[last + 1]?.text !== '.' || tokens[last + 1]?.kind !== 'symbol' || !isName(last + 2)) break;
      name += '.';
    }
    const next = tokens[index + 1];
    if (end === undefined || name === oldName && next?.kind === 'symbol' && next.text === '(') continue;
    result += sql.slice(position, start) + newName.split('.').map(quoteName).join('.');
    position = end;
  }
  return result + sql.slice(position);
}

/** The expressions among the arguments of a text index, and the text of its type that repeats them. */
function renamedTextArguments(index: TableParts['indexes'][number], rename: (sql: string) => string): Partial<TableParts['indexes'][number]> {
  let typeSql = index.typeSql;
  const renamed: Record<string, string> = {};
  for (const [key, name] of [['textPreprocessor', 'preprocessor'], ['textPostprocessor', 'postprocessor']] as const) {
    const sql = index[key];
    if (sql === undefined) continue;
    renamed[key] = rename(sql);
    typeSql = typeSql?.replace(`${name} = ${expressionText(sql)}`, () => `${name} = ${expressionText(rename(sql))}`);
  }
  return { ...renamed, ...(typeSql === undefined ? {} : { typeSql }) };
}

/** Replaces the name of a column in everything that can read it, apart from projections, which ClickHouse does not change either. */
export function renameInTable(parts: TableParts, storage: StorageDeclaration, oldName: string, newName: string): {
  readonly parts: TableParts; readonly storage: StorageDeclaration;
} {
  const rename = (sql: string) => renameInExpression(sql, oldName, newName);
  const optional = <Key extends string>(key: Key, sql: string | undefined) =>
    (sql === undefined ? {} : { [key]: rename(sql) }) as { readonly [Name in Key]?: string };
  return {
    parts: {
      ...parts,
      columns: parts.columns.map((column) => ({
        ...column, name: column.name === oldName ? newName : column.name,
        ...optional('defaultExpression', column.defaultExpression), ...optional('ttlExpression', column.ttlExpression),
      })),
      indexes: parts.indexes.map((index) => ({
        ...index, column: index.column === oldName ? newName : index.column, ...optional('expression', index.expression),
        ...optional('expressionSql', index.expressionSql), ...renamedTextArguments(index, rename),
      })),
      constraints: parts.constraints.map((constraint) => ({ ...constraint, expression: rename(constraint.expression) })),
    },
    storage: {
      ...storage,
      ...(storage.ttl === undefined ? {} : {
        ttl: storage.ttl.map((rule) => ({ ...rule, expression: rename(rule.expression), ...optional('condition', rule.condition) })),
      }),
    },
  };
}

/** The columns that the engines of the MergeTree family read, with the words for them in messages. */
export function engineColumns(metadata: Partial<TableDefinition>): ReadonlyMap<string, string> {
  const { versionColumn, deletedColumn, signColumn, summingColumns, coalescingColumns } = metadata;
  const columns = new Map<string, string>();
  for (const name of summingColumns ?? coalescingColumns ?? []) columns.set(name, 'columns to sum');
  if (signColumn !== undefined) columns.set(signColumn, 'sign');
  if (deletedColumn !== undefined) columns.set(deletedColumn, 'is_deleted');
  if (versionColumn !== undefined) columns.set(versionColumn, 'version');
  return columns;
}

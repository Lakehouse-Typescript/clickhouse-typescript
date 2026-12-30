import type { SelectStatement } from '../ast.js';
import { qualifySelectTables } from '../parser.js';
import type { StoredView } from '../../storage/merge-tree.js';
import { isDataType, type ColumnDefinition, type DataType } from '../../storage/types.js';
import { ClickHouseError } from '../../error-definitions.js';
import type { CreateMaterializedViewStatement, CreateViewStatement } from '../create-view.js';
import { refreshText, resolvedRefresh } from '../refresh-schedule.js';
import { quoteText } from '../definition-text.js';
import type { QueryResult } from '../engine.js';

export type ViewColumns = readonly Pick<ColumnDefinition, 'name' | 'type'>[];

function viewColumnSql(columns: ViewColumns | undefined): string {
  return columns === undefined ? '' : ` (${columns.map(({ name, type }) => `${quoteIdentifier(name)} ${type}`).join(', ')})`;
}

export function inferredViewColumns(result: QueryResult): ViewColumns | undefined {
  if (new Set(result.columns).size !== result.columns.length) {
    throw new ClickHouseError('ILLEGAL_COLUMN', 'View columns must have unique names');
  }
  const types = result.columnTypes;
  if (result.columns.length === 0 || types === undefined || result.columns.some((_name, index) =>
    types[index] === undefined || !isDataType(types[index]!))) return undefined;
  return result.columns.map((name, index) => ({ name, type: types[index] as DataType }));
}

export function qualifiedViewQuery(view: Pick<StoredView, 'query' | 'database' | 'queryDatabase'>): string {
  return qualifySelectTables(view.query, view.queryDatabase ?? view.database);
}

/** The statement that creates a view on the other servers of a cluster. */
export function clusterViewText(
  command: string, statement: CreateViewStatement | CreateMaterializedViewStatement, database: string, defaultDatabase: string,
): string {
  const { definer, security, comment } = statement;
  const name = `${command}${statement.ifNotExists ? ' IF NOT EXISTS' : ''} ${quoteIdentifier(database)}.${quoteIdentifier(statement.name)}`;
  const clauses = statement.kind === 'createView'
    ? [viewColumnSql(statement.columns).trim(), definer === undefined ? '' : `DEFINER = ${quoteIdentifier(definer)}`,
      security === undefined ? '' : `SQL SECURITY ${security}`, comment === undefined ? '' : `COMMENT ${quoteText(comment)}`]
    : [statement.refresh === undefined ? '' : refreshText(resolvedRefresh(statement.refresh, defaultDatabase)), statement.target === undefined ? '' :
      `TO ${quoteIdentifier(statement.target.database ?? defaultDatabase)}.${quoteIdentifier(statement.target.name)}`, statement.definitionSql];
  return [name, ...clauses.filter((clause) => clause !== ''), 'AS', qualifySelectTables(statement.querySql, defaultDatabase)].join(' ');
}

export function viewSchemaQuery(statement: SelectStatement): SelectStatement {
  const { limitWithTies: _ties, withTotals: _totals, ...query } = statement;
  if (query.union !== undefined && query.union.length > 0) {
    const head = query.unionHead ?? { ...query, ctes: [], union: [] };
    return { ...query, unionHead: viewSchemaQuery(head),
      union: query.union.map((branch) => ({ ...branch, query: viewSchemaQuery(branch.query) })) };
  }
  return { ...query, limit: 0, offset: 0 };
}

export function materializedViewSource(statement: SelectStatement, database: string): { database: string; table: string } | undefined {
  type Binding = { readonly query: SelectStatement; readonly scope: ReadonlyMap<string, Binding> };
  const visit = (query: SelectStatement, scope: ReadonlyMap<string, Binding>, visited: ReadonlySet<Binding>):
    { database: string; table: string } | undefined => {
    const local = new Map(scope);
    for (const cte of query.ctes ?? []) local.set(cte.name, { query: cte.query, scope: local });
    if (query.final) throw new Error('FINAL is not supported in materialized view sources');
    if (query.unionHead !== undefined) return visit(query.unionHead, local, visited);
    if (query.subquery !== undefined) return visit(query.subquery, local, visited);
    if (query.tableFunction !== undefined) throw new Error('Materialized views cannot use a table function as their source');
    if (query.table === undefined) return undefined;
    const binding = query.database === undefined ? local.get(query.table) : undefined;
    if (binding !== undefined) {
      if (visited.has(binding)) throw new Error('Recursive materialized view sources are not supported');
      return visit(binding.query, binding.scope, new Set([...visited, binding]));
    }
    return { database: query.database ?? database, table: query.table };
  };
  return visit(statement, new Map(), new Set());
}

export function incrementalViewQuery(statement: SelectStatement): SelectStatement {
  if ((statement.union?.length ?? 0) === 0) return statement;
  const { union: _union, unionHead, ...first } = statement;
  if (unionHead === undefined) return first;
  return { ...first, ...unionHead, ctes: [...statement.ctes ?? [], ...unionHead.ctes ?? []],
    withExpressions: [...statement.withExpressions ?? [], ...unionHead.withExpressions ?? []] };
}

export function quoteIdentifier(value: string): string {
  return `\`${value.replaceAll('`', '``')}\``;
}

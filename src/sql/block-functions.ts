import { ClickHouseError } from '../error-definitions.js';
import type { Expression, SelectItem, SelectStatement } from './ast.js';
import { scalarFunction } from './functions/index.js';

/** Functions of the engine that this module needs to read and rebuild expressions. */
export interface ExpressionTools {
  readonly mapChildren: (expression: Expression, map: (child: Expression) => Expression) => Expression;
  readonly resolveAliases: (expression: Expression, items: readonly SelectItem[]) => Expression;
  readonly key: (expression: Expression) => string;
  readonly itemName: (item: SelectItem) => string;
  readonly isAggregate: (name: string) => boolean;
}

export function isBlockFunction(expression: Expression): boolean {
  return expression.kind === 'function' && scalarFunction(expression.name)?.block !== undefined;
}

export function containsBlockFunction(expression: Expression, tools: Pick<ExpressionTools, 'mapChildren'>): boolean {
  if (isBlockFunction(expression)) return true;
  let found = false;
  tools.mapChildren(expression, (child) => {
    found ||= containsBlockFunction(child, tools);
    return child;
  });
  return found;
}

/** Collects the outermost block functions, optionally only those inside aggregate and window functions. */
function collectCalls(expression: Expression, tools: ExpressionTools, nestedOnly: boolean, calls: Map<string, Expression>): void {
  if (!nestedOnly && isBlockFunction(expression)) {
    calls.set(tools.key(expression), expression);
    return;
  }
  const inside = nestedOnly && !(expression.kind === 'windowFunction' ||
    expression.kind === 'function' && tools.isAggregate(expression.name));
  tools.mapChildren(expression, (child) => { collectCalls(child, tools, inside, calls); return child; });
}

/**
 * Moves block functions that other clauses read into a subquery, because they need all rows of a block. Block functions in the
 * SELECT list stay: ClickHouse evaluates them last, after ORDER BY and LIMIT.
 */
export function splitBlockFunctions(statement: SelectStatement, tools: ExpressionTools): SelectStatement {
  const calls = new Map<string, Expression>();
  const resolve = (expression: Expression) => tools.resolveAliases(expression, statement.items);
  const collect = (expressions: readonly (Expression | undefined)[], nestedOnly = false) => {
    for (const expression of expressions) if (expression !== undefined) collectCalls(resolve(expression), tools, nestedOnly, calls);
  };
  collect([statement.prewhere, statement.where]);
  const filtered = calls.size > 0;
  if (!filtered) {
    const items = statement.items.map((item) => item.expression);
    collect([
      ...statement.groupBy, ...(statement.groupingSets?.flat() ?? []), statement.having, statement.qualify,
      ...statement.orderBy.map((item) => item.expression), ...(statement.limitBy?.expressions ?? []),
      ...(statement.windows?.flatMap((window) => [...window.partitionBy, ...window.orderBy.map((item) => item.expression)]) ?? []),
      ...(statement.distinct === true || statement.groupByAll === true ? items : []),
    ]);
    collect(items, true);
  }
  if (calls.size === 0) return statement;
  if (statement.joins.length > 0 || statement.arrayJoin !== undefined) {
    throw new ClickHouseError('NOT_IMPLEMENTED',
      'Functions that depend on other rows of a block are supported only in the SELECT list of a query with JOIN or ARRAY JOIN');
  }

  const names = new Map([...calls.keys()].map((key, index) => [key, `__block_value_${index}`]));
  const replace = (expression: Expression): Expression => {
    const name = isBlockFunction(expression) ? names.get(tools.key(resolve(expression))) : undefined;
    return name === undefined ? tools.mapChildren(expression, replace) : { kind: 'identifier', name };
  };
  const { prewhere, where, database, table, tableFunction, subquery, valuesTable, final, sample, ...rest } = statement;
  const source: SelectStatement = {
    kind: 'select', joins: [], groupBy: [], orderBy: [],
    items: [{ expression: { kind: 'star' } }, ...[...calls].map(([key, expression]) => ({ expression, alias: names.get(key)! }))],
    ...(database === undefined ? {} : { database }), ...(table === undefined ? {} : { table }),
    ...(tableFunction === undefined ? {} : { tableFunction }), ...(subquery === undefined ? {} : { subquery }),
    ...(valuesTable === undefined ? {} : { valuesTable }), ...(statement.alias === undefined ? {} : { alias: statement.alias }),
    ...(final === undefined ? {} : { final }), ...(sample === undefined ? {} : { sample }),
    ...(filtered ? {} : { ...(prewhere === undefined ? {} : { prewhere: resolve(prewhere) }),
      ...(where === undefined ? {} : { where: resolve(where) }) }),
  };
  const filters = filtered ? [prewhere, where].filter((filter) => filter !== undefined).map(replace) : [];
  return {
    ...rest, table: 'subquery', subquery: source, alias: statement.alias ?? table ?? 'subquery',
    items: statement.items.map((item) => item.expression.kind === 'star'
      ? { ...item, modifiers: [{ kind: 'except', columns: [...names.values()] }, ...(item.modifiers ?? [])] }
      : { ...item, expression: replace(item.expression), ...(item.alias === undefined ? { outputName: tools.itemName(item) } : {}) }),
    ...(filters.length === 0 ? {}
      : { where: filters.reduce((left, right) => ({ kind: 'binary', operator: 'AND', left, right })) }),
    groupBy: statement.groupBy.map(replace), orderBy: statement.orderBy.map((item) => ({ ...item, expression: replace(item.expression) })),
    ...(statement.groupingSets === undefined ? {} : { groupingSets: statement.groupingSets.map((set) => set.map(replace)) }),
    ...(statement.having === undefined ? {} : { having: replace(statement.having) }),
    ...(statement.qualify === undefined ? {} : { qualify: replace(statement.qualify) }),
    ...(statement.limitBy === undefined ? {}
      : { limitBy: { ...statement.limitBy, expressions: statement.limitBy.expressions.map(replace) } }),
    ...(statement.windows === undefined ? {} : { windows: statement.windows.map((window) => ({
      ...window, partitionBy: window.partitionBy.map(replace),
      orderBy: window.orderBy.map((item) => ({ ...item, expression: replace(item.expression) })),
    })) }),
  };
}

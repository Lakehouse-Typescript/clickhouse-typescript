import type { Expression, SelectItem, SelectStatement } from './ast.js';

interface NamedSource {
  readonly database: string;
  readonly table: string;
  readonly qualifier: string;
  readonly columns: readonly { readonly name: string }[];
}

interface ExpressionTools {
  readonly itemName: (item: SelectItem) => string;
  readonly mapChildren: (expression: Expression, map: (child: Expression) => Expression) => Expression;
}

/**
 * Writes the columns of the group keys in one way, because the grouping compares expressions by their text:
 * `SELECT id FROM t AS a GROUP BY a.id` becomes `SELECT a.id AS id ...`.
 */
export function alignGroupedNames(
  statement: SelectStatement, sources: readonly NamedSource[], { itemName, mapChildren }: ExpressionTools,
): SelectStatement {
  const shared = new Set(statement.joins.flatMap((join) => join.using ?? []));
  const aliases = new Set(statement.items.flatMap((item) => item.alias === undefined ? [] : [item.alias]));
  const column = (name: string): string | undefined => {
    if (shared.has(name) || aliases.has(name)) return undefined;
    const position = sources.findIndex((source) => source.columns.some((candidate) => candidate.name === name));
    if (position >= 0) return `${position} ${name}`;
    for (const [index, { database, table, qualifier, columns }] of sources.entries()) {
      for (const prefix of [`${qualifier}.`, `${table}.`, `${database}.${table}.`]) {
        const rest = name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
        if (rest !== undefined && !shared.has(rest) && columns.some((candidate) => candidate.name === rest)) return `${index} ${rest}`;
      }
    }
    return undefined;
  };

  const spellings = new Map<string, string>();
  const collect = (expression: Expression): Expression => {
    const key = expression.kind === 'identifier' ? column(expression.name) : undefined;
    if (key !== undefined && expression.kind === 'identifier' && !spellings.has(key)) spellings.set(key, expression.name);
    return mapChildren(expression, collect);
  };
  statement.groupBy.forEach(collect);
  if (spellings.size === 0) return statement;

  let isChanged = false;
  const align = (bound: ReadonlySet<string>) => (expression: Expression): Expression => {
    if (expression.kind === 'lambda') return mapChildren(expression, align(new Set([...bound, ...expression.parameters])));
    if (expression.kind !== 'identifier') return mapChildren(expression, align(bound));
    const key = bound.has(expression.name) ? undefined : column(expression.name);
    const spelling = key === undefined ? undefined : spellings.get(key);
    if (spelling === undefined || spelling === expression.name) return expression;
    isChanged = true;
    return { ...expression, name: spelling };
  };
  const map = align(new Set());
  const items = statement.items.map((item): SelectItem => {
    const before = isChanged;
    isChanged = false;
    const expression = map(item.expression);
    const result = isChanged ? { ...item, expression, ...(item.alias === undefined ? { outputName: itemName(item) } : {}) } : item;
    isChanged ||= before;
    return result;
  });
  const aligned: SelectStatement = {
    ...statement, items, groupBy: statement.groupBy.map(map),
    ...(statement.having === undefined ? {} : { having: map(statement.having) }),
    orderBy: statement.orderBy.map((item) => ({ ...item, expression: map(item.expression) })),
    ...(statement.limitBy === undefined ? {} : {
      limitBy: { ...statement.limitBy, expressions: statement.limitBy.expressions.map(map) },
    }),
  };
  return isChanged ? aligned : statement;
}

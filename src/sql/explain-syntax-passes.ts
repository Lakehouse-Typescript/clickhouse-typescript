import type { SettingValue } from './settings-catalog.js';

type Node = Record<string, unknown>;
type ColumnType = (node: Node) => string | undefined;
type Settings = ReadonlyMap<string, SettingValue>;

export const QUERY_TREE_PASS_COUNT = 47;

const expressionKeys = ['select', 'prewhere', 'where', 'group_by', 'having', 'window', 'qualify', 'order_by', 'limit_by'] as const;

function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nodes(value: unknown): Node[] {
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function enabled(query: Node, settings: Settings, name: string, fallback: boolean): boolean {
  const local = isNode(query.settings) && isNode(query.settings.changes) ? query.settings.changes[name] : undefined;
  const value = local ?? settings.get(name);
  return value === undefined ? fallback : value === true || value === 1n || value === 1 || value === '1' || value === 'true';
}

function key(value: unknown): string | undefined {
  if (!isNode(value)) return undefined;
  if (value.type === 'Identifier') return 'id:' + String(value.name);
  if (value.type === 'Literal') return 'literal:' + String(value.value_type) + ':' + JSON.stringify(value.value);
  if (value.type === 'Function' && Array.isArray(value.arguments)) {
    const args = value.arguments.map(key);
    return args.every((arg) => arg !== undefined) ? 'fn:' + String(value.name) + '(' + args.join(',') + ')' : undefined;
  }
  return undefined;
}

function fn(name: string, args: unknown[]): Node {
  return { type: 'Function', name, arguments: args };
}

function withAlias(original: Node, replacement: Node): Node {
  return {
    ...replacement,
    ...(typeof original.alias === 'string' ? { alias: original.alias } : {}),
    ...(original.explainQuotedAlias === true ? { explainQuotedAlias: true } : {}),
  };
}

function mapExpression(value: unknown, transform: (node: Node) => Node): unknown {
  if (Array.isArray(value)) return value.map((item) => mapExpression(item, transform));
  if (!isNode(value) || ['Subquery', 'SelectQuery', 'SelectWithUnionQuery'].includes(String(value.type))) return value;
  const result = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, mapExpression(child, transform)]));
  return transform(result);
}

function transformExpressions(query: Node, transform: (node: Node) => Node): Node {
  const result = { ...query };
  for (const name of expressionKeys) if (query[name] !== undefined) result[name] = mapExpression(query[name], transform);
  return result;
}

function groupingFunctions(query: Node): Node {
  const sets = query.group_by_with_grouping_sets === true
    ? nodes(query.group_by).map((set) => nodes(set.children)) : undefined;
  const groups: Node[] = [];
  const positions = new Map<string, number>();
  for (const item of sets?.flat() ?? nodes(query.group_by)) {
    const name = key(item);
    if (name !== undefined && !positions.has(name)) {
      positions.set(name, groups.length);
      groups.push(item);
    }
  }
  const unsigned = (value: number): Node => ({ type: 'Literal', value_type: 'UInt64', value: String(value) });
  const string = (value: string): Node => ({ type: 'Literal', value_type: 'String', value });
  const array = (values: readonly (number | readonly number[])[]): Node => ({
    type: 'Literal', value_type: 'Array', explainRawLiteral: true,
    value: values.map((value) => typeof value === 'number' ? unsigned(value) : array(value)),
  });
  const cast = (value: Node, type: string): Node => fn('_CAST', [value, string(type)]);
  return transformExpressions(query, (node) => {
    if (node.type !== 'Function' || node.name !== 'grouping') return node;
    const args = nodes(node.arguments);
    const indexes = args.map((arg) => positions.get(key(arg) ?? ''));
    if (indexes.some((index) => index === undefined)) return node;
    const indices = cast(array(indexes as number[]), 'Array(UInt64)');
    if (sets !== undefined) {
      const masks = sets.map((set) => set.map((item) => positions.get(key(item) ?? '')!));
      return withAlias(node, fn('__groupingForGroupingSets', [
        { type: 'Identifier', name: '__grouping_set' }, ...args, indices,
        cast(array(masks), 'Array(Array(UInt64))'), unsigned(1),
      ]));
    }
    const mode = query.group_by_with_rollup === true ? 'Rollup' : query.group_by_with_cube === true ? 'Cube' : undefined;
    if (mode !== undefined) {
      return withAlias(node, fn('__groupingFor' + mode, [
        { type: 'Identifier', name: '__grouping_set' }, ...args, indices, cast(unsigned(groups.length), 'UInt64'), unsigned(1),
      ]));
    }
    return withAlias(node, fn('__groupingOrdinary', [...args, indices, unsigned(1)]));
  });
}

export function isConstantSyntaxExpression(node: Node): boolean {
  if (node.type === 'Literal' || node.type === 'Subquery') return true;
  if (node.type !== 'Function' || node.is_window_function === true) return false;
  const name = String(node.name).toLowerCase();
  return (name === 'randconstant' || !/^(?:rand|random|generateuuid|rownumberin)/.test(name)) &&
    nodes(node.arguments).every(isConstantSyntaxExpression);
}

export function expandGroupByAll(query: Node, isAggregate: (name: string) => boolean): Node {
  if (query.group_by_all !== true) return query;
  const containsAggregate = (node: Node): boolean => {
    if (node.type !== 'Function' || node.is_window_function === true) return false;
    return isAggregate(String(node.name)) || nodes(node.arguments).some(containsAggregate);
  };
  const group: Node[] = [];
  const seen = new Set<string>();
  const visit = (node: Node): void => {
    if (!containsAggregate(node)) {
      if (isConstantSyntaxExpression(node)) return;
      const { alias: _, explainQuotedAlias: __, ...expression } = node;
      const name = key(expression) ?? JSON.stringify(expression);
      if (!seen.has(name)) { seen.add(name); group.push(expression); }
      return;
    }
    if (node.type === 'Function' && isAggregate(String(node.name))) return;
    nodes(node.arguments).forEach(visit);
  };
  nodes(query.select).forEach(visit);
  const result = { ...query };
  delete result.group_by_all;
  if (group.length === 0) delete result.group_by;
  else result.group_by = group;
  return result;
}

function referencedColumns(value: unknown, alias: string, columns: Set<string>): void {
  if (Array.isArray(value)) { value.forEach((item) => referencedColumns(item, alias, columns)); return; }
  if (!isNode(value) || ['Subquery', 'SelectQuery', 'SelectWithUnionQuery'].includes(String(value.type))) return;
  if (value.type === 'Identifier' && Array.isArray(value.name_parts) && value.name_parts[0] === alias) {
    columns.add(String(value.name_parts[1]));
  }
  Object.values(value).forEach((item) => referencedColumns(item, alias, columns));
}

function pruneSubqueries(query: Node): Node {
  if (!isNode(query.from)) return query;
  const sources = nodes(query.from.children);
  const children = sources.map((source) => {
    const expression = source.table_expression;
    if (!isNode(expression) || typeof expression.alias !== 'string' || !isNode(expression.subquery) ||
        !isNode(expression.subquery.query)) return source;
    const subquery = expression.subquery.query;
    const branches = nodes(subquery.selects);
    if (branches.length !== 1) return source;
    const select = branches[0]!;
    if (select.type !== 'SelectQuery' || select.distinct === true || select.group_by !== undefined ||
        select.group_by_all === true || select.having !== undefined || select.limit !== undefined) return source;
    const used = new Set<string>();
    for (const name of expressionKeys) referencedColumns(query[name], expression.alias, used);
    for (const other of sources) referencedColumns(other.table_join, expression.alias, used);
    if (used.size === 0) return source;
    const items = nodes(select.select);
    const kept = items.filter((item) => typeof item.alias === 'string' && used.has(item.alias));
    if (kept.length === 0 || kept.length === items.length) return source;
    return { ...source, table_expression: { ...expression, subquery: { ...expression.subquery,
      query: { ...subquery, selects: [{ ...select, select: kept }] } } } };
  });
  return { ...query, from: { ...query.from, children } };
}

const deterministic = new Set([
  'plus', 'minus', 'multiply', 'divide', 'intDiv', 'modulo', 'negate', 'abs',
  'equals', 'notEquals', 'less', 'lessOrEquals', 'greater', 'greaterOrEquals', 'and', 'or', 'not',
  'toString', 'toUInt8', 'toUInt16', 'toUInt32', 'toUInt64', 'toInt8', 'toInt16', 'toInt32', 'toInt64',
  'lower', 'upper', 'length',
]);

function numericColumn(value: unknown, columnType: ColumnType): value is Node {
  if (!isNode(value) || value.type !== 'Identifier') return false;
  return /^(?:U?Int\d+|Float\d+|Decimal\w*\()/.test(columnType(value) ?? '');
}

function optimizeGroupKeys(query: Node, columnType: ColumnType): Node {
  const group = nodes(query.group_by);
  if (group.length < 2 || query.group_by_with_cube === true || query.group_by_with_rollup === true ||
      query.group_by_with_grouping_sets === true || query.group_by_with_totals === true) return query;
  const keys = new Set(group.map(key).filter((item): item is string => item !== undefined));
  const depends = (value: unknown): boolean => {
    if (!isNode(value)) return false;
    const name = key(value);
    if (name !== undefined && keys.has(name)) {
      if (value.type !== 'Identifier') return true;
      const type = columnType(value);
      return type !== undefined && !/Float|Dynamic|Variant|JSON/.test(type);
    }
    if (value.type === 'Literal') return true;
    return value.type === 'Function' && deterministic.has(String(value.name)) && nodes(value.arguments).every(depends);
  };
  const kept = group.filter((item) => item.type !== 'Function' || !deterministic.has(String(item.name)) ||
    !nodes(item.arguments).every(depends));
  return kept.length === 0 ? query : { ...query, group_by: kept };
}

function fuseAggregates(query: Node, columnType: ColumnType): Node {
  const functions = new Map<string, Set<string>>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(collect); return; }
    if (!isNode(value) || ['Subquery', 'SelectQuery', 'SelectWithUnionQuery'].includes(String(value.type))) return;
    if (value.type === 'Function' && value.is_window_function !== true && ['sum', 'count', 'avg'].includes(String(value.name)) &&
        nodes(value.arguments).length === 1 && numericColumn(nodes(value.arguments)[0], columnType)) {
      const name = key(nodes(value.arguments)[0])!;
      const found = functions.get(name) ?? new Set<string>();
      found.add(String(value.name));
      functions.set(name, found);
    }
    Object.values(value).forEach(collect);
  };
  for (const name of expressionKeys) collect(query[name]);
  return transformExpressions(query, (node) => {
    const args = nodes(node.arguments);
    if (node.type !== 'Function' || node.is_window_function === true ||
        !['sum', 'count', 'avg'].includes(String(node.name)) || args.length !== 1) return node;
    const names = functions.get(key(args[0]) ?? '');
    if (names === undefined || names.size < 2) return node;
    const sumCount = fn('sumCount', args);
    const element = (index: string): Node => fn('tupleElement', [sumCount, { type: 'Literal', value_type: 'UInt64', value: index }]);
    const replacement = node.name === 'sum' ? element('1') : node.name === 'count' ? element('2') :
      fn('divide', [element('1'), fn('toFloat64', [element('2')])]);
    if (node.explainGeneratedAggregate === true && isNode(args[0])) {
      return { ...replacement, alias: String(node.name) + '(' + String(args[0].name) + ')', explainQuotedAlias: true };
    }
    return withAlias(node, replacement);
  });
}

export function applySyntaxPasses(query: Node, count: number, settings: Settings, columnType: ColumnType): Node {
  let result = query;
  if (count >= 2) result = groupingFunctions(result);
  if (count >= 4) result = pruneSubqueries(result);
  if (count >= 11 && enabled(result, settings, 'optimize_arithmetic_operations_in_aggregate_functions', true)) {
    result = transformExpressions(result, (node) => {
      if (node.type !== 'Function' || node.name !== 'sum' || node.is_window_function === true) return node;
      const args = nodes(node.arguments);
      const operation = args[0];
      if (args.length !== 1 || operation?.type !== 'Function' || !['plus', 'minus'].includes(String(operation.name))) return node;
      const operands = nodes(operation.arguments);
      if (operands.length !== 2) return node;
      const columnIndex = operands.findIndex((item) => item.type === 'Identifier');
      if (columnIndex < 0) return node;
      const column = operands[columnIndex]!;
      const literal = operands[1 - columnIndex]!;
      if (!['UInt64', 'Int64'].includes(columnType(column) ?? '') || literal.type !== 'Literal' ||
          !['UInt64', 'Int64', 'Float64'].includes(String(literal.value_type))) return node;
      const sum = { ...fn('sum', [column]), explainGeneratedAggregate: true };
      const count = { ...fn('count', [column]), explainGeneratedAggregate: true };
      const product = fn('multiply', [literal, count]);
      return withAlias(node, fn(String(operation.name), columnIndex === 0 ? [sum, product] : [product, sum]));
    });
  }
  if (count >= 17) {
    result = transformExpressions(result, (node) => {
      const args = nodes(node.arguments);
      if (node.type !== 'Function' || node.is_window_function === true || args.length !== 1 || args[0]!.type !== 'Literal') return node;
      const literal = args[0]!;
      if (node.name === 'count' && literal.value_type !== 'Null' ||
          node.name === 'sum' && literal.value_type === 'UInt64' && literal.value === '1') {
        return withAlias(node, fn('count', []));
      }
      return node;
    });
  }
  if (count >= 26 && enabled(result, settings, 'optimize_group_by_function_keys', true) &&
      !enabled(result, settings, 'group_by_use_nulls', false)) result = optimizeGroupKeys(result, columnType);
  if (count >= 34 && Array.isArray(result.order_by)) {
    result = { ...result, order_by: nodes(result.order_by).flatMap((item) => {
      const expression = item.expression;
      if (item.with_fill === true || !isNode(expression) || expression.type !== 'Function' ||
          expression.name !== 'tuple' || nodes(expression.arguments).length === 0) return [item];
      return nodes(expression.arguments).map((argument) => ({ ...item, expression: argument }));
    }) };
  }
  if (count >= 38 && Array.isArray(result.order_by) && Array.isArray(result.group_by) &&
      result.group_by_with_cube !== true && result.group_by_with_rollup !== true &&
      result.group_by_with_grouping_sets !== true && result.group_by_with_totals !== true) {
    const remaining = new Set(nodes(result.group_by).map(key).filter((item): item is string => item !== undefined));
    const order = nodes(result.order_by);
    for (let index = 0; index < order.length && remaining.size > 0; index += 1) {
      const item = order[index]!;
      if (item.with_fill === true) break;
      remaining.delete(key(item.expression) ?? '');
      if (remaining.size === 0) result = { ...result, order_by: order.slice(0, index + 1) };
    }
  }
  if (count >= 39 && enabled(result, settings, 'optimize_syntax_fuse_functions', true)) {
    result = fuseAggregates(result, columnType);
  }
  return result;
}

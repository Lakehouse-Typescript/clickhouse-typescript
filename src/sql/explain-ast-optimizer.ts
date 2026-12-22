import { expandExplainAstFunctions } from './explain-ast-functions.js';
import type { ExplainAstParameters } from './explain-ast-parameters.js';

type Node = Record<string, unknown>;

export interface ExplainAstAnalysis {
  readonly columns: (sql: string) => Promise<readonly string[]>;
  readonly analyze: (sql: string) => Promise<void>;
  readonly functions: ReadonlyMap<string, { readonly sql: string }>;
}

export async function optimizeExplainAst(
  statements: unknown[], analysis: ExplainAstAnalysis, parameters: ExplainAstParameters,
): Promise<unknown[]> {
  const { format } = await import('@clickhouse/parser');
  const sqlFor = (statement: unknown): string =>
    format([statement] as Parameters<typeof format>[0]).trim().replace(/;$/, '');
  const selectSql = (query: Node): string => sqlFor({ type: 'SelectWithUnionQuery', selects: [query] });
  const visit = async (value: unknown, insideSelect: boolean): Promise<unknown> => {
    if (Array.isArray(value)) return Promise.all(value.map((item) => visit(item, insideSelect)));
    if (!isNode(value)) return value;
    const nestedSelect = insideSelect || value.type === 'SelectWithUnionQuery';
    const result = Object.fromEntries(await Promise.all(Object.entries(value).map(async ([key, child]) =>
      [key, await visit(child, nestedSelect)])));
    if (value.type === 'SelectWithUnionQuery' && !insideSelect) {
      await analysis.analyze(sqlFor(validationTree(result)));
    }
    if (value.type !== 'SelectQuery') return result;
    const query = result as Node;
    const from = isNode(query.from) ? query.from : undefined;
    const sources = Array.isArray(from?.children) ? from.children : [];
    const needsColumns = Array.isArray(query.select) && query.select.some((item) =>
      isNode(item) && (item.type === 'Asterisk' || item.type === 'QualifiedAsterisk'));
    const hasQualifiedNames = containsQualifiedIdentifier(query.select) || containsQualifiedIdentifier(query.where) ||
      containsQualifiedIdentifier(query.prewhere) || containsQualifiedIdentifier(query.order_by) ||
      containsQualifiedIdentifier(query.group_by) || containsQualifiedIdentifier(query.having);
    let columns: readonly string[] = [];
    if (needsColumns || hasQualifiedNames && sources.length === 1) {
      if (from === undefined) columns = ['dummy'];
      else {
        const sourceQuery: Node = { type: 'SelectQuery', select: [{ type: 'Asterisk' }], from,
          ...(query.with === undefined ? {} : { with: query.with }) };
        columns = await analysis.columns(selectSql(sourceQuery));
      }
    }
    const qualifier = sources.length === 1 ? sourceQualifier(sources[0]) : undefined;
    return optimizeSelect(query, columns, qualifier, parameters);
  };
  return await visit(await expandExplainAstFunctions(statements, analysis.functions), false) as unknown[];
}

function optimizeSelect(
  query: Node, columns: readonly string[], qualifier: string | undefined, parameters: ExplainAstParameters,
): Node {
  const select = Array.isArray(query.select) ? query.select : [];
  const withItems = Array.isArray(query.with) ? query.with : [];
  const aliases = new Map<string, Node>();
  for (const item of [...withItems, ...select]) {
    if (!isNode(item) || typeof item.alias !== 'string' || item.type === 'WithElement') continue;
    const previous = aliases.get(item.alias);
    if (previous !== undefined && expressionKey(previous) !== expressionKey(item)) {
      throw new Error(`Different expressions with the same alias ${item.alias}`);
    }
    aliases.set(item.alias, item);
  }
  const resolve = (value: unknown, active: ReadonlySet<string> = new Set()): unknown => {
    if (Array.isArray(value)) return value.map((item) => resolve(item, active));
    if (!isNode(value)) return value;
    if (value.type === 'Subquery' || value.type === 'SelectWithUnionQuery' || value.type === 'WithElement') return value;
    if (value.type === 'Identifier' && typeof value.name === 'string') {
      const parts = Array.isArray(value.name_parts) ? value.name_parts : [];
      if (parts.length === 2 && parts[0] === qualifier && typeof parts[1] === 'string' && columns.includes(parts[1])) {
        const { name_parts: _, ...rest } = value;
        return { ...rest, name: parts[1] };
      }
      const target = aliases.get(value.name);
      if (target === undefined || active.has(value.name)) return value;
      const replacement = resolve(target, new Set([...active, value.name]));
      return isNode(replacement) && typeof value.alias === 'string' ? { ...replacement, alias: value.alias } : replacement;
    }
    const nextActive = typeof value.alias === 'string' ? new Set([...active, value.alias]) : active;
    const result = Object.fromEntries(Object.entries(value).map(([key, child]) => {
      if (value.type === 'Function' && value.name === 'lambda' && key === 'arguments') {
        const args = Array.isArray(child) ? child : [];
        const bound = lambdaParameters(args[0]);
        return [key, args.map((arg, index) => index === 0 ? arg : resolve(arg, new Set([...nextActive, ...bound])))];
      }
      return [key, resolve(child, nextActive)];
    }));
    if (result.type === 'Function' && (typeof result.name === 'string' && result.name.toLowerCase() === 'if' ||
        result.name === 'multiIf') &&
        Array.isArray(result.arguments) && result.arguments.length === 3) {
      const first = result.arguments[0];
      const literalCondition = isNode(first) && first.type === 'Literal' && ['UInt64', 'Int64', 'Null'].includes(String(first.value_type));
      const parameterCondition = isNode(first) && first.type === 'QueryParameter' &&
        ['UInt8', 'Nullable(UInt8)'].includes(String(first.param_type));
      const condition = literalCondition || parameterCondition ? constantValue(first, parameters) : undefined;
      if (condition !== undefined) {
        const selected = result.arguments[truthy(condition) ? 1 : 2];
        if (isNode(selected) && typeof result.alias === 'string') return { ...selected, alias: result.alias };
        return selected;
      }
      result.name = 'if';
    }
    return result;
  };
  const expanded: unknown[] = [];
  for (const item of select) {
    if (!isNode(item) || item.type !== 'Asterisk' && item.type !== 'QualifiedAsterisk') {
      expanded.push(resolve(item));
      continue;
    }
    let names = [...columns];
    const replacements = new Map<string, unknown>();
    const transformers = Array.isArray(item.transformers) ? item.transformers :
      isNode(item.transformers) && Array.isArray(item.transformers.children) ? item.transformers.children : [];
    for (const transformer of transformers) {
      if (!isNode(transformer)) continue;
      if (transformer.type === 'ColumnsExceptTransformer' && Array.isArray(transformer.columns)) {
        const excluded = new Set(transformer.columns.filter(isNode).map((column) => column.name));
        names = names.filter((name) => !excluded.has(name));
      } else if (transformer.type === 'ColumnsReplaceTransformer' && Array.isArray(transformer.replacements)) {
        for (const replacement of transformer.replacements) {
          if (isNode(replacement) && typeof replacement.name === 'string' && isNode(replacement.expression)) {
            replacements.set(replacement.name, { ...replacement.expression, alias: replacement.name });
          }
        }
      } else {
        throw new Error('Unsupported EXPLAIN AST column transformer');
      }
    }
    for (const name of names) expanded.push(replacements.has(name) ? resolve(replacements.get(name)) : { type: 'Identifier', name });
  }
  if (expanded.length === 0) throw new Error('Empty list of columns in SELECT query');
  const result: Node = { ...query, select: expanded };
  if (Array.isArray(query.with)) {
    const ctes = new Map<string, Node>();
    result.with = query.with.map((item) => {
      if (isNode(item) && item.type === 'WithElement' && typeof item.name === 'string' && isNode(item.subquery)) {
        ctes.set(item.name, item.subquery);
        return item;
      }
      return resolve(item);
    });
    if (ctes.size > 0) result.from = replaceCteSources(query.from, ctes);
  }
  for (const key of ['prewhere', 'where', 'group_by', 'having', 'order_by', 'limit', 'offset', 'limit_by', 'qualify']) {
    if (query[key] !== undefined) result[key] = resolve(query[key]);
  }
  for (const key of ['prewhere', 'where']) {
    const value = constantValue(result[key], parameters);
    if (value === undefined) continue;
    if (typeof value === 'string') throw new Error(`Invalid type for filter in ${key.toUpperCase()}: String`);
    if (truthy(value)) delete result[key];
    else result[key] = { type: 'Literal', value_type: 'UInt64', value: '0' };
  }
  const settings = isNode(query.settings) && isNode(query.settings.changes) ? query.settings.changes : {};
  if (settings.enable_positional_arguments !== '0' && settings.enable_positional_arguments !== 0) {
    const positional = (value: unknown): unknown => {
      if (!isNode(value) || value.type !== 'Literal' || value.value_type !== 'UInt64') return value;
      const index = Number(value.value);
      if (!Number.isSafeInteger(index) || index < 1 || index > expanded.length) {
        throw new Error(`Positional argument out of bounds: ${String(value.value)}`);
      }
      return structuredClone(expanded[index - 1]);
    };
    if (Array.isArray(result.order_by)) result.order_by = result.order_by.map((item) =>
      isNode(item) ? { ...item, expression: positional(item.expression) } : item);
    if (Array.isArray(result.group_by)) result.group_by = result.group_by.map(positional);
  }
  return result;
}

function validationTree(value: unknown, keepAlias = false): unknown {
  if (Array.isArray(value)) return value.map((item) => validationTree(item, keepAlias));
  if (!isNode(value)) return value;
  const result = Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'alias' || keepAlias)
    .map(([key, child]) => [key, validationTree(child,
      value.type === 'SelectQuery' && (key === 'select' || key === 'with') ||
      value.type === 'TableExpression' || value.type === 'WithElement') ]));
  if (result.type === 'SelectQuery' && result.from === undefined && Array.isArray(result.select)) {
    result.select = result.select.map((item) => isNode(item) && item.type === 'Identifier' && item.name === 'dummy'
      ? { type: 'Literal', value_type: 'UInt64', value: '1', ...(item.alias === undefined ? {} : { alias: item.alias }) } : item);
  }
  return result;
}

function replaceCteSources(value: unknown, ctes: ReadonlyMap<string, Node>): unknown {
  if (Array.isArray(value)) return value.map((item) => replaceCteSources(item, ctes));
  if (!isNode(value)) return value;
  if (value.type === 'TableExpression' && isNode(value.database_and_table_name)) {
    const name = value.database_and_table_name;
    const subquery = typeof name.name === 'string' ? ctes.get(name.name) : undefined;
    if (subquery !== undefined) {
      const { database_and_table_name: _, ...rest } = value;
      return { ...rest, subquery: { ...subquery, alias: typeof name.alias === 'string' ? name.alias : name.name } };
    }
  }
  if (value.type === 'Subquery') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replaceCteSources(child, ctes)]));
}

function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expressionKey(node: Node): string {
  const { alias: _, ...rest } = node;
  return JSON.stringify(rest);
}

function sourceQualifier(source: unknown): string | undefined {
  if (!isNode(source) || !isNode(source.table_expression)) return undefined;
  const expression = source.table_expression;
  for (const key of ['database_and_table_name', 'table_function', 'subquery']) {
    const item = expression[key];
    if (isNode(item)) {
      if (typeof item.alias === 'string') return item.alias;
      if (typeof item.name === 'string') return item.name.split('.').at(-1);
    }
  }
  return undefined;
}

function containsQualifiedIdentifier(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsQualifiedIdentifier);
  if (!isNode(value) || value.type === 'Subquery' || value.type === 'SelectWithUnionQuery') return false;
  if (value.type === 'Identifier' && Array.isArray(value.name_parts)) return true;
  return Object.values(value).some(containsQualifiedIdentifier);
}

function lambdaParameters(value: unknown): string[] {
  if (!isNode(value)) return [];
  if (value.type === 'Identifier' && typeof value.name === 'string') return [value.name];
  return Array.isArray(value.arguments) ? value.arguments.flatMap(lambdaParameters) : [];
}

type Constant = string | number | bigint | boolean | null;

function constantValue(value: unknown, parameters: ExplainAstParameters): Constant | undefined {
  if (!isNode(value)) return undefined;
  if (value.type === 'QueryParameter' && typeof value.name === 'string' && typeof value.param_type === 'string') {
    const input = parameters.values.get(value.name);
    if (input === undefined || value.param_type === 'Identifier') return undefined;
    const parsed = parameters.parse(value.name, value.param_type, input).value;
    return parsed === null || typeof parsed === 'string' || typeof parsed === 'number' ||
      typeof parsed === 'bigint' || typeof parsed === 'boolean' ? parsed : undefined;
  }
  if (value.type === 'Literal') {
    if (value.value_type === 'Null') return null;
    if (value.value_type === 'UInt64' || value.value_type === 'Int64') return BigInt(String(value.value));
    if (value.value_type === 'Float64' && typeof value.value === 'number') return value.value;
    if (value.value_type === 'Bool' && typeof value.value === 'boolean') return value.value;
    if (value.value_type === 'String' && typeof value.value === 'string') return value.value;
    return undefined;
  }
  if (value.type !== 'Function' || !Array.isArray(value.arguments)) return undefined;
  if ((value.name === 'in' || value.name === 'notIn') && value.arguments.length === 2) {
    const left = constantValue(value.arguments[0], parameters);
    const right = value.arguments[1];
    if (left === undefined || !isNode(right) || right.type !== 'Literal' ||
        !['Tuple', 'Array'].includes(String(right.value_type)) || !Array.isArray(right.value)) return undefined;
    const members = right.value.map((item) => isNode(item) ? constantValue({ type: 'Literal', ...item }, parameters) : undefined);
    if (members.some((item) => item === undefined)) return undefined;
    const found = left !== null && members.some((item) => item !== null && constantEqual(left, item!));
    return value.name === 'in' ? found : !found;
  }
  const args = value.arguments.map((argument) => constantValue(argument, parameters));
  if (args.some((arg) => arg === undefined)) return undefined;
  const [a, b] = args;
  if (typeof value.name === 'string') {
    const integerCast = /^to(U?Int)(8|16|32|64|128|256)$/i.exec(value.name);
    if (integerCast !== null && args.length === 1) {
      if (a === null) return null;
      if (typeof a !== 'number' && typeof a !== 'bigint' && typeof a !== 'boolean') return undefined;
      if (typeof a === 'number' && !Number.isFinite(a)) return undefined;
      const integer = typeof a === 'bigint' ? a : BigInt(Math.trunc(Number(a)));
      const bits = Number(integerCast[2]);
      return integerCast[1]!.toLowerCase() === 'uint' ? BigInt.asUintN(bits, integer) : BigInt.asIntN(bits, integer);
    }
  }
  switch (value.name) {
    case 'equals': return a === null || b === null ? null : constantEqual(a!, b!);
    case 'notEquals': return a === null || b === null ? null : !constantEqual(a!, b!);
    case 'less': return a === null || b === null ? null : a! < b!;
    case 'lessOrEquals': return a === null || b === null ? null : a! <= b!;
    case 'greater': return a === null || b === null ? null : a! > b!;
    case 'greaterOrEquals': return a === null || b === null ? null : a! >= b!;
    case 'and': return args.some((arg) => arg !== null && !truthy(arg!)) ? false : args.includes(null) ? null : true;
    case 'or': return args.some((arg) => arg !== null && truthy(arg!)) ? true : args.includes(null) ? null : false;
    case 'not': return a === null ? null : !truthy(a!);
    case 'isNull': return a === null;
    case 'isNotNull': return a !== null;
    case 'plus': case 'minus': case 'multiply': {
      if (a === null || b === null) return null;
      if (typeof a === 'bigint' && typeof b === 'bigint') {
        return value.name === 'plus' ? a + b : value.name === 'minus' ? a - b : a * b;
      }
      if ((typeof a !== 'number' && typeof a !== 'bigint') || (typeof b !== 'number' && typeof b !== 'bigint')) return undefined;
      return value.name === 'plus' ? Number(a) + Number(b) : value.name === 'minus' ? Number(a) - Number(b) : Number(a) * Number(b);
    }
    case 'negate': return a === null ? null : typeof a === 'bigint' ? -a : typeof a === 'number' ? -a : undefined;
    default: return undefined;
  }
}

function constantEqual(left: Constant, right: Constant): boolean {
  if ((typeof left === 'number' || typeof left === 'bigint') && (typeof right === 'number' || typeof right === 'bigint')) {
    return left == right;
  }
  return left === right;
}

function truthy(value: Constant): boolean {
  return value !== null && value !== false && value !== 0 && value !== 0n && value !== '';
}

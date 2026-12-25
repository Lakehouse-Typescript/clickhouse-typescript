import { ClickHouseError } from '../error-definitions.js';
import type { Expression } from './ast.js';
import type { SettingValue } from './settings-catalog.js';

/** What the check has to know about a table that a query reads. */
export interface IndexedTable {
  readonly primaryKey: readonly Expression[];
  readonly partitionKey: readonly Expression[];
  readonly skipIndexes: readonly { readonly name: string; readonly expression: Expression }[];
}

export interface IndexUsageTools {
  /** A text that is the same for equal expressions, whether or not they name the table. */
  readonly identity: (expression: Expression) => string;
  readonly isConstant: (expression: Expression) => boolean;
  /** Whether a constant filter lets no row pass. */
  readonly isFalse: (expression: Expression) => boolean;
  readonly name: (expression: Expression) => string;
}

const COMPARISONS: ReadonlySet<string> = new Set([
  '=', '==', '!=', '<>', '<', '<=', '>', '>=', 'BETWEEN', 'NOT BETWEEN', 'LIKE', 'NOT LIKE', 'IS NULL', 'IS NOT NULL', '<=>',
]);
const COMPARISON_FUNCTIONS: ReadonlySet<string> = new Set([
  'equals', 'notequals', 'less', 'lessorequals', 'greater', 'greaterorequals', 'like', 'notlike', 'startswith', 'match', 'has',
  'isnull', 'isnotnull', 'in', 'notin', 'nullin', 'notnullin', 'globalin', 'globalnotin', 'globalnullin', 'globalnotnullin',
  'pointinpolygon', 'isnotdistinctfrom', 'hasany', 'hastoken', 'endswith', 'multisearchany',
]);
const ORDERED_OPERATORS: ReadonlySet<string> = new Set(['+', '-', '*', '/']);
/** Functions that keep the order of their argument, so that a range of results is a range of arguments. */
const ORDERED_FUNCTIONS = new RegExp('^(?:to(?!string(?:cuttozero)?$)\\w+|tostring|_?cast|accuratecast\\w*|parsedatetime\\w*|date_?trunc|add\\w+|subtract\\w+|' +
  'negate|plus|minus|multiply|divide|intdiv(?:orzero)?|abs|floor|ceil(?:ing)?|round\\w*|trunc(?:ate)?|sign|exp\\d*|log\\d*|ln|sqrt|cbrt|' +
  'identity|materialize|tuple|date|timeslot|fromunixtimestamp\\w*|year|month|quarter)$');

/** Whether a filter narrows the values of one of the given key expressions, so that an index on them can skip data. */
export function narrowsKey(filter: Expression, keys: readonly Expression[], tools: IndexUsageTools): boolean {
  const identities = new Set(keys.map(tools.identity));
  const followsKey = (expression: Expression): boolean => {
    if (identities.has(tools.identity(expression))) return true;
    switch (expression.kind) {
      case 'unary': return expression.operator === '-' && followsKey(expression.operand);
      case 'binary': return ORDERED_OPERATORS.has(expression.operator) && (
        followsKey(expression.left) && tools.isConstant(expression.right) || tools.isConstant(expression.left) && followsKey(expression.right));
      case 'function': return ORDERED_FUNCTIONS.test(expression.name.toLowerCase()) && followsOne(expression.arguments);
      default: return false;
    }
  };
  /** Whether one of the expressions follows the key, and the others are constant. */
  const followsOne = (expressions: readonly Expression[]): boolean => {
    const varying = expressions.filter((expression) => !tools.isConstant(expression));
    return varying.length === 1 && followsKey(varying[0]!);
  };
  const narrows = (expression: Expression): boolean => {
    if (tools.isConstant(expression)) return tools.isFalse(expression);
    switch (expression.kind) {
      case 'binary':
        if (expression.operator === 'AND') return narrows(expression.left) || narrows(expression.right);
        if (expression.operator === 'OR') return narrows(expression.left) && narrows(expression.right);
        return COMPARISONS.has(expression.operator) ? followsOne([expression.left, expression.right]) : followsKey(expression);
      case 'unary': return followsOne([expression.operand]) || narrows(expression.operand);
      case 'membership': {
        const operands = expression.operand.kind === 'tuple' ? expression.operand.elements : [expression.operand];
        return operands.some(followsKey) && expression.values.every(tools.isConstant);
      }
      case 'function': {
        const name = expression.name.toLowerCase();
        if (name === 'and') return expression.arguments.some(narrows);
        if (name === 'or') return expression.arguments.every(narrows);
        if (name === 'not') return expression.arguments.every(narrows);
        return COMPARISON_FUNCTIONS.has(name) ? followsOne(expression.arguments) : followsKey(expression);
      }
      default: return followsKey(expression);
    }
  };
  return narrows(filter);
}

/** Whether a query wants an error when it would read a table without the help of an index. */
export function demandsIndex(settings: ReadonlyMap<string, SettingValue> | undefined): settings is ReadonlyMap<string, SettingValue> {
  return settings !== undefined && (settings.get('force_primary_key') === true || settings.get('force_index_by_date') === true ||
    forcedIndexes(settings).length > 0);
}

/**
 * Applies `force_optimize_projection` and `force_optimize_projection_name`. Tables are never read through their projections, but as the rows
 * are the same, only a table without a fitting projection is refused.
 */
export function checkProjectionUsage(settings: ReadonlyMap<string, SettingValue>, projections: readonly string[]): void {
  const isOn = (settings.get('optimize_use_projections') ?? settings.get('allow_experimental_projection_optimization')) !== false;
  if (!isOn) return;
  const name = String(settings.get('force_optimize_projection_name') ?? '');
  if (name !== '' && !projections.includes(name)) {
    throw new ClickHouseError('INCORRECT_DATA', `Projection ${name} is specified in setting force_optimize_projection_name but not used: ` +
      'the projection was not considered by any read.');
  }
  if (settings.get('force_optimize_projection') === true && projections.length === 0) {
    throw new ClickHouseError('PROJECTION_NOT_USED', 'No projection is used when optimize_use_projections = 1 and force_optimize_projection = 1: ' +
      'no projection was considered.');
  }
}

/** Applies `force_primary_key`, `force_index_by_date` and `force_data_skipping_indices` to a table that a query reads. */
export function checkIndexUsage(
  table: IndexedTable, filters: readonly Expression[], settings: ReadonlyMap<string, SettingValue>, tools: IndexUsageTools,
): void {
  const isUsed = (keys: readonly Expression[]): boolean => filters.some((filter) => narrowsKey(filter, keys, tools));
  const { primaryKey, partitionKey } = table;
  const names = (keys: readonly Expression[]): string => keys.map(tools.name).join(', ');
  if (settings.get('force_index_by_date') === true && partitionKey.length > 0 && !isUsed([...partitionKey, ...columnsOf(partitionKey)])) {
    throw new ClickHouseError('INDEX_NOT_USED', `Neither MinMax index by columns (${names(columnsOf(partitionKey))}) nor partition expr ` +
      "is used and setting 'force_index_by_date' is set");
  }
  if (settings.get('force_primary_key') === true && primaryKey.length > 0 && !isUsed(primaryKey)) {
    throw new ClickHouseError('INDEX_NOT_USED', `Primary key (${names(primaryKey)}) is not used and setting 'force_primary_key' is set`);
  }
  for (const name of forcedIndexes(settings)) {
    const index = table.skipIndexes.find((candidate) => candidate.name === name);
    const keys = index === undefined ? [] : index.expression.kind === 'tuple' ? index.expression.elements : [index.expression];
    if (!isUsed([...keys, ...columnsOf(keys)])) {
      throw new ClickHouseError('INDEX_NOT_USED', `Index \`${name}\` is not used and setting 'force_data_skipping_indices' contains it`);
    }
  }
}

function forcedIndexes(settings: ReadonlyMap<string, SettingValue>): readonly string[] {
  const names = settings.get('force_data_skipping_indices') ?? settings.get('force_data_skipping_indexes') ?? '';
  return [...String(names).matchAll(/`((?:[^`\\]|\\.)*)`|[^\s,`]+/g)].map((match) => match[1] ?? match[0]);
}

function columnsOf(expressions: readonly Expression[]): Expression[] {
  const columns = new Map<string, Expression>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (typeof value === 'object' && value !== null) {
      const node = value as Expression;
      if (node.kind === 'identifier') columns.set(node.name, node);
      else Object.values(value).forEach(collect);
    }
  };
  collect(expressions);
  return [...columns.values()];
}

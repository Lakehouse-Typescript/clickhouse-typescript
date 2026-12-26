import { ClickHouseError } from '../error-definitions.js';
import type { Expression, SelectStatement } from './ast.js';
import type { SettingValue } from './settings-catalog.js';

type Call = Extract<Expression, { kind: 'function' | 'windowFunction' }>;

export interface RewriteTools {
  readonly mapChildren: (expression: Expression, map: (child: Expression) => Expression) => Expression;
  /** The name of the engine for an aggregate function, in lower case, or `undefined` if there is no such function. */
  readonly aggregateName: (name: string) => string | undefined;
  /** Whether an aggregate function has a result other than NULL for a group without values. */
  readonly hasDefault: (name: string) => boolean;
}

/** Applies a change to all expressions that belong to a SELECT itself, not to its subqueries. */
export function mapSelectExpressions(statement: SelectStatement, map: (expression: Expression) => Expression): SelectStatement {
  const all = (expressions: readonly Expression[]): Expression[] => expressions.map(map);
  const { prewhere, where, having, qualify, groupingSets, limitBy, windows, arrayJoin } = statement;
  return {
    ...statement,
    items: statement.items.map((item) => ({ ...item, expression: map(item.expression) })),
    joins: statement.joins.map((join) => join.on === undefined ? join : { ...join, on: map(join.on) }),
    groupBy: all(statement.groupBy),
    orderBy: statement.orderBy.map((item) => ({ ...item, expression: map(item.expression) })),
    ...(prewhere === undefined ? {} : { prewhere: map(prewhere) }),
    ...(where === undefined ? {} : { where: map(where) }),
    ...(having === undefined ? {} : { having: map(having) }),
    ...(qualify === undefined ? {} : { qualify: map(qualify) }),
    ...(groupingSets === undefined ? {} : { groupingSets: groupingSets.map(all) }),
    ...(limitBy === undefined ? {} : { limitBy: { ...limitBy, expressions: all(limitBy.expressions) } }),
    ...(arrayJoin === undefined ? {} : { arrayJoin: { ...arrayJoin,
      items: arrayJoin.items.map((item) => ({ ...item, expression: map(item.expression) })) } }),
    ...(windows === undefined ? {} : { windows: windows.map((window) => ({ ...window, partitionBy: all(window.partitionBy),
      orderBy: window.orderBy.map((item) => ({ ...item, expression: map(item.expression) })) })) }),
  };
}

/** Replaces the functions of a SELECT for which a setting chooses another function. */
export function rewriteForSettings(
  statement: SelectStatement, settings: ReadonlyMap<string, SettingValue> | undefined, tools: RewriteTools,
): SelectStatement {
  if (settings === undefined || settings.size === 0) return statement;
  const rewrites = [
    distinctCount(settings, tools),
    settings.get('aggregate_functions_null_for_empty') === true ? nullForEmpty(tools) : undefined,
    settings.get('function_locate_has_mysql_compatible_argument_order') === false ? locateAsPosition : undefined,
  ].filter((rewrite) => rewrite !== undefined);
  if (rewrites.length === 0) return statement;
  const rewrite = (expression: Expression): Expression => {
    const inside = tools.mapChildren(expression, rewrite);
    return inside.kind !== 'function' && inside.kind !== 'windowFunction' ? inside
      : rewrites.reduce((call: Call, change) => change(call) ?? call, inside);
  };
  return mapSelectExpressions(statement, rewrite);
}

/** A call of another function that keeps the name of its column. `written` has the letter case that the function needs. */
function renamed(call: Call, name: string, written?: string): Call {
  const shown = (call.kind === 'function' ? call.displayName : undefined) ?? call.originalName ?? call.name;
  return call.kind === 'function' && written !== undefined ? { ...call, name, originalName: written, displayName: shown }
    : { ...call, name, originalName: written ?? shown };
}

/** `count_distinct_implementation`: the function that stands for `count(DISTINCT x)`. */
function distinctCount(
  settings: ReadonlyMap<string, SettingValue>, tools: RewriteTools,
): ((call: Call) => Call | undefined) | undefined {
  const implementation = String(settings.get('count_distinct_implementation') ?? 'uniqExact');
  const rewriteDistinctIf = settings.get('rewrite_count_distinct_if_with_count_distinct_implementation') === true;
  if (implementation === 'uniqExact' && !rewriteDistinctIf) return undefined;
  return (call) => {
    const shown = (call.originalName ?? call.name).toLowerCase();
    const conditional = shown === 'countifdistinct' || rewriteDistinctIf && shown === 'countdistinctif';
    if (shown !== 'countdistinct' && !conditional) return undefined;
    const name = tools.aggregateName(implementation);
    if (name === undefined) throw new ClickHouseError('UNKNOWN_AGGREGATE_FUNCTION', `Unknown aggregate function ${implementation}`);
    return renamed(call, conditional ? `${name}if` : name);
  };
}

/** `aggregate_functions_null_for_empty`: aggregate functions return NULL for a group without values. */
function nullForEmpty(tools: RewriteTools): (call: Call) => Call | undefined {
  return (call) => {
    const name = call.name.toLowerCase();
    if (tools.aggregateName(name) === undefined || /(?:simplestate|mergestate|stateif)$/.test(name)) return undefined;
    const [, base = name, state = ''] = /^(.*?)(state)?$/.exec(name) ?? [];
    if (base.endsWith('ornull') || tools.hasDefault(base)) return undefined;
    const start = base.endsWith('ordefault') ? base.length - 'ordefault'.length : base.length;
    const written = `${(call.originalName ?? call.name).slice(0, start)}OrNull${state === '' ? '' : 'State'}`;
    const filled = written.toLowerCase();
    return tools.aggregateName(filled) === undefined ? undefined : renamed(call, filled, written);
  };
}

/** `function_locate_has_mysql_compatible_argument_order = 0`: the text comes before the part to look for. */
function locateAsPosition(call: Call): Call | undefined {
  return call.name.toLowerCase() === 'locate' ? renamed(call, 'position') : undefined;
}

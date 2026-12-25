import type { Expression, OrderItem, QuerySetting, SelectItem, SelectStatement } from './ast.js';
import { ClickHouseError } from '../error-definitions.js';
import { parseExpression, parseStatement } from './parser.js';

/** The settings that change which rows and columns a finished query returns, as clauses around it would. */
const RESULT_SETTINGS = ['limit', 'offset', 'page', 'filter', 'order', 'sort', 'select'];

export function hasResultSettings(changes: readonly QuerySetting[] | undefined): boolean {
  return changes?.some((change) => RESULT_SETTINGS.includes(change.name.toLowerCase())) === true;
}

/** The query without these settings of its own, for they are not to be applied once more. */
function withoutResultSettings(statement: SelectStatement): SelectStatement {
  const rest = (settings: readonly QuerySetting[]): readonly QuerySetting[] =>
    settings.filter((setting) => !RESULT_SETTINGS.includes(setting.name.toLowerCase()));
  const { union } = statement;
  const last = union?.at(-1);
  return {
    ...statement,
    ...(statement.settings === undefined ? {} : { settings: rest(statement.settings) }),
    ...(statement.outerSettings === undefined ? {} : { outerSettings: rest(statement.outerSettings) }),
    ...(last === undefined ? {} : { union: [...union!.slice(0, -1), { ...last, query: withoutResultSettings(last.query) }] }),
  };
}

function selectOf(sql: string, setting: string): SelectStatement {
  let statement;
  try {
    statement = parseStatement(sql);
  } catch (error) {
    if (!(error instanceof ClickHouseError)) throw error;
    throw new ClickHouseError(error.errorName, `Syntax error (query construction (\`${setting}\` setting)): ${error.message}`, { cause: error });
  }
  if (statement.kind !== 'select') throw refused(setting);
  return statement;
}

function refused(setting: string): ClickHouseError {
  return new ClickHouseError('SYNTAX_ERROR', `Syntax error (query construction (\`${setting}\` setting)): only expressions are allowed`);
}

/** Reads a list of expressions; a value that brings its own clauses is refused. */
function selectList(text: string): readonly SelectItem[] {
  const query = selectOf(`SELECT ${text}\n`, 'select');
  const { items, kind: _kind, joins, groupBy, orderBy, inlineAliases: _aliases, ...others } = query;
  if (joins.length + groupBy.length + orderBy.length > 0 || Object.values(others).some((value) => value !== undefined)) throw refused('select');
  return items;
}

function orderList(text: string): readonly OrderItem[] {
  const query = selectOf(`SELECT 1 ORDER BY ${text}\n`, 'order');
  const { items: _items, kind: _kind, joins: _joins, groupBy: _groupBy, orderBy, inlineAliases: _aliases, ...others } = query;
  if (Object.values(others).some((value) => value !== undefined)) throw refused('order');
  return orderBy;
}

/** `sort` takes names and positions only, with a sign for the direction: `-b,+a,2`. */
function sortList(text: string): readonly OrderItem[] {
  return orderList(text.split(',').map((part) => {
    const [, sign, name = ''] = /^\s*([+-]?)([\s\S]*?)\s*$/.exec(part)!;
    const wrong = /[^\w.`]/.exec(name);
    if (name === '' || wrong !== null) {
      throw new ClickHouseError('BAD_ARGUMENTS', wrong === null ? 'Empty identifier in `sort` setting' :
        `Invalid character '${wrong[0]}' in identifier '${name}' in \`sort\` setting. Use \`order\` for complex expressions.`);
    }
    return name + (sign === '-' ? ' DESC' : '');
  }).join(', '));
}

const isPlain = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** Puts the settings `limit`, `offset`, `page`, `filter`, `order`, `sort` and `select` as clauses around a query. */
export function applyResultSettings(statement: SelectStatement, settings: ReadonlyMap<string, unknown>): SelectStatement {
  const text = (name: string): string => String(settings.get(name) ?? '').trim();
  const number = (name: string): number => Number(settings.get(name) ?? 0);
  const limit = number('limit');
  const page = number('page');
  let offset = number('offset');
  if (page !== 0) {
    if (offset !== 0) throw new ClickHouseError('BAD_ARGUMENTS', `Setting \`page\` cannot be combined with \`offset\` (got page=${page}, offset=${offset}).`);
    if (limit === 0) throw new ClickHouseError('BAD_ARGUMENTS', `Setting \`page\` requires \`limit\` to be set (got page=${page}, limit=0).`);
    offset = limit * (page - 1);
  }
  const [filter, order, sort, select] = [text('filter'), text('order'), text('sort'), text('select')];
  if (order !== '' && sort !== '') throw new ClickHouseError('BAD_ARGUMENTS', 'Settings `sort` and `order` cannot be specified together.');
  const hasClauses = filter !== '' || order !== '' || sort !== '' || select !== '';
  if (!hasClauses && limit === 0 && offset === 0) return statement;
  const query = withoutResultSettings(statement);
  if (!hasClauses && isPlain(limit) && isPlain(offset) && query.union === undefined && query.unionHead === undefined &&
      query.limitExpression === undefined && query.offsetExpression === undefined && query.limitRange === undefined &&
      query.limitWithTies !== true) {
    const rowsLeft = query.limit === undefined ? Infinity : Math.max(0, query.limit - offset);
    const rows = limit === 0 ? rowsLeft : Math.min(rowsLeft, limit);
    return {
      ...query, ...(rows === Infinity ? {} : { limit: rows }), ...(offset === 0 ? {} : { offset: (query.offset ?? 0) + offset }),
    };
  }
  const { format, ...inner } = query;
  const clauses = selectOf(`SELECT * FROM (SELECT 1)${limit === 0 ? '' : ` LIMIT ${limit}`}${offset === 0 ? '' : ` OFFSET ${offset}`}`, 'limit');
  const where: Expression | undefined = filter === '' ? undefined : parseExpression(filter);
  return {
    ...clauses, subquery: inner,
    ...(select === '' ? {} : { items: selectList(select) }),
    ...(where === undefined ? {} : { where }),
    orderBy: order !== '' ? orderList(order) : sort !== '' ? sortList(sort) : [],
    ...(format === undefined ? {} : { format }),
    settings: [...inner.union?.at(-1)?.query.settings ?? inner.settings ?? [], ...inner.outerSettings ?? []],
  };
}

/** The format that a setting asks for in place of the one that the query names. `format` stands for both directions. */
export function chosenFormat(settings: ReadonlyMap<string, unknown> | undefined, direction: 'input_format' | 'output_format'): string | undefined {
  return String(settings?.get(direction) ?? '') || String(settings?.get('format') ?? '') || undefined;
}

/** Refuses settings that would have to be known before the query, and ways to frame a result that do not exist here. */
export function checkResponseSetting(name: string, value: unknown, isInQuery: boolean): void {
  if (name === 'compression' && isInQuery) {
    throw new ClickHouseError('BAD_ARGUMENTS', "Setting 'compression' shapes the HTTP response body and is consumed before the query is " +
      'executed, so it has no effect when set via an in-query SETTINGS clause. Set it via the `compression` HTTP URL parameter instead.');
  }
  if (name === 'framing_output_format' && value !== '' && value !== 'None') {
    const known = ['None', 'EventStream', 'JSONEachPacketBase64', 'JSONEachPacketString'];
    throw known.includes(String(value)) ? new ClickHouseError('NOT_IMPLEMENTED', `The framing format ${String(value)} is not supported`)
      : new ClickHouseError('UNKNOWN_FORMAT', `Unknown framing format ${String(value)}. Supported framing formats: ${known.join(', ')}.`);
  }
}

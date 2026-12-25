import { ClickHouseError } from '../error-definitions.js';
import { currentQuery, readableQuantity } from './query-control.js';
import { readableSize } from './readable-size.js';
import type { SettingValue } from './settings-catalog.js';

/** The parts of a query whose size a user can limit. */
export type LimitedPart = 'sort' | 'distinct' | 'set' | 'join';

interface PartLimit {
  readonly rows: string;
  readonly bytes: string;
  readonly mode: string;
  readonly label: string;
  readonly error: 'TOO_MANY_ROWS_OR_BYTES' | 'SET_SIZE_LIMIT_EXCEEDED';
}

const PART_LIMITS: Readonly<Record<LimitedPart, PartLimit>> = {
  sort: { rows: 'max_rows_to_sort', bytes: 'max_bytes_to_sort', mode: 'sort_overflow_mode', label: 'result', error: 'TOO_MANY_ROWS_OR_BYTES' },
  distinct: {
    rows: 'max_rows_in_distinct', bytes: 'max_bytes_in_distinct', mode: 'distinct_overflow_mode', label: 'DISTINCT', error: 'SET_SIZE_LIMIT_EXCEEDED',
  },
  set: { rows: 'max_rows_in_set', bytes: 'max_bytes_in_set', mode: 'set_overflow_mode', label: 'IN-set', error: 'SET_SIZE_LIMIT_EXCEEDED' },
  join: { rows: 'max_rows_in_join', bytes: 'max_bytes_in_join', mode: 'join_overflow_mode', label: 'JOIN', error: 'SET_SIZE_LIMIT_EXCEEDED' },
};
const HASH_CELL_BYTES = 8;
const SMALLEST_HASH_TABLE = 256;

/**
 * Checks the size of a sort, a DISTINCT, a set of IN or the right side of a JOIN. With the overflow mode `break` the work ends
 * with the block that reaches the limit, and the number of rows to keep is returned.
 */
export function limitPart(
  part: LimitedPart, rows: number, bytes: () => number, settings: ReadonlyMap<string, SettingValue> | undefined,
): number {
  if (settings === undefined || rows === 0) return rows;
  const limit = PART_LIMITS[part];
  const maxRows = Number(settings.get(limit.rows) ?? 0);
  const maxBytes = Number(settings.get(limit.bytes) ?? 0);
  if (maxRows === 0 && maxBytes === 0) return rows;
  const tooManyRows = maxRows > 0 && rows > maxRows;
  const usedBytes = maxBytes > 0 ? bytes() : 0;
  if (!tooManyRows && usedBytes <= maxBytes) return rows;
  if (settings.get(limit.mode) === 'break') {
    const block = Number(settings.get('max_block_size') ?? 0) || 65_409;
    const limitedRows = tooManyRows ? maxRows : Math.max(1, Math.floor(rows * maxBytes / usedBytes));
    return Math.min(rows, Math.ceil(limitedRows / block) * block);
  }
  throw new ClickHouseError(limit.error, `Limit for ${limit.label} exceeded, ` + (tooManyRows
    ? `max rows: ${readableQuantity(maxRows)}, current rows: ${readableQuantity(rows)}`
    : `max bytes: ${readableSize(maxBytes)}, current bytes: ${readableSize(usedBytes)}`));
}

/** Refuses impossible values of the settings that say when GROUP BY, ORDER BY, DISTINCT and IN use the disk. */
export function checkSpillRatios(parts: readonly string[], settings: ReadonlyMap<string, SettingValue> | undefined): void {
  for (const part of parts) {
    const name = `max_bytes_ratio_before_external_${part}`;
    const ratio = Number(settings?.get(name) ?? 0);
    if (!(ratio >= 0 && ratio < 1)) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Setting ${name} should be >= 0 and < 1 (${ratio.toFixed(3)}).`);
    }
  }
}

/** The size of a hash table, which doubles when it is half full. */
export function hashTableBytes(rows: number): number {
  let cells = SMALLEST_HASH_TABLE;
  while (cells < rows * 2) cells *= 2;
  return cells * HASH_CELL_BYTES;
}

/** Applies `max_columns_to_read` to the columns that a query reads from one table. */
export function checkColumnsToRead(columns: number): void {
  const maximum = Number(currentQuery().settings.get('max_columns_to_read') ?? 0);
  if (maximum > 0 && columns > maximum) {
    throw new ClickHouseError('TOO_MANY_COLUMNS',
      `Limit for number of columns to read exceeded. Requested: ${columns}, maximum: ${maximum}`);
  }
}

/** The settings that limit the text of a query. They only cost time when somebody uses them. */
export function hasSyntaxLimits(settings: ReadonlyMap<string, SettingValue>): boolean {
  return settings.has('max_ast_depth') || settings.has('max_ast_elements');
}

/** Applies `max_ast_depth` and `max_ast_elements` to the lines of EXPLAIN AST, which has one line for every element. */
export function checkSyntaxLimits(tree: readonly string[], settings: ReadonlyMap<string, SettingValue>): void {
  const maxDepth = Number(settings.get('max_ast_depth') ?? 0);
  if (maxDepth > 0) {
    const depth = tree.reduce((deepest, line) => Math.max(deepest, line.length - line.trimStart().length + 1), 0);
    if (depth > maxDepth) throw new ClickHouseError('TOO_DEEP_AST', `AST is too deep. Maximum: ${maxDepth}`);
  }
  const maxElements = Number(settings.get('max_ast_elements') ?? 0);
  if (maxElements > 0 && tree.length > maxElements) {
    throw new ClickHouseError('TOO_BIG_AST', `AST is too big. Maximum: ${maxElements}`);
  }
}

/** Applies `max_query_size`, which a query cannot change for itself, to the text of a query. */
export function checkQueryLength(sql: string, settings: ReadonlyMap<string, SettingValue>): void {
  const maximum = Number(settings.get('max_query_size') ?? 0);
  if (maximum > 0 && sql.length * 3 > maximum && Buffer.byteLength(sql) > maximum) {
    throw new ClickHouseError('SYNTAX_ERROR', 'Max query size exceeded (can be increased with the `max_query_size` setting)');
  }
}

/** Applies `max_subquery_depth` to nested SELECT queries. */
export function checkSubqueryDepth(depth: number, settings: ReadonlyMap<string, SettingValue> | undefined): void {
  const maximum = Number(settings?.get('max_subquery_depth') ?? 0);
  if (maximum > 0 && depth > maximum) throw new ClickHouseError('TOO_DEEP_SUBQUERIES', `Too deep subqueries. Maximum: ${maximum}`);
}

/** Applies the limits for how many queries may run at the same time. */
export function checkSimultaneousQueries(
  queries: readonly { readonly user: string }[], user: string, settings: ReadonlyMap<string, SettingValue>,
): void {
  const all = Number(settings.get('max_concurrent_queries_for_all_users') ?? 0);
  if (all > 0 && queries.length > all) {
    throw new ClickHouseError('TOO_MANY_SIMULTANEOUS_QUERIES',
      `Too many simultaneous queries for all users. Current: ${queries.length - 1}, maximum: ${all}`);
  }
  const own = Number(settings.get('max_concurrent_queries_for_user') ?? 0);
  if (own === 0) return;
  const running = queries.filter((query) => query.user === user).length;
  if (running > own) {
    throw new ClickHouseError('TOO_MANY_SIMULTANEOUS_QUERIES',
      `Too many simultaneous queries for user ${user}. Current: ${running - 1}, maximum: ${own}`);
  }
}

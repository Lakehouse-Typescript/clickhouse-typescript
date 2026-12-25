import { ClickHouseError } from '../error-definitions.js';
import { setTableValueKey } from '../storage/join-table.js';
import type { TableTtl, TtlGroup } from '../storage/table-description.js';
import { groupTtls, type GroupTtl } from '../storage/ttl-groups.js';
import type { ColumnDefinition, ColumnValue, DataType, TableMetadata, TableTtlRule } from '../storage/types.js';
import type { Expression } from './ast.js';
import { expressionText, keyText, quoteName, rawKeyElements } from './definition-text.js';
import { lookupsOf } from './definition-lookups.js';
import type { StatementCursor } from './statement-cursor.js';
import { missingColumns, type ExpressionTools } from './table-definition.js';

type Row = Record<string, ColumnValue>;

const bad = (message: string) => new ClickHouseError('BAD_TTL_EXPRESSION', message);

/** Reads what follows GROUP BY in a TTL rule. */
export function parseTtlGroup(cursor: StatementCursor): Required<Pick<TableTtl, 'action' | 'group'>> {
  const read = (list: boolean): string => {
    const start = cursor.peek().position;
    do cursor.expression(); while (list && cursor.symbol(','));
    return cursor.text(start).trim();
  };
  const by = read(true);
  const set: TtlGroup['set'][number][] = [];
  if (cursor.word('SET')) {
    do {
      const column = cursor.identifier();
      if (!cursor.operator('=')) throw cursor.error('Expected =');
      set.push({ column, expression: read(false) });
    } while (cursor.peek().text === ',' && cursor.peek(2).text === '=' && cursor.symbol(','));
  }
  const values = set.map(({ column, expression }) => `${quoteName(column)} = ${expressionText(expression)}`);
  return { action: `GROUP BY ${groupKeyText(by)}${values.length === 0 ? '' : ' SET ' + values.join(', ')}`, group: { by, set } };
}

function groupKeyText(by: string): string {
  const keys = rawKeyElements(`(${by})`);
  return keys.length === 1 ? keyText(by) : keys.map((key) => expressionText(key.sql)).join(', ');
}

/** The expressions of the key. One tuple stands for its elements. */
function groupKeys(by: string): readonly string[] {
  const keys = rawKeyElements(`(${by})`);
  return (keys.length === 1 ? rawKeyElements(by) : keys).map((key) => key.sql);
}

/** Every expression of a rule, for the check that a table still has the columns that it reads. */
export function ttlGroupExpressions({ by, set }: TtlGroup): readonly string[] {
  return [...groupKeys(by), ...set.flatMap(({ column, expression }) => [quoteName(column), expression])];
}

/** The columns that decide where a row is stored. */
export interface TableKeyTexts {
  readonly primaryKey: string;
  readonly partitionBy: string | undefined;
}

export function checkTtlGroup(
  { by, set }: TtlGroup, { primaryKey, partitionBy }: TableKeyTexts, columns: readonly ColumnDefinition[], types: ReadonlyMap<string, DataType>,
  tools: ExpressionTools,
): void {
  const keys = groupKeys(by).map(expressionText);
  const primary = rawKeyElements(primaryKey).map((key) => expressionText(key.sql));
  const noPrefix = 'TTL Expression GROUP BY key should be a prefix of primary key';
  if (keys.length > primary.length) throw bad(`${noPrefix}.`);
  for (const [index, key] of keys.entries()) {
    if (key !== primary[index]) throw bad(`${noPrefix} ${key} ${primary[index]!}.`);
  }
  const partitionColumns = partitionBy === undefined ? [] : tools.columns(tools.parse(partitionBy), types);
  const assigned = new Set<string>();
  for (const { column, expression: sql } of set) {
    if (assigned.has(column)) throw bad('Multiple aggregations set for one column in TTL Expression.');
    assigned.add(column);
    const definition = columns.find((candidate) => candidate.name === column);
    if (definition === undefined || definition.defaultKind === 'ALIAS' || definition.ephemeral === true) {
      throw new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', `There is no physical column ${column} in table.`);
    }
    const expression = tools.parse(sql);
    if (!tools.hasAggregate(expression)) {
      throw bad(`Invalid expression for assignment of column ${column}. Should contain an aggregate function.`);
    }
    if (tools.hasSubquery(expression) || lookupsOf(sql).length > 0) {
      throw new ClickHouseError('NOT_IMPLEMENTED', `The TTL expression ${expressionText(sql)} cannot read other tables.`);
    }
    const missing = tools.columns(expression, types).filter((name) => !types.has(name));
    if (missing.length > 0) throw missingColumns(missing, missing[0]!, types.keys());
    tools.checkAggregates(expression, types);
    tools.type(expression, types);
    if (partitionColumns.includes(column)) {
      throw new ClickHouseError('NOT_IMPLEMENTED', `A TTL rule with GROUP BY cannot set the column ${column} of the partition key.`);
    }
  }
}

export interface TtlGroupTools {
  readonly parse: (sql: string) => Expression;
  readonly isExpired: (rule: TableTtlRule, columns: readonly ColumnDefinition[], row: Row, now: number) => boolean;
  /** The value of an expression for the rows of a group; `type` is the type to convert it to. */
  readonly evaluate: (expression: Expression, rows: readonly Row[], types: ReadonlyMap<string, DataType>, type?: DataType) => ColumnValue;
  /** Computes the columns that no rule can set. */
  readonly complete: (columns: readonly ColumnDefinition[], row: Row) => void;
}

/**
 * Combines the expired rows of sorted rows. As in ClickHouse, a row that is not expired ends a group, and a column that the rule
 * does not set keeps the value of the first row.
 */
export function groupExpiredRows(metadata: TableMetadata, rows: readonly Row[], now: number, tools: TtlGroupTools): Row[] {
  return groupTtls(metadata).reduce<Row[]>((current, rule) => groupByRule(rule, metadata.columns, current, now, tools), [...rows]);
}

function groupByRule(rule: GroupTtl, columns: readonly ColumnDefinition[], rows: readonly Row[], now: number, tools: TtlGroupTools): Row[] {
  const types = new Map(columns.map((column) => [column.name, column.type]));
  const keys = groupKeys(rule.group.by).map((sql) => tools.parse(sql));
  const values = rule.group.set.map(({ column, expression }) => ({ column, expression: tools.parse(expression), type: types.get(column)! }));
  const result: Row[] = [];
  let group: Row[] = [];
  let groupKey: string | undefined;
  const finish = (): void => {
    if (group.length === 0) return;
    const row = { ...group[0]! };
    for (const { column, expression, type } of values) row[column] = tools.evaluate(expression, group, types, type);
    tools.complete(columns, row);
    result.push(row);
    group = [];
  };
  for (const row of rows) {
    if (!tools.isExpired({ expression: rule.expression }, columns, row, now)) {
      finish();
      result.push(row);
      continue;
    }
    const key = setTableValueKey(keys.map((expression) => tools.evaluate(expression, [row], types)));
    if (key !== groupKey) finish();
    groupKey = key;
    group.push(row);
  }
  finish();
  return result;
}

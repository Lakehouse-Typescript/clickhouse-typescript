import { ClickHouseError } from '../error-definitions.js';
import { enumTypeInfo } from '../storage/enums.js';
import type { ColumnDefinition, DataType, TableEngine, TableMetadata } from '../storage/types.js';
import type { DefinitionCommand } from './alter-commands.js';
import { engineColumns } from './column-rename.js';
import { tableKeys } from './create-table-text.js';
import { expressionText, quoteName, rawKeyElements } from './definition-text.js';
import { checkProjection, storedTypes, type TableBuilderTools, type TableParts } from './table-builder.js';
import type { StorageDeclaration } from './create-table.js';
import { missingColumns, type ExpressionTools } from './table-definition.js';
import { isMergeTreeEngine } from './table-settings.js';
import { ttlGroupExpressions } from './ttl-groups.js';

const forbidden = (message: string) => new ClickHouseError('ALTER_OF_COLUMN_IS_FORBIDDEN', message);
const bad = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message);

type Kind = DefinitionCommand['kind'];

const COMMENTS: readonly Kind[] = ['COMMENT_COLUMN', 'COMMENT_TABLE'];
const COLUMNS: readonly Kind[] = ['ADD_COLUMN', 'MODIFY_COLUMN', 'DROP_COLUMN', ...COMMENTS];
const SUPPORTED: Partial<Record<string, readonly Kind[]>> = {
  Memory: [...COLUMNS, 'RENAME_COLUMN', 'MODIFY_SETTING'], Distributed: [...COLUMNS, 'RENAME_COLUMN'],
  Null: COLUMNS, Merge: COLUMNS, Buffer: COLUMNS, Dictionary: ['COMMENT_TABLE'],
  View: [...COMMENTS, 'MODIFY_SQL_SECURITY'], MaterializedView: ['COMMENT_TABLE', 'MODIFY_QUERY', 'MODIFY_SQL_SECURITY'],
};

/** Throws the error of ClickHouse if tables with an engine do not have a command. */
export function checkAlterSupport(engine: string, kind: Kind): void {
  if (isMergeTreeEngine(engine)) {
    if (kind === 'MODIFY_SQL_SECURITY') {
      throw new ClickHouseError('NOT_IMPLEMENTED', 'ALTER MODIFY SQL SECURITY is not supported by MergeTree engines family.');
    }
    if (kind !== 'MODIFY_QUERY' && kind !== 'MODIFY_REFRESH') return;
  } else if ((SUPPORTED[engine] ?? COMMENTS).includes(kind)) return;
  throw new ClickHouseError('NOT_IMPLEMENTED', `Alter of type '${kind}' is not supported by storage ${engine}.`);
}

/** Replicas agree on the definition of their table, so only the changes that stay on one server are possible. */
export function checkReplicatedAlter(metadata: TableMetadata, commands: readonly DefinitionCommand[]): void {
  if (metadata.engine !== 'ReplicatedMergeTree') return;
  const other = commands.find(({ kind }) => !COMMENTS.includes(kind) && kind !== 'MODIFY_SETTING' && kind !== 'RESET_SETTING');
  if (other !== undefined) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `ALTER TABLE ${other.kind.replaceAll('_', ' ')} needs replicated log coordination for ` +
      `${metadata.database}.${metadata.name}`);
  }
}

interface KeyColumns {
  /** The columns that are elements of a key. */
  readonly sorting: ReadonlySet<string>;
  readonly partition: ReadonlySet<string>;
  /** The columns that a key reads in an expression. */
  readonly inExpressions: ReadonlySet<string>;
}

export function keyColumns(metadata: TableMetadata, tools: ExpressionTools): KeyColumns {
  const keys = tableKeys(metadata);
  const types = storedTypes(metadata.columns);
  const inExpressions = new Set<string>();
  const read = (sql: string | undefined): ReadonlySet<string> => {
    const columns = new Set<string>();
    for (const element of sql === undefined ? [] : rawKeyElements(sql)) {
      const expression = tools.parse(element.sql);
      for (const name of tools.columns(expression, types)) {
        columns.add(name);
        if (expression.kind !== 'identifier') inExpressions.add(name);
      }
    }
    return columns;
  };
  return { sorting: read(keys.orderBy), partition: read(keys.partitionBy), inExpressions };
}

/** Whether the values of a key column keep their order and their representation. */
function isSafeKeyChange(from: DataType, to: DataType): boolean {
  const enums = [enumTypeInfo(from), enumTypeInfo(to)] as const;
  if (enums[0] !== undefined) {
    const [old, next] = enums;
    if (next === undefined) return to === `Int${old.width}`;
    return old.width === next.width && old.values.every((value) => next.byName.get(value.name) === value.value);
  }
  const seconds = (type: DataType) => type === 'UInt32' || /^DateTime(?:\(.*\))?$/.test(type);
  if (seconds(from) && seconds(to)) return true;
  const precision = (type: DataType) => /^DateTime64\((\d+)/.exec(type)?.[1];
  return precision(from) !== undefined && precision(from) === precision(to) ||
    [from, to].every((type) => type === 'Date' || type === 'UInt16');
}

/** Checks that no command removes or changes a column that a key or the engine reads. */
export function checkReadColumns(
  metadata: TableMetadata, commands: readonly DefinitionCommand[], types: ReadonlyMap<string, DataType>, tools: ExpressionTools,
): void {
  const keys = keyColumns(metadata, tools);
  const engine = engineColumns(metadata);
  const old = new Map(metadata.columns.map((column) => [column.name, column.type]));
  for (const command of commands) {
    if (command.kind === 'DROP_COLUMN' || command.kind === 'RENAME_COLUMN') {
      checkRemoval(command.column, command.kind === 'DROP_COLUMN' ? 'DROP' : 'RENAME', keys, engine);
    } else if (command.kind === 'MODIFY_COLUMN') {
      const { name } = command.column;
      const from = old.get(name);
      const to = types.get(name);
      if (from === undefined || to === undefined || from === to) continue;
      if (keys.inExpressions.has(name) || engine.get(name) === 'sign') throw forbidden(`ALTER of key column ${quoteName(name)} is forbidden.`);
      for (const [columns, title, key] of [[keys.partition, 'partition key', 'partition key'], [keys.sorting, 'key', 'primary key']] as const) {
        if (columns.has(name) && !isSafeKeyChange(from, to)) {
          throw forbidden(`ALTER of ${title} column ${quoteName(name)} from type ${from} to type ${to} is not safe because it can change the ` +
            `representation of ${key}.`);
        }
      }
      if (engine.get(name) === 'is_deleted') {
        throw forbidden(`Cannot alter is_deleted column (${name}) to type ${to}, because it must have type .`);
      }
    }
  }
}

export function checkRemoval(name: string, action: 'DROP' | 'RENAME' | 'CLEAR', keys: KeyColumns, engine: ReadonlyMap<string, string>): void {
  if (keys.sorting.has(name) || keys.partition.has(name)) {
    throw forbidden(`Trying to ALTER ${action} key ${quoteName(name)} column which is a part of key expression.`);
  }
  const title = engine.get(name);
  if (title !== undefined && action !== 'CLEAR') throw forbidden(`Trying to ALTER ${action} ${title} (${name}) column.`);
}

/** Expressions that MODIFY ORDER BY adds can only read columns that the same statement adds, so that the rows stay sorted. */
export function checkNewSortingKey(
  oldKey: string, newKey: string, columns: readonly ColumnDefinition[], added: (column: string) => boolean, tools: ExpressionTools,
): void {
  const types = storedTypes(columns);
  const old = rawKeyElements(oldKey).map((element) => expressionText(element.sql));
  let position = 0;
  for (const { sql } of rawKeyElements(newKey)) {
    if (position < old.length && expressionText(sql) === old[position]) {
      position += 1;
      continue;
    }
    for (const name of tools.columns(tools.parse(sql), types)) {
      if (!added(name)) {
        throw bad(`Existing column ${quoteName(name)} is used in the expression that was added to the sorting key. You can add expressions that ` +
          'use only the newly added columns.');
      }
      if (columns.find((column) => column.name === name)?.defaultExpression !== undefined) {
        throw bad(`Newly added column ${quoteName(name)} has a DEFAULT expression, so adding expressions that use it to the sorting key is forbidden.`);
      }
    }
  }
}

const broken = (what: string, error: unknown): unknown => error instanceof ClickHouseError ?
  new ClickHouseError(error.errorName, `Cannot apply ALTER because it breaks ${what}: ${error.message}`) : error;

/** Checks that the indexes, the projections and the TTL of a table can still read their columns. */
export function checkDependants(parts: TableParts, storage: StorageDeclaration, tools: TableBuilderTools): void {
  const types = storedTypes(parts.columns);
  const missing = (sql: string) => {
    const names = tools.columns(tools.parse(sql), types).filter((name) => !types.has(name));
    return names.length === 0 ? undefined : missingColumns(names, expressionText(sql), types.keys());
  };
  for (const index of parts.indexes) {
    const error = missing(index.expressionSql ?? index.expression ?? quoteName(index.column));
    if (error !== undefined) throw broken(`skip index ${index.name}`, error);
  }
  for (const projection of parts.projections) {
    try {
      checkProjection(projection, parts.columns, tools);
    } catch (error) {
      throw broken(`projection ${projection.name}`, error);
    }
  }
  for (const rule of storage.ttl ?? []) {
    const expressions = [rule.expression, ...(rule.condition === undefined ? [] : [rule.condition]), ...(rule.group === undefined ? [] : ttlGroupExpressions(rule.group))];
    const error = expressions.map(missing).find((candidate) => candidate !== undefined);
    if (error !== undefined) throw broken('the TTL of the table', error);
  }
}

/** The parts of a statement that only tables of the MergeTree family can have. */
export function checkMutationSupport(engine: TableEngine | 'View', operation: string): void {
  if (isMergeTreeEngine(engine) || engine === 'Memory') return;
  if (engine === 'Join') {
    if (operation === 'DELETE') return;
    throw new ClickHouseError('NOT_IMPLEMENTED', 'Table engine Join supports only DELETE mutations.');
  }
  throw new ClickHouseError('NOT_IMPLEMENTED', `Table engine ${engine} doesn't support mutations.`);
}

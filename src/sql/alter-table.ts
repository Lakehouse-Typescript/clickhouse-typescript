import { ClickHouseError } from '../error-definitions.js';
import { sizedByNested } from '../storage/nested-columns.js';
import { expressionColumns, isStored, type TableAlteration } from '../storage/table-alteration.js';
import type { ConvertValue } from '../storage/table-partitions.js';
import { isNullableDataType, type ColumnDefinition, type ColumnValue, type DataType, type TableDefinition, type TableMetadata } from '../storage/types.js';
import { checkAlterSupport, checkDependants, checkNewSortingKey, checkReadColumns, checkReplicatedAlter } from './alter-checks.js';
import type { DefinitionCommand } from './alter-commands.js';
import { applyCommand, newDraft, type Draft, type DraftTools } from './alter-draft.js';
import { renameInExpression } from './column-rename.js';
import type { IndexDeclaration } from './create-table.js';
import { skippingIndexDefinitionText } from './create-table-text.js';
import { expressionText, quoteName } from './definition-text.js';
import { buildTable, storedTypes } from './table-builder.js';
import { compileIndex } from './table-definition.js';
import { storageOfTable } from './table-engines.js';
import { isMergeTreeEngine } from './table-settings.js';

type Row = Readonly<Record<string, ColumnValue>>;

export interface AlterTools extends DraftTools {
  parseIndex(sql: string): IndexDeclaration;
  convert(value: ColumnValue, from: DataType, to: DataType): ColumnValue;
  /** The value of a column in a row that has none. */
  defaultValue(columns: readonly ColumnDefinition[], column: string, row: Row): ColumnValue;
  /** The names of the materialized views that read a column of the table. */
  views(column: string): readonly string[];
}

/** Applies the commands of ALTER TABLE that change the definition of a table. */
export function alterDefinition(metadata: TableMetadata, commands: readonly DefinitionCommand[], tools: AlterTools): TableAlteration {
  const { engine } = metadata;
  const draft = newDraft(metadata, tools);
  // As in ClickHouse, errors in the names of columns come before the check of the engine.
  const isLate = ({ kind }: DefinitionCommand) => kind.endsWith('_COLUMN') || kind.endsWith('_TTL') || kind === 'RESET_SETTING' && engine !== 'Memory';
  commands.forEach((command, index) => {
    if (!isLate(command)) checkAlterSupport(engine, command.kind);
    applyCommand(draft, command, commands.slice(index + 1));
  });
  if (draft.columns.length === 0) throw new ClickHouseError('BAD_ARGUMENTS', 'Cannot DROP or CLEAR all columns.');
  for (const { kind } of commands) if (kind.endsWith('_COLUMN')) checkAlterSupport(engine, kind);
  checkReplicatedAlter(metadata, commands);
  return commands.every(({ kind }) => kind === 'COMMENT_COLUMN' || kind === 'COMMENT_TABLE') ? withComments(draft) : changedTable(draft, commands);
}

/** Changes only the comments, which works for all engines. */
function withComments(draft: Draft): TableAlteration {
  const { metadata } = draft;
  const comments = new Map(draft.columns.map((column) => [column.name, column.comment]));
  const { comment: _comment, ...description } = metadata.description ?? {};
  return {
    metadata: {
      ...metadata,
      columns: metadata.columns.map((column) => {
        const { comment: _old, ...plain } = column;
        const comment = comments.get(column.name);
        return comment === undefined ? plain : { ...plain, comment };
      }),
      description: { ...description, ...(draft.comment === undefined || draft.comment === '' ? {} : { comment: draft.comment }) },
    },
    origins: new Map(metadata.columns.map((column) => [column.name, column.name])),
    keptIndexes: draft.keptIndexes, convert: (_column, value) => value,
  };
}

function changedTable(draft: Draft, commands: readonly DefinitionCommand[]): TableAlteration {
  const { metadata, origins } = draft;
  const tools = draft.tools as AlterTools;
  const newTypes = new Map(draft.columns.flatMap((column) => {
    const origin = origins.get(column.name);
    return origin === undefined ? [] : [[origin, column.type] as const];
  }));
  checkReadColumns(metadata, commands, newTypes, tools);
  for (const command of commands) {
    if (command.kind !== 'DROP_COLUMN') continue;
    const views = tools.views(command.column);
    if (views.length > 0) {
      throw new ClickHouseError('ALTER_OF_COLUMN_IS_FORBIDDEN', `Trying to ALTER DROP column ${quoteName(command.column)} which is referenced by ` +
        `materialized view [${views.map((view) => `'${view}'`).join(',')}].`);
    }
  }
  if (isMergeTreeEngine(metadata.engine)) {
    checkDependants(draft, draft.storage, tools);
    checkIndexTypes(draft, tools);
  }
  const old = storageOfTable(metadata);
  const definition = buildTable({
    columns: draft.columns, indexes: draft.indexes, constraints: draft.constraints, projections: draft.projections, storage: draft.storage,
    database: metadata.database, name: metadata.name, fields: old.fields, ...(draft.comment === undefined ? {} : { comment: draft.comment }),
    ...(metadata.description?.uuid === undefined ? {} : { uuid: metadata.description.uuid }),
  }, tools);
  if (commands.some((command) => command.kind === 'MODIFY_ORDER_BY')) {
    checkNewSortingKey(old.storage.orderBy ?? 'tuple()', draft.storage.orderBy!, draft.columns, (name) => !origins.has(name), tools);
  }
  const next = completeMetadata(draft, definition);
  const added = sizedByNested(next.columns, new Set(next.columns.flatMap(({ name }) => origins.has(name) ? [] : [name])));
  return {
    metadata: next, added, changesTtl: commands.some(({ kind }) => kind === 'MODIFY_TTL' || kind === 'REMOVE_TTL'), origins: new Map([...origins, ...hiddenOrigins(draft, next)]), keptIndexes: draft.keptIndexes, convert: converter(draft, next, tools),
  };
}

/** Checks the indexes whose columns get another type. */
function checkIndexTypes(draft: Draft, tools: AlterTools): void {
  const old = new Map(draft.metadata.columns.map((column) => [column.name, column.type]));
  const types = storedTypes(draft.columns);
  for (const index of draft.indexes) {
    const read = index.expression === undefined ? [index.column] : tools.columns(tools.parse(index.expression), types);
    const isChanged = read.some((name) => {
      const origin = draft.origins.get(name);
      return origin !== undefined && old.get(origin) !== types.get(name);
    });
    if (isChanged) compileIndex(tools.parseIndex(skippingIndexDefinitionText(index)), types, tools);
  }
}

/** Adds what only the storage knows and the parts of the description that no command changes. */
function completeMetadata(draft: Draft, definition: TableDefinition): TableMetadata {
  const { metadata } = draft;
  const { engine, settings: oldSettings } = metadata.description ?? {};
  const settings = draft.settingsChanged ? draft.storage.settings : metadata.description === undefined ? draft.storage.settings : oldSettings;
  const { settings: _settings, ...description } = definition.description ?? {};
  return {
    ...definition, formatVersion: 15, engine: metadata.engine, primaryKey: definition.primaryKey ?? definition.orderBy,
    skipIndexes: definition.skipIndexes ?? [], nonReplicatedDeduplicationWindow: definition.nonReplicatedDeduplicationWindow ?? 0,
    ...(definition.nonReplicatedDeduplicationWindow === undefined || definition.nonReplicatedDeduplicationWindow > 0 ? {} :
      { nonReplicatedDeduplicationWindowExplicit: true as const }),
    description: { ...description, ...(engine === undefined ? {} : { engine }), ...(settings === undefined ? {} : { settings }) },
  };
}

/** Finds the hidden columns of key and index expressions that keep their values. */
function hiddenOrigins(draft: Draft, next: TableMetadata): ReadonlyMap<string, string> {
  const { metadata, renames, origins, tools } = draft;
  const types = storedTypes(draft.columns);
  const old = new Map<string, string>();
  const hidden = expressionColumns(metadata);
  for (const column of metadata.columns) {
    if (!hidden.has(column.name) || column.defaultExpression === undefined) continue;
    const sql = renames.reduce((text, rename) => renameInExpression(text, rename.from, rename.to), column.defaultExpression);
    if (!old.has(expressionText(sql))) old.set(expressionText(sql), column.name);
  }
  const result = new Map<string, string>();
  const names = expressionColumns(next);
  for (const column of next.columns) {
    if (!names.has(column.name) || column.defaultExpression === undefined) continue;
    const origin = old.get(expressionText(column.defaultExpression));
    // A dropped column can have come back under the same name.
    if (origin !== undefined && tools.columns(tools.parse(column.defaultExpression), types).every((name) => origins.has(name))) {
      result.set(column.name, origin);
    }
  }
  return result;
}

/** Converts stored values to the types that columns have now. */
export function columnConverter(columns: readonly ColumnDefinition[], tools: Pick<AlterTools, 'convert' | 'defaultValue'>): ConvertValue {
  const definitions = new Map(columns.filter(isStored).map((column) => [column.name, column]));
  return (column, from, value, row) => {
    if (value === null && !isNullableDataType(column.type) && definitions.get(column.name)?.defaultExpression !== undefined) {
      return tools.defaultValue(columns, column.name, row);
    }
    return tools.convert(value, from, column.type);
  };
}

function converter(draft: Draft, next: TableMetadata, tools: AlterTools): TableAlteration['convert'] {
  const old = new Map(draft.metadata.columns.map((column) => [column.name, column.type]));
  const convert = columnConverter(next.columns, tools);
  return (column, value, row) => {
    const from = old.get(draft.origins.get(column.name) ?? '');
    if (from === undefined || from === column.type) return value;
    try {
      return convert(column, from, value, row);
    } catch (error) {
      throw new ClickHouseError('UNFINISHED', `Cannot convert column ${quoteName(column.name)} from type ${from} to type ${column.type}: ` +
        `${error instanceof Error ? error.message : String(error)}. The table was not changed`);
    }
  };
}

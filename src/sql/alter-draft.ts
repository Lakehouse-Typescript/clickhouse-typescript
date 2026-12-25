import { ClickHouseError } from '../error-definitions.js';
import { enumDataType, enumTypeInfo } from '../storage/enums.js';
import type { TableConstraint, TableProjection, TableSetting } from '../storage/table-description.js';
import { isNullableDataType, type ColumnDefinition, type DataType, type MinMaxIndexDefinition, type TableMetadata } from '../storage/types.js';
import type { ColumnProperty, DefinitionCommand, ElementPosition } from './alter-commands.js';
import { renameInTable } from './column-rename.js';
import { columnCodecText, columnDefaultKind } from './create-table-text.js';
import { forceQuoteName, projectionText, quoteName } from './definition-text.js';
import { catalogSetting } from './settings-catalog.js';
import { checkProjection, partsOfTable, type TableBuilderTools, type TableRequest } from './table-builder.js';
import { checkStatistics, compileColumn, compileColumns, compileIndex } from './table-definition.js';
import { storageOfTable } from './table-engines.js';
import { isMergeTreeEngine, tableSettingValue } from './table-settings.js';

const bad = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message);
const illegalColumn = (message: string) => new ClickHouseError('ILLEGAL_COLUMN', message);
const missingColumn = (message: string) => new ClickHouseError('NOT_FOUND_COLUMN_IN_BLOCK', message);
const illegalStatistics = (message: string) => new ClickHouseError('ILLEGAL_STATISTICS', message);

export type DraftTools = TableBuilderTools;

/** The definition of a table while the commands of ALTER TABLE change it. */
export interface Draft {
  readonly metadata: TableMetadata;
  readonly tools: DraftTools;
  columns: readonly ColumnDefinition[];
  indexes: readonly MinMaxIndexDefinition[];
  constraints: readonly TableConstraint[];
  projections: readonly TableProjection[];
  storage: TableRequest['storage'];
  comment: string | undefined;
  settingsChanged: boolean;
  /** The former names of the columns that the table already had. */
  readonly origins: Map<string, string>;
  readonly keptIndexes: Set<string>;
  readonly renames: { readonly from: string; readonly to: string }[];
  readonly modified: Set<string>;
}

export function newDraft(metadata: TableMetadata, tools: DraftTools): Draft {
  const parts = partsOfTable(metadata);
  const { storage } = storageOfTable(metadata);
  return {
    metadata, tools, ...parts, storage: { ...storage, engine: storage.engine! }, comment: metadata.description?.comment, settingsChanged: false,
    origins: new Map(parts.columns.map((column) => [column.name, column.name])), keptIndexes: new Set(parts.indexes.map((index) => index.name)),
    renames: [], modified: new Set(),
  };
}

/** Applies a command. `later` are the commands after it. */
export function applyCommand(draft: Draft, command: DefinitionCommand, later: readonly DefinitionCommand[]): void {
  switch (command.kind) {
    case 'ADD_COLUMN': return addColumn(draft, command);
    case 'DROP_COLUMN': return dropColumn(draft, command.column, command.ifExists);
    case 'RENAME_COLUMN': return renameColumn(draft, command, later);
    case 'MODIFY_COLUMN': return modifyColumn(draft, command);
    case 'COMMENT_COLUMN': {
      if (!draft.columns.some((column) => column.name === command.column)) {
        if (command.ifExists) return;
        throw missingColumn(`Wrong column name. Cannot find column ${quoteName(command.column)} to comment.`);
      }
      draft.columns = draft.columns.map((column) => column.name === command.column ? withComment(column, command.comment) : column);
      return;
    }
    case 'COMMENT_TABLE': draft.comment = command.comment; return;
    case 'MODIFY_ORDER_BY':
      // The primary key does not change, so it has to be written if it was the same as the sorting key.
      draft.storage = { ...draft.storage, orderBy: command.key, primaryKey: draft.storage.primaryKey ?? draft.storage.orderBy ?? 'tuple()' };
      return;
    case 'MODIFY_SAMPLE_BY': draft.storage = { ...draft.storage, sampleBy: command.key }; return;
    case 'REMOVE_SAMPLE_BY': {
      const { sampleBy, ...storage } = draft.storage;
      if (sampleBy === undefined) throw bad("Table doesn't have SAMPLE BY, cannot remove.");
      draft.storage = storage;
      return;
    }
    case 'MODIFY_TTL': draft.storage = { ...draft.storage, ttl: command.rules }; return;
    case 'REMOVE_TTL': {
      const { ttl, ...storage } = draft.storage;
      if (ttl === undefined) throw bad("Table doesn't have any table TTL expression, cannot remove.");
      draft.storage = storage;
      return;
    }
    case 'MODIFY_SETTING': return changeSettings(draft, command.settings, command.resets);
    case 'RESET_SETTING': return changeSettings(draft, [], command.names);
    case 'ADD_INDEX': {
      const { name } = command.index;
      if (draft.indexes.some((index) => index.name === name)) {
        if (command.ifNotExists) return;
        throw illegalColumn(`Cannot add index ${name}: index with this name already exists.`);
      }
      const types = new Map(draft.columns.filter((column) => column.defaultKind !== 'ALIAS').map((column) => [column.name, column.type]));
      draft.indexes = inserted(draft.indexes, compileIndex(command.index, types, draft.tools), command.position, 'index');
      draft.keptIndexes.delete(name);
      return;
    }
    case 'DROP_INDEX':
      draft.indexes = without(draft.indexes, command, 'index');
      draft.keptIndexes.delete(command.name);
      return;
    case 'ADD_CONSTRAINT': {
      const { constraint } = command;
      if (draft.constraints.some((item) => item.name === constraint.name)) {
        if (command.ifNotExists) return;
        throw illegalColumn(`Cannot add constraint ${constraint.name}: constraint with this name already exists.`);
      }
      draft.constraints = [...draft.constraints, constraint];
      return;
    }
    case 'MODIFY_CONSTRAINT': {
      const { constraint } = command;
      if (!draft.constraints.some((item) => item.name === constraint.name)) {
        if (command.ifExists) return;
        throw bad(`Wrong constraint name. Cannot find constraint ${forceQuoteName(constraint.name)} to modify.`);
      }
      draft.constraints = draft.constraints.map((item) => item.name === constraint.name ? constraint : item);
      return;
    }
    case 'DROP_CONSTRAINT': draft.constraints = without(draft.constraints, command, 'constraint'); return;
    case 'ADD_PROJECTION': {
      const { projection } = command;
      if (draft.projections.some((item) => item.name === projection.name)) {
        if (command.ifNotExists) return;
        throw new ClickHouseError('ILLEGAL_PROJECTION', `Cannot add projection ${projection.name}: projection with this name already exists.`);
      }
      checkProjection(projection, draft.columns, draft.tools);
      draft.projections = inserted(draft.projections, projection, command.position, 'projection');
      return;
    }
    case 'MODIFY_PROJECTION': {
      const { projection } = command;
      const old = draft.projections.find((item) => item.name === projection.name);
      if (old === undefined) {
        if (command.ifExists) return;
        throw missingProjection(projection.name);
      }
      if (projectionText(old.query) !== projectionText(projection.query)) {
        throw bad(`Cannot modify projection ${projection.name}: only the WITH SETTINGS clause may be changed, but the projection query differs from ` +
          'the existing one. Use DROP PROJECTION and ADD PROJECTION to change the query.');
      }
      draft.projections = draft.projections.map((item) => item === old ? projection : item);
      return;
    }
    case 'DROP_PROJECTION':
      if (!command.ifExists && !draft.projections.some((item) => item.name === command.name)) throw missingProjection(command.name);
      draft.projections = draft.projections.filter((item) => item.name !== command.name);
      return;
    case 'ADD_STATISTICS': case 'MODIFY_STATISTICS': return addStatistics(draft, command);
    case 'DROP_STATISTICS':
      for (const name of command.columns) {
        const column = draft.columns.find((item) => item.name === name);
        if (column?.statistics === undefined && !command.ifExists) {
          throw illegalStatistics(`Wrong statistics name. Cannot find statistics ${forceQuoteName(name)} to drop.`);
        }
        draft.columns = draft.columns.map((item) => item === column ? withoutProperties(item, 'statistics') : item);
      }
      return;
    default:
      throw new ClickHouseError('NOT_IMPLEMENTED', `Alter of type '${command.kind}' is not supported by storage ${draft.metadata.engine}.`);
  }
}

const missingProjection = (name: string) => new ClickHouseError('NO_SUCH_PROJECTION_IN_TABLE', `There is no projection ${name} in table.`);

function withoutProperties(column: ColumnDefinition, ...properties: readonly (keyof ColumnDefinition)[]): ColumnDefinition {
  return Object.fromEntries(Object.entries(column).filter(([name]) => !properties.includes(name as keyof ColumnDefinition))) as unknown as ColumnDefinition;
}

function withComment(column: ColumnDefinition, comment: string): ColumnDefinition {
  return comment === '' ? withoutProperties(column, 'comment') : { ...column, comment };
}

/** Removes an index or a constraint. */
function without<Item extends { readonly name: string }>(
  items: readonly Item[], { name, ifExists }: { readonly name: string; readonly ifExists: boolean }, title: string,
): readonly Item[] {
  if (!ifExists && !items.some((item) => item.name === name)) {
    throw bad(`Wrong ${title} name. Cannot find ${title} ${forceQuoteName(name)} to drop.`);
  }
  return items.filter((item) => item.name !== name);
}

function inserted<Item extends { readonly name: string }>(
  items: readonly Item[], item: Item, position: ElementPosition | undefined, title: string,
): readonly Item[] {
  if (position === undefined) return [...items, item];
  if (position === 'FIRST') return [item, ...items];
  const index = items.findIndex((candidate) => candidate.name === position.after);
  if (index < 0) throw bad(`Wrong ${title} name. Cannot find ${title} ${forceQuoteName(position.after)} to insert after.`);
  return items.toSpliced(index + 1, 0, item);
}

function insertedColumns(
  columns: readonly ColumnDefinition[], added: readonly ColumnDefinition[], position: ElementPosition | undefined,
): readonly ColumnDefinition[] {
  if (position === undefined) return [...columns, ...added];
  if (position === 'FIRST') return [...added, ...columns];
  // A Nested column consists of several columns.
  const index = columns.findLastIndex((column) => column.name === position.after || column.name.startsWith(position.after + '.'));
  if (index < 0) {
    throw new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', `Wrong column name. Cannot find column ${quoteName(position.after)} to insert after.`);
  }
  return columns.toSpliced(index + 1, 0, ...added);
}

const isPartOf = (column: ColumnDefinition, nested: string) => column.name.startsWith(nested + '.');
const nestedName = (name: string): string | undefined => name.includes('.') ? name.slice(0, name.indexOf('.')) : undefined;

function collationError(command: string): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', `Cannot support collation in ALTER TABLE ... ${command}.`);
}

function addColumn(draft: Draft, command: Extract<DefinitionCommand, { kind: 'ADD_COLUMN' }>): void {
  const { autoIncrement: _ignored, ...column } = command.column;
  if (column.collated === true) throw collationError('ADD COLUMN');
  if (draft.columns.some((other) => other.name === column.name || isPartOf(other, column.name))) {
    if (command.ifNotExists) return;
    throw new ClickHouseError('DUPLICATE_COLUMN', `Cannot add column ${quoteName(column.name)}: column with this name already exists.`);
  }
  if (column.type === undefined && column.nested === undefined) {
    throw bad(`Data type have to be specified for column ${quoteName(column.name)} to add.`);
  }
  const added = compileColumns([column], draft.tools);
  draft.columns = insertedColumns(draft.columns, added, command.position);
}

function dropColumn(draft: Draft, name: string, ifExists: boolean): void {
  const dropped = draft.columns.filter((column) => column.name === name || isPartOf(column, name));
  if (dropped.length === 0) {
    if (ifExists) return;
    throw missingColumn(`Wrong column name. Cannot find column ${quoteName(name)} to drop.`);
  }
  const rest = draft.columns.filter((column) => !dropped.includes(column));
  const types = new Map(draft.columns.map((column) => [column.name, column.type]));
  for (const { name: other, defaultExpression } of rest) {
    if (defaultExpression === undefined) continue;
    const read = draft.tools.columns(draft.tools.parse(defaultExpression), types);
    if (dropped.some((column) => read.includes(column.name))) {
      throw illegalColumn(`Cannot drop column ${quoteName(name)}, because column ${quoteName(other)} depends on it.`);
    }
  }
  draft.columns = rest;
  for (const column of dropped) draft.origins.delete(column.name);
}

function renameColumn(draft: Draft, command: Extract<DefinitionCommand, { kind: 'RENAME_COLUMN' }>, later: readonly DefinitionCommand[]): void {
  const { column: from, newName: to } = command;
  for (const next of later) {
    if (next.kind !== 'RENAME_COLUMN') continue;
    if (next.column === to) {
      throw new ClickHouseError('NOT_IMPLEMENTED', "Transitive renames in a single ALTER query are not allowed (don't make sense).");
    }
    if (next.column === from) throw bad(`Cannot rename column '${quoteName(from)}' to two different names in a single ALTER query.`);
  }
  const has = (name: string) => draft.columns.some((column) => column.name === name);
  if (!has(from)) {
    if (draft.columns.some((column) => isPartOf(column, from))) throw new ClickHouseError('NOT_IMPLEMENTED', 'Cannot rename whole Nested struct.');
    if (command.ifExists) return;
    throw missingColumn(`Wrong column name. Cannot find column ${quoteName(from)} to rename.`);
  }
  if (has(to)) {
    throw new ClickHouseError('DUPLICATE_COLUMN', `Cannot rename to ${quoteName(to)}: column with this name already exists.`);
  }
  if (draft.modified.has(from)) throw renamedAndModified(from);
  if (nestedName(from) !== nestedName(to)) {
    throw nestedName(from) !== undefined && nestedName(to) !== undefined ? bad('Cannot rename column from one nested name to another.') :
      bad('Cannot rename column from nested struct to normal column and vice versa.');
  }
  const { parts, storage } = renameInTable(draft, draft.storage, from, to);
  Object.assign(draft, { columns: parts.columns, indexes: parts.indexes, constraints: parts.constraints });
  draft.storage = { ...storage, engine: draft.storage.engine };
  const origin = draft.origins.get(from);
  draft.origins.delete(from);
  if (origin !== undefined) draft.origins.set(to, origin);
  draft.renames.push({ from, to });
}

const renamedAndModified = (name: string) =>
  new ClickHouseError('NOT_IMPLEMENTED', `Cannot rename and modify the same column ${quoteName(name)} in a single ALTER query.`);

function modifyColumn(draft: Draft, command: Extract<DefinitionCommand, { kind: 'MODIFY_COLUMN' }>): void {
  const { name } = command.column;
  const old = draft.columns.find((column) => column.name === name);
  if (old === undefined) {
    if (command.ifExists) return;
    throw missingColumn(`Wrong column. Cannot find column ${quoteName(name)} to modify.`);
  }
  if (draft.renames.some((rename) => rename.from === name || rename.to === name)) throw renamedAndModified(name);
  draft.modified.add(name);
  const next = modifiedColumn(draft, old, command);
  if (old.defaultExpression !== next.defaultExpression || old.defaultKind !== next.defaultKind) forgetIndexes(draft);
  draft.columns = draft.columns.map((column) => column === old ? next : column);
  const { position } = command;
  if (position !== undefined && (position === 'FIRST' || position.after !== next.name)) {
    draft.columns = insertedColumns(draft.columns.filter((column) => column !== next), [next], position);
  }
}

/** Parts without a column take its values from the default expression, so indexes built from an older expression can be wrong. */
function forgetIndexes(draft: Draft): void {
  const computed = new Set(draft.columns.filter((column) => column.defaultExpression !== undefined).map((column) => column.name));
  const types = new Map(draft.columns.map((column) => [column.name, column.type]));
  for (const index of draft.indexes) {
    const read = index.expression === undefined ? [index.column] : draft.tools.columns(draft.tools.parse(index.expression), types);
    if (read.some((column) => computed.has(column))) draft.keptIndexes.delete(index.name);
  }
}

function modifiedColumn(draft: Draft, old: ColumnDefinition, command: Extract<DefinitionCommand, { kind: 'MODIFY_COLUMN' }>): ColumnDefinition {
  const { column: given } = command;
  if (command.remove !== undefined) return withoutProperty(old, command.remove);
  if (command.changedSettings !== undefined || command.resetSettings !== undefined) {
    const settings = changedList(old.settings ?? [], command.changedSettings ?? [], command.resetSettings ?? []);
    return settings.length === 0 ? withoutProperties(old, 'settings') : { ...old, settings };
  }
  if (command.enumValues !== undefined) return { ...old, type: extendedEnum(old, command.enumValues) };
  if (given.collated === true) throw collationError('MODIFY COLUMN');
  const types = new Map(draft.columns.map((column) => [column.name, column.type]));
  const next = compileColumn({ ...given, type: given.type ?? old.type }, types, draft.tools);
  if (given.type !== undefined) draft.tools.checkType(next.type);
  if (isNullableDataType(old.type) && !isNullableDataType(next.type) && given.type !== undefined && given.defaultExpression === undefined &&
      old.defaultKind !== 'ALIAS' && !/^(?:LowCardinality\(Nullable|Variant|Dynamic)/.test(next.type)) {
    throw bad(`Cannot convert column '${old.name}' from nullable type ${old.type} to non-nullable type ${next.type}. Please specify \`DEFAULT\` ` +
      'expression in ALTER MODIFY COLUMN statement.');
  }
  // What the command does not say stays as it is.
  const kept = given.defaultKind === undefined ? old : withoutProperties(old, 'defaultKind', 'defaultExpression', 'ephemeral');
  const changed = { ...kept, ...next };
  return given.comment === undefined ? changed : withComment(changed, given.comment);
}

function withoutProperty(column: ColumnDefinition, property: ColumnProperty): ColumnDefinition {
  const kinds: readonly ColumnProperty[] = ['DEFAULT', 'MATERIALIZED', 'ALIAS', 'EPHEMERAL'];
  const has = kinds.includes(property) ? columnDefaultKind(column) === property : property === 'COMMENT' ? (column.comment ?? '') !== '' :
    property === 'CODEC' ? columnCodecText(column) !== '' : property === 'TTL' ? column.ttlExpression !== undefined : true;
  if (!has) throw bad(`Column ${quoteName(column.name)} doesn't have ${property}, cannot remove it.`);
  if (kinds.includes(property)) return withoutProperties(column, 'defaultKind', 'defaultExpression', 'ephemeral');
  return property === 'COMMENT' ? withoutProperties(column, 'comment') : property === 'CODEC' ? withoutProperties(column, 'codec', 'codecText', 'codecExplicit') :
    property === 'TTL' ? withoutProperties(column, 'ttlExpression') : withoutProperties(column, 'settings');
}

function extendedEnum(column: ColumnDefinition, added: readonly { readonly name: string; readonly value?: number }[]): DataType {
  const info = enumTypeInfo(column.type);
  if (info === undefined) throw illegalColumn(`Cannot ADD ENUM VALUES to column ${column.name}.`);
  const values = new Map(info.values.map((item) => [item.name, item.value]));
  for (const item of added) {
    const old = values.get(item.name);
    const value = item.value ?? old ?? Math.max(...values.values()) + 1;
    if (old !== undefined && old !== value) throw bad(`Enum element '${item.name}' has old value ${old}, but new value is ${value}.`);
    values.set(item.name, value);
  }
  const all = [...values].map(([name, value]) => ({ name, value }));
  const limit = 2 ** (info.width - 1);
  if (all.some(({ value }) => value < -limit || value >= limit)) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `A value of ADD ENUM VALUES does not fit into the type ${info.name}. Change the type of the column`);
  }
  if (new Set(values.values()).size !== values.size) throw bad(`Two elements of the enum of column ${column.name} have the same value.`);
  return enumDataType(info.name, all);
}

const STATISTICS: ReadonlyMap<string, string> = new Map([
  ['tdigest', 'TDigest'], ['uniq', 'Uniq'], ['countmin', 'CountMin'], ['minmax', 'MinMax'], ['basic', 'Basic'], ['uniq_v2', 'UniqV2'],
]);

function addStatistics(draft: Draft, command: Extract<DefinitionCommand, { kind: 'ADD_STATISTICS' | 'MODIFY_STATISTICS' }>): void {
  const isNew = command.kind === 'ADD_STATISTICS';
  const added = command.types.map((type) => type.toLowerCase());
  for (const name of command.columns) {
    const column = draft.columns.find((item) => item.name === name);
    if (column === undefined) {
      checkStatistics(command.types, 'UInt8');
      throw illegalStatistics(`Cannot ${isNew ? 'add' : 'modify'} statistics for column ${name}: this column is not found.`);
    }
    checkStatistics(command.types, column.type);
    const old = isNew ? column.statistics?.split(', ') ?? [] : [];
    const duplicate = added.find((type) => old.includes(type));
    if (duplicate !== undefined && !command.ifNotExists) {
      throw illegalStatistics(`Statistics type name ${STATISTICS.get(duplicate)!} has existed in column ${name}.`);
    }
    const statistics = [...STATISTICS.keys()].filter((type) => old.includes(type) || added.includes(type)).join(', ');
    draft.columns = draft.columns.map((item) => item === column ? { ...item, statistics } : item);
  }
}

/** The settings of MergeTree tables that cannot change after the table was created. */
const READONLY_SETTINGS = new Set([
  'add_minmax_index_for_block_number_column', 'add_minmax_index_for_block_offset_column', 'add_minmax_index_for_numeric_columns',
  'add_minmax_index_for_string_columns', 'add_minmax_index_for_temporal_columns', 'allow_tuple_element_aggregation',
  'enable_mixed_granularity_parts', 'index_granularity', 'index_granularity_bytes', 'share_nested_offsets', 'table_disk',
]);

function changedList(old: readonly TableSetting[], changes: readonly TableSetting[], resets: readonly string[]): readonly TableSetting[] {
  const settings = new Map(old.map((setting) => [setting.name, setting]));
  for (const setting of changes) settings.set(setting.name, setting);
  for (const name of resets) settings.delete(name);
  return [...settings.values()];
}

function changeSettings(draft: Draft, changes: readonly TableSetting[], resets: readonly string[]): void {
  const { engine } = draft.metadata;
  const mergeTree = isMergeTreeEngine(engine);
  if (!mergeTree && engine !== 'Memory') throw bad("Cannot alter settings, because table engine doesn't support settings changes.");
  const settings = draft.storage.settings ?? [];
  if (mergeTree) {
    for (const change of changes) {
      if (catalogSetting('mergeTree', change.name) === undefined) throw new ClickHouseError('UNKNOWN_SETTING', `Unknown setting '${change.name}'.`);
      if (!READONLY_SETTINGS.has(change.name)) continue;
      const old = settings.find((setting) => setting.name === change.name);
      if (old === undefined || String(tableSettingValue(old)) !== String(tableSettingValue(change))) throw readonlySetting(change.name, engine);
    }
    for (const name of resets) {
      if (catalogSetting('mergeTree', name) === undefined) {
        throw bad(`Cannot reset setting '${name}' because it doesn't exist for MergeTree engines family.`);
      }
      if (READONLY_SETTINGS.has(name) && settings.some((setting) => setting.name === name)) throw readonlySetting(name, engine);
    }
  } else {
    const unknown = changes.find((change) => !/^(?:compress|(?:min|max)_(?:rows|bytes)_to_keep)$/.test(change.name));
    if (unknown !== undefined) throw new ClickHouseError('UNKNOWN_SETTING', `Unknown setting '${unknown.name}'.`);
  }
  draft.storage = { ...draft.storage, settings: changedList(settings, changes, resets) };
  draft.settingsChanged = true;
}

const readonlySetting = (name: string, engine: string) =>
  new ClickHouseError('READONLY_SETTING', `Setting '${name}' is readonly for storage '${engine}'.`);

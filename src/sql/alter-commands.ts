import { ClickHouseError } from '../error-definitions.js';
import type { TableConstraint, TableProjection, TableSetting, TableTtl } from '../storage/table-description.js';
import type { PartitionValue } from '../storage/types.js';
import type { SelectStatement } from './ast.js';
import {
  checkColumnSettings, matchesWord, parseCluster, parseColumnDeclaration, parseColumnProperties, parseConstraint, parseIndexDeclaration, parseKey,
  parseProjection, parseTableTtl, type ColumnDeclaration, type IndexDeclaration,
} from './create-table.js';
import { parseSecurity, type ViewSecurity } from './create-view.js';
import { parseRefresh, type RefreshClause } from './refresh-schedule.js';
import type { QualifiedName, StatementCursor } from './statement-cursor.js';
import { parseTableSetting, parseTableSettings } from './table-settings.js';

/** Where a new column, index or projection goes. */
export type ElementPosition = 'FIRST' | { readonly after: string };

export interface PartitionReference {
  /** Absent for PARTITION ALL. */
  readonly value?: PartitionValue;
  /** Whether the value is the ID of the partition. */
  readonly byId?: true;
  /** The text from the word PARTITION on. */
  readonly sql: string;
}

export type ColumnProperty = 'DEFAULT' | 'MATERIALIZED' | 'ALIAS' | 'EPHEMERAL' | 'COMMENT' | 'CODEC' | 'TTL' | 'SETTINGS';

/** A command that changes the definition of a table. The kinds are the names that ClickHouse uses in messages. */
export type DefinitionCommand =
  | { readonly kind: 'ADD_COLUMN'; readonly column: ColumnDeclaration; readonly ifNotExists: boolean; readonly position?: ElementPosition }
  | { readonly kind: 'DROP_COLUMN'; readonly column: string; readonly ifExists: boolean }
  | { readonly kind: 'RENAME_COLUMN'; readonly column: string; readonly newName: string; readonly ifExists: boolean }
  | { readonly kind: 'MODIFY_COLUMN'; readonly column: ColumnDeclaration; readonly ifExists: boolean; readonly position?: ElementPosition;
      readonly remove?: ColumnProperty; readonly changedSettings?: readonly TableSetting[]; readonly resetSettings?: readonly string[];
      readonly enumValues?: readonly { readonly name: string; readonly value?: number }[] }
  | { readonly kind: 'COMMENT_COLUMN'; readonly column: string; readonly comment: string; readonly ifExists: boolean }
  | { readonly kind: 'COMMENT_TABLE'; readonly comment: string }
  | { readonly kind: 'MODIFY_ORDER_BY'; readonly key: string }
  | { readonly kind: 'MODIFY_SAMPLE_BY'; readonly key: string }
  | { readonly kind: 'REMOVE_SAMPLE_BY' }
  | { readonly kind: 'ADD_INDEX'; readonly index: IndexDeclaration; readonly ifNotExists: boolean; readonly position?: ElementPosition }
  | { readonly kind: 'DROP_INDEX' | 'DROP_CONSTRAINT' | 'DROP_PROJECTION'; readonly name: string; readonly ifExists: boolean }
  | { readonly kind: 'ADD_CONSTRAINT'; readonly constraint: TableConstraint; readonly ifNotExists: boolean }
  | { readonly kind: 'MODIFY_CONSTRAINT'; readonly constraint: TableConstraint; readonly ifExists: boolean }
  | { readonly kind: 'ADD_PROJECTION'; readonly projection: TableProjection; readonly ifNotExists: boolean; readonly position?: ElementPosition }
  | { readonly kind: 'MODIFY_PROJECTION'; readonly projection: TableProjection; readonly ifExists: boolean }
  | { readonly kind: 'ADD_STATISTICS' | 'MODIFY_STATISTICS'; readonly columns: readonly string[]; readonly types: readonly string[];
      readonly ifNotExists: boolean }
  | { readonly kind: 'DROP_STATISTICS'; readonly columns: readonly string[]; readonly ifExists: boolean }
  | { readonly kind: 'MODIFY_TTL'; readonly rules: readonly TableTtl[] }
  | { readonly kind: 'REMOVE_TTL' }
  | { readonly kind: 'MODIFY_SETTING'; readonly settings: readonly TableSetting[]; readonly resets: readonly string[] }
  | { readonly kind: 'RESET_SETTING'; readonly names: readonly string[] }
  | { readonly kind: 'MODIFY_QUERY'; readonly query: SelectStatement; readonly sql: string }
  | { readonly kind: 'MODIFY_REFRESH'; readonly refresh: RefreshClause }
  | { readonly kind: 'MODIFY_SQL_SECURITY'; readonly security: ViewSecurity };

/** A command that rewrites rows. */
export type RowsCommand =
  /** The text is a command that the server can run later. */
  | { readonly kind: 'UPDATE' | 'DELETE'; readonly sql: string; readonly partition?: PartitionReference }
  | { readonly kind: 'CLEAR_COLUMN' | 'MATERIALIZE_COLUMN' | 'CLEAR_INDEX' | 'MATERIALIZE_INDEX' | 'CLEAR_PROJECTION' | 'MATERIALIZE_PROJECTION';
      readonly name: string; readonly ifExists: boolean; readonly partition?: PartitionReference }
  | { readonly kind: 'CLEAR_STATISTICS' | 'MATERIALIZE_STATISTICS'; readonly columns: readonly string[]; readonly ifExists: boolean;
      readonly partition?: PartitionReference }
  | { readonly kind: 'MATERIALIZE_TTL' | 'APPLY_DELETED_MASK'; readonly partition?: PartitionReference };

/** A part or the parts of a partition. */
export type PartsReference = { readonly part: string } | { readonly partition: PartitionReference };

/** A command that moves, removes or copies whole parts. */
export type PartitionCommand =
  | { readonly kind: 'DROP' | 'DETACH' | 'ATTACH' | 'DROP_DETACHED'; readonly parts: PartsReference }
  | { readonly kind: 'ATTACH_FROM' | 'REPLACE_FROM' | 'MOVE_TO_TABLE'; readonly partition: PartitionReference; readonly table: QualifiedName }
  | { readonly kind: 'MOVE_TO_DISK' | 'MOVE_TO_VOLUME'; readonly parts: PartsReference; readonly target: string }
  | { readonly kind: 'FREEZE' | 'UNFREEZE'; readonly partition?: PartitionReference; readonly name?: string }
  | { readonly kind: 'FORGET'; readonly partition: PartitionReference }
  | { readonly kind: 'FETCH' | 'MOVE_TO_SHARD' };

export type AlterCommand =
  | { readonly group: 'definition'; readonly command: DefinitionCommand }
  | { readonly group: 'rows'; readonly command: RowsCommand }
  | { readonly group: 'partition'; readonly command: PartitionCommand };

export interface AlterTableStatement {
  readonly kind: 'alterTable';
  readonly database?: string;
  readonly name: string;
  readonly temporary?: true;
  readonly onClusterName?: string;
  readonly commands: readonly AlterCommand[];
  /** The text of the commands. */
  readonly commandsSql: string;
}

const definition = (command: DefinitionCommand): AlterCommand => ({ group: 'definition', command });
const rows = (command: RowsCommand): AlterCommand => ({ group: 'rows', command });
const partitionCommand = (command: PartitionCommand): AlterCommand => ({ group: 'partition', command });

const ifExists = (cursor: StatementCursor) => cursor.words('IF', 'EXISTS');
const ifNotExists = (cursor: StatementCursor) => cursor.words('IF', 'NOT', 'EXISTS');

/** Reads the statement after ALTER [TEMPORARY] TABLE. */
export function parseAlterTable(cursor: StatementCursor, temporary: boolean): AlterTableStatement {
  const target = cursor.qualifiedName();
  const onClusterName = parseCluster(cursor);
  const commands: AlterCommand[] = [];
  const start = cursor.peek().position;
  do {
    const inParentheses = cursor.symbol('(');
    commands.push(parseCommand(cursor));
    if (inParentheses) cursor.expectSymbol(')');
  } while (cursor.symbol(','));
  return {
    kind: 'alterTable', ...target, ...(temporary ? { temporary } : {}), ...(onClusterName === undefined ? {} : { onClusterName }), commands,
    commandsSql: cursor.text(start),
  };
}

/** Names of columns can have several parts, such as `n.a`. */
function columnName(cursor: StatementCursor): string {
  let name = cursor.identifier();
  while (cursor.symbol('.')) name += '.' + cursor.identifier();
  return name;
}

function parsePosition(cursor: StatementCursor): { readonly position?: ElementPosition } {
  if (cursor.word('FIRST')) return { position: 'FIRST' };
  return cursor.word('AFTER') ? { position: { after: columnName(cursor) } } : {};
}

export function parsePartition(cursor: StatementCursor): PartitionReference {
  const start = cursor.peek().position;
  cursor.expectWord('PARTITION');
  if (cursor.word('ALL')) return { sql: cursor.text(start) };
  if (cursor.word('ID')) return { value: cursor.string(), byId: true, sql: cursor.text(start) };
  return { value: cursor.partition(), sql: cursor.text(start) };
}

export function parseInPartition(cursor: StatementCursor): { readonly partition?: PartitionReference } {
  return cursor.word('IN') ? { partition: parsePartition(cursor) } : {};
}

function parseParts(cursor: StatementCursor): PartsReference {
  return cursor.word('PART') ? { part: cursor.string() } : { partition: parsePartition(cursor) };
}

function parseColumnList(cursor: StatementCursor): readonly string[] {
  const names = [columnName(cursor)];
  // A comma can also start the next command.
  while (cursor.peek(1).kind !== 'eof' && !startsCommand(cursor) && cursor.symbol(',')) names.push(columnName(cursor));
  return names;
}

const COMMAND_WORDS = ['ADD', 'DROP', 'CLEAR', 'MATERIALIZE', 'RENAME', 'MODIFY', 'ALTER', 'REMOVE', 'RESET', 'COMMENT', 'DETACH', 'ATTACH', 'REPLACE',
  'MOVE', 'FREEZE', 'UNFREEZE', 'FETCH', 'FORGET', 'UPDATE', 'DELETE', 'APPLY'];

function startsCommand(cursor: StatementCursor): boolean {
  const token = cursor.peek(1);
  return token.kind === 'word' && COMMAND_WORDS.includes(token.text.toUpperCase()) && cursor.peek(2).kind === 'word';
}

function parseCommand(cursor: StatementCursor): AlterCommand {
  const start = cursor.peek().position;
  if (cursor.word('ADD')) return definition(parseAdd(cursor));
  if (cursor.word('DROP')) return parseDrop(cursor);
  if (cursor.word('CLEAR')) return rows(parseRowsCommand(cursor, 'CLEAR'));
  if (cursor.word('MATERIALIZE')) {
    if (cursor.word('TTL')) return rows({ kind: 'MATERIALIZE_TTL', ...parseInPartition(cursor) });
    return rows(parseRowsCommand(cursor, 'MATERIALIZE'));
  }
  if (cursor.words('RENAME', 'COLUMN')) {
    const exists = ifExists(cursor);
    const column = columnName(cursor);
    cursor.expectWord('TO');
    return definition({ kind: 'RENAME_COLUMN', column, newName: columnName(cursor), ifExists: exists });
  }
  if (cursor.word('MODIFY')) return definition(parseModify(cursor));
  if (cursor.words('ALTER', 'COLUMN')) return definition(parseModifyColumn(cursor, true));
  if (cursor.word('REMOVE')) {
    if (cursor.word('TTL')) return definition({ kind: 'REMOVE_TTL' });
    cursor.expectWord('SAMPLE');
    cursor.expectWord('BY');
    return definition({ kind: 'REMOVE_SAMPLE_BY' });
  }
  if (cursor.words('RESET', 'SETTING')) return definition({ kind: 'RESET_SETTING', names: parseNames(cursor) });
  if (cursor.words('COMMENT', 'COLUMN')) {
    return definition({ kind: 'COMMENT_COLUMN', ifExists: ifExists(cursor), column: columnName(cursor), comment: cursor.string() });
  }
  if (matchesWord(cursor, 'UPDATE', 'DELETE')) {
    const kind = cursor.word('UPDATE') ? 'UPDATE' : 'DELETE';
    if (kind === 'DELETE') cursor.expectWord('DELETE');
    const partition = cursor.mutation(kind === 'UPDATE');
    return rows({ kind, sql: cursor.text(start).trim(), ...(partition === undefined ? {} : { partition }) });
  }
  if (cursor.words('APPLY', 'DELETED', 'MASK')) return rows({ kind: 'APPLY_DELETED_MASK', ...parseInPartition(cursor) });
  const parts = parsePartitionCommand(cursor);
  if (parts === undefined) {
    throw cursor.error('Expected one of: ADD, DROP, CLEAR, MATERIALIZE, RENAME COLUMN, MODIFY, ALTER COLUMN, REMOVE, RESET SETTING, COMMENT COLUMN, ' +
      'UPDATE, DELETE, APPLY DELETED MASK, DETACH, ATTACH, REPLACE PARTITION, MOVE, FREEZE, UNFREEZE, FETCH, FORGET PARTITION');
  }
  return partitionCommand(parts);
}

function parseNames(cursor: StatementCursor): readonly string[] {
  const names = [cursor.identifier()];
  while (cursor.symbol(',')) names.push(cursor.identifier());
  return names;
}

function parseAdd(cursor: StatementCursor): DefinitionCommand {
  if (cursor.word('INDEX')) {
    const missing = ifNotExists(cursor);
    return { kind: 'ADD_INDEX', ifNotExists: missing, index: parseIndexDeclaration(cursor), ...parsePosition(cursor) };
  }
  if (cursor.word('CONSTRAINT')) return { kind: 'ADD_CONSTRAINT', ifNotExists: ifNotExists(cursor), constraint: parseConstraint(cursor) };
  if (cursor.word('PROJECTION')) {
    return { kind: 'ADD_PROJECTION', ifNotExists: ifNotExists(cursor), projection: parseProjection(cursor), ...parsePosition(cursor) };
  }
  if (cursor.word('STATISTICS')) return { kind: 'ADD_STATISTICS', ifNotExists: ifNotExists(cursor), ...parseStatistics(cursor) };
  cursor.expectWord('COLUMN');
  return { kind: 'ADD_COLUMN', ifNotExists: ifNotExists(cursor), column: parseColumnDeclaration(cursor), ...parsePosition(cursor) };
}

function parseStatistics(cursor: StatementCursor): { readonly columns: readonly string[]; readonly types: readonly string[] } {
  const columns = parseColumnList(cursor);
  cursor.expectWord('TYPE');
  return { columns, types: parseColumnList(cursor) };
}

function parseDrop(cursor: StatementCursor): AlterCommand {
  if (cursor.word('COLUMN')) return definition({ kind: 'DROP_COLUMN', ifExists: ifExists(cursor), column: columnName(cursor) });
  if (cursor.word('INDEX')) return definition({ kind: 'DROP_INDEX', ifExists: ifExists(cursor), name: cursor.identifier() });
  if (cursor.word('CONSTRAINT')) return definition({ kind: 'DROP_CONSTRAINT', ifExists: ifExists(cursor), name: cursor.identifier() });
  if (cursor.word('PROJECTION')) return definition({ kind: 'DROP_PROJECTION', ifExists: ifExists(cursor), name: cursor.identifier() });
  if (cursor.word('STATISTICS')) return definition({ kind: 'DROP_STATISTICS', ifExists: ifExists(cursor), columns: parseColumnList(cursor) });
  if (cursor.word('DETACHED')) return partitionCommand({ kind: 'DROP_DETACHED', parts: parseParts(cursor) });
  return partitionCommand({ kind: 'DROP', parts: parseParts(cursor) });
}

function parseRowsCommand(cursor: StatementCursor, action: 'CLEAR' | 'MATERIALIZE'): RowsCommand {
  if (cursor.word('STATISTICS')) {
    const exists = ifExists(cursor);
    if (action === 'MATERIALIZE' && cursor.word('ALL')) return { kind: 'MATERIALIZE_STATISTICS', columns: [], ifExists: exists };
    return { kind: `${action}_STATISTICS`, ifExists: exists, columns: parseColumnList(cursor), ...parseInPartition(cursor) };
  }
  const element = cursor.word('INDEX') ? 'INDEX' : cursor.word('PROJECTION') ? 'PROJECTION' : 'COLUMN';
  if (element === 'COLUMN') cursor.expectWord('COLUMN');
  return { kind: `${action}_${element}`, ifExists: ifExists(cursor), name: columnName(cursor), ...parseInPartition(cursor) };
}

function parseModify(cursor: StatementCursor): DefinitionCommand {
  if (cursor.word('COMMENT')) return { kind: 'COMMENT_TABLE', comment: cursor.string() };
  if (cursor.words('ORDER', 'BY')) return { kind: 'MODIFY_ORDER_BY', key: parseKey(cursor) };
  if (cursor.words('SAMPLE', 'BY')) return { kind: 'MODIFY_SAMPLE_BY', key: parseKey(cursor) };
  if (cursor.word('TTL')) return { kind: 'MODIFY_TTL', rules: parseTableTtl(cursor) };
  if (cursor.word('SETTING')) return parseSettingChanges(cursor);
  if (cursor.word('CONSTRAINT')) return { kind: 'MODIFY_CONSTRAINT', ifExists: ifExists(cursor), constraint: parseConstraint(cursor) };
  if (cursor.word('PROJECTION')) return { kind: 'MODIFY_PROJECTION', ifExists: ifExists(cursor), projection: parseProjection(cursor) };
  if (cursor.word('STATISTICS')) return { kind: 'MODIFY_STATISTICS', ifNotExists: false, ...parseStatistics(cursor) };
  if (cursor.word('QUERY')) {
    const start = cursor.peek().position;
    const query = cursor.select();
    return { kind: 'MODIFY_QUERY', query, sql: cursor.text(start).trim() };
  }
  if (cursor.word('REFRESH')) return { kind: 'MODIFY_REFRESH', refresh: parseRefresh(cursor) };
  if (matchesWord(cursor, 'DEFINER', 'SQL')) return { kind: 'MODIFY_SQL_SECURITY', security: parseSecurity(cursor) };
  return parseModifyColumn(cursor, false);
}

function parseSettingChanges(cursor: StatementCursor): DefinitionCommand {
  const settings: TableSetting[] = [];
  const resets: string[] = [];
  do {
    const mark = cursor.mark();
    const name = cursor.identifier();
    if (cursor.operator('=') && cursor.word('DEFAULT')) {
      resets.push(name);
      continue;
    }
    cursor.reset(mark);
    settings.push(parseTableSetting(cursor));
  } while (cursor.symbol(','));
  return { kind: 'MODIFY_SETTING', settings, resets };
}

const REMOVABLE: readonly ColumnProperty[] = ['DEFAULT', 'MATERIALIZED', 'ALIAS', 'EPHEMERAL', 'COMMENT', 'CODEC', 'TTL', 'SETTINGS'];

function parseModifyColumn(cursor: StatementCursor, isAlter: boolean): DefinitionCommand {
  if (!isAlter) cursor.expectWord('COLUMN');
  const exists = ifExists(cursor);
  const name = columnName(cursor);
  if (isAlter) cursor.expectWord('TYPE');
  const common = { kind: 'MODIFY_COLUMN', ifExists: exists } as const;
  if (!isAlter && cursor.words('ADD', 'ENUM', 'VALUES')) return { ...common, column: { name }, enumValues: parseEnumValues(cursor) };
  const column: ColumnDeclaration = { name, ...parseColumnProperties(cursor) };
  const isEmpty = Object.keys(column).length === 1;
  if (cursor.word('REMOVE')) {
    if (!isEmpty) throw new ClickHouseError('SYNTAX_ERROR', "Cannot specify column properties before 'REMOVE'.");
    const remove = REMOVABLE.find((property) => cursor.word(property));
    if (remove === undefined) throw cursor.error(`Expected one of: ${REMOVABLE.join(', ')}`);
    return { ...common, column, remove };
  }
  if (cursor.words('MODIFY', 'SETTING')) {
    if (!isEmpty) throw new ClickHouseError('SYNTAX_ERROR', "Cannot specify column properties before 'MODIFY SETTING'.");
    const changedSettings = parseTableSettings(cursor);
    checkColumnSettings(changedSettings);
    return { ...common, column, changedSettings };
  }
  if (cursor.words('RESET', 'SETTING')) {
    if (!isEmpty) throw new ClickHouseError('SYNTAX_ERROR', "Cannot specify column properties before 'RESET SETTING'.");
    const resetSettings = parseNames(cursor);
    checkColumnSettings(resetSettings.map((setting) => ({ name: setting })));
    return { ...common, column, resetSettings };
  }
  if (isEmpty) throw cursor.error('Expected a data type or a property of the column');
  return { ...common, column, ...parsePosition(cursor) };
}

function parseEnumValues(cursor: StatementCursor): readonly { readonly name: string; readonly value?: number }[] {
  cursor.expectSymbol('(');
  const values: { name: string; value?: number }[] = [];
  do {
    const name = cursor.string();
    if (!cursor.operator('=')) {
      values.push({ name });
      continue;
    }
    const negative = cursor.operator('-');
    const value = cursor.number();
    values.push({ name, value: negative ? -value : value });
  } while (cursor.symbol(','));
  cursor.expectSymbol(')');
  return values;
}

function parsePartitionCommand(cursor: StatementCursor): PartitionCommand | undefined {
  if (cursor.word('DETACH')) return { kind: 'DETACH', parts: parseParts(cursor) };
  if (cursor.word('ATTACH')) {
    const parts = parseParts(cursor);
    return 'partition' in parts && cursor.word('FROM') ? { kind: 'ATTACH_FROM', partition: parts.partition, table: cursor.qualifiedName() } :
      { kind: 'ATTACH', parts };
  }
  if (cursor.word('REPLACE')) {
    const partition = parsePartition(cursor);
    cursor.expectWord('FROM');
    return { kind: 'REPLACE_FROM', partition, table: cursor.qualifiedName() };
  }
  if (cursor.word('MOVE')) {
    const parts = parseParts(cursor);
    cursor.expectWord('TO');
    if (cursor.word('DISK')) return { kind: 'MOVE_TO_DISK', parts, target: cursor.string() };
    if (cursor.word('VOLUME')) return { kind: 'MOVE_TO_VOLUME', parts, target: cursor.string() };
    if ('part' in parts || cursor.word('SHARD')) {
      if ('part' in parts) cursor.expectWord('SHARD');
      cursor.string();
      return { kind: 'MOVE_TO_SHARD' };
    }
    cursor.expectWord('TABLE');
    return { kind: 'MOVE_TO_TABLE', partition: parts.partition, table: cursor.qualifiedName() };
  }
  const freeze = cursor.word('FREEZE');
  if (freeze || cursor.word('UNFREEZE')) {
    const partition = matchesWord(cursor, 'PARTITION') ? parsePartition(cursor) : undefined;
    const name = freeze ? cursor.words('WITH', 'NAME') ? cursor.string() : undefined : (cursor.expectWord('WITH'), cursor.expectWord('NAME'), cursor.string());
    return { kind: freeze ? 'FREEZE' : 'UNFREEZE', ...(partition === undefined ? {} : { partition }), ...(name === undefined ? {} : { name }) };
  }
  if (cursor.word('FETCH')) {
    parseParts(cursor);
    cursor.expectWord('FROM');
    cursor.string();
    return { kind: 'FETCH' };
  }
  if (cursor.word('FORGET')) return { kind: 'FORGET', partition: parsePartition(cursor) };
  return undefined;
}

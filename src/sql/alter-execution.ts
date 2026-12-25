import { ClickHouseError } from '../error-definitions.js';
import { hasTtl } from '../storage/column-ttl.js';
import type { MergeTreeStore, StoredMaterializedView, StoredView } from '../storage/merge-tree.js';
import type { TableMetadata } from '../storage/types.js';
import type { ViewRefresh } from '../storage/view-refresh.js';
import { checkAlterSupport, checkMutationSupport, checkRemoval, keyColumns } from './alter-checks.js';
import type { AlterTableStatement, DefinitionCommand, PartitionReference, RowsCommand } from './alter-commands.js';
import { checkPartitionCommand, runPartitionCommand, type PartitionResult, type PartitionTools } from './alter-partitions.js';
import { alterDefinition, columnConverter, type AlterTools } from './alter-table.js';
import { engineColumns } from './column-rename.js';
import { definedColumns } from './create-table-text.js';
import type { ViewSecurity } from './create-view.js';
import { forceQuoteName, quoteName } from './definition-text.js';
import { resolvedRefresh, type RefreshClause } from './refresh-schedule.js';
import { isMergeTreeEngine } from './table-settings.js';

type View = StoredView | StoredMaterializedView;

interface TableName {
  readonly database: string;
  readonly name: string;
}

/** The parts of the engine that ALTER TABLE uses. */
export interface AlterHost {
  readonly store: MergeTreeStore;
  tools(): Omit<AlterTools, 'views'>;
  /** Writes the rows of a Buffer table to its destination, so that they do not need the new definition. */
  flushBuffer(database: string, table: string): Promise<boolean>;
  /** Runs ALTER TABLE ... UPDATE or DELETE. */
  mutate(table: TableName, command: string): Promise<void>;
  /** Refuses commands that change stored data if `allow_non_metadata_alters` is off. */
  checkRewrites(kind: 'alter' | 'mutation', commands: readonly string[]): void;
  /** How long to wait for the replicas after a mutation, and after other changes. */
  mutationSettings(): { readonly afterModify: boolean; readonly wait: bigint; readonly alterWait: bigint };
  /** Returns the names of the materialized views that read a column of a table. */
  viewsReading(table: TableName): Promise<(column: string) => readonly string[]>;
  viewColumns(view: View): Promise<NonNullable<StoredView['columns']>>;
  viewSecurity(security: ViewSecurity): Promise<ViewSecurity>;
  /** Checks a new query of a materialized view and returns the view with it. */
  currentDatabase(): string;
  viewWithQuery(view: StoredMaterializedView, query: Extract<DefinitionCommand, { kind: 'MODIFY_QUERY' }>): Promise<StoredMaterializedView>;
  readonly partitions: PartitionTools;
}

/**
 * Runs the commands of ALTER TABLE in the order of the statement. Definition changes that follow each other are one change.
 * Returns what the commands for partitions did.
 */
export async function alterTable(host: AlterHost, statement: AlterTableStatement, database: string): Promise<readonly PartitionResult[]> {
  const target = { database, name: statement.name };
  const { commands } = statement;
  const { store } = host;
  const { wait, alterWait } = host.mutationSettings();
  const results: PartitionResult[] = [];
  for (const { group, command } of commands) {
    if (group === 'partition') await checkPartitionCommand(host.partitions, (await partitionedTable(host, target)).table, command);
  }
  for (let index = 0; index < commands.length;) {
    const next = commands[index]!;
    if (next.group === 'definition') {
      const changes: DefinitionCommand[] = [];
      for (; index < commands.length; index += 1) {
        const command = commands[index]!;
        if (command.group !== 'definition') break;
        changes.push(command.command);
      }
      await store.waitingForReplicas(alterWait, () => changeDefinition(host, target, changes));
      continue;
    }
    if (next.group === 'rows') {
      const { command } = next;
      await store.waitingForReplicas(command.kind.startsWith('CLEAR_') ? alterWait : wait, () => changeRows(host, target, command));
    }
    else {
      const { table, metadata } = await partitionedTable(host, target);
      const convert = columnConverter(metadata.columns, host.tools());
      const { command } = next;
      results.push(await store.waitingForReplicas(alterWait, () => runPartitionCommand(host.partitions, table, metadata, command, convert)) ??
        { type: '', changes: [] });
    }
    index += 1;
  }
  return results;
}

/** The view with a name, or the metadata of the table. */
async function describe(host: AlterHost, { database, name }: TableName): Promise<{ readonly view: View } | { readonly metadata: TableMetadata }> {
  const { store } = host;
  const view = await store.getMaterializedView(database, name) ?? await store.getView(database, name);
  if (view !== undefined) return { view };
  if (!(await store.listTables(database)).includes(name)) {
    throw new ClickHouseError('UNKNOWN_TABLE', `Could not find table: ${name}.`);
  }
  return { metadata: await store.describeTable(database, name) };
}

const isMaterialized = (view: View): view is StoredMaterializedView => 'ownsTarget' in view;

/** The table whose rows a statement changes. Materialized views pass such commands on to their target. */
async function rowsTable(
  host: AlterHost, target: TableName, unsupported: string,
): Promise<{ readonly table: TableName; readonly metadata: TableMetadata }> {
  const object = await describe(host, target);
  if ('metadata' in object) return { table: target, metadata: object.metadata };
  if (!isMaterialized(object.view)) throw new ClickHouseError('NOT_IMPLEMENTED', `Table engine View doesn't support ${unsupported}.`);
  const { targetDatabase, targetTable } = object.view;
  return { table: { database: targetDatabase, name: targetTable }, metadata: await host.store.describeTable(targetDatabase, targetTable) };
}

async function changeDefinition(host: AlterHost, target: TableName, commands: readonly DefinitionCommand[]): Promise<void> {
  const object = await describe(host, target);
  if ('view' in object) return changeView(host, object.view, commands);
  const { metadata } = object;
  const { store } = host;
  const { database, name } = target;
  if (metadata.engine === 'Buffer') await host.flushBuffer(database, name);
  const views = commands.some((command) => command.kind === 'DROP_COLUMN') ? await host.viewsReading(target) : () => [];
  const tools = { ...host.tools(), views };
  const { afterModify, wait } = host.mutationSettings();
  await store.alterTable(database, name, (current) => {
    const alteration = alterDefinition(current, commands, tools);
    if (isMergeTreeEngine(current.engine)) host.checkRewrites('alter', rewritingCommands(current, alteration.metadata, commands, afterModify));
    return alteration;
  });
  const changesTtl = commands.some((command) => command.kind === 'MODIFY_TTL' || command.kind === 'MODIFY_COLUMN' && command.column.ttl !== undefined);
  if (changesTtl && afterModify && hasTtl(await store.describeTable(database, name))) await store.materializeTableTtl(database, name, '(MATERIALIZE TTL)', undefined, false, wait);
}

/** The commands that change stored parts, or remove something from them. */
function rewritingCommands(old: TableMetadata, next: TableMetadata, commands: readonly DefinitionCommand[], materializesTtl: boolean): string[] {
  const type = (metadata: TableMetadata, name: string) => metadata.columns.find((column) => column.name === name)?.type;
  return commands.flatMap((command) => {
    switch (command.kind) {
      case 'DROP_COLUMN': return [`(DROP COLUMN ${quoteName(command.column)})`];
      case 'DROP_INDEX': case 'DROP_PROJECTION': return [`(${command.kind.replace('_', ' ')} ${quoteName(command.name)})`];
      case 'DROP_STATISTICS': return [`(DROP STATISTICS ${command.columns.map((name) => quoteName(name)).join(', ')})`];
      case 'RENAME_COLUMN': return [`(RENAME COLUMN ${quoteName(command.column)} TO ${quoteName(command.newName)})`];
      case 'MODIFY_COLUMN': {
        const { name } = command.column;
        const [from, to] = [type(old, name), type(next, name)];
        return from === undefined || to === undefined || from === to ? [] : [`(MODIFY COLUMN ${forceQuoteName(name)} ${to})`];
      }
      case 'MODIFY_TTL': return materializesTtl && hasTtl(next) ? ['(MATERIALIZE TTL)'] : [];
      default: return [];
    }
  });
}

async function changeView(host: AlterHost, view: View, commands: readonly DefinitionCommand[]): Promise<void> {
  const engine = isMaterialized(view) ? 'MaterializedView' : 'View';
  let changed: View = view;
  for (const command of commands) {
    if (command.kind === 'COMMENT_COLUMN') {
      const columns = changed.columns ?? await host.viewColumns(changed);
      if (!columns.some((column) => column.name === command.column)) {
        if (command.ifExists) continue;
        throw new ClickHouseError('NOT_FOUND_COLUMN_IN_BLOCK', `Wrong column name. Cannot find column ${quoteName(command.column)} to comment.`);
      }
      changed = { ...changed, columns: columns.map((column) => column.name === command.column ? { ...column, comment: command.comment } : column) };
    }
    if (command.kind === 'MODIFY_REFRESH' && isMaterialized(changed) && changed.refresh !== undefined) {
      changed = { ...changed, refresh: modifiedRefresh(changed.refresh, command.refresh, host.currentDatabase()) };
      continue;
    }
    checkAlterSupport(engine, command.kind);
    if (command.kind === 'COMMENT_TABLE') {
      const { comment: _comment, ...rest } = changed;
      changed = command.comment === '' ? rest : { ...rest, comment: command.comment };
    } else if (command.kind === 'MODIFY_SQL_SECURITY') {
      if (isMaterialized(view) && command.security.security === 'INVOKER') {
        throw new ClickHouseError('QUERY_IS_NOT_SUPPORTED_IN_MATERIALIZED_VIEW', "SQL SECURITY INVOKER can't be specified for MATERIALIZED VIEW");
      }
      const { security: _security, definer: _definer, ...rest } = changed;
      changed = { ...rest, ...await host.viewSecurity(command.security) };
    } else if (command.kind === 'MODIFY_QUERY' && isMaterialized(changed)) changed = await host.viewWithQuery(changed, command);
  }
  await host.store.updateView(changed);
}

function modifiedRefresh(refresh: ViewRefresh, clause: RefreshClause, database: string): ViewRefresh {
  if (refresh.append !== clause.append) throw new ClickHouseError('NOT_IMPLEMENTED', 'Changing APPEND or INCREMENTAL is not supported.');
  return resolvedRefresh(clause, database);
}

const inPartition = (partition: PartitionReference | undefined) => partition === undefined ? '' : ` IN ${partition.sql}`;

/** Finds the table whose rows a mutation changes and checks that its engine can do that. */
export async function mutatedTable(
  host: AlterHost, target: TableName, operation: string, partition: PartitionReference | undefined,
): Promise<{ readonly table: TableName; readonly metadata: TableMetadata }> {
  const result = await rowsTable(host, target, 'mutations');
  const { engine } = result.metadata;
  checkMutationSupport(engine, operation);
  if (partition !== undefined && !isMergeTreeEngine(engine)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Table engine ${engine} doesn't support partitioning.`);
  }
  return result;
}

async function changeRows(host: AlterHost, target: TableName, command: RowsCommand): Promise<void> {
  if (command.kind === 'UPDATE' || command.kind === 'DELETE') return host.mutate(target, command.sql);
  const { store } = host;
  const { partition } = command;
  const place = [partition?.value, partition?.byId ?? false] as const;
  if (command.kind.startsWith('CLEAR_')) {
    const object = await describe(host, target);
    const engine = 'metadata' in object ? object.metadata.engine : isMaterialized(object.view) ? 'MaterializedView' : 'View';
    if ('metadata' in object && command.kind === 'CLEAR_COLUMN') existingColumns(object.metadata, command.name, command.ifExists);
    // ClickHouse treats CLEAR as a kind of DROP.
    checkAlterSupport(engine, command.kind.replace('CLEAR', 'DROP') as DefinitionCommand['kind']);
  }
  const { table, metadata } = await (command.kind.startsWith('CLEAR_') && partition === undefined ? rowsTable(host, target, 'mutations') :
    mutatedTable(host, target, command.kind, partition));
  const { database, name } = table;
  const { engine } = metadata;
  if (isMergeTreeEngine(engine)) {
    const names = 'name' in command ? [command.name] : 'columns' in command ? command.columns : [];
    host.checkRewrites(command.kind.startsWith('CLEAR_') ? 'alter' : 'mutation',
      [`(${[command.kind.replaceAll('_', ' '), names.map((column) => quoteName(column)).join(', ')].filter(Boolean).join(' ')}${inPartition(partition)})`]);
  }
  switch (command.kind) {
    case 'CLEAR_COLUMN': {
      const columns = existingColumns(metadata, command.name, command.ifExists);
      if (isMergeTreeEngine(engine)) {
        const keys = keyColumns(metadata, host.tools());
        for (const column of columns) checkRemoval(column, 'CLEAR', keys, engineColumns(metadata));
      }
      if (columns.length === definedColumns(metadata).length) throw new ClickHouseError('BAD_ARGUMENTS', 'Cannot DROP or CLEAR all columns.');
      if (columns.length > 0) await store.rewriteColumns(database, name, columns, 'clear', ...place);
      return;
    }
    case 'MATERIALIZE_COLUMN': {
      const column = definedColumns(metadata).find((candidate) => candidate.name === command.name);
      if (column === undefined) {
        if (command.ifExists) return;
        throw new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', `There is no column ${command.name} in table.`);
      }
      if (column.defaultExpression === undefined) {
        throw new ClickHouseError('BAD_ARGUMENTS', `Cannot materialize column ${quoteName(command.name)} because it doesn't have default expression.`);
      }
      return store.rewriteColumns(database, name, [column.name], 'materialize', ...place);
    }
    case 'CLEAR_INDEX': case 'MATERIALIZE_INDEX':
      if (!isMergeTreeEngine(engine)) return;
      return store.changeIndexMaterialization(database, name, command.name, command.kind === 'MATERIALIZE_INDEX', ...place);
    case 'MATERIALIZE_TTL':
      if (metadata.description?.ttl === undefined && !hasTtl(metadata)) {
        const uuid = metadata.description?.uuid;
        throw new ClickHouseError('INCORRECT_QUERY',
          `Cannot MATERIALIZE TTL as there is no TTL set for table ${database}.${name}${uuid === undefined ? '' : ` (${uuid})`}.`);
      }
      // Without rules that delete something there is nothing to do.
      if (!hasTtl(metadata)) return;
      return store.materializeTableTtl(database, name, `(MATERIALIZE TTL${inPartition(partition)})`, ...place, host.mutationSettings().wait);
    case 'APPLY_DELETED_MASK':
      if (isMergeTreeEngine(engine)) await store.rewriteColumns(database, name, [], 'clear', ...place);
      return;
    default:
      // Projections and statistics are parts of the definition, but the storage builds none.
  }
}

/** The names of a column, or of the columns of a Nested column. */
function existingColumns(metadata: TableMetadata, name: string, ifExists: boolean): readonly string[] {
  const names = definedColumns(metadata).map((column) => column.name).filter((column) => column === name || column.startsWith(name + '.'));
  if (names.length === 0 && !ifExists) {
    throw new ClickHouseError('NOT_FOUND_COLUMN_IN_BLOCK', `Wrong column name. Cannot find column ${quoteName(name)} to drop.`);
  }
  return names;
}

async function partitionedTable(host: AlterHost, target: TableName): Promise<{ readonly table: TableName; readonly metadata: TableMetadata }> {
  const result = await rowsTable(host, target, 'partitioning');
  if (!isMergeTreeEngine(result.metadata.engine)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Table engine ${result.metadata.engine} doesn't support partitioning.`);
  }
  return result;
}

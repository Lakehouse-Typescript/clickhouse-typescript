import { ClickHouseError } from '../error-definitions.js';
import {
  arrayElementDataType, escapeFileName, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  lowCardinalityElementDataType, mapKeyValueDataTypes, tupleFields, type ColumnDefinition, type DataType, type TableMetadata,
} from '../storage/types.js';
import type { TableName } from '../storage/table-moves.js';
import type { PartitionReference } from './alter-commands.js';
import { definedColumns, tableKeys, tableSettings } from './create-table-text.js';
import { tokenize } from './lexer.js';
import { findObject, missingTable, type ObjectHost, unknownDatabase } from './object-execution.js';
import type { CheckStatement, DeduplicationColumns, OptimizeStatement } from './object-statements.js';
import { systemCatalogTable } from './system-catalog.js';
import { isMergeTreeEngine, tableSettingValue } from './table-settings.js';

async function partitionId(host: ObjectHost, table: TableName, partition: PartitionReference | undefined): Promise<string | undefined> {
  if (partition === undefined) return undefined;
  const { value, byId } = partition;
  if (value === undefined) {
    throw new ClickHouseError('SUPPORT_IS_DISABLED', 'Only Support DROP/DETACH/ATTACH PARTITION ALL currently.');
  }
  return byId === true ? String(value) : host.store.partitionId(table, value);
}

function refuseSystemTable({ database, name }: TableName, message: (engine: string) => string): void {
  if (database !== 'system') return;
  const engine = systemCatalogTable(name)?.engine;
  if (engine === undefined) throw missingTable({ database, name });
  throw new ClickHouseError('NOT_IMPLEMENTED', message(engine));
}

export async function optimizeTable(host: ObjectHost, statement: OptimizeStatement, defaultDatabase: string): Promise<void> {
  const table = { database: statement.database ?? defaultDatabase, name: statement.name };
  refuseSystemTable(table, (engine) => `Method optimize is not supported by storage ${engine}.`);
  if (!host.isTemporary(table.database) && !await host.databaseExists(table.database)) throw unknownDatabase(table.database);
  const found = await findObject(host, table);
  if (found === undefined) throw missingTable(table);
  const { metadata, materializedView } = found;
  if (materializedView?.ownsTarget === false) {
    throw new ClickHouseError('INCORRECT_QUERY', 'MATERIALIZED VIEW targets existing table ' +
      `${materializedView.targetDatabase}.${materializedView.targetTable}. Execute the statement directly on it.`);
  }
  if (metadata === undefined || !isMergeTreeEngine(metadata.engine)) {
    const { engine } = metadata ?? found;
    if (engine !== 'Join' && engine !== 'Buffer') {
      throw new ClickHouseError('NOT_IMPLEMENTED', `Method optimize is not supported by storage ${engine}.`);
    }
    const clause = statement.partition !== undefined ? 'Partition' : statement.final === true ? 'FINAL' :
      statement.deduplicate === true ? 'DEDUPLICATE' : statement.cleanup === true ? 'CLEANUP' : undefined;
    if (clause !== undefined) {
      throw new ClickHouseError('NOT_IMPLEMENTED', `${clause} cannot be specified when optimizing table of type ${engine}.`);
    }
    if (engine === 'Buffer') await host.buffers.flush(table.database, table.name);
    return;
  }
  const partition = await partitionId(host, table, statement.partition);
  const deduplicateBy = statement.deduplicate === true ? deduplicationColumns(metadata, statement.deduplicateBy) : undefined;
  if (statement.cleanup === true) checkCleanup(metadata);
  const final = statement.final === true;
  const wait = host.setting('alter_sync') ?? host.setting('replication_alter_partitions_sync');
  const merged = await host.store.waitingForReplicas(typeof wait === 'bigint' ? wait : 1n, () => host.store.mergeParts(table.database, table.name, final, undefined, false, {
    ...(partition === undefined ? {} : { partitionId: partition }), ...(deduplicateBy === undefined ? {} : { deduplicateBy }),
    ...(statement.cleanup === true ? { cleanup: true } : {}),
    ...(host.setting('optimize_skip_merged_partitions') === true ? { skipMerged: true } : {}),
  }));
  if (merged !== undefined || host.setting('optimize_throw_if_noop') !== true) return;
  const selection = statement.partition;
  const isEmpty = await host.store.partitions.isEmpty(table, { ...(selection?.value === undefined ? {} : { value: selection.value }),
    ...(selection?.byId === undefined ? {} : { byId: selection.byId }) });
  if (final && !(isEmpty && partition !== undefined)) return;
  throw new ClickHouseError('CANNOT_ASSIGN_OPTIMIZE', `Cannot OPTIMIZE table: ${partition !== undefined && isEmpty ?
    'There are no parts inside partition' : isEmpty ? 'There are no parts that can be merged. (Collector returned empty ranges set)' :
      'There is no need to merge parts according to merge selector algorithm'}.`);
}

function checkCleanup(metadata: TableMetadata): void {
  if (metadata.engine !== 'ReplacingMergeTree' && metadata.engine !== 'ReplicatedMergeTree') {
    throw new ClickHouseError('CANNOT_ASSIGN_OPTIMIZE', 'Cannot OPTIMIZE with CLEANUP table: only ReplacingMergeTree can be CLEANUP.');
  }
  const allowed = tableSettings(metadata).find((setting) => setting.name === 'allow_experimental_replacing_merge_with_cleanup');
  if (allowed === undefined || !tableSettingValue(allowed)) {
    throw new ClickHouseError('SUPPORT_IS_DISABLED', 'Experimental merges with CLEANUP are not allowed.');
  }
}

/** The columns that DEDUPLICATE compares: all, or those of the list after BY. */
function deduplicationColumns(metadata: TableMetadata, by: readonly DeduplicationColumns[] | undefined): readonly string[] {
  const stored = definedColumns(metadata).filter((column) => column.defaultKind !== 'ALIAS');
  if (by === undefined) return stored.map((column) => column.name);
  const names: string[] = [];
  for (const item of by) {
    if ('column' in item) {
      if (!stored.some((column) => column.name === item.column)) {
        throw new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', `There is no column with name ${'`'}${item.column}${'`'} in table ` +
          `${metadata.database}.${metadata.name}. There are columns: ${stored.map((column) => column.name).join(', ')}.`);
      }
      names.push(item.column);
      continue;
    }
    const matching = item.matching === undefined ? undefined : new RegExp(item.matching);
    const exceptMatching = item.exceptMatching === undefined ? undefined : new RegExp(item.exceptMatching);
    names.push(...stored.filter(({ name, defaultKind }) => defaultKind !== 'MATERIALIZED' && matching?.test(name) !== false &&
      !item.except.includes(name) && exceptMatching?.test(name) !== true).map((column) => column.name));
  }
  if (names.length === 0) {
    throw new ClickHouseError('EMPTY_LIST_OF_COLUMNS_QUERIED',
      `Empty list of columns queried. There are columns: ${stored.map((column) => column.name).join(', ')}.`);
  }
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate !== undefined) throw new ClickHouseError('COLUMN_QUERIED_MORE_THAN_ONCE', `Column ${duplicate} queried more than once.`);
  const missing = keyColumns(metadata, stored).find((name) => !names.includes(name));
  if (missing !== undefined) {
    throw new ClickHouseError('THERE_IS_NO_COLUMN', "DEDUPLICATE BY expression must include all columns used in table's ORDER BY, PRIMARY KEY, " +
      `or PARTITION BY but '${missing}' is missing. Expanded DEDUPLICATE BY columns expression: [${names.map((name) => `'${name}'`).join(', ')}].`);
  }
  return names;
}

function keyColumns(metadata: TableMetadata, columns: readonly ColumnDefinition[]): readonly string[] {
  const { orderBy, primaryKey, partitionBy } = tableKeys(metadata);
  return [orderBy, primaryKey, partitionBy].flatMap((key) => key === undefined ? [] : tokenize(key))
    .filter((token) => token.kind === 'word' || token.kind === 'quotedIdentifier').map((token) => token.text)
    .filter((name) => columns.some((column) => column.name === name));
}

export interface CheckResult {
  readonly path: string;
  readonly error?: string;
}

/** Reads what CHECK TABLE names and returns a row for every part or file. */
export async function checkTable(host: ObjectHost, statement: CheckStatement, defaultDatabase: string): Promise<readonly CheckResult[]> {
  const table = { database: statement.database ?? defaultDatabase, name: statement.name };
  refuseSystemTable(table, (engine) => `Check query is not supported for ${engine} storage.`);
  if (!host.isTemporary(table.database) && !await host.databaseExists(table.database)) throw unknownDatabase(table.database);
  const found = await findObject(host, table);
  if (found === undefined) throw missingTable(table);
  const { metadata } = found;
  if (found.materializedView === undefined && metadata !== undefined && isMergeTreeEngine(metadata.engine)) {
    if (statement.part !== undefined) await host.store.partitions.check(table, { part: statement.part });
    const partition = await partitionId(host, table, statement.partition);
    return (await host.store.checkParts(table, {
      ...(partition === undefined ? {} : { partitionId: partition }), ...(statement.part === undefined ? {} : { part: statement.part }),
    })).map(({ part, error }) => ({ path: part, ...(error === undefined ? {} : { error }) }));
  }
  const engine = found.materializedView === undefined && metadata !== undefined ? metadata.engine : found.engine;
  if (!['Log', 'TinyLog', 'StripeLog'].includes(engine)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Check query is not supported for ${engine} storage.`);
  }
  if (statement.part !== undefined || statement.partition !== undefined) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `CHECK PART/PARTITION are not supported for ${engine}.`);
  }
  // The parts of this server are not files of ClickHouse, so a damaged one makes the check of all files fail.
  const error = (await host.store.checkParts(table, {})).find((part) => part.error !== undefined)?.error;
  const files = engine === 'StripeLog' ? ['data.bin', 'index.mrk'] : [
    ...(engine === 'Log' ? ['__marks.mrk'] : []),
    ...definedColumns(metadata!).filter((column) => column.defaultKind !== 'ALIAS').flatMap((column) => columnFiles(escapeFileName(column.name), column.type)),
  ];
  return files.map((path) => ({ path, ...(error === undefined ? {} : { error }) }));
}

/** The files in which the engines Log and TinyLog keep a column. */
function columnFiles(name: string, type: DataType): readonly string[] {
  if (isNullableDataType(type)) return [...columnFiles(name, type.slice('Nullable('.length, -1) as DataType), `${name}.null.bin`];
  if (isArrayDataType(type)) return [`${name}.size0.bin`, ...columnFiles(name, arrayElementDataType(type))];
  if (isLowCardinalityDataType(type)) return [`${name}.dict.bin`, ...columnFiles(name, lowCardinalityElementDataType(type))];
  if (isMapDataType(type)) {
    const [key, value] = mapKeyValueDataTypes(type);
    return [...columnFiles(`${name}%2Ekeys`, key), `${name}.size0.bin`, ...columnFiles(`${name}%2Evalues`, value)];
  }
  if (isTupleDataType(type)) {
    return tupleFields(type).flatMap((field, index) => columnFiles(`${name}%2E${escapeFileName(field.name ?? String(index + 1))}`, field.type));
  }
  return [`${name}.bin`];
}

/** DELETE FROM and UPDATE ... SET work only for MergeTree tables, and UPDATE needs two virtual columns that a setting stores. */
export async function checkLightweightMutation(store: ObjectHost['store'], table: TableName, operation: 'delete' | 'update'): Promise<void> {
  const found = await findObject({ store }, table);
  if (found === undefined) throw missingTable(table);
  const { engine } = found;
  if (operation === 'delete') {
    if (!isMergeTreeEngine(engine)) {
      throw new ClickHouseError('BAD_ARGUMENTS', `DELETE query is not supported for table ${table.database}.${table.name}.`);
    }
    const name = 'lightweight_mutation_projection_mode';
    const mode = found.metadata === undefined ? undefined : tableSettings(found.metadata).findLast((setting) => setting.name === name);
    if ((found.metadata?.description?.projections ?? []).length === 0 || mode !== undefined && tableSettingValue(mode) !== 'throw') return;
    throw new ClickHouseError('SUPPORT_IS_DISABLED', `DELETE query is not allowed for table ${table.database}.${table.name} because as it has ` +
      `projections and setting ${name} is set to THROW. User should change ${name} OR drop all the projections manually before running the query.`);
  }
  const refuse = (reason: string) => new ClickHouseError('NOT_IMPLEMENTED', `Lightweight updates are not supported. ${reason}`);
  if (!isMergeTreeEngine(engine) || found.metadata === undefined) throw refuse(`Table with engine ${engine} doesn't support lightweight updates.`);
  const settings = tableSettings(found.metadata);
  for (const [column, name] of [['_block_number', 'enable_block_number_column'], ['_block_offset', 'enable_block_offset_column']] as const) {
    const setting = settings.find((candidate) => candidate.name === name);
    if (setting !== undefined && tableSettingValue(setting)) continue;
    throw refuse(`Lightweight updates are supported only for tables with materialized ${column} column. ` +
      `Run 'MODIFY SETTING ${name} = 1' command to enable it.`);
  }
}

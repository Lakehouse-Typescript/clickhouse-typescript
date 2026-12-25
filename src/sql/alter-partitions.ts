import { ClickHouseError } from '../error-definitions.js';
import type { MergeTreeStore } from '../storage/merge-tree.js';
import type { ConvertValue, PartChange, PartSelection } from '../storage/table-partitions.js';
import type { TableMetadata } from '../storage/types.js';
import type { PartitionCommand, PartitionReference, PartsReference } from './alter-commands.js';
import { definedColumns, skippingIndexDefinitionText, tableKeys } from './create-table-text.js';
import { checkDropSize } from './object-execution.js';
import { isMergeTreeEngine } from './table-settings.js';

interface TableName {
  readonly database: string;
  readonly name: string;
}

export interface PartitionTools {
  readonly store: MergeTreeStore;
  /** The value of a setting of the statement that is on or off. */
  setting(name: 'allow_drop_detached' | 'allow_replace_partition_from_empty_source' | 'alter_partition_verbose_result'): boolean;
  /** The value of `max_partition_size_to_drop`, if the user has changed it. */
  maxDropSize(): unknown;
  /** Finds the other table of a command. */
  table(name: { readonly database?: string; readonly name: string }): Promise<TableName & { readonly engine: string; readonly metadata?: TableMetadata }>;
}

/** What a command did, for the setting `alter_partition_verbose_result`. */
export interface PartitionResult {
  readonly type: string;
  readonly changes: readonly PartChange[];
}

const partition = ({ value, byId }: PartitionReference): PartSelection => ({ ...(value === undefined ? {} : { value }), ...(byId === undefined ? {} : { byId }) });
const selection = (parts: PartsReference): PartSelection => 'part' in parts ? parts : partition(parts.partition);

/** The commands that name whole tables in messages do it like this. */
function storageName({ database, name, metadata }: TableName & { readonly metadata?: TableMetadata }): string {
  const uuid = metadata?.description?.uuid;
  return `${database}.${name}${uuid === undefined ? '' : ` (${uuid})`}`;
}

const isContained = (inner: readonly string[], outer: readonly string[]) => inner.every((text) => outer.includes(text));

/** Checks that parts of one table can become parts of another table. */
export function checkSameStructure(source: TableMetadata, target: TableMetadata): void {
  const columns = (metadata: TableMetadata) => definedColumns(metadata)
    .filter((column) => column.defaultKind !== 'ALIAS').map((column) => `${column.name}\n${column.type}`);
  const [from, to] = [columns(source), columns(target)];
  if (from.length !== to.length || !isContained(from, to)) {
    throw new ClickHouseError('INCOMPATIBLE_COLUMNS', 'Tables have different structure.');
  }
  const [sourceKeys, targetKeys] = [tableKeys(source), tableKeys(target)];
  const different = (what: string) => new ClickHouseError('BAD_ARGUMENTS', `Tables have different ${what}.`);
  if (sourceKeys.orderBy !== targetKeys.orderBy) throw different('ordering');
  if (sourceKeys.partitionBy !== targetKeys.partitionBy) throw different('partition key');
  if ((sourceKeys.primaryKey ?? sourceKeys.orderBy) !== (targetKeys.primaryKey ?? targetKeys.orderBy)) throw different('primary key');
  if (!isContained(source.skipIndexes.map(skippingIndexDefinitionText), target.skipIndexes.map(skippingIndexDefinitionText))) {
    throw different('secondary indices');
  }
  const projections = (metadata: TableMetadata) => (metadata.description?.projections ?? []).map(({ name, query, settings }) => JSON.stringify([name, query, settings ?? []]));
  if (!isContained(projections(source), projections(target))) throw different('projections');
}

/** Fails if a command cannot run, before any command of the statement changes something. */
export async function checkPartitionCommand(tools: PartitionTools, table: TableName, command: PartitionCommand): Promise<void> {
  const { partitions } = tools.store;
  switch (command.kind) {
    case 'ATTACH':
      return partitions.check(table, selection(command.parts));
    case 'DROP': case 'DETACH':
      await partitions.check(table, selection(command.parts));
      return checkDropSize(table, await partitions.bytes(table, selection(command.parts)), tools.maxDropSize());
    case 'DROP_DETACHED':
      if (!tools.setting('allow_drop_detached')) {
        throw new ClickHouseError('SUPPORT_IS_DISABLED',
          'Cannot execute query: DROP DETACHED PART is disabled (see allow_drop_detached setting).');
      }
      return partitions.check(table, selection(command.parts));
    case 'REPLACE_FROM': case 'MOVE_TO_TABLE':
      if (command.partition.value === undefined) {
        throw new ClickHouseError('SUPPORT_IS_DISABLED', 'Only support DROP/DETACH/ATTACH PARTITION ALL currently.');
      }
      await partitions.check(table, partition(command.partition));
      if (command.kind === 'REPLACE_FROM') {
        checkDropSize(table, await partitions.bytes(table, partition(command.partition)), tools.maxDropSize());
      }
      return;
    case 'ATTACH_FROM':
      return partitions.check(table, partition(command.partition));
    case 'MOVE_TO_DISK': case 'MOVE_TO_VOLUME': {
      const parts = selection(command.parts);
      await partitions.check(table, parts);
      const place = command.kind === 'MOVE_TO_DISK' ? 'disk' : 'volume';
      if (command.target !== 'default') {
        throw new ClickHouseError('UNKNOWN_DISK', `No such ${place} \`${command.target}\` in storage policy \`default\`.`);
      }
      throw new ClickHouseError('UNKNOWN_DISK', 'part' in parts ? `Part '${parts.part}' is already on ${place} 'default'.` :
        `All parts of partition '${String(parts.value ?? 'ALL')}' are already on ${place} 'default'.`);
    }
    case 'FREEZE': case 'UNFREEZE':
      return command.partition === undefined ? undefined : partitions.check(table, partition(command.partition));
    case 'FORGET':
      if (!await partitions.isEmpty(table, partition(command.partition))) {
        throw new ClickHouseError('CANNOT_FORGET_PARTITION', `Partition ${String(command.partition.value ?? 'ALL')} is not empty.`);
      }
      throw new ClickHouseError('NOT_IMPLEMENTED', 'FORGET PARTITION is not supported by storage MergeTree.');
    case 'FETCH': throw new ClickHouseError('NOT_IMPLEMENTED', 'FETCH PARTITION is not supported by storage MergeTree.');
    case 'MOVE_TO_SHARD': throw new ClickHouseError('NOT_IMPLEMENTED', 'MOVE PARTITION TO SHARD is not supported by storage MergeTree.');
  }
}

export async function runPartitionCommand(
  tools: PartitionTools, table: TableName, metadata: TableMetadata, command: PartitionCommand, convert: ConvertValue,
): Promise<PartitionResult | undefined> {
  const { partitions } = tools.store;
  switch (command.kind) {
    case 'DROP': return void await partitions.drop(table, selection(command.parts));
    case 'DETACH': return void await partitions.detach(table, selection(command.parts));
    case 'DROP_DETACHED': return void await partitions.dropDetached(table, selection(command.parts));
    case 'ATTACH':
      return { type: 'part' in command.parts ? 'ATTACH PART' : 'ATTACH PARTITION', changes:
        await partitions.attach(table, selection(command.parts), convert) };
    case 'ATTACH_FROM': case 'REPLACE_FROM': {
      const source = await tools.table(command.table);
      const parts = partition(command.partition);
      if (source.metadata === undefined || !isMergeTreeEngine(source.engine)) {
        throw new ClickHouseError('NOT_IMPLEMENTED', `Cannot replace partition from table ${storageName(source)} with storage ${source.engine} ` +
          `to table ${storageName({ ...table, metadata })}.`);
      }
      checkSameStructure(source.metadata, metadata);
      const replace = command.kind === 'REPLACE_FROM';
      if (replace && !tools.setting('allow_replace_partition_from_empty_source') && await partitions.isEmpty(source, parts)) {
        throw new ClickHouseError('BAD_ARGUMENTS', `Source table ${storageName(source)} has no parts in partition ${String(command.partition.value)}: ` +
          "refusing `REPLACE PARTITION` because it would silently drop the destination partition's data. " +
          'Set `allow_replace_partition_from_empty_source = 1` to allow this.');
      }
      await partitions.attachFrom(table, source, parts, replace);
      return undefined;
    }
    case 'MOVE_TO_TABLE': {
      const target = await tools.table(command.table);
      if (target.metadata === undefined || !isMergeTreeEngine(target.engine)) {
        throw new ClickHouseError('NOT_IMPLEMENTED', `Cannot move partition from table ${storageName({ ...table, metadata })} ` +
          `to table ${storageName(target)} with storage ${target.engine}.`);
      }
      const isReplicated = metadata.engine === 'ReplicatedMergeTree';
      if (isReplicated !== (target.metadata.engine === 'ReplicatedMergeTree')) {
        throw new ClickHouseError('NOT_IMPLEMENTED', `Table ${storageName({ ...table, metadata })} supports movePartitionToTable only for ` +
          `${isReplicated ? 'ReplicatedMergeTree' : 'MergeTree'} family of table engines. Got ${target.engine}.`);
      }
      checkSameStructure(metadata, target.metadata);
      return void await partitions.moveTo(table, target, partition(command.partition));
    }
    case 'FREEZE': case 'UNFREEZE': {
      const parts = command.partition === undefined ? {} : partition(command.partition);
      return { type: `${command.kind} ${command.partition === undefined ? 'ALL' : 'PARTITION'}`,
        changes: command.kind === 'FREEZE' ? await partitions.freeze(table, parts, command.name) :
          await partitions.unfreeze(table, parts, command.name ?? '') };
    }
    default: return checkPartitionCommand(tools, table, command).then(() => undefined);
  }
}

/** The table that ALTER TABLE returns with `alter_partition_verbose_result = 1`. */
export function partitionResultTable(results: readonly PartitionResult[]): {
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, string>>[];
} {
  const rows = results.flatMap(({ type, changes }) => changes.map(({ partitionName, part, oldPart, backup }): Record<string, string> => ({
    command_type: type, partition_id: partitionName, part_name: part, ...(oldPart === undefined ? {} : { old_part_name: oldPart }),
    ...(backup === undefined ? {} : { backup_name: backup.name, backup_path: backup.path, part_backup_path: backup.partPath }),
  })));
  const columns = ['command_type', 'partition_id', 'part_name'];
  for (const name of ['backup_name', 'backup_path', 'part_backup_path', 'old_part_name']) if (rows.some((row) => name in row)) columns.push(name);
  return { columns, rows: rows.map((row) => Object.fromEntries(columns.map((name) => [name, row[name] ?? '']))) };
}

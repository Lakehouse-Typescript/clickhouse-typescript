import { ClickHouseError } from '../error-definitions.js';
import type { ColumnDefinition, DataType, JoinTableDefinition, TableDefinition, TableEngine, TableMetadata } from '../storage/types.js';
import { parseBufferArguments } from './buffer-tables.js';
import type { EngineDeclaration, SqlExpression, StorageDeclaration } from './create-table.js';
import { tableKeys, tableSettings } from './create-table-text.js';
import { quoteName } from './definition-text.js';
import { definedValues } from './table-definition.js';
import { isMergeTreeEngine, tableSettingValues } from './table-settings.js';

type EngineFields = Partial<Pick<TableDefinition, 'versionColumn' | 'deletedColumn' | 'summingColumns' | 'signColumn' | 'coalescingColumns' |
  'joinTable' | 'clusterName' | 'remoteDatabase' | 'remoteTable' | 'shardingKey' | 'bufferTable' | 'replicationPath' | 'replicaName'>>;

const wrongCount = (message: string) => new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', message);
const bad = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message);

function columnName(argument: SqlExpression, index: number): string {
  if (argument.expression.kind === 'identifier') return argument.expression.name;
  throw bad(`Cannot evaluate engine argument ${index}: ${argument.sql} is not a column.`);
}

/** The columns of an argument such as `v` or `(v, w)`. */
function columnNames(argument: SqlExpression): readonly string[] {
  const { expression } = argument;
  const elements = expression.kind === 'tuple' ? expression.elements :
    expression.kind === 'function' && expression.name === 'tuple' ? expression.arguments : [expression];
  return elements.map((element) => columnName({ expression: element, sql: argument.sql }, 0));
}

function nameArgument(argument: SqlExpression): string {
  const { expression } = argument;
  if (expression.kind === 'identifier') return expression.name;
  if (expression.kind === 'literal' && typeof expression.value === 'string') return expression.value;
  if (expression.kind === 'function' && expression.name === 'currentdatabase') return '';
  throw bad(`Engine argument ${argument.sql} must be a name or a string.`);
}

const MERGE_TREE_ARGUMENTS: Readonly<Record<string, readonly [minimum: number, maximum: number, description: string]>> = {
  MergeTree: [0, 0, ''], AggregatingMergeTree: [0, 0, ''],
  ReplacingMergeTree: [0, 2, '\n[is_deleted column],\n[version]'], SummingMergeTree: [0, 1, '\n[list of columns to sum]'],
  CoalescingMergeTree: [0, 1, '\n[list of columns to sum]'], CollapsingMergeTree: [1, 1, '\nsign column'],
  VersionedCollapsingMergeTree: [2, 2, '\nsign column,\nversion'],
};

/** Reads the arguments of the engines whose arguments are names. `currentDatabase` replaces currentDatabase(). */
export function compileEngineArguments(engine: EngineDeclaration, currentDatabase: string): EngineFields {
  const { name, arguments: args } = engine;
  const limits = MERGE_TREE_ARGUMENTS[name];
  if (limits !== undefined) {
    const [minimum, maximum, description] = limits;
    if (args.length < minimum || args.length > maximum) {
      const count = maximum === 0 ? 'no parameters' : `${minimum === maximum ? maximum : `${minimum} to ${maximum}`} parameters: ${description}`;
      throw wrongCount(`With extended storage definition syntax storage ${name} requires ${count}`);
    }
  }
  const text = (index: number) => nameArgument(args[index]!) || currentDatabase;
  switch (name) {
    case 'ReplacingMergeTree':
      return definedValues({ versionColumn: args[0] && columnName(args[0], 0), deletedColumn: args[1] && columnName(args[1], 1) });
    case 'SummingMergeTree': return args[0] === undefined ? {} : { summingColumns: columnNames(args[0]) };
    case 'CoalescingMergeTree': return args[0] === undefined ? {} : { coalescingColumns: columnNames(args[0]) };
    case 'CollapsingMergeTree': return { signColumn: columnName(args[0]!, 0) };
    case 'VersionedCollapsingMergeTree': return { signColumn: columnName(args[0]!, 0), versionColumn: columnName(args[1]!, 1) };
    case 'ReplicatedMergeTree':
      if (args.length !== 0 && args.length !== 2) {
        throw wrongCount(`With extended storage definition syntax storage ${name} requires 0 to 2 parameters: \n` +
          "path in ZooKeeper,\nreplica name");
      }
      return args.length === 0 ? {} : { replicationPath: text(0), replicaName: text(1) };
    case 'Distributed':
      if (args.length < 3 || args.length > 5) {
        throw wrongCount('Storage Distributed requires from 3 to 5 parameters - name of configuration section with list of remote servers, name of ' +
          'remote database, name of remote table, sharding key expression (optional), policy to store data in (optional).');
      }
      if (args.length === 5 && nameArgument(args[4]!) !== 'default') {
        throw new ClickHouseError('UNKNOWN_POLICY', `Unknown storage policy \`${nameArgument(args[4]!)}\`.`);
      }
      return { clusterName: text(0), remoteDatabase: text(1), remoteTable: text(2), ...(args[3] === undefined ? {} : { shardingKey: args[3].sql }) };
    case 'Join': return { joinTable: joinDefinition(args) };
    case 'Merge':
      if (args.length !== 2) throw wrongCount('Storage Merge requires exactly 2 parameters - name of source database and regexp for table names.');
      return {};
    case 'Alias':
      if (args.length < 1 || args.length > 2) throw wrongCount('Storage Alias requires 1 or 2 arguments: [database,] table.');
      return {};
    case 'GenerateRandom':
      if (args.length > 3) throw wrongCount('Storage GenerateRandom requires at most three arguments: random_seed, max_string_length, max_array_length.');
      return {};
    case 'Memory': case 'Null': case 'Set': case 'Log': case 'TinyLog': case 'StripeLog':
      if (args.length > 0) throw wrongCount(`Engine ${name} doesn't support any arguments (${args.length} given).`);
      return {};
    case 'Buffer': return { bufferTable: parseBufferArguments(args, currentDatabase, nameArgument) };
    default: return {};
  }
}

function joinDefinition(args: readonly SqlExpression[]): JoinTableDefinition {
  if (args.length < 3) throw wrongCount('Storage Join requires at least 3 parameters: Join(ANY|ALL|SEMI|ANTI, LEFT|INNER|RIGHT, keys...).');
  const word = (index: number) => {
    const { expression } = args[index]!;
    return expression.kind === 'identifier' ? expression.name.toUpperCase() : '';
  };
  const strictness = word(0);
  if (strictness !== 'ANY' && strictness !== 'ALL' && strictness !== 'SEMI' && strictness !== 'ANTI') {
    throw bad('First parameter of storage Join must be ANY or ALL or SEMI or ANTI (without quotes).');
  }
  const type = word(1);
  if (type !== 'LEFT' && type !== 'INNER' && type !== 'RIGHT' && type !== 'FULL') {
    throw bad('Second parameter of storage Join must be LEFT or INNER or RIGHT or FULL (without quotes).');
  }
  return { strictness, type, keys: args.slice(2).map((argument, index) => columnName(argument, index + 2)) };
}

/** The Join settings that the storage works with. */
export function withJoinSettings(join: JoinTableDefinition, storage: StorageDeclaration): JoinTableDefinition {
  const values = tableSettingValues('Join', storage.settings ?? []);
  const flag = (name: string) => values.has(name) ? values.get(name) === true : undefined;
  return { ...join, ...definedValues({
    useNulls: flag('join_use_nulls'), takeLastRow: flag('join_any_take_last_row'), persistent: flag('persistent'),
  }) };
}

/** The text of an engine whose arguments the storage does not keep as they were written. */
export function engineArgumentsText(engine: EngineDeclaration): string | undefined {
  if (engine.name !== 'SummingMergeTree' && engine.name !== 'CoalescingMergeTree') return undefined;
  const [argument] = engine.arguments;
  if (argument === undefined || argument.expression.kind === 'identifier' && !argument.sql.startsWith('(')) return undefined;
  return `${engine.name}((${columnNames(argument).map(quoteName).join(', ')}))`;
}

/** Checks that an engine supports the clauses and elements of a definition. */
export function checkEngineClauses(
  engine: TableEngine, storage: StorageDeclaration, elements: { readonly indexes: number; readonly projections: number; readonly columnTtl: boolean },
): void {
  if (isMergeTreeEngine(engine)) return;
  const unsupported = (feature: string) => bad(`Engine ${engine} doesn't support ${feature}.`);
  if (storage.partitionBy !== undefined || storage.primaryKey !== undefined || storage.orderBy !== undefined || storage.sampleBy !== undefined) {
    throw unsupported('PARTITION_BY, PRIMARY_KEY, ORDER_BY or SAMPLE_BY clauses');
  }
  if (storage.ttl !== undefined || elements.columnTtl) throw unsupported('TTL clause');
  if (elements.indexes > 0) throw unsupported('skipping indices');
  if (elements.projections > 0) throw unsupported('projections');
}

/** Checks the columns that the engines of the MergeTree family read. */
export function checkEngineColumns(engine: TableEngine, fields: EngineFields, columns: readonly ColumnDefinition[], sortingKey: readonly string[]): void {
  const definitions = new Map(columns.filter((column) => column.defaultKind !== 'ALIAS').map((column) => [column.name, column.type]));
  const missing = (message: string) => new ClickHouseError('NO_SUCH_COLUMN_IN_TABLE', message);
  const wrongType = (message: string) => new ClickHouseError('BAD_TYPE_OF_FIELD', message);
  const typed = (name: string, title: string, type: DataType) => {
    const actual = definitions.get(name);
    if (actual === undefined) throw missing(`${title} column ${name} does not exist in table declaration.`);
    if (actual !== type) {
      throw wrongType(`${title} column (${name}) for storage ${engine} must have type ${type}. Provided column of type ${actual}.`);
    }
  };
  const { signColumn, versionColumn, deletedColumn, joinTable } = fields;
  if (signColumn !== undefined) typed(signColumn, 'Sign', 'Int8');
  if (versionColumn !== undefined) {
    const type = definitions.get(versionColumn);
    if (type === undefined) throw missing(`Version column ${versionColumn} does not exist in table declaration.`);
    if (!/^(?:U?Int\d+|Date(?:32)?|DateTime(?:64)?(?:\(.*\))?)$/.test(type)) {
      throw wrongType(`The column ${versionColumn} cannot be used as a version column for storage ${engine} because it is of type ${type} ` +
        '(must be of an integer type or of type Date/DateTime/DateTime64).');
    }
  }
  if (deletedColumn !== undefined) typed(deletedColumn, 'is_deleted', 'UInt8');
  const summing = fields.summingColumns ?? fields.coalescingColumns;
  for (const name of summing ?? []) {
    if (!definitions.has(name)) throw missing(`Column ${name} listed in columns to sum does not exist in table declaration.`);
  }
  const inKey = (summing ?? []).filter((name) => sortingKey.includes(name));
  if (inKey.length > 0) throw bad(`Columns: ${inKey.join(', ')} listed both in columns to sum and in sorting key. That is not allowed.`);
  for (const key of joinTable?.keys ?? []) {
    if (!definitions.has(key)) throw missing(`Key column (${key}) does not exist in table declaration.`);
  }
}

/** The engine and the clauses of an existing table, for a table with the same definition. */
export function storageOfTable(metadata: TableMetadata): { readonly storage: StorageDeclaration; readonly fields: EngineFields & Partial<TableDefinition> } {
  const { versionColumn, deletedColumn, summingColumns, signColumn, coalescingColumns, joinTable, clusterName, remoteDatabase, remoteTable, shardingKey,
    replicationPath, replicaName, mergeTable, randomTable, setPersistent, bufferTable } = metadata;
  const settings = tableSettings(metadata);
  const ttl = metadata.description?.ttl ?? metadata.ttlRules;
  return {
    storage: {
      engine: { name: metadata.engine, arguments: [] }, ...tableKeys(metadata),
      ...(settings.length === 0 ? {} : { settings }), ...(ttl === undefined ? {} : { ttl }),
    },
    fields: definedValues({ versionColumn, deletedColumn, summingColumns, signColumn, coalescingColumns, joinTable, clusterName, remoteDatabase,
      remoteTable, shardingKey, replicationPath, replicaName, mergeTable, randomTable, setPersistent, bufferTable }) as Partial<TableDefinition>,
  };
}


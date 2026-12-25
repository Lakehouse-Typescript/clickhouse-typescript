import { ClickHouseError } from '../error-definitions.js';
import { unlessDropped } from '../storage/concurrent-drop.js';
import type { MergeTreeStore, StoredMaterializedView, StoredView } from '../storage/merge-tree.js';
import type { TableName } from '../storage/table-moves.js';
import type { TableMetadata } from '../storage/types.js';
import type { BufferTables } from './buffer-tables.js';
import { forceQuoteName } from './definition-text.js';
import type {
  AttachStatement, DetachStatement, DropStatement, MoveDatabaseStatement, RenameDatabaseStatement, RenameStatement,
  TruncateDatabaseStatement, TruncateStatement, UndropStatement,
} from './object-statements.js';
import { loadingDependencies, newestFirst, queriedTables } from './table-dependencies.js';

/** How long UNDROP TABLE can restore a table. */
const UNDROP_SECONDS = 480;
const ENGINES_WITHOUT_ROWS: readonly string[] = ['Null', 'Merge', 'Buffer', 'GenerateRandom', 'Dictionary', 'Alias'];

/** What the statements about whole tables need from the server. */
export interface ObjectHost {
  readonly store: MergeTreeStore;
  readonly buffers: BufferTables;
  setting(name: string): unknown;
  databaseExists(name: string): Promise<boolean>;
  isTemporary(database: string): boolean;
  /** Stops the replication of a table. Every replica has to have the same data if the table keeps it. */
  unregisterReplica(metadata: TableMetadata, keepsData: boolean): Promise<void>;
  registerReplica(table: TableName): Promise<void>;
  /** Removes the replica of a dropped table from Keeper. */
  dropReplica(metadata: TableMetadata): Promise<void>;
  /** Forgets what the server remembers about dictionaries. */
  invalidateDictionaries(): void;
  matchesLike(value: string, pattern: string, ignoreCase: boolean): boolean;
}

/** What has a name in a database. A materialized view with its own table has metadata as well. */
export interface FoundObject {
  readonly engine: string;
  readonly view?: StoredView;
  readonly materializedView?: StoredMaterializedView;
  readonly metadata?: TableMetadata;
}

const fullName = ({ database, name }: TableName) => `${database}.${name}`;
const quotedName = ({ database, name }: TableName) => `${forceQuoteName(database)}.${forceQuoteName(name)}`;
const isSame = (left: TableName, right: TableName) => left.database === right.database && left.name === right.name;

export async function findObject({ store }: Pick<ObjectHost, 'store'>, { database, name }: TableName): Promise<FoundObject | undefined> {
  const view = await store.getView(database, name);
  if (view !== undefined) return { engine: 'View', view };
  const materializedView = await store.getMaterializedView(database, name);
  const metadata = (await store.listTables(database)).includes(name) ? await store.describeTable(database, name) : undefined;
  if (materializedView !== undefined) {
    return { engine: 'MaterializedView', materializedView, ...(metadata === undefined ? {} : { metadata }) };
  }
  return metadata === undefined ? undefined : { engine: metadata.engine, metadata };
}

export function unknownDatabase(name: string): ClickHouseError {
  return new ClickHouseError('UNKNOWN_DATABASE', `Database ${name} does not exist.`);
}

export function missingTable(table: TableName): ClickHouseError {
  return new ClickHouseError('UNKNOWN_TABLE', `Table ${fullName(table)} does not exist.`);
}

function tableExists(table: TableName): ClickHouseError {
  return new ClickHouseError('TABLE_ALREADY_EXISTS', `Table ${fullName(table)} already exists.`);
}

/** Fails if a detached table has a name that a statement wants to give to another table. */
export async function checkNameNotDetached(store: MergeTreeStore, { database, name }: TableName): Promise<void> {
  const detached = (await store.listDetachedTables(database)).find((table) => table.name === name);
  if (detached === undefined) return;
  throw new ClickHouseError('TABLE_ALREADY_EXISTS',
    `Table ${quotedName({ database, name })} already exists (detached${detached.permanently === true ? ' permanently' : ''}).`);
}

export function checkWritable(database: string): void {
  if (database === 'system' || database.toLowerCase() === 'information_schema') {
    throw new ClickHouseError('ACCESS_DENIED', `The database ${database} is read-only`);
  }
}

function checkKind(object: 'TABLE' | 'VIEW' | 'DICTIONARY', table: TableName, { engine }: FoundObject): void {
  if (object === 'VIEW' && !engine.endsWith('View')) {
    throw new ClickHouseError('INCORRECT_QUERY', `Table ${fullName(table)} is not a View.`);
  }
  if (object === 'DICTIONARY' && engine !== 'Dictionary') {
    throw new ClickHouseError('INCORRECT_QUERY', `Table ${fullName(table)} is not a Dictionary.`);
  }
  if (object === 'TABLE' && engine === 'Dictionary') {
    throw new ClickHouseError('CANNOT_DETACH_DICTIONARY_AS_TABLE', `Cannot drop/detach dictionary ${fullName(table)} as table, ` +
      'use DROP DICTIONARY or DETACH DICTIONARY query instead.');
  }
}

/** Names of tables with the ones that they need. */
type Dependencies = readonly { readonly table: TableName; readonly needs: readonly TableName[]; readonly file?: string }[];

async function allDependencies({ store }: ObjectHost, withViews: 'none' | 'materialized' | 'all'): Promise<Dependencies> {
  const dependencies: { table: TableName; needs: readonly TableName[]; file?: string }[] = [];
  for (const database of await store.listDatabases()) {
    for (const name of await unlessDropped(store.listTables(database)) ?? []) {
      const metadata = await unlessDropped(store.describeTable(database, name));
      const needs = metadata === undefined ? [] : loadingDependencies(metadata);
      if (needs.length > 0) dependencies.push({ table: { database, name }, needs });
    }
    // A detached table comes back, so what it needs has to stay.
    for (const { metadata, file } of await unlessDropped(store.describeDetachedTables(database)) ?? []) {
      const needs = loadingDependencies(metadata);
      if (needs.length > 0) dependencies.push({ table: { database, name: metadata.name }, needs, file });
    }
    if (withViews === 'none') continue;
    for (const name of await unlessDropped(store.listMaterializedViews(database)) ?? []) {
      const view = await unlessDropped(store.getMaterializedView(database, name));
      if (view?.sourceDatabase === undefined || view.sourceTable === undefined) continue;
      dependencies.push({ table: { database, name }, needs: [{ database: view.sourceDatabase, name: view.sourceTable }] });
    }
    if (withViews === 'materialized') continue;
    for (const name of await unlessDropped(store.listViews(database)) ?? []) {
      const view = await unlessDropped(store.getView(database, name));
      if (view !== undefined) dependencies.push({ table: { database, name }, needs: queriedTables(view.query, view.queryDatabase ?? database) });
    }
  }
  return dependencies;
}

/** Fails if other tables cannot do without a table. */
async function checkDependents(host: ObjectHost, table: TableName, text = fullName(table)): Promise<void> {
  if (host.isTemporary(table.database)) return;
  const [loading, referential] = [host.setting('check_table_dependencies') !== false, host.setting('check_referential_table_dependencies') === true];
  if (!loading && !referential) return;
  const dependents = await newestFirst((await allDependencies(host, referential ? 'materialized' : 'none'))
    .filter((dependency) => !isSame(dependency.table, table) && dependency.needs.some((needed) => isSame(needed, table))), host.store);
  if (dependents.length === 0) return;
  throw new ClickHouseError('HAVE_DEPENDENT_OBJECTS',
    `Cannot drop or rename ${text}, because some tables depend on it: ${dependents.map((dependent) => fullName(dependent.table)).join(', ')}.`);
}

function nameWithUuid(table: TableName, found: FoundObject): string {
  const uuid = found.view?.uuid ?? found.materializedView?.uuid ?? found.metadata?.description?.uuid;
  return fullName(table) + (uuid === undefined ? '' : ` (${uuid})`);
}

function decimalSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let unit = 0;
  for (; bytes >= 1000 && unit < units.length - 1; unit += 1) bytes /= 1000;
  return `${bytes.toFixed(2)} ${units[unit]!}`;
}

/** Protects large tables and partitions from an accidental DROP. `limit` is the value of the setting for it. */
export function checkDropSize(table: TableName, size: number, limit: unknown): void {
  const maximum = Number(limit ?? 50_000_000_000);
  if (maximum <= 0 || size <= maximum) return;
  throw new ClickHouseError('TABLE_SIZE_EXCEEDS_MAX_DROP_SIZE_LIMIT', `Table or Partition in ${fullName(table)} was not dropped.\nReason:\n` +
    `1. Size (${decimalSize(size)}) is greater than max_[table/partition]_size_to_drop (${decimalSize(maximum)})\nHow to fix this:\n` +
    '1. Pass a bigger (or set to zero) max_[table/partition]_size_to_drop through query settings');
}

async function checkSize(host: ObjectHost, table: TableName, { metadata }: FoundObject): Promise<void> {
  if (metadata === undefined || !metadata.engine.endsWith('MergeTree')) return;
  const { bytes } = await host.store.getTableStatistics(table.database, table.name);
  checkDropSize(table, Number(bytes), host.setting('max_table_size_to_drop'));
}

function refuseReplicated(metadata: TableMetadata | undefined, action: string): void {
  if (metadata?.engine === 'ReplicatedMergeTree') {
    throw new ClickHouseError('NOT_IMPLEMENTED', `${action} is not supported for replicated tables`);
  }
}

async function flushBuffer(host: ObjectHost, table: TableName, { metadata }: FoundObject): Promise<void> {
  if (metadata?.engine === 'Buffer') await host.buffers.flush(table.database, table.name);
}

export async function dropObjects(host: ObjectHost, statement: DropStatement, defaultDatabase: string): Promise<void> {
  for (const target of statement.targets) await dropObject(host, statement, { database: target.database ?? defaultDatabase, name: target.name });
  host.invalidateDictionaries();
}

async function dropObject(host: ObjectHost, statement: DropStatement, table: TableName): Promise<void> {
  const isTemporary = host.isTemporary(table.database);
  if (statement.temporary === true && !isTemporary) {
    if (statement.ifExists) return;
    throw new ClickHouseError('UNKNOWN_TABLE', `Temporary table ${table.name} doesn't exist.`);
  }
  checkWritable(table.database);
  if (!isTemporary && !await host.databaseExists(table.database)) {
    if (statement.ifExists) return;
    throw unknownDatabase(table.database);
  }
  const found = await findObject(host, table);
  if (found === undefined) {
    if (statement.ifExists) return;
    throw isTemporary ? new ClickHouseError('UNKNOWN_TABLE', `Temporary table ${table.name} doesn't exist.`) : missingTable(table);
  }
  checkKind(statement.object ?? 'TABLE', table, found);
  if (statement.ifEmpty && found.metadata !== undefined && !ENGINES_WITHOUT_ROWS.includes(found.metadata.engine) &&
      (await host.store.getTableStatistics(table.database, table.name)).rows !== 0n) {
    throw new ClickHouseError('TABLE_NOT_EMPTY', `Table ${table.name} is not empty.`);
  }
  await checkDependents(host, table, nameWithUuid(table, found));
  await checkSize(host, table, found);
  await removeObject(host, table, found, statement.sync);
}

async function removeObject(host: ObjectHost, table: TableName, found: FoundObject, sync: boolean): Promise<void> {
  const { store } = host;
  const { database, name } = table;
  const { metadata, materializedView } = found;
  if (found.view !== undefined) return store.dropView(database, name);
  if (metadata !== undefined) {
    const isReplicated = metadata.engine === 'ReplicatedMergeTree';
    if (isReplicated) await host.unregisterReplica(metadata, false);
    await flushBuffer(host, table, found);
    const isKept = !sync && host.setting('database_atomic_wait_for_drop_and_detach_synchronously') !== true && !isReplicated &&
      materializedView === undefined && !host.isTemporary(database) && hasFiles(metadata) &&
      (await store.getDatabase(database))?.engine !== 'Memory';
    try {
      await store.dropTable(database, name, isKept ? UNDROP_SECONDS : 0);
    } catch (error) {
      if (isReplicated) await host.registerReplica(table);
      throw error;
    }
    if (isReplicated) await host.dropReplica(metadata);
    if (metadata.engine === 'Buffer') host.buffers.forget(database, name);
  }
  if (materializedView !== undefined) await store.dropMaterializedView(database, name);
}

/** Whether rows of a table are on the disk, so that UNDROP TABLE can restore them. */
function hasFiles(metadata: TableMetadata): boolean {
  return metadata.engine.endsWith('MergeTree') || ['Log', 'TinyLog', 'StripeLog', 'Set', 'Join'].includes(metadata.engine);
}

export async function detachObject(host: ObjectHost, statement: DetachStatement, defaultDatabase: string): Promise<void> {
  const table = { database: statement.database ?? defaultDatabase, name: statement.name };
  if (statement.temporary === true || host.isTemporary(table.database)) {
    throw new ClickHouseError('SYNTAX_ERROR', 'DETACH of TEMPORARY tables are not supported.');
  }
  checkWritable(table.database);
  if (!await host.databaseExists(table.database)) {
    if (statement.ifExists) return;
    throw unknownDatabase(table.database);
  }
  const found = await findObject(host, table);
  if (found === undefined) {
    if (statement.ifExists) return;
    throw missingTable(table);
  }
  checkKind(statement.object, table, found);
  refuseReplicated(found.metadata, 'DETACH TABLE');
  // A server whose permanently detached table is needed by others could not start.
  if (statement.permanently) await checkDependents(host, table, nameWithUuid(table, found));
  await flushBuffer(host, table, found);
  await host.store.detachTable(table.database, table.name, statement.permanently);
  if (found.engine === 'Buffer') host.buffers.forget(table.database, table.name);
  host.invalidateDictionaries();
}

function wrongAttachment(object: 'TABLE' | 'DICTIONARY', table: TableName, isDictionary: boolean): ClickHouseError {
  return new ClickHouseError('INCORRECT_QUERY', `Cannot ATTACH ${object} ${fullName(table)}, it is a ${isDictionary ? 'Dictionary' : 'Table'}.`);
}

export async function attachObject(host: ObjectHost, statement: AttachStatement, defaultDatabase: string): Promise<void> {
  const table = { database: statement.database ?? defaultDatabase, name: statement.name };
  checkWritable(table.database);
  if (!await host.databaseExists(table.database)) throw unknownDatabase(table.database);
  const existing = await findObject(host, table);
  if (existing !== undefined) {
    if (statement.ifNotExists) return;
    if (existing.engine === 'Dictionary' && statement.object === 'TABLE') throw wrongAttachment(statement.object, table, true);
    throw tableExists(table);
  }
  const detached = (await host.store.listDetachedTables(table.database)).find((candidate) => candidate.name === table.name);
  if (detached === undefined) {
    throw new ClickHouseError('CANNOT_GET_CREATE_TABLE_QUERY', `Table ${forceQuoteName(table.name)} doesn't exist.`);
  }
  const isDictionary = detached.engine === 'Dictionary';
  if (isDictionary !== (statement.object === 'DICTIONARY')) {
    throw wrongAttachment(statement.object, table, isDictionary);
  }
  await host.store.attachTable(table.database, table.name);
  host.invalidateDictionaries();
}

export async function undropObject(host: ObjectHost, statement: UndropStatement, defaultDatabase: string): Promise<void> {
  const table = { database: statement.database ?? defaultDatabase, name: statement.name };
  checkWritable(table.database);
  if (!await host.databaseExists(table.database)) throw unknownDatabase(table.database);
  if (await findObject(host, table) !== undefined) {
    throw new ClickHouseError('TABLE_ALREADY_EXISTS', `Cannot undrop table, ${fullName(table)} already exists.`);
  }
  await checkNameNotDetached(host.store, table);
  if (await host.store.undropTable(table.database, table.name, statement.uuid)) return;
  throw new ClickHouseError('UNKNOWN_TABLE', `Table ${fullName(table)}${statement.uuid === undefined ? '' : ` (${statement.uuid})`} ` +
    'is being dropped, has been dropped, or the database engine does not support UNDROP.');
}

export async function renameObjects(host: ObjectHost, statement: RenameStatement, defaultDatabase: string): Promise<void> {
  for (const pair of statement.pairs) {
    const from = { database: pair.from.database ?? defaultDatabase, name: pair.from.name };
    const to = { database: pair.to.database ?? defaultDatabase, name: pair.to.name };
    for (const { database } of [from, to]) {
      checkWritable(database);
      if (!host.isTemporary(database) && !await host.databaseExists(database)) throw unknownDatabase(database);
      if ((await host.store.getDatabase(database))?.engine === 'Memory') {
        throw new ClickHouseError('NOT_IMPLEMENTED', 'Memory: renameTable() is not supported.');
      }
    }
    if (statement.exchange) await exchange(host, statement, from, to);
    else await rename(host, statement, from, to, pair.ifExists === true);
  }
  host.invalidateDictionaries();
}

async function movedObject(host: ObjectHost, statement: RenameStatement, table: TableName): Promise<FoundObject> {
  const found = await findObject(host, table);
  if (found === undefined) throw new ClickHouseError('UNKNOWN_TABLE', `Table ${quotedName(table)} doesn't exist.`);
  if (statement.object === 'DICTIONARY' && found.engine !== 'Dictionary') {
    throw new ClickHouseError('INCORRECT_QUERY',
      'Use RENAME/EXCHANGE TABLE (instead of RENAME/EXCHANGE DICTIONARY) for tables.');
  }
  return found;
}

async function rename(host: ObjectHost, statement: RenameStatement, from: TableName, to: TableName, ifExists: boolean): Promise<void> {
  if (await findObject(host, from) === undefined) {
    if (ifExists) return;
    await checkDependents(host, from);
  }
  const { metadata } = await movedObject(host, statement, from);
  if (await findObject(host, to) !== undefined) throw tableExists(to);
  await checkNameNotDetached(host.store, to);
  await checkDependents(host, from);
  if (metadata?.engine !== 'ReplicatedMergeTree') return moveTables(host, [{ from, to }]);
  let isMoved = false;
  try {
    await host.unregisterReplica(metadata, true);
    await moveTables(host, [{ from, to }]);
    isMoved = true;
    await host.registerReplica(to);
  } catch (error) {
    try {
      if (isMoved) await moveTables(host, [{ from: to, to: from }]);
      await host.registerReplica(from);
    } catch (recoveryError) {
      throw new AggregateError([error, recoveryError], `RENAME TABLE failed and could not restore ${fullName(from)}`);
    }
    throw error;
  }
}

async function moveTables(host: ObjectHost, moves: readonly { readonly from: TableName; readonly to: TableName }[]): Promise<void> {
  await host.store.moveTables(moves);
  host.buffers.move(moves);
}

async function exchange(host: ObjectHost, statement: RenameStatement, first: TableName, second: TableName): Promise<void> {
  for (const table of [first, second]) refuseReplicated((await movedObject(host, statement, table)).metadata, 'EXCHANGE TABLES');
  if (isSame(first, second)) return;
  const other = (table: TableName) => isSame(table, first) ? second : isSame(table, second) ? first : table;
  const dependencies = (await allDependencies(host, 'all')).map(({ table, needs }) => ({ table: other(table), needs }));
  const cycle = findCycle(dependencies, [first, second]);
  if (cycle !== undefined) {
    throw new ClickHouseError('INFINITE_LOOP', `Cannot exchange '${fullName(first)}' and '${fullName(second)}', ` +
      `because it will lead to cyclic dependencies: ${cycle.map(({ table, needs }) =>
        `${fullName(table)} -> [${needs.map(fullName).join(', ')}]`).join('; ')}.`);
  }
  await moveTables(host, [{ from: first, to: second }, { from: second, to: first }]);
}

/** The dependencies on the way from one of some tables back to it. */
function findCycle(dependencies: Dependencies, starts: readonly TableName[]): Dependencies | undefined {
  const search = (table: TableName, path: Dependencies): Dependencies | undefined => {
    const dependency = dependencies.find((candidate) => isSame(candidate.table, table));
    if (dependency === undefined) return undefined;
    if (path.includes(dependency)) return path;
    for (const needed of dependency.needs) {
      const cycle = search(needed, [...path, dependency]);
      if (cycle !== undefined) return cycle;
    }
    return undefined;
  };
  for (const start of starts) {
    const cycle = search(start, []);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
}

async function objectNames({ store }: ObjectHost, database: string): Promise<readonly string[]> {
  return [...new Set([...await store.listTables(database), ...await store.listViews(database), ...await store.listMaterializedViews(database)])].sort();
}

export async function renameDatabase(host: ObjectHost, { name, newName, ifExists }: RenameDatabaseStatement): Promise<void> {
  for (const database of [name, newName]) checkWritable(database);
  if (!await host.databaseExists(name)) {
    if (ifExists) return;
    throw unknownDatabase(name);
  }
  if (await host.databaseExists(newName)) throw new ClickHouseError('DATABASE_ALREADY_EXISTS', `Database ${newName} already exists.`);
  if ((await host.store.getDatabase(name))?.engine === 'Memory') {
    throw new ClickHouseError('NOT_IMPLEMENTED', 'Memory: RENAME DATABASE is not supported.');
  }
  for (const table of await objectNames(host, name)) {
    await checkDependents(host, { database: name, name: table });
    refuseReplicated((await findObject(host, { database: name, name: table }))?.metadata, 'RENAME DATABASE');
  }
  await host.buffers.flushAll(name);
  await host.store.renameDatabase(name, newName);
  host.buffers.forgetDatabase(name);
  host.invalidateDictionaries();
}

export async function moveDatabase(host: ObjectHost, { kind, name, tolerant }: MoveDatabaseStatement): Promise<void> {
  checkWritable(name);
  const exists = await host.databaseExists(name);
  if (kind === 'attachDatabase') {
    if (exists) {
      if (tolerant) return;
      throw new ClickHouseError('DATABASE_ALREADY_EXISTS', `Database ${name} already exists.`);
    }
    if (!await host.store.attachDatabase(name)) {
      throw new ClickHouseError('UNKNOWN_DATABASE_ENGINE', 'Database engine must be specified for ATTACH DATABASE query.');
    }
  } else {
    if (!exists) {
      if (tolerant) return;
      throw unknownDatabase(name);
    }
    for (const table of await host.store.listTables(name)) refuseReplicated(await host.store.describeTable(name, table), 'DETACH DATABASE');
    await host.buffers.flushAll(name);
    await host.store.detachDatabase(name);
    host.buffers.forgetDatabase(name);
  }
  host.invalidateDictionaries();
}

export async function truncateObject(host: ObjectHost, statement: TruncateStatement, defaultDatabase: string): Promise<void> {
  const table = { database: statement.database ?? defaultDatabase, name: statement.name };
  const isTemporary = host.isTemporary(table.database);
  if (statement.temporary === true && !isTemporary) {
    if (statement.ifExists) return;
    throw new ClickHouseError('UNKNOWN_TABLE', `Temporary table ${table.name} doesn't exist.`);
  }
  checkWritable(table.database);
  if (!isTemporary && !await host.databaseExists(table.database)) {
    if (statement.ifExists) return;
    throw unknownDatabase(table.database);
  }
  const found = await findObject(host, table);
  if (found === undefined) {
    if (statement.ifExists) return;
    throw missingTable(table);
  }
  if (statement.object !== undefined) checkKind(statement.object, table, found);
  if (!canTruncate(found)) throw new ClickHouseError('NOT_IMPLEMENTED', `Truncate is not supported by storage ${found.engine}.`);
  await checkSize(host, table, found);
  await truncate(host, table, found, statement.sync);
}

function canTruncate({ engine }: FoundObject): boolean {
  return engine !== 'View' && !ENGINES_WITHOUT_ROWS.includes(engine);
}

/** Removes the rows of a table. A view that writes to another table leaves that one as it is. */
async function truncate(host: ObjectHost, { database, name }: TableName, { metadata }: FoundObject, sync: boolean): Promise<void> {
  if (metadata === undefined) return;
  await host.store.truncateTable(database, name, {
    sync, removePartsImmediately: host.setting('truncate_removes_parts_immediately') === true,
  });
}

export async function truncateDatabase(host: ObjectHost, statement: TruncateDatabaseStatement): Promise<void> {
  const { database, like } = statement;
  checkWritable(database);
  if (!await host.databaseExists(database)) {
    if (statement.ifExists) return;
    throw unknownDatabase(database);
  }
  for (const name of await objectNames(host, database)) {
    if (like !== undefined && host.matchesLike(name, like.pattern, like.ignoreCase) === like.not) continue;
    const table = { database, name };
    const found = await findObject(host, table);
    if (found === undefined) continue;
    if (statement.drop) await removeObject(host, table, found, false);
    else if (canTruncate(found)) await truncate(host, table, found, false);
  }
  host.invalidateDictionaries();
}

import { stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { AccessRoleGrantInfo } from '../storage/access-control.js';
import { normalizeAddressValue } from '../storage/address-types.js';
import { unlessDropped } from '../storage/concurrent-drop.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import type { MergeTreeStore, PartStatistics, StoredMaterializedView, StoredView } from '../storage/merge-tree.js';
import type { TableName } from '../storage/table-moves.js';
import { fixedStringLength, isFixedStringDataType } from '../storage/fixed-string.js';
import { type ColumnDefinition, type ColumnValue, isDataType, type TableMetadata } from '../storage/types.js';
import {
  catalogKeys, columnCodecText, columnDefaultKind, columnDefaultText, createMaterializedViewText, createTableText, createViewText,
  engineFullText, singleLineText, skippingIndexText, skippingIndexTypeText, tableKeys,
} from './create-table-text.js';
import type { SelectStatement } from './ast.js';
import { expressionColumnName } from './column-names.js';
import { referencedColumns } from './expression-columns.js';
import { singleLineQuery } from './query-format.js';
import { commentText, forceQuoteName, keyElements, projectionText, qualifiedNameText, selectLineText } from './definition-text.js';
import { queryParameters, type QueryParameter } from './parameterized-views.js';
import { parseExpression, parseStatement } from './parser.js';
import {
  completeSystemRows, constantSystemRows, INFORMATION_SCHEMA_DATABASES, informationSchemaView, informationSchemaViews, systemCatalogTable,
  systemTableColumns,
} from './system-catalog.js';
import { loadingDependencies, newestFirst } from './table-dependencies.js';
import { typeText } from './type-text.js';

type Row = Record<string, ColumnValue>;

/** What the system tables need from the server. */
export interface SystemTablesHost {
  readonly store: MergeTreeStore;
  readonly version: string;
  /** The databases of the storage that the session can see, with its database of temporary tables. */
  databases(): Promise<readonly string[]>;
  isTemporary(database: string): boolean;
  /** Whether the user may see a table. */
  isVisible(database: string, table: string): Promise<boolean>;
  aliasTarget(database: string, table: string): Promise<{ readonly database: string; readonly name: string } | undefined>;
  /** The columns that a user can see. */
  columns(metadata: TableMetadata): readonly ColumnDefinition[];
  evaluateView(view: StoredView | StoredMaterializedView): Promise<{ readonly columns: readonly string[]; readonly columnTypes?: readonly (string | undefined)[] }>;
  /** The query of a view with the databases of its tables. */
  viewQuery(view: StoredView | StoredMaterializedView): string;
  user(): string;
  /** Parses the query of a projection and replaces the names from its WITH clause. */
  projectionQuery(sql: string): SelectStatement;
  roleGrants(): Promise<readonly AccessRoleGrantInfo[]>;
  /** The rows of system.view_refreshes. */
  viewRefreshes(): readonly Row[];
}

const NIL_UUID = 0n;
const EPOCH = 0;

/** Tables of features that this server does not have. They are empty, as on a server that does not use the feature. */
const EMPTY_TABLES = ['asynchronous_inserts', 'azure_queue_metadata', 'azure_queue_settings', 'backups', 'certificates', 'database_replicas',
  'distribution_queue', 'dropped_tables_parts', 'filesystem_cache', 'filesystem_cache_settings', 'graphite_retentions', 'hypothetical_indexes',
  'hypothetical_projections', 'iceberg_files', 'iceberg_history', 'kafka_consumers', 'masking_policies', 'merges', 'moves', 'named_collections',
  'part_moves_between_shards', 'projection_parts', 'projection_parts_columns', 'quota_limits', 'query_cache', 'remote_data_paths',
  'replicated_fetches', 'resources', 'rocksdb', 'row_policies', 's3_queue_metadata', 's3_queue_settings', 'scheduler',
  'settings_profile_elements', 'workloads'];
const CONSTANT_TABLES = ['aggregate_function_combinators', 'codecs', 'collations', 'data_type_families', 'keywords', 'privileges'];
/** Catalogs of objects of which this server has only some. */
const SUPPORTED: Readonly<Record<string, ReadonlySet<string>>> = {
  data_skipping_index_types: new Set(['minmax', 'set', 'bloom_filter', 'text', 'tokenbf_v1', 'ngrambf_v1', 'sparse_grams']),
  database_engines: new Set(['Atomic', 'Memory']),
  dictionary_layouts: new Set(['flat', 'hashed', 'hashed_array', 'range_hashed', 'complex_key_hashed', 'complex_key_hashed_array',
    'complex_key_range_hashed']),
  dictionary_sources: new Set(['clickhouse']),
  table_engines: new Set(['MergeTree', 'ReplacingMergeTree', 'SummingMergeTree', 'CollapsingMergeTree', 'VersionedCollapsingMergeTree',
    'CoalescingMergeTree', 'AggregatingMergeTree', 'ReplicatedMergeTree', 'Join', 'Set', 'Dictionary', 'Distributed', 'Merge', 'Null', 'Alias',
    'GenerateRandom', 'Memory', 'Log', 'TinyLog', 'StripeLog', 'Buffer', 'View', 'MaterializedView']),
  table_functions: new Set(['cluster', 'clusterAllReplicas', 'file', 'format', 'generateRandom', 'generateSeries', 'generate_series', 'input',
    'merge', 'numbers', 'numbers_mt', 'null', 'remote', 'remoteSecure', 'url', 'values', 'view', 'zeros', 'zeros_mt']),
};
const DYNAMIC_TABLES = ['build_options', 'columns', 'constraints', 'current_roles', 'data_skipping_indices', 'databases', 'detached_parts',
  'detached_tables', 'disks', 'dropped_tables', 'enabled_roles', 'parts', 'projections', 'quota_usage', 'quotas', 'quotas_usage',
  'settings_profiles', 'storage_policies', 'tables', 'view_refreshes'];

/** The system tables that this module provides. */
const CATALOG_TABLE_NAMES: readonly string[] = [...EMPTY_TABLES, ...CONSTANT_TABLES, ...Object.keys(SUPPORTED), ...DYNAMIC_TABLES];

/** Adds columns that are computed when a query reads them. */
function lazy(row: Row, columns: Readonly<Record<string, () => ColumnValue>>): Row {
  for (const [name, compute] of Object.entries(columns)) {
    let known: { readonly value: ColumnValue } | undefined;
    Object.defineProperty(row, name, { enumerable: true, configurable: true, get: () => (known ??= { value: compute() }).value });
  }
  return row;
}

/** Whether a query can read one of the columns: `*` or the name occurs in it. A missing query can read everything. */
export function readsColumns(query: unknown, names: readonly string[]): boolean {
  if (query === undefined) return true;
  const visit = (value: unknown): boolean => {
    if (typeof value === 'string') return names.some((name) => value === name || value.endsWith('.' + name));
    if (Array.isArray(value)) return value.some(visit);
    if (typeof value !== 'object' || value === null || value instanceof Uint8Array) return false;
    if ('kind' in value && (value.kind === 'star' || value.kind === 'columns' || value.kind === 'columnsMatcher')) return true;
    return Object.values(value).some(visit);
  };
  return visit(query);
}

export class SystemTables {
  constructor(private readonly host: SystemTablesHost) {}

  /** The rows of a table that isCatalogTable accepts. `query` is the query that reads it. */
  async rows(table: string, query?: unknown): Promise<readonly Row[]> {
    return completeSystemRows(table, await this.incompleteRows(table, query));
  }

  private async viewRefreshes(): Promise<Row[]> {
    const rows: Row[] = [];
    for (const row of this.host.viewRefreshes()) if (await this.host.isVisible(String(row.database), String(row.view))) rows.push(row);
    return rows;
  }

  private async incompleteRows(table: string, query: unknown): Promise<Row[]> {
    if (EMPTY_TABLES.includes(table)) return [];
    const supported = SUPPORTED[table];
    if (supported !== undefined || CONSTANT_TABLES.includes(table)) {
      const rows = constantSystemRows(table) ?? [];
      return rows.filter((row) => supported === undefined || supported.has(String(row.name))).map((row) => ({ ...row }));
    }
    switch (table) {
      case 'tables': return this.tables(query);
      case 'view_refreshes': return this.viewRefreshes();
      case 'columns': return this.columns(query);
      case 'databases': return this.databases();
      case 'parts': return this.parts(query);
      case 'data_skipping_indices': return this.fromTables((metadata) => metadata.skipIndexes.map((index) => ({
        name: index.name, type: index.type ?? 'minmax', creation: 'Explicit', granularity: BigInt(index.granularity),
        type_full: skippingIndexTypeText(index), expr: indexExpression(skippingIndexText(index)),
      })));
      case 'projections': return this.fromTables((metadata) => (metadata.description?.projections ?? []).map((projection) => ({
        name: projection.name, ...projectionShape(this.host.projectionQuery(projection.query)), query: singleLineQuery(projectionText(projection.query)),
        settings: (projection.settings ?? []).map((setting) => [setting.name, setting.value]),
      })));
      case 'constraints': return this.fromTables((metadata) => (metadata.description?.constraints ?? []).map((constraint) => ({
        name: constraint.name, type: constraint.kind, expression: keyElements(constraint.expression).join(', '),
      })));
      case 'detached_parts': return this.detachedParts();
      case 'detached_tables': return this.detachedTables();
      case 'dropped_tables': return this.droppedTables();
      case 'disks': return this.disks();
      case 'storage_policies': return [{ policy_name: 'default', volume_name: 'default', volume_priority: 1n, disks: ['default'],
        volume_type: 'JBOD', perform_ttl_move_on_insert: 1, load_balancing: 'ROUND_ROBIN' }];
      case 'settings_profiles': return [{ name: 'default', storage: 'users_xml' }];
      case 'quotas': return [{ name: 'default', storage: 'users_xml', keys: ['user_name'], apply_to_list: ['default'] }];
      case 'quota_usage': return [{ quota_name: 'default', quota_key: this.host.user() }];
      case 'quotas_usage': return [{ quota_name: 'default', quota_key: this.host.user(), is_current: 1 }];
      case 'current_roles':
      case 'enabled_roles':
        return this.roles(table);
      case 'build_options': return buildOptions(this.host.version);
      default: throw new Error(`Missing rows of system.${table}`);
    }
  }

  /** The columns of a view, for one that was created without a list of columns by reading it. */
  async viewColumns(view: StoredView | StoredMaterializedView): Promise<readonly ColumnDefinition[]> {
    if (view.columns !== undefined) return view.columns;
    if (viewParameters(view).length > 0) return [];
    return this.resultColumns(await this.host.evaluateView(view));
  }

  resultColumns(result: Awaited<ReturnType<SystemTablesHost['evaluateView']>>): readonly ColumnDefinition[] {
    return result.columns.map((name, index) => {
      const type = result.columnTypes?.[index];
      return { name, type: type !== undefined && isDataType(type) ? type : 'String' };
    });
  }

  private async roles(table: string): Promise<Row[]> {
    const grants = await this.host.roleGrants();
    const rows: Row[] = [];
    const pending = grants.filter((grant) => grant.userName === this.host.user()).map((grant) => ({ grant, direct: true }));
    const seen = new Set<string>();
    for (const { grant, direct } of pending) {
      if (seen.has(grant.grantedRoleName)) continue;
      seen.add(grant.grantedRoleName);
      const row = { role_name: grant.grantedRoleName, with_admin_option: Number(grant.withAdminOption), is_default: 1 };
      if (table === 'current_roles') {
        if (direct) rows.push(row);
        continue;
      }
      rows.push({ ...row, is_current: Number(direct) });
      pending.push(...grants.filter((inner) => inner.roleName === grant.grantedRoleName).map((inner) => ({ grant: inner, direct: false })));
    }
    return rows;
  }

  private async *storedTables(): AsyncGenerator<{ readonly database: string; readonly visibleDatabase: string; readonly metadata: TableMetadata }> {
    for (const database of await this.host.databases()) {
      if (INFORMATION_SCHEMA_DATABASES.includes(database)) continue;
      const visibleDatabase = this.host.isTemporary(database) ? '' : database;
      for (const table of await unlessDropped(this.host.store.listTables(database)) ?? []) {
        if (!await this.host.isVisible(database, table)) continue;
        const metadata = await unlessDropped(this.host.store.describeTable(database, table));
        if (metadata !== undefined) yield { database, visibleDatabase, metadata };
      }
    }
  }

  private async fromTables(rowsOf: (metadata: TableMetadata) => readonly Row[]): Promise<Row[]> {
    const rows: Row[] = [];
    for await (const { visibleDatabase, metadata } of this.storedTables()) {
      rows.push(...rowsOf(metadata).map((row) => ({ database: visibleDatabase, table: metadata.name, ...row })));
    }
    return rows;
  }

  private async views(): Promise<{ readonly plain: readonly StoredView[]; readonly materialized: readonly StoredMaterializedView[] }> {
    const plain: StoredView[] = [];
    const materialized: StoredMaterializedView[] = [];
    const { store } = this.host;
    for (const database of await this.host.databases()) {
      if (INFORMATION_SCHEMA_DATABASES.includes(database)) continue;
      for (const name of await unlessDropped(store.listViews(database)) ?? []) {
        const view = await unlessDropped(store.getView(database, name));
        if (view !== undefined && await this.host.isVisible(database, name)) plain.push(view);
      }
      for (const name of await unlessDropped(store.listMaterializedViews(database)) ?? []) {
        const view = await unlessDropped(store.getMaterializedView(database, name));
        if (view !== undefined && await this.host.isVisible(database, name)) materialized.push(view);
      }
    }
    return { plain, materialized };
  }

  private async tables(query: unknown): Promise<Row[]> {
    const { store } = this.host;
    const rows: Row[] = [];
    const { plain, materialized } = await this.views();
    const owned = new Map(materialized.filter((view) => view.ownsTarget).map((view) => [`${view.targetDatabase}.${view.targetTable}`, view]));
    const dependents = new Map<string, StoredMaterializedView[]>();
    for (const view of materialized) {
      if (view.sourceDatabase === undefined || view.sourceTable === undefined) continue;
      const key = `${view.sourceDatabase}.${view.sourceTable}`;
      dependents.set(key, [...dependents.get(key) ?? [], view]);
    }
    let loading: { readonly table: TableMetadata; readonly needs: readonly TableName[] }[] = [];
    if (readsColumns(query, ['loading_dependencies_database', 'loading_dependencies_table', 'loading_dependent_database', 'loading_dependent_table'])) {
      for await (const { metadata } of this.storedTables()) loading.push({ table: metadata, needs: loadingDependencies(metadata) });
      loading = [...await newestFirst(loading.filter((entry) => entry.needs.length > 0), store)];
    }
    const dependencies = (database: string, name: string): Row => {
      const views = dependents.get(`${database}.${name}`) ?? [];
      const needs = loading.find(({ table }) => table.database === database && table.name === name)?.needs ?? [];
      const needing = loading.filter((other) => other.needs.some((needed) => needed.database === database && needed.name === name));
      return { dependencies_database: views.map((view) => view.database), dependencies_table: views.map((view) => view.name),
        loading_dependencies_database: needs.map((table) => table.database), loading_dependencies_table: needs.map((table) => table.name),
        loading_dependent_database: needing.map(({ table }) => table.database), loading_dependent_table: needing.map(({ table }) => table.name) };
    };
    const readsStatistics = readsColumns(query, ['total_rows', 'total_bytes', 'total_bytes_uncompressed', 'parts', 'active_parts', 'total_marks']);
    for await (const { database, visibleDatabase, metadata } of this.storedTables()) {
      const name = metadata.name;
      const view = owned.get(`${database}.${name}`);
      const temporary = this.host.isTemporary(database);
      const target = metadata.engine === 'Alias' ? await this.host.aliasTarget(database, name) : undefined;
      const source = target === undefined ? metadata : await store.describeTable(target.database, target.name).catch(() => undefined);
      const isMergeTree = metadata.engine.endsWith('MergeTree');
      const directory = store.objectPath(database, name);
      const metadataPath = join(directory, 'metadata.json');
      const dataPath = source === undefined || isWithoutData(source) ? undefined : store.objectPath(source.database, source.name);
      const file = await unlessDropped(stat(metadataPath));
      const statistics = await unlessDropped(this.tableStatistics(metadata, source, readsStatistics, view !== undefined));
      if (file === undefined || statistics === undefined) continue;
      rows.push(lazy({
        database: visibleDatabase, name, uuid: uuidValue(view?.uuid ?? metadata.description?.uuid), is_temporary: Number(temporary),
        engine: view === undefined ? metadata.engine : 'MaterializedView',
        data_paths: temporary || dataPath === undefined ? [] : [`${dataPath}/`],
        metadata_path: temporary ? '' : metadataPath,
        metadata_modification_time: Math.floor(file.mtimeMs / 1000),
        ...dependencies(database, name),
        skipping_indices_types: metadata.skipIndexes.map((index) => index.type ?? 'minmax'),
        storage_policy: isMergeTree && view === undefined ? 'default' : '',
        ...statistics,
        comment: (view === undefined ? metadata.description?.comment : view.comment) ?? '',
        definer: definerText(view),
        has_own_data: Number(view === undefined && isMergeTree || ['Join', 'Set', 'Log', 'TinyLog', 'StripeLog'].includes(metadata.engine)),
      }, {
        create_table_query: () => singleLineText(view === undefined ? createTableText(metadata, temporary)
          : createMaterializedViewText(view, this.host.viewQuery(view), metadata)),
        engine_full: () => view === undefined ? engineFullText(metadata) : '',
        as_select: () => view === undefined ? '' : selectLineText(this.host.viewQuery(view)),
        ...(view === undefined && isMergeTree ? keyColumns(metadata) : {}),
        _primary_key_columns: () => {
          const keys = tableKeys(metadata);
          const columns = keys.orderBy === undefined || view !== undefined ? [] : keyElements(keys.primaryKey ?? keys.orderBy);
          return columns.length === 0 ? [''] : columns.map((column) => column.replace(/ DESC$/, ''));
        },
      }));
    }
    for (const view of [...plain, ...materialized.filter((candidate) => !candidate.ownsTarget)]) {
      const isMaterialized = 'ownsTarget' in view;
      const path = store.objectPath(view.database, view.name, isMaterialized ? 'materializedView' : 'view');
      const file = await unlessDropped(stat(path));
      if (file === undefined) continue;
      rows.push(viewRow(view, isMaterialized ? 'MaterializedView' : 'View', this.host.viewQuery(view), {
        metadata_path: path, metadata_modification_time: Math.floor(file.mtimeMs / 1000), ...dependencies(view.database, view.name),
      }));
    }
    rows.push(...systemTableNames().map(systemTableRow));
    for (const database of INFORMATION_SCHEMA_DATABASES) {
      for (const name of informationSchemaViews(database)!) {
        const view = informationSchemaView(database, name)!;
        rows.push(viewRow(view, 'View', view.query, { metadata_path: '', metadata_modification_time: EPOCH }));
      }
    }
    return rows;
  }

  private async tableStatistics(
    metadata: TableMetadata, source: TableMetadata | undefined, needed: boolean, isView: boolean,
  ): Promise<Row> {
    if (source === undefined || !needed || ['Dictionary', 'Merge', 'GenerateRandom', 'Distributed'].includes(source.engine)) return {};
    const statistics = await this.host.store.getTableStatistics(source.database, source.name);
    const totals = { total_rows: statistics.rows, total_bytes: statistics.bytes };
    if (!metadata.engine.endsWith('MergeTree') || isView) return totals;
    const parts = (await this.host.store.getTablePartColumns(source.database, source.name)).filter((column) => column.part.active);
    const marks = new Map(parts.map((column) => [column.part.path, column.part.marks]));
    return {
      ...totals, parts: BigInt(statistics.parts), active_parts: BigInt(statistics.activeParts),
      total_bytes_uncompressed: parts.reduce((sum, column) => sum + column.columnDataUncompressedBytes, 0n),
      total_marks: [...marks.values()].reduce((sum, count) => sum + count, 0n),
    };
  }

  private async columns(query: unknown): Promise<Row[]> {
    const { store } = this.host;
    const rows: Row[] = [];
    const readsSizes = readsColumns(query, ['data_compressed_bytes', 'data_uncompressed_bytes', 'marks_bytes']);
    const { plain, materialized } = await this.views();
    const owned = new Set(materialized.filter((view) => view.ownsTarget).map((view) => `${view.database}.${view.name}`));
    for await (const { database, visibleDatabase, metadata } of this.storedTables()) {
      const target = metadata.engine === 'Alias' ? await this.host.aliasTarget(database, metadata.name) : undefined;
      let described = metadata;
      if (target !== undefined) {
        const view = await store.getView(target.database, target.name);
        const source = view === undefined ? await store.describeTable(target.database, target.name).catch(() => undefined) : undefined;
        if (view === undefined && source === undefined) continue;
        described = { ...metadata, columns: view === undefined ? source!.columns : await this.viewColumns(view) };
      }
      const sizes = readsSizes && metadata.engine.endsWith('MergeTree')
        ? columnSizes(await unlessDropped(store.getTablePartColumns(database, metadata.name)) ?? []) : undefined;
      // The keys belong to the inner table of a materialized view, not to the view.
      const keyed = owned.has(`${database}.${metadata.name}`) ? undefined : metadata;
      rows.push(...columnRows(visibleDatabase, metadata.name, this.host.columns(described), keyed, sizes));
    }
    for (const view of [...plain, ...materialized.filter((candidate) => !candidate.ownsTarget)]) {
      rows.push(...columnRows(view.database, view.name, await this.viewColumns(view)));
    }
    for (const table of systemTableNames()) {
      rows.push(...columnRows('system', table, systemTableColumns(table)!.map((column) => ({
        name: column.name, type: column.type, comment: column.comment,
        ...(column.alias === undefined ? {} : { defaultKind: 'ALIAS' as const, defaultExpression: column.alias }),
      }))));
    }
    for (const database of INFORMATION_SCHEMA_DATABASES) {
      for (const name of informationSchemaViews(database)!) {
        rows.push(...columnRows(database, name, informationSchemaView(database, name)!.columns!));
      }
    }
    return rows;
  }

  private async databases(): Promise<Row[]> {
    const { store } = this.host;
    const databases = (await this.host.databases()).filter((name) => !this.host.isTemporary(name) && !INFORMATION_SCHEMA_DATABASES.includes(name));
    const rows: Row[] = await Promise.all([...databases, 'system'].map(async (name) => {
      const definition = name === 'system' ? undefined : await store.getDatabase(name);
      return { name, engine: definition?.engine ?? 'Atomic', engine_full: definition?.engine ?? 'Atomic', comment: definition?.comment ?? '',
        data_path: join(store.root, name), metadata_path: '', uuid: uuidValue(definition?.uuid) };
    }));
    rows.push(...INFORMATION_SCHEMA_DATABASES.map((name) => ({ name, engine: 'Memory', engine_full: 'Memory', data_path: store.root })));
    return rows.sort((left, right) => String(left.name) < String(right.name) ? -1 : 1);
  }

  private async parts(query: unknown): Promise<Row[]> {
    const rows: Row[] = [];
    const readsColumnSizes = readsColumns(query, ['data_uncompressed_bytes']);
    for await (const { database, visibleDatabase, metadata } of this.storedTables()) {
      if (!metadata.engine.endsWith('MergeTree')) continue;
      const parts = await unlessDropped(this.host.store.getTableParts(database, metadata.name)) ?? [];
      if (parts.length === 0) continue;
      const uncompressed = new Map<string, bigint>();
      if (readsColumnSizes) {
        for (const { part, columnDataUncompressedBytes } of await unlessDropped(this.host.store.getTablePartColumns(database, metadata.name)) ?? []) {
          uncompressed.set(part.path, (uncompressed.get(part.path) ?? 0n) + columnDataUncompressedBytes);
        }
      }
      for (const part of parts) {
        const { minBlockNumber = 0, maxBlockNumber = 0, level = 0, dataVersion, name } = part.metadata;
        rows.push({
          partition: part.partition, name, uuid: 0n, part_type: 'Wide', part_storage_type: 'Full', active: Number(part.active),
          marks: part.marks, rows: BigInt(part.metadata.rows), files: part.files, bytes_on_disk: part.bytesOnDisk,
          data_compressed_bytes: part.dataCompressedBytes, data_uncompressed_bytes: uncompressed.get(part.path) ?? 0n,
          marks_bytes: part.marksBytes, modification_time: part.modificationTime, refcount: 1, partition_id: part.partitionId,
          min_block_number: BigInt(minBlockNumber), max_block_number: BigInt(maxBlockNumber), level,
          data_version: BigInt(dataVersion || minBlockNumber), database: visibleDatabase, table: metadata.name, engine: metadata.engine,
          disk_name: 'default', path: part.path, visible: Number(part.active), default_compression_codec: 'ZSTD(3)',
        });
      }
    }
    return rows;
  }

  private async detachedParts(): Promise<Row[]> {
    const rows: Row[] = [];
    for await (const { database, visibleDatabase, metadata } of this.storedTables()) {
      if (!metadata.engine.endsWith('MergeTree')) continue;
      for (const part of await unlessDropped(this.host.store.listDetachedParts(database, metadata.name)) ?? []) {
        rows.push({ database: visibleDatabase, table: metadata.name, partition_id: part.partitionId, name: part.name,
          bytes_on_disk: part.bytesOnDisk, modification_time: part.modificationTime, disk: 'default', path: part.path, reason: '',
          min_block_number: BigInt(part.minBlockNumber), max_block_number: BigInt(part.maxBlockNumber), level: part.level });
      }
    }
    return rows;
  }

  private async detachedTables(): Promise<Row[]> {
    const rows: Row[] = [];
    for (const database of await this.host.databases()) {
      if (INFORMATION_SCHEMA_DATABASES.includes(database)) continue;
      for (const table of await unlessDropped(this.host.store.listDetachedTables(database)) ?? []) {
        rows.push({ database, table: table.name, uuid: uuidValue(table.uuid), metadata_path: table.path, is_permanently: Number(table.permanently === true) });
      }
    }
    return rows;
  }

  private async droppedTables(): Promise<Row[]> {
    return (await this.host.store.listDroppedTables()).map((table, index) => ({
      index, database: table.database, table: table.name, uuid: uuidValue(table.uuid), engine: table.engine,
      metadata_dropped_path: table.path, table_dropped_time: Math.floor(table.archivedAt / 1000),
    }));
  }

  private async disks(): Promise<Row[]> {
    const { bavail, blocks, bsize } = await statfs(this.host.store.root, { bigint: true });
    return [{ name: 'default', path: join(this.host.store.root, '/'), free_space: bavail * bsize, total_space: blocks * bsize,
      unreserved_space: bavail * bsize, type: 'Local', object_storage_type: 'None', metadata_type: 'None' }];
  }
}

export function isCatalogTable(name: string): boolean {
  return CATALOG_TABLE_NAMES.includes(name);
}

let otherTableNames: readonly string[] = [];

/** Sets the names of the system tables that other parts of the server provide. */
export function registerSystemTables(names: readonly string[]): void {
  otherTableNames = names;
}

export function systemTableNames(): readonly string[] {
  return [...new Set([...otherTableNames, ...CATALOG_TABLE_NAMES])].sort();
}

function uuidValue(uuid: string | undefined): bigint {
  return uuid === undefined ? NIL_UUID : normalizeAddressValue('UUID', uuid);
}

function isWithoutData(metadata: TableMetadata): boolean {
  return !metadata.engine.endsWith('MergeTree') && !['Join', 'Set', 'Log', 'TinyLog', 'StripeLog'].includes(metadata.engine);
}

function keyColumns(metadata: TableMetadata): Readonly<Record<string, () => ColumnValue>> {
  let known: ReturnType<typeof catalogKeys> | undefined;
  const keys = () => known ??= catalogKeys(metadata);
  return {
    partition_key: () => keys().partition_key, sorting_key: () => keys().sorting_key,
    primary_key: () => keys().primary_key, sampling_key: () => keys().sampling_key,
  };
}

function viewRow(view: StoredView | StoredMaterializedView, engine: string, query: string, row: Row): Row {
  return lazy({ ...row, database: view.database, name: view.name, uuid: uuidValue(view.uuid), engine, comment: view.comment ?? '',
    definer: definerText(view), _primary_key_columns: [''],
    ...('ownsTarget' in view ? { target_database: view.targetDatabase, target_table: view.targetTable } : {}) }, {
    create_table_query: () => singleLineText('ownsTarget' in view ? createMaterializedViewText(view, query) : createViewText(view, query)),
    as_select: () => selectLineText(query),
    parameterized_view_parameters: () => viewParameters(view).map(({ name, type }) => [name, type]),
  });
}

/** The parameters of a view such as `SELECT {id:UInt8}`. */
export function viewParameters(view: Pick<StoredView, 'query'>): readonly QueryParameter[] {
  if (!view.query.includes('{')) return [];
  const statement = parseStatement(view.query);
  return statement.kind === 'select' ? queryParameters(statement) : [];
}

function definerText(view: Pick<StoredView, 'definer' | 'security'> | undefined): string {
  return view?.security === 'DEFINER' ? view.definer ?? '' : '';
}

/** The definition of a system table as SHOW CREATE TABLE prints it. */
export function createSystemTableText(name: string): string {
  const { engine, comment } = systemCatalogTable(name)!;
  const columns = systemTableColumns(name)!.map((column) => `    ${forceQuoteName(column.name)} ${typeText(column.type)}` +
    (column.alias === undefined ? '' : ' ALIAS ' + column.alias) +
    (column.comment === '' ? '' : ' ' + commentText(column.comment)!));
  return [`CREATE TABLE ${qualifiedNameText('system', name)}`, '(', columns.join(',\n'), ')', 'ENGINE = ' + engine,
    ...(comment === '' ? [] : [commentText(comment)!])].join('\n');
}

function systemTableRow(name: string): Row {
  const table = systemCatalogTable(name)!;
  return lazy({ database: 'system', name, engine: table.engine, engine_full: table.engine, comment: table.comment,
    metadata_modification_time: EPOCH, _primary_key_columns: [''] },
  { create_table_query: () => singleLineText(createSystemTableText(name)) });
}

interface ColumnSizes {
  readonly compressed: bigint;
  readonly uncompressed: bigint;
  readonly marks: bigint;
}

function columnSizes(parts: readonly { readonly part: PartStatistics; readonly column: ColumnDefinition; readonly columnDataCompressedBytes: bigint;
  readonly columnDataUncompressedBytes: bigint; readonly columnMarksBytes: bigint; }[]): ReadonlyMap<string, ColumnSizes> {
  const sizes = new Map<string, ColumnSizes>();
  for (const entry of parts) {
    if (!entry.part.active) continue;
    const known = sizes.get(entry.column.name) ?? { compressed: 0n, uncompressed: 0n, marks: 0n };
    sizes.set(entry.column.name, {
      compressed: known.compressed + entry.columnDataCompressedBytes, uncompressed: known.uncompressed + entry.columnDataUncompressedBytes,
      marks: known.marks + entry.columnMarksBytes,
    });
  }
  return sizes;
}

function columnRows(
  database: string, table: string, columns: readonly ColumnDefinition[], metadata?: TableMetadata, sizes?: ReadonlyMap<string, ColumnSizes>,
): Row[] {
  const keys = metadata === undefined ? {} : tableKeys(metadata);
  const names = (key: string | undefined): ReadonlySet<string> => key === undefined ? new Set() :
    new Set(keyElements(key).flatMap((element) => referencedColumns(parseExpression(element.replace(/ DESC$/, '')))));
  const [partition, sorting, primary, sampling] =
    [keys.partitionBy, keys.orderBy, keys.primaryKey ?? keys.orderBy, keys.sampleBy].map(names) as [ReadonlySet<string>, ReadonlySet<string>,
      ReadonlySet<string>, ReadonlySet<string>];
  return columns.map((column, index) => {
    const codec = columnCodecText(column);
    const size = sizes?.get(column.name);
    const length = numericShape(column.type);
    return lazy({
      database, table, name: column.name, type: column.type, position: BigInt(index + 1), default_kind: columnDefaultKind(column),
      data_compressed_bytes: size?.compressed ?? 0n, data_uncompressed_bytes: size?.uncompressed ?? 0n, marks_bytes: size?.marks ?? 0n,
      comment: column.comment ?? '', is_in_partition_key: Number(partition.has(column.name)), is_in_sorting_key: Number(sorting.has(column.name)),
      is_in_primary_key: Number(primary.has(column.name)), is_in_sampling_key: Number(sampling.has(column.name)),
      compression_codec: codec === '' ? '' : `CODEC(${codec})`, ...length,
      serialization_hint: metadata !== undefined && metadata.engine.endsWith('MergeTree') ? 'Default' : null,
    }, { default_expression: () => columnDefaultText(column) });
  });
}

function numericShape(type: string): Row {
  const base = /^Nullable\((.*)\)$/.exec(type)?.[1] ?? type;
  const shape = (length: bigint | null, precision: bigint | null, radix: bigint | null, scale: bigint | null, time: bigint | null): Row => ({
    character_octet_length: length, numeric_precision: precision, numeric_precision_radix: radix, numeric_scale: scale, datetime_precision: time,
  });
  if (isFixedStringDataType(base)) return shape(BigInt(fixedStringLength(base)), null, null, null, null);
  const bits = base === 'Bool' ? '8' : /^U?Int(\d+)$/.exec(base)?.[1];
  if (bits !== undefined) return shape(null, BigInt(bits), 2n, 0n, null);
  const decimal = decimalTypeInfo(base);
  if (decimal !== undefined) return shape(null, BigInt(decimal.precision), 10n, BigInt(decimal.scale), null);
  const time = /^DateTime64\((\d+)/.exec(base);
  if (time !== null) return shape(null, null, null, null, BigInt(time[1]!));
  return shape(null, null, null, null, /^Date(?:32|Time)?(?:\(|$)/.test(base) ? 0n : null);
}

/** A list of expressions is shown without its parentheses, a single expression as it was written. */
function indexExpression(text: string): string {
  const elements = keyElements(text);
  return elements.length > 1 ? elements.join(', ') : text;
}

/** The type and the sorting key of a projection, given with its WITH expressions put in. */
function projectionShape({ groupBy, orderBy, items }: SelectStatement): Row {
  const keys = groupBy.length > 0 ? groupBy : orderBy.map((item) => item.expression);
  const elements = keys.length === 1 && keys[0]!.kind === 'tuple' ? keys[0]!.elements : keys;
  const aliases = new Map(items.flatMap((item) => item.alias === undefined ? [] : [[item.alias, item.expression]]));
  return { type: orderBy.length > 0 ? 'Normal' : 'Aggregate', sorting_key: elements.map((key) =>
    expressionColumnName(key.kind === 'identifier' ? aliases.get(key.name) ?? key : key)) };
}

function buildOptions(version: string): Row[] {
  const [major = '', minor = '', patch = ''] = version.split('.');
  return Object.entries({
    VERSION_FULL: `ClickHouse ${version}`, VERSION_DESCRIBE: `v${version}-stable`,
    VERSION_INTEGER: String(Number(major) * 1_000_000 + Number(minor) * 1000 + Number(patch)), VERSION_NAME: 'ClickHouse',
    VERSION_MAJOR: major, VERSION_MINOR: minor, VERSION_PATCH: patch, VERSION_STRING: version, VERSION_STRING_SHORT: `${major}.${minor}`,
    SYSTEM: process.platform === 'linux' ? 'Linux' : process.platform, SYSTEM_PROCESSOR: process.arch === 'x64' ? 'x86_64' : process.arch,
    TZDATA_VERSION: process.versions.tz ?? '',
  }).map(([name, value]) => ({ name, value }));
}

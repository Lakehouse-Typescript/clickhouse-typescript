import type { TableDescription, TableTtl } from './table-description.js';
import { isStored, storageNameOf } from './table-alteration.js';
import { groupTtls, type SharedTtl } from './ttl-groups.js';
import type { ColumnDefinition, TableMetadata } from './types.js';

/** What each replica of a table has for itself, besides parts of the description. */
const LOCAL_FIELDS = [
  'database', 'name', 'formatVersion', 'replicationPath', 'replicaName', 'ttlUnmaterializedParts', 'nonReplicatedDeduplicationWindowExplicit',
  'mergeWithTtlTimeout', 'materializeTtlRecalculateOnly', 'ttlOnlyDropParts', 'definitionVersion', 'description',
] as const satisfies readonly (keyof TableMetadata)[];
/** The comment of the table, its UUID, the arguments of the engine and the settings belong to one replica, as in ClickHouse. */
const LOCAL_TEXTS = ['uuid', 'comment', 'engine', 'settings'] as const satisfies readonly (keyof TableDescription)[];

function pick<T extends object>(value: T, names: readonly (keyof T)[], isWanted: boolean): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([name, item]) => item !== undefined && names.includes(name as keyof T) === isWanted)) as Partial<T>;
}

/** The definition of a table that its replicas have in common, as Keeper stores it. */
export function sharedDefinition(metadata: TableMetadata): string {
  return JSON.stringify(canonicalJson({
    ...pick(metadata, LOCAL_FIELDS, false), version: metadata.definitionVersion ?? 0, description: pick(metadata.description ?? {}, LOCAL_TEXTS, false),
  }));
}

/** How often the definition was changed before. Definitions of servers without such changes have no number. */
export function definitionVersion(shared: string | Buffer): number {
  const { version = 0 } = JSON.parse(shared.toString()) as { readonly version?: unknown };
  if (!Number.isSafeInteger(version) || version as number < 0) throw new Error('Invalid version of a replicated table definition');
  return version as number;
}

/** The definition of a replica after it takes over a shared one. */
export function withSharedDefinition(shared: string, local: TableMetadata): TableMetadata {
  const { version, description, ...definition } = JSON.parse(shared) as TableMetadata & { readonly version?: number };
  const texts = { ...description, ...pick(local.description ?? {}, LOCAL_TEXTS, true) };
  return {
    ...definition, ...pick(local, LOCAL_FIELDS.filter((name) => name !== 'description'), true),
    ...(version === undefined ? {} : { definitionVersion: version }),
    ...(local.description === undefined && Object.keys(texts).length === 0 ? {} : { description: texts }),
  } as TableMetadata;
}

/** Whether stored values have another type under a shared definition. Parts from before do not fit to it. */
export function convertsColumns(local: TableMetadata, shared: string): boolean {
  const types = new Map(local.columns.filter(isStored).map((column) => [storageNameOf(column), column.type]));
  return (JSON.parse(shared) as TableMetadata).columns.some((column) => {
    const type = types.get(storageNameOf(column));
    return isStored(column) && type !== undefined && type !== column.type;
  });
}

/** What has to be equal so that the parts of one replica fit to another one, as a text. */
export function schemaSignature(metadata: TableMetadata, comparesFiles = true): string {
  const { version: _version, ...schema } = pick(metadata, LOCAL_FIELDS, false) as TableMetadata & { readonly version?: number };
  return JSON.stringify(canonicalJson({
    ...schema, ...sharedTexts(schema, comparesFiles), ...sharedDescription(metadata.description), ...sharedTtlGroups(metadata),
  }));
}

/** Columns and indexes without the texts that only SHOW CREATE TABLE needs. Older versions did not write them. */
function sharedTexts(
  { columns, skipIndexes }: Pick<TableMetadata, 'columns' | 'skipIndexes'>, comparesFiles: boolean,
): Pick<TableMetadata, 'columns' | 'skipIndexes'> {
  return {
    columns: columns.map(({ codecText: _codec, comment: _comment, storageName, ...column }) =>
      comparesFiles && storageName !== undefined ? { ...column, storageName } : column),
    skipIndexes: skipIndexes.map(({ expressionSql: _expression, typeSql: _type, ...index }) => index),
  };
}

/** The parts of a description that all replicas have to agree on. */
function sharedDescription(description: TableDescription | undefined): Pick<TableDescription, 'constraints' | 'projections'> {
  const { constraints, projections } = description ?? {};
  return { ...(constraints === undefined ? {} : { constraints }), ...(projections === undefined ? {} : { projections }) };
}

function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, entry]) => [key, canonicalJson(entry)]));
}

/** Whether a table fits to a shared definition. A new replica can still have other names for the files of its columns. */
export function matchesSchema(stored: Buffer, metadata: TableMetadata, comparesFiles = true): boolean {
  try {
    const shared: unknown = JSON.parse(stored.toString('utf8'));
    return typeof shared === 'object' && shared !== null &&
      schemaSignature(shared as TableMetadata, comparesFiles) === schemaSignature(metadata, comparesFiles);
  } catch {
    return false;
  }
}

/** The columns of a shared definition that say why a table does not fit. */
export function sharedColumns(stored: Buffer): readonly ColumnDefinition[] {
  return (JSON.parse(schemaSignature(JSON.parse(stored.toString('utf8')) as TableMetadata, false)) as TableMetadata).columns;
}

interface SharedTtlGroups {
  readonly ttlGroups?: readonly TableTtl[];
}

function sharedTtlGroups(metadata: Pick<TableMetadata, 'description'>): SharedTtlGroups {
  const ttlGroups = groupTtls(metadata);
  return ttlGroups.length === 0 ? {} : { ttlGroups };
}

/** The TTL of a definition without a number. Its servers could change nothing else. Undefined if the rest does not fit. */
export function sharedTtlRules(stored: Buffer, metadata: TableMetadata): SharedTtl | undefined {
  const shared = JSON.parse(stored.toString('utf8')) as TableMetadata & SharedTtlGroups;
  const { ttlRules: _localRules, ...rest } = metadata;
  const { ttlGroups } = shared;
  const candidate: TableMetadata = {
    ...rest, ...(shared.ttlRules === undefined ? {} : { ttlRules: shared.ttlRules }),
    description: { ...metadata.description, ttl: ttlGroups ?? [] },
  };
  return schemaSignature(candidate) === schemaSignature(shared) ? { rules: shared.ttlRules, groups: ttlGroups } : undefined;
}

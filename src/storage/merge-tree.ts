import { describeError } from '../error-classification.js';
import { ClickHouseError, TableChangedError } from '../error-definitions.js';
import { registeredAggregate } from './aggregates/registry.js';
import { isUtf8 } from 'node:buffer';
import { roundBFloat16 } from './bfloat16.js';
import { mapPreservingFloatBits } from './float-bits.js';
import type { BackgroundAction } from './background-actions.js';
import { withSessionTimeZone } from './timezone-context.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  open as openFile,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createReadStream, createWriteStream, type Dirent } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  decodeColumn,
  decodeNativeValue,
  encodeColumn,
  encodeNativeValue,
  uncompressedColumnBlockBytes,
  type ColumnMark,
  type ColumnStorageFormat,
} from './codec.js';
import {
  DynamicValue,
  aggregateFunctionInfo,
  aggregateFunctionDataType,
  arrayElementDataType,
  baseDataType,
  dayNumberToDate,
  dayNumberToDate32,
  dateToDayNumber,
  dateTime64PrecisionOf,
  formatDateTime64Value,
  isAggregateFunctionDataType,
  isArrayDataType,
  isMapDataType,
  normalizeValue,
  isDataType,
  isExactNumericLiteral,
  isJsonDataType,
  isLowCardinalityDataType,
  isNullableDataType,
  isNullableValueType,
  simpleAggregateFunctionInfo,
  isTupleDataType,
  isVariantDataType,
  tupleFields,
  secondNumberToDateTime,
  timeZoneOf,
  validateIdentifier,
  escapeFileName,
  unescapeFileName,
  type ColumnDefinition,
  type ColumnValue,
  type CompressionCodec,
  type DataType,
  type ExactNumericLiteral,
  type KeyExpressionDefinition,
  type JoinTableDefinition,
  type MergeTableDefinition,
  type AliasTableDefinition,
  type GenerateRandomTableDefinition,
  type MinMaxIndexDefinition,
  type PartMetadata,
  type PartitionExpression,
  type PartitionValue,
  type TableDefinition,
  type TableEngine,
  type TableMetadata,
  type TableTtlRule,
} from './types.js';
import { decimalTypeInfo } from './decimal.js';
import { isValidTextTokenizer, textBytes, tokenizeText } from './text-tokenizer.js';
import { JapaneseTokenizer } from './japanese-tokenizer.js';
import { partitionFieldValues } from './partition-value.js';
import { DETACHED_INFO, TablePartitions, type AttachedPart, type ConvertValue } from './table-partitions.js';
import { partitionKeyInfo, partitionKeyTypes, type PartitionField } from './partition-key.js';
import { isPartVirtualColumn, partVirtualValue, type PartVirtualColumn, type PartVirtualContext } from './virtual-columns.js';
import { decodeBoolByte, encodeBoolByte } from './bool-byte.js';
import {
  aggregateFunctionValueForRows, createEmptyAggregateFunctionState, mergeAggregateFunctionStates, mergeAggregateFunctionStateValues,
} from './aggregate-state.js';
import { normalizeAddressValue } from './address-types.js';
import { fixedStringLength, isFixedStringDataType } from './fixed-string.js';
import { enumDefaultValue } from './enums.js';
import { sipHash128 } from './siphash.js';
import { assignJsonPathLayouts } from './json-data.js';
import { setTimeout as delay } from 'node:timers/promises';
import { joinTableValueKey, setTableValueKey } from './join-table.js';
import { validateDictionaryDefinition } from './dictionary.js';
import { sizedByNested } from './nested-columns.js';
import { isSettingList, validateTableDescription, type TableTtl } from './table-description.js';
import { TableArchive, type ArchivedObject, type ObjectFiles } from './table-archive.js';
import { dependentColumns, firstValueExpiry, hasColumnTtl, hasTtl, withoutExpiredValues, type ColumnTtlTools } from './column-ttl.js';
import { NotPublishedError } from './replication-log.js';
import {
  InsertDeduplication, insertsOfPartition, insertsOfParts, insertText, isForgotten, parseInsert, type ForgottenInserts, type RememberedInsert,
} from './insert-deduplication.js';
import { convertsColumns, definitionVersion, sharedDefinition, withSharedDefinition } from './shared-definition.js';
import { groupedTtl, groupedUntil, groupTtls, hasRowTtl, isGroupedTtl, rowTtlText, type GroupedTtl, type SharedTtl } from './ttl-groups.js';
import { isLogEngine, isMemoryEngine, validateBufferTable } from './plain-engines.js';
import { TableMoves, TemporaryTables, type TableMove, type TableName } from './table-moves.js';
import {
  ALTERATION_JOURNAL, convertedColumns, emptyRow, expressionColumns, isStored, planRewrite, storageNameOf, withStorageNames,
  type AlterationJournal, type PartRewrite, type RewritePlan, type StoredPart, type TableAlteration,
} from './table-alteration.js';
import {
  bloomIndexMayContain, buildBloomIndex, buildFixedBloomIndex, DEFAULT_BLOOM_FALSE_POSITIVE_RATE, isBloomIndexBits,
  MAX_INDEX_DISTINCT_VALUES, skippingIndexValueKey,
  type BloomIndexEntry, type SetIndexEntry, type TextIndexEntry, type TextIndexTransformer,
} from './skipping-index.js';
import { validateViewRefresh, type ViewRefresh } from './view-refresh.js';
import { memoryGuard } from '../sql/memory-guard.js';
import { currentQuery, runInBackground } from '../sql/query-control.js';
import { type MergeCandidate, selectMerge } from './merge-selector.js';
import { FileCache, FileWrites, type StoredFile } from './file-cache.js';
import { makeDirectory, renamePath, statPath, writeData } from './quick-disk.js';

export interface InsertRow {
  readonly [column: string]: unknown;
}

export interface InsertOptions {
  readonly optimizeOnInsert?: boolean;
  /** The columns that the rows were prepared for. */
  readonly preparedFor?: readonly ColumnDefinition[];
  /** What the insert is recognised by when it comes again. With `false` it is always stored. Without it, its token or its rows count. */
  readonly deduplication?: InsertDeduplication | false;
  /** An INSERT into more partitions than this is refused. */
  readonly maxPartitions?: number;
  /** An INSERT into a table that already has this many parts in one partition is refused. */
  readonly maxParts?: number;
}

export interface JoinTableData {
  readonly metadata: TableMetadata;
  readonly rows: readonly Readonly<Record<string, ColumnValue>>[];
  readonly index: ReadonlyMap<string, Readonly<Record<string, ColumnValue>>>;
}

export interface SetTableData {
  readonly metadata: TableMetadata;
  readonly types: readonly DataType[];
  readonly rows: readonly Readonly<Record<string, ColumnValue>>[];
  readonly keys: ReadonlySet<string>;
}

export interface InsertResult {
  readonly inserted: boolean;
  readonly part?: PartMetadata;
}

export interface PrimaryKeyPredicate {
  readonly column: string;
  readonly operator: '=' | '<' | '<=' | '>' | '>=';
  readonly value: ColumnValue | ExactNumericLiteral;
}

export interface PrimaryKeyValues {
  readonly column: string;
  readonly operator: 'IN';
  readonly values: readonly (string | number | bigint)[];
}

export type PrimaryKeyCondition = PrimaryKeyPredicate | PrimaryKeyValues | {
  readonly operator: 'AND' | 'OR';
  readonly left: PrimaryKeyCondition;
  readonly right: PrimaryKeyCondition;
};

export type MinMaxIndexPredicate = {
  readonly column: string;
  readonly component?: number;
} & ({
  readonly operator: 'TEXT_ANY' | 'TEXT_ALL';
  readonly tokens: readonly string[];
  readonly indexName?: string;
  readonly requiresValidUtf8?: boolean;
} | {
  readonly operator: '=' | '<' | '<=' | '>' | '>=' | 'HAS';
  readonly value: ColumnValue | ExactNumericLiteral;
} | {
  readonly operator: 'IN';
  readonly values: readonly (ColumnValue | ExactNumericLiteral)[];
});

export type MinMaxIndexCondition = MinMaxIndexPredicate | {
  readonly operator: 'OR';
  readonly alternatives: readonly (readonly MinMaxIndexCondition[])[];
};

export interface PartitionReadContext {
  readonly name: string;
  readonly partitionId: string;
  readonly values: readonly ColumnValue[];
  readonly dataVersion: bigint;
}

export type PartitionReadFilter = (part: PartitionReadContext) => boolean;

export type RowMutationDecision =
  | { readonly matched: false }
  | { readonly matched: true; readonly row: Readonly<Record<string, ColumnValue>> | null };

export interface RowMutationResult {
  readonly affectedRows: number;
  readonly partsRewritten: number;
  readonly replicationLogSequence?: number;
}

export interface TableStatistics {
  readonly rows: bigint;
  readonly bytes: bigint;
  readonly parts: number;
  readonly activeParts: number;
}

export interface ReplicatedTableHooks {
  allocateBlockNumber(metadata: TableMetadata, partitionId: string): Promise<number>;
  allocateDataVersion(metadata: TableMetadata): Promise<number>;
  acquireInsert(metadata: TableMetadata): Promise<void>;
  releaseInsert(metadata: TableMetadata): Promise<void>;
  /** The keys of inserts that the table already has. */
  knownInserts(metadata: TableMetadata, keys: readonly string[]): Promise<ReadonlySet<string>>;
  publishParts(
    metadata: TableMetadata,
    parts: readonly string[],
    inserts: readonly RememberedInsert[],
  ): Promise<void>;
  acquireMerge(metadata: TableMetadata): Promise<boolean>;
  releaseMerge(metadata: TableMetadata): Promise<void>;
  acquireMutation(metadata: TableMetadata): Promise<void>;
  releaseMutation(metadata: TableMetadata): Promise<void>;
  waitForReplicas(metadata: TableMetadata): Promise<void>;
  waitForReplicatedTableMutation(metadata: TableMetadata, id: string, onlyActive: boolean): Promise<void>;
  publishMerge(
    metadata: TableMetadata,
    replacedParts: readonly string[],
    parts: readonly PartMetadata[],
    ttl?: ReplicatedTtlMerge,
  ): Promise<number>;
  publishMutation(
    metadata: TableMetadata,
    replacedParts: readonly string[],
    parts: readonly PartMetadata[],
    ttlMutationId?: string,
    partial?: true,
  ): Promise<number | void>;
  enqueueTableMutation(metadata: TableMetadata, mutation: ReplicatedTableMutation): Promise<void>;
  cancelTableMutation(metadata: TableMetadata, id: string): Promise<void>;
  /** This replica is done with a mutation. Others can be waiting for it. */
  tableMutationFinished?(database: string, table: string): void;
  /** Passes a change on to the other replicas and returns its position in the log, if they have to do something. */
  publishChange(metadata: TableMetadata, change: ReplicatedChange): Promise<number | undefined>;
  waitForPublishedMutation(metadata: TableMetadata, sequence: number, onlyActive: boolean): Promise<void>;
}

/** A change of a table that its replicas make at one place of their log, all at once. */
export interface ReplicatedChange {
  readonly replacedParts: readonly string[];
  readonly parts: readonly string[];
  /** The new definition of the table, to which the new parts fit. */
  readonly next?: TableMetadata;
  /** The indexes whose files in the parts are not valid any more. */
  readonly removedIndexes?: readonly string[];
  /** The replaced parts go to the directory `detached`. */
  readonly detached?: true;
  /** The detached parts that have come back. */
  readonly attached?: readonly AttachedPart[];
  /** The inserts whose rows are gone. */
  readonly forgotten?: ForgottenInserts;
}

export interface ReplicatedTtlMerge {
  readonly partitions: readonly string[];
  readonly time: number;
}

export interface ReplicatedPartFile {
  readonly name: string;
  readonly size: number;
  readonly data: AsyncIterable<Uint8Array>;
}

export interface ReplicatedPartFileManifest {
  readonly name: string;
  readonly size: number;
}

export interface DatabaseDefinition {
  readonly uuid: string;
  readonly engine?: 'Atomic' | 'Memory';
  readonly comment?: string;
}

export interface BuiltinViews {
  get(database: string, name: string): StoredView | undefined;
  /** The names, or undefined for a database without such views. */
  list(database: string): readonly string[] | undefined;
}

export interface DetachedPart {
  readonly name: string;
  readonly partitionId: string;
  readonly path: string;
  readonly bytesOnDisk: bigint;
  readonly modificationTime: number;
  readonly minBlockNumber: number;
  readonly maxBlockNumber: number;
  readonly level: number;
}

/** Tells the other replicas which parts take the place of which. */
type PublishParts = (replacedParts: readonly string[], parts: readonly string[]) => Promise<void>;

const DETACHED_PARTS_DIRECTORY = 'detached';
const DATABASE_METADATA = '.database.json';
const USER_FILES = 'user_files';
/** How long UNDROP TABLE can restore a table, as `database_atomic_delay_before_drop_table_sec` sets it by default. */
export /** Seconds between merges that delete expired rows. */
const DEFAULT_TTL_MERGE_TIMEOUT = 14_400;
const DROPPED_TABLE_LIFETIME_MS = 480_000;

export interface StoredView {
  readonly database: string;
  readonly name: string;
  readonly query: string;
  readonly queryDatabase?: string;
  readonly columns?: readonly Pick<ColumnDefinition, 'name' | 'type' | 'comment'>[];
  readonly uuid?: string;
  readonly comment?: string;
  readonly security?: 'DEFINER' | 'INVOKER' | 'NONE';
  readonly definer?: string;
}

export interface StoredMaterializedView {
  readonly database: string;
  readonly name: string;
  readonly sourceDatabase?: string;
  readonly sourceTable?: string;
  readonly targetDatabase: string;
  readonly targetTable: string;
  readonly ownsTarget: boolean;
  /** A view with it has no source table: it runs its whole query from time to time. */
  readonly refresh?: ViewRefresh;
  readonly query: string;
  readonly queryDatabase?: string;
  readonly columns?: readonly Pick<ColumnDefinition, 'name' | 'type' | 'comment'>[];
  readonly uuid?: string;
  readonly comment?: string;
  readonly security?: 'DEFINER' | 'INVOKER' | 'NONE';
  readonly definer?: string;
}

/** The parts of a view definition that only its text shows. */
export type ViewDescription = Pick<StoredView, 'uuid' | 'comment' | 'security' | 'definer'>;

function viewDescription(view: ViewDescription, uuid?: string): ViewDescription {
  for (const text of [view.uuid, view.comment, view.security, view.definer]) {
    if (text !== undefined && typeof text !== 'string') throw new Error('Invalid view metadata');
  }
  const known = view.uuid ?? uuid;
  return {
    ...(known === undefined ? {} : { uuid: known }),
    ...(view.comment === undefined ? {} : { comment: view.comment }),
    ...(view.security === undefined ? {} : { security: view.security }),
    ...(view.definer === undefined ? {} : { definer: view.definer }),
  };
}

function storedViewColumns(value: unknown): readonly Pick<ColumnDefinition, 'name' | 'type' | 'comment'>[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((column: unknown) =>
    typeof column !== 'object' || column === null || !('name' in column) || !('type' in column) ||
    typeof column.name !== 'string' || column.name.length === 0 || column.name.includes('\0') ||
    typeof column.type !== 'string' || !isDataType(column.type))) {
    throw new Error('Invalid view column metadata');
  }
  const columns = value.map((column: { name: string; type: DataType; comment?: unknown }) => ({
    name: column.name, type: column.type, ...(typeof column.comment === 'string' ? { comment: column.comment } : {}),
  }));
  if (new Set(columns.map((column) => column.name)).size !== columns.length) {
    throw new Error('Duplicate view column metadata');
  }
  return columns;
}

export interface PartStatistics {
  readonly metadata: PartMetadata;
  readonly partition: string;
  readonly partitionId: string;
  readonly active: boolean;
  readonly path: string;
  readonly modificationTime: number;
  readonly marks: bigint;
  readonly files: bigint;
  readonly bytesOnDisk: bigint;
  readonly dataCompressedBytes: bigint;
  readonly marksBytes: bigint;
}

export interface ReadEstimate {
  readonly hasActiveParts: boolean;
  readonly parts: bigint;
  readonly rows: bigint;
  readonly marks: bigint;
  /** The number of partitions with rows to read. */
  readonly partitions: number;
}

export interface PartColumnStatistics {
  readonly part: PartStatistics;
  readonly column: ColumnDefinition;
  readonly position: number;
  readonly columnBytesOnDisk: bigint;
  readonly columnDataCompressedBytes: bigint;
  readonly columnDataUncompressedBytes: bigint;
  readonly columnMarksBytes: bigint;
  readonly columnModificationTime: number;
  readonly filenames: readonly string[];
  readonly partDataUncompressedBytes: bigint;
}

export interface ColumnBlock {
  readonly part: string;
  readonly partitionId: string;
  readonly granule: number;
  readonly rowCount: number;
  readonly rowOffsets: readonly number[];
  readonly columns: ReadonlyMap<string, readonly ColumnValue[]>;
}

export type ScanStatisticsCallback = (rowsRead: number, bytesRead: number) => void;

interface MemoryChunk {
  readonly id: string;
  readonly rows: readonly Readonly<Record<string, ColumnValue>>[];
}

export interface EarlyReadFilter {
  readonly columns: readonly string[];
  readonly test: (row: Readonly<Record<string, ColumnValue>>) => boolean;
  /** Test physical indexes in a decoded granule, or return undefined to use the row test. */
  readonly bindColumns?: (columns: ColumnBlock['columns']) => ((index: number) => boolean) | undefined;
}

export interface DefaultColumnResolver {
  columnsToRead(columns: readonly ColumnDefinition[], names: readonly string[]): readonly string[];
  /** The columns that an expression reads. */
  expressionColumns(expression: string, columns: readonly ColumnDefinition[]): readonly string[];
  resolve(
    columns: readonly ColumnDefinition[],
    row: Record<string, ColumnValue>,
    missingColumns: readonly string[],
  ): void;
}

export interface TableTtlRuleEvaluator {
  isExpired(
    rule: TableTtlRule,
    columns: readonly ColumnDefinition[],
    row: Readonly<Record<string, ColumnValue>>,
    now: number,
  ): boolean;
  expiresAt?(
    rule: TableTtlRule,
    columns: readonly ColumnDefinition[],
    row: Readonly<Record<string, ColumnValue>>,
    now: number,
  ): number | undefined;
  /** Applies the rules with GROUP BY to sorted rows. */
  group?(metadata: TableMetadata, rows: readonly Record<string, ColumnValue>[], now: number): Record<string, ColumnValue>[];
}

export type InsertRowNormalizer = (
  columns: readonly ColumnDefinition[],
  input: InsertRow,
  rowIndex: number,
) => Readonly<Record<string, ColumnValue>>;

interface ActivePartsMetadata {
  readonly formatVersion: 1;
  readonly parts: readonly string[];
  readonly deduplicationKeys?: readonly string[];
  readonly deleteMasks?: Readonly<Record<string, string>>;
  // This persisted field also records completed row mutations.
  readonly completedTtlMutations?: readonly string[];
}

export interface ReplicatedTableMutation {
  readonly id: string;
  readonly command: string;
  readonly createdAt: number;
  readonly cutoff: number;
  readonly partitionId?: string;
  readonly partitionName?: string;
  readonly rowMutation?: RowMutationDefinition;
}

export type StoredMutationSetting =
  | readonly [string, boolean | number | string]
  | readonly [string, string, 'bigint'];

export interface RowMutationDefinition {
  readonly sql: string;
  readonly defaultDatabase: string;
  readonly user: string;
  readonly columns: readonly string[];
  readonly parameters: readonly (readonly [string, string])[];
  readonly settings: readonly StoredMutationSetting[];
  readonly frozenScalarsV1?: string;
  readonly frozenConstantsV1?: string;
}

interface TableMutation extends ReplicatedTableMutation {
  readonly legacyParts?: readonly string[];
  readonly rules?: readonly TableTtlRule[];
  readonly recalculateOnly?: true;
  readonly finishedAt?: number;
  readonly failedAt?: number;
  readonly failedPart?: string;
  readonly failure?: string;
}

function validateRowMutationDefinition(value: unknown): value is RowMutationDefinition {
  if (typeof value !== 'object' || value === null) return false;
  const definition = value as Partial<RowMutationDefinition>;
  return typeof definition.sql === 'string' && definition.sql.length > 0 &&
    typeof definition.defaultDatabase === 'string' && typeof definition.user === 'string' &&
    Array.isArray(definition.columns) && definition.columns.every((column: unknown) => typeof column === 'string') &&
    (definition.frozenScalarsV1 === undefined || (typeof definition.frozenScalarsV1 === 'string' &&
      definition.frozenScalarsV1.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(definition.frozenScalarsV1))) &&
    (definition.frozenConstantsV1 === undefined || (typeof definition.frozenConstantsV1 === 'string' &&
      definition.frozenConstantsV1.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(definition.frozenConstantsV1))) &&
    Array.isArray(definition.parameters) && definition.parameters.every((entry: unknown) =>
      Array.isArray(entry) && entry.length === 2 && entry.every((item: unknown) => typeof item === 'string')) &&
    Array.isArray(definition.settings) && definition.settings.every((entry: unknown) => {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') return false;
      if (entry.length === 3) return entry[2] === 'bigint' && typeof entry[1] === 'string' && /^-?\d+$/.test(entry[1]);
      return entry.length === 2 && (typeof entry[1] === 'string' || typeof entry[1] === 'boolean' ||
        (typeof entry[1] === 'number' && Number.isFinite(entry[1])));
    });
}

function validateTableMutation(value: unknown): TableMutation {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid table mutation');
  const mutation = value as Partial<TableMutation>;
  if (typeof mutation.id !== 'string' || !/^mutation_\d+\.txt$/.test(mutation.id) ||
      typeof mutation.command !== 'string' || !Number.isSafeInteger(mutation.createdAt) || mutation.createdAt! < 0 ||
      !Number.isSafeInteger(mutation.cutoff) || mutation.cutoff! < 0 ||
      mutation.id !== `mutation_${mutation.cutoff}.txt` ||
      (mutation.partitionId !== undefined && typeof mutation.partitionId !== 'string') ||
      (mutation.partitionName !== undefined && typeof mutation.partitionName !== 'string') ||
      (mutation.rowMutation !== undefined && !validateRowMutationDefinition(mutation.rowMutation)) ||
      (mutation.recalculateOnly !== undefined && mutation.recalculateOnly !== true) ||
      (mutation.legacyParts !== undefined && (!Array.isArray(mutation.legacyParts) ||
        mutation.legacyParts.some((part) => typeof part !== 'string' || !isValidPartName(part)))) ||
      (mutation.finishedAt !== undefined && !Number.isSafeInteger(mutation.finishedAt)) ||
      (mutation.failedAt !== undefined && !Number.isSafeInteger(mutation.failedAt)) ||
      (mutation.failedPart !== undefined && typeof mutation.failedPart !== 'string') ||
      (mutation.failure !== undefined && typeof mutation.failure !== 'string')) {
    throw new Error('Invalid table mutation');
  }
  const rules = validateTableTtlRules(mutation.rules, 'MergeTree');
  return { ...mutation, ...(rules === undefined ? {} : { rules }) } as TableMutation;
}

export interface TableMutationSnapshot {
  readonly id: string;
  readonly command: string;
  readonly createdAt: number;
  readonly finishedAt: number;
  readonly cutoff: number;
  readonly partsToDo: readonly string[];
  readonly partsInProgress: readonly string[];
  readonly failedAt: number;
  readonly failedPart: string;
  readonly failure: string;
}

function isSameDefinition(left: TableMetadata, right: TableMetadata): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/** Whether rows that were prepared for some columns, or for any, fit to a table. */
export function isPreparedFor(columns: readonly ColumnDefinition[], preparedFor: readonly ColumnDefinition[] | undefined): boolean {
  return preparedFor === undefined || columns === preparedFor || JSON.stringify(columns) === JSON.stringify(preparedFor);
}

export interface MutationPartScope {
  readonly id: string;
  readonly cutoff: number;
  readonly partitionId?: string;
  readonly partitionName?: string;
  readonly legacyParts?: readonly string[];
  readonly rowMutation?: RowMutationDefinition;
  /** The parts are not all rewritten at once, so that finished ones can be read early. */
  readonly inSteps?: true;
  readonly finalizeOnly?: true;
}

interface TtlExpiry {
  readonly expiresAt: number | undefined;
  readonly allExpireAt: number | undefined;
}

interface TtlPartExpiry extends TtlExpiry {
  readonly partitionId: string;
}

interface TtlTableCache {
  readonly signature: string;
  readonly parts: Map<string, TtlPartExpiry>;
}

interface PartSequenceMetadata {
  readonly formatVersion: 1;
  readonly nextBlockNumber: number;
  readonly nextDataVersion: number;
}

interface PartIdentity {
  readonly minBlockNumber: number;
  readonly maxBlockNumber: number;
  readonly level: number;
  readonly dataVersion: number;
  readonly groupedTtl?: GroupedTtl | undefined;
}

interface MinMaxIndexEntry {
  readonly granule: number;
  readonly hasValues: boolean;
  readonly canPrune: boolean;
  readonly min?: ColumnValue;
  readonly max?: ColumnValue;
}

interface MutableMinMaxIndexEntry {
  readonly granule: number;
  hasValues: boolean;
  canPrune: boolean;
  min?: ColumnValue;
  max?: ColumnValue;
}

interface CompositeIndexEntry {
  readonly granule: number;
  readonly components: readonly SkippingIndexEntry[];
}

type SkippingIndexEntry = MinMaxIndexEntry | SetIndexEntry | BloomIndexEntry | TextIndexEntry | CompositeIndexEntry;

interface MinMaxIndexBuildState {
  readonly index: MinMaxIndexDefinition;
  readonly arrayElements: boolean;
  readonly components: readonly MinMaxIndexBuildState[] | undefined;
  readonly rowsPerIndexGranule: number;
  readonly entries: SkippingIndexEntry[];
  readonly textTransform: TextIndexTransformer | undefined;
  readonly japanese: JapaneseTokenizer | null;
  postings: Map<string, number[]> | undefined;
  textUtf8Valid: boolean;
  postingCount: number;
  rowsSeen: number;
  current: MutableMinMaxIndexEntry | undefined;
  members: Map<string, ColumnValue> | undefined;
}

const UNPARTITIONED_PARTITION_ID = 'default';
const INACTIVE_PARTS_DIRECTORY = '.inactive-parts';
const MAX_KNOWN_MANIFESTS = 1_000;
const MAX_KNOWN_PART_SIZES = 100_000;
const MANY_PARTS = 100;
/** A mutation of a replicated table rewrites parts together until they reach this size or number. */
const MUTATION_BATCH_BYTES = 8 * 2 ** 20;
/** How long OPTIMIZE waits for the merges of other replicas, and for replicas that have not caught up. */
const REPLICATED_OPTIMIZE_WAIT_MS = 10_000;
const REPLICATED_OPTIMIZE_PAUSE_MS = 50;
const REPLICATED_INSERT_ATTEMPTS = 10;
const MUTATION_BATCH_PARTS = 50;
const DEFAULT_OLD_PARTS_LIFETIME_SECONDS = 480;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface MergeTreeStoreOptions {
  readonly japaneseDictionaryPath?: string;
  readonly onBackgroundError?: (error: unknown) => void;
  readonly mergeAfterParts?: number;
  readonly oldPartsLifetimeSeconds?: number;
}

/** What OPTIMIZE TABLE asks for besides a merge. */
export interface MergeOptions {
  readonly partitionId?: string;
  /** Of rows that are equal in these columns only one stays. */
  readonly deduplicateBy?: readonly string[];
  /** Removes the rows that ReplacingMergeTree keeps as deleted. */
  readonly cleanup?: boolean;
  /** Leaves partitions alone whose only part comes from a merge. */
  readonly skipMerged?: boolean;
}

export interface PartCheck {
  readonly part: string;
  readonly error?: string;
}

interface BackgroundMerge {
  /** Settles when the merged part is written, or could not be. */
  readonly written: Promise<void>;
  /** Waits until the merged part is written, and makes it active. The caller must hold the lock of the table. */
  readonly finish: () => Promise<PartMetadata | undefined>;
}

export class MergeTreeStore {
  readonly root: string;
  readonly japaneseTokenizer: JapaneseTokenizer | null;
  private opened = false;
  private readonly tableLocks = new Map<string, Promise<void>>();
  private readonly activeReaders = new Map<string, number>();
  private readonly readerWaiters = new Map<string, Array<() => void>>();
  private readonly alteringTables = new Set<string>();
  private readonly alterWaiters = new Map<string, Array<() => void>>();
  private readonly deleteAfterReaders = new Map<string, Set<string>>();
  private readonly scheduledMerges = new Set<string>();
  private readonly mergeAgain = new Set<string>();
  /** Merges that run while others may insert into the table. */
  private readonly backgroundMerges = new Map<string, BackgroundMerge>();
  private readonly files = new FileCache();
  /** The checked content of the files that describe tables. */
  private uuid: string = randomUUID();
  private readonly tableMetadata = new WeakMap<Buffer, TableMetadata>();
  private readonly partMetadata = new WeakMap<Buffer, PartMetadata>();
  private readonly replicaWait = new AsyncLocalStorage<bigint>();
  /** The versions of the definitions that parts of other replicas had there. The parts are not in use here yet. */
  private readonly fetchedDefinitions = new Map<string, number>();
  /** The positions in the logs of replicated tables at which a statement has exchanged their parts. */
  private readonly exchangePositions = new AsyncLocalStorage<Map<string, number>>();
  private readonly mergeCandidates = new WeakMap<TableMetadata, ReadonlyMap<string, MergeCandidate & { readonly partitionId: string }>>();
  /** The lists of active parts that were read or written last, by their path. */
  private readonly activePartsManifests = new Map<string, { readonly data: Buffer; readonly manifest: ActivePartsMetadata }>();
  private readonly partSizes = new Map<string, number>();
  private readonly resumeScheduledMerges = new Set<string>();
  private readonly stoppedActions = new Map<string, Set<BackgroundAction>>();
  private volumeMergesStopped = false;
  private readonly tableGenerations = new Map<string, number>();
  private readonly inactivePartCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** What runs in the background at the moment, for `close`. */
  private readonly backgroundTasks = new Set<Promise<unknown>>();
  private closing = false;
  private readonly ttlCaches = new Map<string, TtlTableCache>();
  private readonly ttlTimers = new Map<string, { readonly timer: ReturnType<typeof setTimeout>; readonly due: number }>();
  private readonly ttlRunning = new Set<string>();
  private readonly ttlDirty = new Set<string>();
  private readonly ttlNextAllowed = new Map<string, Map<string, number>>();
  private readonly tableMutations = new Map<string, readonly TableMutation[]>();
  private readonly tableMutationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly tableMutationRunning = new Map<string, { readonly id: string; readonly parts: readonly string[]; current?: string }>();
  private readonly cancelledTableMutations = new Map<string, Set<string>>();
  private readonly droppingTables = new Set<string>();
  private readonly droppingDatabases = new Set<string>();
  private readonly memoryRows = new Map<string, readonly MemoryChunk[]>();
  private readonly joinTableCache = new Map<string, { readonly signature: string; readonly data: JoinTableData }>();
  private readonly joinTableVersions = new Map<string, number>();
  private readonly setTableCache = new Map<string, { readonly signature: string; readonly data: SetTableData }>();
  private readonly setTableVersions = new Map<string, number>();
  private readonly mergeAfterParts: number;
  private readonly oldPartsLifetimeMs: number;
  private readonly onBackgroundError: (error: unknown) => void;
  private defaultColumnResolver: DefaultColumnResolver | undefined;
  private definitionLoader: ((metadata: TableMetadata) => Promise<void> | undefined) | undefined;
  private textIndexTransformer: TextIndexTransformer | undefined;
  private tableTtlRuleEvaluator: TableTtlRuleEvaluator | undefined;
  private tableMutationExecutor: ((database: string, table: string, scope: MutationPartScope,
    definition: RowMutationDefinition) => Promise<void>) | undefined;
  private replicatedTableHooks: ReplicatedTableHooks | undefined;
  private readonly droppedTables: TableArchive;
  private readonly detachedDatabases: TableArchive;
  private readonly tableMoves: TableMoves;
  /** The commands for partitions and parts. */
  readonly partitions: TablePartitions;
  private readonly temporaryTables: TemporaryTables;
  private builtinViews: BuiltinViews | undefined;

  constructor(root: string, options: MergeTreeStoreOptions = {}) {
    this.root = resolve(root);
    this.droppedTables = new TableArchive(this.root, join(this.root, '.dropped'), writeJsonAtomic);
    this.detachedDatabases = new TableArchive(this.root, join(this.root, '.detached'), writeJsonAtomic);
    this.partitions = this.createPartitions();
    this.tableMoves = new TableMoves(this.root, join(this.root, '.moves'), writeJsonAtomic);
    this.temporaryTables = new TemporaryTables(join(this.root, '.temporary-tables'), writeJsonAtomic);
    this.japaneseTokenizer = options.japaneseDictionaryPath === undefined ? null :
      new JapaneseTokenizer(options.japaneseDictionaryPath);
    this.mergeAfterParts = options.mergeAfterParts ?? 4;
    if (!Number.isSafeInteger(this.mergeAfterParts) || this.mergeAfterParts < 2) {
      throw new Error('mergeAfterParts must be an integer greater than one');
    }
    const oldPartsLifetimeSeconds = options.oldPartsLifetimeSeconds ?? DEFAULT_OLD_PARTS_LIFETIME_SECONDS;
    if (!Number.isSafeInteger(oldPartsLifetimeSeconds) || oldPartsLifetimeSeconds < 0 ||
        oldPartsLifetimeSeconds > Math.floor(Number.MAX_SAFE_INTEGER / 1000)) {
      throw new Error('oldPartsLifetimeSeconds must be a non-negative safe integer whose milliseconds are safe');
    }
    this.oldPartsLifetimeMs = oldPartsLifetimeSeconds * 1000;
    this.onBackgroundError = options.onBackgroundError ?? ((error) => {
      process.emitWarning(error instanceof Error ? error : new Error(String(error)));
    });
  }

  /** The loader gets each table definition that is read and prepares what the expressions in it need. */
  setDefinitionLoader(loader: (metadata: TableMetadata) => Promise<void> | undefined): void {
    this.definitionLoader = loader;
  }

  setDefaultColumnResolver(resolver: DefaultColumnResolver | undefined): void {
    this.defaultColumnResolver = resolver;
  }

  setTextIndexTransformer(transformer: TextIndexTransformer | undefined): void {
    this.textIndexTransformer = transformer;
  }

  setTableTtlRuleEvaluator(evaluator: TableTtlRuleEvaluator | undefined): void {
    this.tableTtlRuleEvaluator = evaluator;
    if (this.opened && evaluator?.expiresAt !== undefined) {
      this.initializeTtlScheduling();
      for (const key of this.tableMutations.keys()) this.scheduleTableMutationForKey(key);
    }
  }

  setTableMutationExecutor(executor: ((database: string, table: string, scope: MutationPartScope,
    definition: RowMutationDefinition) => Promise<void>) | undefined): void {
    this.tableMutationExecutor = executor;
    if (this.opened && executor !== undefined) {
      for (const key of this.tableMutations.keys()) this.scheduleTableMutationForKey(key);
    }
  }

  setReplicatedTableHooks(hooks: ReplicatedTableHooks | undefined): void {
    this.replicatedTableHooks = hooks;
  }

  /** Sets views that exist without metadata files, such as those of information_schema. */
  setBuiltinViews(views: BuiltinViews): void {
    this.builtinViews = views;
  }

  setBackgroundAction(database: string, table: string, action: BackgroundAction, start: boolean): void {
    const key = tableKey(database, table);
    const actions = this.stoppedActions.get(key) ?? new Set<BackgroundAction>();
    if (start) actions.delete(action);
    else actions.add(action);
    if (actions.size === 0) this.stoppedActions.delete(key);
    else this.stoppedActions.set(key, actions);
    if (action === 'CLEANUP') {
      const timer = this.inactivePartCleanupTimers.get(key);
      if (!start && timer !== undefined) {
        clearTimeout(timer);
        this.inactivePartCleanupTimers.delete(key);
      } else if (start) {
        this.scheduleInactivePartCleanup(database, table, 0);
      }
    } else if (start && (action === 'MERGES' || action === 'TTL MERGES')) {
      this.resumeMerges(database, table);
    }
    if (action === 'MERGES' || action === 'TTL MERGES') {
      if (start) this.scheduleTtlCheck(database, table, 0);
      else this.clearTtlTimer(key);
    }
    if (action === 'REPLICATION QUEUES' && start) this.resumeMerges(database, table);
    if (action === 'MERGES' || action === 'REPLICATION QUEUES') {
      if (start) this.scheduleTableMutationForKey(key);
      else this.clearTableMutationTimer(key);
    }
  }

  async setVolumeMerges(start: boolean): Promise<void> {
    this.volumeMergesStopped = !start;
    if (!start) {
      for (const key of this.ttlTimers.keys()) this.clearTtlTimer(key);
      for (const key of this.tableMutationTimers.keys()) this.clearTableMutationTimer(key);
      return;
    }
    for (const database of await this.listDatabases()) {
      for (const table of await this.listTables(database)) {
        if ((await this.describeTable(database, table)).engine.endsWith('MergeTree')) {
          this.resumeMerges(database, table);
          this.scheduleTtlCheck(database, table, 0);
          this.scheduleTableMutationForKey(tableKey(database, table));
        }
      }
    }
  }

  get isOpen(): boolean {
    return this.opened && !this.closing;
  }

  /** Calls `close()` at the end of an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  /**
   * Stops the work in the background and waits for what is running, also in the queries. After that nothing writes to the
   * directory any more, and the store cannot be used again.
   */
  async close(): Promise<void> {
    this.closing = true;
    await this.setVolumeMerges(false);
    for (const timer of this.inactivePartCleanupTimers.values()) clearTimeout(timer);
    this.inactivePartCleanupTimers.clear();
    while (this.backgroundTasks.size > 0 || this.tableLocks.size > 0 || this.activeReaders.size > 0) {
      await Promise.allSettled([
        ...this.backgroundTasks, ...this.tableLocks.values(), ...Array.from(this.activeReaders.keys(), (key) => this.waitForReaders(key)),
      ]);
    }
    this.opened = false;
  }

  private inBackground(task: Promise<unknown>): void {
    const tracked = task.finally(() => { this.backgroundTasks.delete(tracked); });
    this.backgroundTasks.add(tracked);
  }

  private actionStopped(key: string, action: BackgroundAction): boolean {
    return this.stoppedActions.get(key)?.has(action) === true;
  }

  /** Merges and mutations of a replicated table are entries of its queue, so they stop with the queue. */
  private backgroundWorkPaused(key: string): boolean {
    return this.closing || this.volumeMergesStopped || this.actionStopped(key, 'MERGES') || this.actionStopped(key, 'REPLICATION QUEUES');
  }

  isBackgroundActionStopped(database: string, table: string, action: BackgroundAction): boolean {
    return this.actionStopped(tableKey(database, table), action);
  }

  private resumeMerges(database: string, table: string): void {
    const key = tableKey(database, table);
    if (this.backgroundWorkPaused(key) ||
        this.droppingTables.has(key) || this.droppingDatabases.has(database)) return;
    if (this.scheduledMerges.has(key)) {
      this.resumeScheduledMerges.add(key);
      return;
    }
    const generation = this.tableGenerations.get(key) ?? 0;
    this.inBackground(this.scheduleMergeIfNeeded(database, table).catch((error: unknown) => {
      if (this.isCurrentBackgroundTable(database, key, generation)) this.onBackgroundError(error);
    }));
  }

  private isCurrentBackgroundTable(database: string, key: string, generation: number): boolean {
    return (this.tableGenerations.get(key) ?? 0) === generation &&
      !this.droppingTables.has(key) && !this.droppingDatabases.has(database);
  }

  /** Identifies this server in Keeper and to clients. It stays the same after a restart. */
  get serverUuid(): string {
    return this.uuid;
  }

  private async loadServerUuid(): Promise<void> {
    const path = join(this.root, 'uuid');
    try {
      const uuid = (await readFile(path, 'utf8')).trim();
      if (/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uuid)) {
        this.uuid = uuid;
        return;
      }
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
    await writeAtomic(path, this.uuid);
  }

  async open(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await this.loadServerUuid();
    await mkdir(this.databasePath('default'), { recursive: true });
    await this.recoverArchives();
    const databases = await readdir(this.root, { withFileTypes: true });
    for (const database of databases) {
      if (!database.isDirectory() || database.name.startsWith('.')) continue;
      const databasePath = join(this.root, database.name);
      const entries = await readdir(databasePath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const directory = join(databasePath, entry.name);
        if (entry.name === '.materialized-views') {
          await this.removeTemporaryEntries(directory);
          continue;
        }
        if (entry.name.startsWith('.')) continue;
        await this.removeTemporaryEntries(directory);
        await this.finishAlteration(unescapeFileName(database.name), unescapeFileName(entry.name));
        const parts = await readdir(directory, { withFileTypes: true });
        const manifest = await this.readActivePartsManifest(unescapeFileName(database.name), unescapeFileName(entry.name));
        for (const part of parts) {
          if (!part.isDirectory() || !isValidPartName(part.name)) continue;
          const partPath = join(directory, part.name);
          const partEntries = await readdir(partPath, { withFileTypes: true });
          const indexesDirectory = partEntries.find((candidate) =>
            candidate.name === 'indexes' && candidate.isDirectory(),
          );
          if (indexesDirectory !== undefined) {
            await this.removeTemporaryEntries(join(partPath, indexesDirectory.name));
          }
          const masksDirectory = partEntries.find((candidate) =>
            candidate.name === 'delete_masks' && candidate.isDirectory(),
          );
          if (masksDirectory !== undefined) {
            const activeMask = manifest?.deleteMasks?.[part.name];
            const maskPath = join(partPath, masksDirectory.name);
            await this.removeTemporaryEntries(maskPath);
            for (const mask of await readdir(maskPath, { withFileTypes: true })) {
              if (mask.isFile() && mask.name.startsWith('mask-') && mask.name.endsWith('.bin') &&
                  mask.name !== activeMask) {
                await rm(join(maskPath, mask.name), { force: true });
              }
            }
          }
        }
      }
    }
    this.opened = true;
    for (const { database, name } of await this.temporaryTables.list()) await this.removeTemporaryTable(database, name);
    if (this.tableTtlRuleEvaluator?.expiresAt !== undefined) this.initializeTtlScheduling();
    for (const database of await this.listDatabases()) {
      for (const table of await this.listTables(database)) {
        await this.removeUnrecordedParts(database, table);
        await this.loadTableMutations(database, table);
        this.scheduleTableMutationForKey(tableKey(database, table));
        await this.partitions.recover({ database, name: table });
        if (await isDirectory(join(this.tablePath(database, table), INACTIVE_PARTS_DIRECTORY))) {
          this.scheduleInactivePartCleanup(database, table, 0);
        }
      }
    }
  }

  /**
   * Removes the parts that a crash has kept from being recorded as active. A replicated table keeps them, because its queue
   * looks for the parts that it still has to add.
   */
  private async removeUnrecordedParts(database: string, table: string): Promise<void> {
    const manifest = await this.readActivePartsManifest(database, table);
    if (manifest === undefined || (await this.describeTable(database, table)).engine === 'ReplicatedMergeTree') return;
    const active = new Set(manifest.parts);
    const path = this.tablePath(database, table);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory() && isValidPartName(entry.name) && !active.has(entry.name) &&
          !await isFile(this.inactivePartMarkerPath(database, table, entry.name))) {
        await rm(join(path, entry.name), { recursive: true, force: true });
      }
    }
  }

  private async removeTemporaryEntries(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (isTemporaryArtifactName(entry.name)) {
        await rm(join(directory, entry.name), { recursive: true, force: true });
      }
    }
  }

  async createDatabase(name: string, definition: Omit<DatabaseDefinition, 'uuid'> = {}): Promise<void> {
    this.assertOpen();
    const database = validateIdentifier(name);
    this.assertDatabaseAvailable(database);
    if (database === USER_FILES && await isDirectory(this.databasePath(database)) && !await this.isDatabaseFolder(database)) {
      throw new Error(`Cannot create database ${database}: the folder with this name holds the files of the table function file()`);
    }
    await mkdir(this.databasePath(database), { recursive: true });
    if (await this.getDatabase(database) === undefined) {
      await writeJsonAtomic(join(this.databasePath(database), DATABASE_METADATA), { uuid: randomUUID(), ...definition });
    }
  }

  /** The definition of a database, or undefined for one of an older version. */
  async getDatabase(name: string): Promise<DatabaseDefinition | undefined> {
    this.assertOpen();
    let definition: Partial<DatabaseDefinition>;
    try {
      definition = JSON.parse(await readFile(join(this.databasePath(name), DATABASE_METADATA), 'utf8')) as Partial<DatabaseDefinition>;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    if (typeof definition.uuid !== 'string' || definition.comment !== undefined && typeof definition.comment !== 'string' ||
        definition.engine !== undefined && definition.engine !== 'Atomic' && definition.engine !== 'Memory') {
      throw new Error(`Invalid metadata of database ${name}`);
    }
    return definition as DatabaseDefinition;
  }

  async setDatabaseComment(name: string, comment: string): Promise<void> {
    const definition = await this.getDatabase(name) ?? { uuid: randomUUID() };
    await writeJsonAtomic(join(this.databasePath(name), DATABASE_METADATA), { ...definition, comment });
  }

  async dropDatabase(name: string): Promise<void> {
    await this.removeDatabase(name, (path) => rm(path, { recursive: true }));
  }

  /** Moves a database aside until ATTACH DATABASE or the next start. */
  async detachDatabase(name: string): Promise<void> {
    await this.removeDatabase(name, () => this.detachedDatabases.add(escapeFileName(name), {
      database: name, name, engine: 'Atomic', archivedAt: Date.now(),
    }, { table: this.relativePath(this.databasePath(name)) }));
  }

  async isDatabaseDetached(name: string): Promise<boolean> {
    return await this.detachedDatabases.get(escapeFileName(name)) !== undefined;
  }

  /** Brings a detached database back. Returns false if there is none with this name. */
  async attachDatabase(name: string): Promise<boolean> {
    this.assertOpen();
    const database = validateIdentifier(name);
    this.assertDatabaseAvailable(database);
    if (!await this.isDatabaseDetached(database)) return false;
    await this.detachedDatabases.restore(escapeFileName(database));
    for (const table of await this.listTables(database)) await this.startTable(database, table);
    return true;
  }

  /** Moves all tables to a new database in one step. After a crash one of the two databases can be left without tables. */
  async renameDatabase(from: string, to: string): Promise<void> {
    this.assertOpen();
    const definition = await this.getDatabase(from);
    const detached = await this.listDetachedTables(from);
    for (const { name } of detached) await this.attachTable(from, name);
    await this.createDatabase(to, definition);
    const names = new Set([...await this.listTables(from), ...await this.listViews(from), ...await this.listMaterializedViews(from)]);
    if (names.size > 0) await this.moveTables([...names].map((name) => ({ from: { database: from, name }, to: { database: to, name } })));
    await this.dropDatabase(from);
    for (const { name, permanently } of detached) await this.detachTable(to, name, permanently === true);
  }

  private async removeDatabase(name: string, remove: (path: string) => Promise<void>): Promise<void> {
    this.assertOpen();
    const database = validateIdentifier(name);
    if (database === 'system') throw new Error('The system database is read-only');
    if (this.droppingDatabases.has(database)) throw new Error(`Database ${database} is being dropped`);
    this.droppingDatabases.add(database);
    const guardedKeys: string[] = [];
    try {
      const databasePath = this.databasePath(database);
      if (!await isDirectory(databasePath)) throw new Error(`Database ${database} does not exist`);
      const names = new Set([
        ...await this.listTables(database),
        ...await this.listViews(database),
        ...await this.listMaterializedViews(database),
      ]);
      const keys = [...names].map((table) => tableKey(database, table)).sort();
      for (const key of keys) {
        if (this.droppingTables.has(key)) {
          throw new Error(`Table ${key.slice(database.length + 1)} in database ${database} is being dropped`);
        }
      }
      for (const key of keys) {
        this.droppingTables.add(key);
        this.alteringTables.add(key);
        guardedKeys.push(key);
      }

      const withLocks = async <T>(index: number, operation: () => Promise<T>): Promise<T> => {
        const key = keys[index];
        if (key === undefined) return operation();
        return this.withTableLock(key, () => withLocks(index + 1, operation));
      };
      try {
        await withLocks(0, async () => {
          await Promise.all(keys.map((key) => this.waitForReaders(key)));
          await remove(databasePath);
          for (const key of keys) {
            const cleanupTimer = this.inactivePartCleanupTimers.get(key);
            if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
            this.inactivePartCleanupTimers.delete(key);
            this.stoppedActions.delete(key);
            this.resumeScheduledMerges.delete(key);
            this.forgetTtlState(key);
            this.forgetTableMutations(key);
            this.memoryRows.delete(key);
            this.tableGenerations.set(key, (this.tableGenerations.get(key) ?? 0) + 1);
          }
        });
      } finally {
        for (const key of guardedKeys) {
          this.droppingTables.delete(key);
          this.alteringTables.delete(key);
          const waiters = this.alterWaiters.get(key) ?? [];
          this.alterWaiters.delete(key);
          for (const resolve of waiters) resolve();
        }
      }
    } finally {
      this.droppingDatabases.delete(database);
    }
  }

  async listDatabases(): Promise<string[]> {
    this.assertOpen();
    const entries = await this.files.list(this.root);
    const names = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => unescapeFileName(entry.name))
      .sort();
    return names.includes(USER_FILES) && !await this.isDatabaseFolder(USER_FILES) ? names.filter((name) => name !== USER_FILES) : names;
  }

  /** The files of the table function file() lie next to the databases by default. */
  private async isDatabaseFolder(name: string): Promise<boolean> {
    if (await this.getDatabase(name) !== undefined) return true;
    const entries = await readdir(this.databasePath(name), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === '.views' || entry.name === '.materialized-views') return true;
      if (await isFile(join(this.databasePath(name), entry.name, 'metadata.json'))) return true;
    }
    return false;
  }

  async createTable(definition: Omit<TableDefinition, 'indexGranularity'> & {
    readonly indexGranularity?: number;
  }): Promise<void> {
    this.assertOpen();
    const database = validateIdentifier(definition.database);
    const name = validateIdentifier(definition.name);
    this.assertTableAvailable(database, name);
    if (
      await this.getView(database, name) !== undefined ||
      await this.getMaterializedView(database, name) !== undefined
    ) {
      throw new Error(`Table or view ${database}.${name} already exists`);
    }
    const engine = definition.engine ?? 'MergeTree';
    const mergeTable = validateMergeTableDefinition(engine, definition.mergeTable);
    const bufferTable = validateBufferTable(engine, definition.bufferTable);
    const aliasTable = validateAliasTableDefinition(engine, definition.aliasTable);
    const randomTable = validateRandomTableDefinition(engine, definition.randomTable, true);
    const setPersistent = validateSetPersistent(engine, definition.setPersistent);
    const distributedOptions = validateDistributedTableOptions(
      engine,
      definition.clusterName,
      definition.remoteDatabase,
      definition.remoteTable,
      definition.shardingKey,
    );
    const replicatedOptions = validateReplicatedTableOptions(
      engine,
      definition.replicationPath,
      definition.replicaName,
    );
    const ttlRules = validateTableTtlRules(definition.ttlRules, engine);
    const columns = engine === 'Alias' ? validateAliasColumns(definition.columns) : validateColumns(
      definition.columns.map((column) => column.codec === undefined ? column : { ...column, codecExplicit: true as const }),
      engine === 'GenerateRandom' ? undefined :
        isMemoryEngine(engine) || engine === 'Dictionary' ? { method: 'NONE' } : { method: 'ZSTD', level: 3 },
      engine === 'GenerateRandom',
    );
    const dictionary = validateDictionaryDefinition(engine, definition.dictionary, columns);
    if (engine !== 'Alias' && columns.every((column) => column.defaultKind === 'ALIAS')) {
      throw new Error('A table must have at least one stored column');
    }
    const columnNames = new Set(columns.map((column) => column.name));
    const columnsByName = new Map(columns.map((column) => [column.name, column]));
    const joinTable = validateJoinTableDefinition(engine, definition.joinTable, columnsByName);
    const partitionBy = definition.partitionBy === undefined
      ? undefined
      : validatePartitionExpression(definition.partitionBy, columnsByName);
    const versionColumn = definition.versionColumn === undefined
      ? undefined
      : validateIdentifier(definition.versionColumn);
    const deletedColumn = definition.deletedColumn === undefined
      ? undefined
      : validateIdentifier(definition.deletedColumn);
    const summingColumns = definition.summingColumns?.map(validateIdentifier);
    const signColumn = definition.signColumn === undefined
      ? undefined
      : validateIdentifier(definition.signColumn);
    const coalescingColumns = definition.coalescingColumns?.map(validateIdentifier);
    const orderBy = [...definition.orderBy];
    for (const column of orderBy) {
      validateIdentifier(column);
      if (!columnNames.has(column)) {
        throw new Error(`ORDER BY column ${column} is not in the table`);
      }
      const definition = columnsByName.get(column);
      if (definition?.defaultKind === 'ALIAS') {
        throw new Error(`ALIAS column ${column} cannot be used in ORDER BY or PRIMARY KEY`);
      }
      if (definition !== undefined && !isSupportedOrderKeyType(definition.type)) {
        throw new Error(`${definition.type} column ${column} cannot be used in ORDER BY or PRIMARY KEY`);
      }
    }
    validateTableEngine(
      engine,
      versionColumn,
      deletedColumn,
      summingColumns,
      signColumn,
      coalescingColumns,
      partitionBy,
      columnsByName,
      orderBy,
    );
    validateMemoryRetentionSettings(engine, definition.minRowsToKeep, definition.maxRowsToKeep);
    if ((engine === 'Memory' || engine === 'Join' || engine === 'Set') && partitionBy !== undefined) {
      throw new Error(`${engine} does not support PARTITION BY`);
    }
    const primaryKey = [...(definition.primaryKey ?? orderBy)];
    for (let index = 0; index < primaryKey.length; index += 1) {
      const column = validateIdentifier(primaryKey[index] ?? '');
      if (!columnNames.has(column)) throw new Error(`PRIMARY KEY column ${column} is not in the table`);
      if (column !== orderBy[index]) {
        throw new Error('PRIMARY KEY must be a prefix of ORDER BY');
      }
    }
    const { keyExpressions, samplingKey } = validateSamplingKeys(
      definition.keyExpressions, definition.samplingKey, engine, columnsByName, orderBy, primaryKey, partitionBy,
    );

    const indexGranularity = definition.indexGranularity ?? 8192;
    if (!Number.isSafeInteger(indexGranularity) || indexGranularity < 1) {
      throw new Error('indexGranularity must be a positive safe integer');
    }
    const nonReplicatedDeduplicationWindow = definition.nonReplicatedDeduplicationWindow ?? 0;
    const mergeWithTtlTimeout = definition.mergeWithTtlTimeout;
    const materializeTtlRecalculateOnly = definition.materializeTtlRecalculateOnly;
    const ttlOnlyDropParts = definition.ttlOnlyDropParts;
    if (ttlOnlyDropParts !== undefined && (typeof ttlOnlyDropParts !== 'boolean' || !engine.endsWith('MergeTree'))) {
      throw new Error('ttl_only_drop_parts requires a MergeTree table and a boolean');
    }
    if (materializeTtlRecalculateOnly !== undefined &&
        (typeof materializeTtlRecalculateOnly !== 'boolean' || !engine.endsWith('MergeTree'))) {
      throw new Error('materialize_ttl_recalculate_only requires a MergeTree table and a boolean');
    }
    if (mergeWithTtlTimeout !== undefined && (!Number.isSafeInteger(mergeWithTtlTimeout) ||
        Math.abs(mergeWithTtlTimeout) > Math.floor(Number.MAX_SAFE_INTEGER / 1000) ||
        !engine.endsWith('MergeTree'))) {
      throw new Error('merge_with_ttl_timeout requires a MergeTree table and a supported integer');
    }
    if (!Number.isSafeInteger(nonReplicatedDeduplicationWindow) || nonReplicatedDeduplicationWindow < 0) {
      throw new Error('nonReplicatedDeduplicationWindow must be a non-negative safe integer');
    }
    if (definition.nonReplicatedDeduplicationWindow !== undefined &&
        (!engine.endsWith('MergeTree') || engine === 'ReplicatedMergeTree')) {
      throw new Error('non_replicated_deduplication_window requires a non-replicated MergeTree table');
    }
    if (nonReplicatedDeduplicationWindow > 0 &&
        (engine === 'Memory' || engine === 'Join' || engine === 'Set' || engine === 'Distributed' || engine === 'Merge' ||
          engine === 'Null' || engine === 'Alias' || engine === 'GenerateRandom' || engine === 'ReplicatedMergeTree')) {
      throw new Error('non_replicated_deduplication_window requires a non-replicated MergeTree table');
    }
    const skipIndexes = validateMinMaxIndexDefinitions(
      definition.skipIndexes ?? [],
      engine,
      columnsByName,
      indexGranularity,
    );

    const databasePath = this.databasePath(database);
    if (!(await isDirectory(databasePath))) {
      throw new Error(`Database ${database} does not exist`);
    }

    const tablePath = this.tablePath(database, name);
    this.assertTableAvailable(database, name);
    await mkdir(tablePath);
    const metadata: TableMetadata = {
      formatVersion: 15,
      database,
      name,
      columns,
      engine,
      ...(joinTable === undefined ? {} : { joinTable }),
      ...(mergeTable === undefined ? {} : { mergeTable }),
      ...(bufferTable === undefined ? {} : { bufferTable }),
      ...(aliasTable === undefined ? {} : { aliasTable }),
      ...(randomTable === undefined ? {} : { randomTable }),
      ...(setPersistent === undefined ? {} : { setPersistent }),
      ...(dictionary === undefined ? {} : { dictionary }),
      ...(distributedOptions.clusterName === undefined ? {} : { clusterName: distributedOptions.clusterName }),
      ...(distributedOptions.remoteDatabase === undefined ? {} : { remoteDatabase: distributedOptions.remoteDatabase }),
      ...(distributedOptions.remoteTable === undefined ? {} : { remoteTable: distributedOptions.remoteTable }),
      ...(distributedOptions.shardingKey === undefined ? {} : { shardingKey: distributedOptions.shardingKey }),
      ...(replicatedOptions.replicationPath === undefined ? {} : { replicationPath: replicatedOptions.replicationPath }),
      ...(replicatedOptions.replicaName === undefined ? {} : { replicaName: replicatedOptions.replicaName }),
      ...(partitionBy === undefined ? {} : { partitionBy }),
      ...(versionColumn === undefined ? {} : { versionColumn }),
      ...(deletedColumn === undefined ? {} : { deletedColumn }),
      ...(summingColumns === undefined || summingColumns.length === 0 ? {} : { summingColumns }),
      ...(signColumn === undefined ? {} : { signColumn }),
      ...(coalescingColumns === undefined || coalescingColumns.length === 0 ? {} : { coalescingColumns }),
      ...(definition.minRowsToKeep === undefined ? {} : { minRowsToKeep: definition.minRowsToKeep }),
      ...(definition.maxRowsToKeep === undefined ? {} : { maxRowsToKeep: definition.maxRowsToKeep }),
      ...(ttlRules === undefined ? {} : { ttlRules }),
      orderBy,
      primaryKey,
      ...(keyExpressions === undefined ? {} : { keyExpressions }),
      ...(samplingKey === undefined ? {} : { samplingKey }),
      indexGranularity,
      nonReplicatedDeduplicationWindow,
      ...(definition.nonReplicatedDeduplicationWindow === undefined ? {} : { nonReplicatedDeduplicationWindowExplicit: true }),
      ...(mergeWithTtlTimeout === undefined ? {} : { mergeWithTtlTimeout }),
      ...(materializeTtlRecalculateOnly === undefined ? {} : { materializeTtlRecalculateOnly }),
      ...(ttlOnlyDropParts === undefined ? {} : { ttlOnlyDropParts }),
      skipIndexes,
      description: { uuid: randomUUID(), ...definition.description },
    };
    this.ttlCache(metadata);
    try {
      await writeJsonAtomic(join(tablePath, 'metadata.json'), metadata);
      await this.writeActiveParts(database, name, []);
      if (isMemoryEngine(engine) || (engine === 'Join' && joinTable?.persistent === false) ||
          (engine === 'Set' && setPersistent === false)) {
        this.memoryRows.set(tableKey(database, name), []);
      }
    } catch (error) {
      await rm(tablePath, { recursive: true, force: true });
      throw error;
    }
  }

  async replaceDictionary(
    database: string, table: string, columns: readonly ColumnDefinition[], definition: NonNullable<TableDefinition['dictionary']>,
    description: NonNullable<TableDefinition['description']> = {},
  ): Promise<void> {
    const key = tableKey(database, table);
    await this.withTableLock(key, async () => {
      const metadata = await this.describeTable(database, table);
      if (metadata.engine !== 'Dictionary') throw new Error(`${database}.${table} is not a dictionary`);
      const validated = validateColumns(columns, { method: 'NONE' });
      const dictionary = validateDictionaryDefinition('Dictionary', definition, validated)!;
      const updated = validateTableMetadata({
        ...metadata, columns: validated, dictionary, description: { uuid: randomUUID(), ...description },
      });
      await writeJsonAtomic(join(this.tablePath(database, table), 'metadata.json'), updated);
    });
  }

  async changeIndexMaterialization(
    database: string,
    table: string,
    indexName: string,
    materialize: boolean,
    partition?: PartitionValue,
    byId = false,
  ): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    const safeIndex = validateIdentifier(indexName);
    const key = tableKey(safeDatabase, safeTable);
    this.assertTableAvailable(safeDatabase, safeTable);
    await this.changeShared(await this.describeTable(safeDatabase, safeTable), (hooks) => this.withTableLock(key, async () => {
      this.assertTableAvailable(safeDatabase, safeTable);
      const metadata = await this.describeTable(safeDatabase, safeTable);
      assertMutationSupported(metadata, materialize ? 'ALTER TABLE MATERIALIZE INDEX' : 'ALTER TABLE CLEAR INDEX');
      const index = metadata.skipIndexes.find((candidate) => candidate.name === safeIndex);
      if (index === undefined) return undefined;
      if (byId && typeof partition !== 'string') throw new Error('PARTITION ID must be a string');
      const partitionId = partition === undefined || byId ? undefined : partitionIdForDropValue(metadata, partition);
      const tablePath = this.tablePath(safeDatabase, safeTable);
      const parts = new Map<string, PartMetadata>();
      for (const name of await this.listActiveParts(safeDatabase, safeTable)) {
        const part = await this.partMetadataAt(join(tablePath, name, 'part.json'), name);
        if (partition !== undefined && (byId ? part.partitionName !== partition : part.partitionId !== partitionId)) continue;
        parts.set(name, part);
      }
      const unchanged = { origins: new Map(metadata.columns.map((column) => [column.name, column.name])),
        convert: (_column: ColumnDefinition, value: ColumnValue) => value, compute: new Set<string>(), omit: new Set<string>() };
      if (!materialize) {
        // Other replicas get such parts too, so they cannot lose a file later.
        if (hooks !== undefined) return this.rewriteSharedParts(metadata, [...parts.keys()], { ...unchanged, store: new Set() }, hooks, safeIndex);
        for (const name of parts.keys()) await rm(minMaxIndexPath(join(tablePath, name), safeIndex), { force: true });
        return undefined;
      }
      const type = metadata.columns.find((column) => column.name === index.column)?.type;
      if (type === undefined) throw new Error(`Missing index column ${index.column}`);
      // Parts get the columns of the index: with a later default their values would not fit to the index.
      const needed = metadata.columns.filter((column) => isStored(column) &&
        (column.name === index.column || index.expression !== undefined && this.expressionReads(metadata, index.column).includes(column.name)));
      const store = new Set(needed.map((column) => column.name));
      if (hooks !== undefined) return this.rewriteSharedParts(metadata, [...parts.keys()], { ...unchanged, store }, hooks);
      const incomplete = [...parts.values()].filter((part) => needed.some((column) => !part.columns.includes(storageNameOf(column))));
      if (incomplete.length > 0) {
        await this.rewriteParts(metadata, metadata, incomplete.map((part) => part.name), { ...unchanged, store });
        for (const part of incomplete) parts.delete(part.name);
      }
      const builders = new Map<string, MinMaxIndexBuildState>();
      for await (const block of this.scanBlocks(
        safeDatabase, safeTable, [index.column], undefined, undefined, undefined, undefined, undefined, true,
        (part) => parts.has(part.name),
      )) {
        const values = block.columns.get(index.column);
        if (values === undefined) throw new Error(`Part ${block.part} is missing index column ${index.column}`);
        let builder = builders.get(block.part);
        if (builder === undefined) {
          builder = createMinMaxIndexBuildState(index, metadata.indexGranularity, type, this.textIndexTransformer, this.japaneseTokenizer);
          builders.set(block.part, builder);
        }
        appendMinMaxIndexValues(builder, index, values);
      }
      for (const [name, part] of parts) {
        const builder = builders.get(name);
        if (builder === undefined) {
          if (part.rows !== 0) throw new Error(`Could not materialize index ${index.name} for part ${name}`);
          await writeMinMaxIndexEntries(join(tablePath, name), index, []);
        } else {
          if (builder.rowsSeen !== part.rows) throw new Error(`Could not materialize index ${index.name} for part ${name}`);
          await writeMinMaxIndexEntries(join(tablePath, name), index, finishMinMaxIndexBuild(builder));
        }
      }
      return undefined;
    }));
  }

  /** For a change of the TTL by a server that shared nothing but the TTL. */
  async applyReplicatedTableTtl(database: string, table: string, { rules, groups }: SharedTtl): Promise<void> {
    const key = tableKey(database, table);
    await this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const metadata = await this.describeTable(database, table);
      if (metadata.engine !== 'ReplicatedMergeTree') throw new Error('Expected a replicated table');
      const validatedRules = validateTableTtlRules(rules, metadata.engine);
      const ttl = validatedRules === undefined && groups === undefined ? undefined : [...validatedRules ?? [], ...groups ?? []];
      if (rowTtlText(metadata) === rowTtlText({ ttlRules: validatedRules, description: { ttl } })) return;
      const updated = withTableTtl(metadata, validatedRules, ttl, await this.listActiveParts(database, table));
      await writeJsonAtomic(join(this.tablePath(database, table), 'metadata.json'), updated);
      this.forgetTtlState(key);
      this.ttlCache(updated);
      this.scheduleTtlCheck(database, table, 0);
    });
  }

  async materializeTableTtl(
    database: string,
    table: string,
    command: string,
    partition?: PartitionValue,
    byId = false,
    wait: boolean | bigint = false,
  ): Promise<void> {
    return this.enqueueTableMutation(database, table, command, partition, byId, wait);
  }

  async enqueueRowMutation(
    database: string,
    table: string,
    command: string,
    definition: RowMutationDefinition,
    wait: boolean | bigint = false,
    partition?: PartitionValue,
    byId = false,
  ): Promise<void> {
    if (!validateRowMutationDefinition(definition)) throw new Error('Invalid row mutation');
    return this.enqueueTableMutation(database, table, command, partition, byId, wait, definition);
  }

  private async enqueueTableMutation(
    database: string,
    table: string,
    command: string,
    partition: PartitionValue | undefined,
    byId: boolean,
    wait: boolean | bigint,
    rowMutation?: RowMutationDefinition,
  ): Promise<void> {
    this.assertOpen();
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    const initialMetadata = await this.describeTable(database, table);
    const hooks = initialMetadata.engine === 'ReplicatedMergeTree' ? this.replicatedTableHooks : undefined;
    if (initialMetadata.engine === 'ReplicatedMergeTree' && hooks === undefined) {
      throw withoutKeeper();
    }
    const enqueue = () => this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const metadata = await this.describeTable(database, table);
      if (rowMutation === undefined && !hasTtl(metadata)) {
        throw new Error(`Cannot MATERIALIZE TTL as there is no TTL set for table ${database}.${table}`);
      }
      if (byId && typeof partition !== 'string') throw new Error('PARTITION ID must be a string');
      const partitionId = partition === undefined || byId ? undefined : partitionIdForDropValue(metadata, partition);
      const legacyParts = (await this.listActiveParts(database, table)).filter((part) => parsePartNameIdentity(part) === undefined);
      if (hooks !== undefined && legacyParts.length > 0) throw new Error('Replicated mutations require numbered parts');
      const cutoff = hooks === undefined
        ? (await this.reservePartSequence(database, table, 1, 0)).blockNumbers[0]
        : await hooks.allocateBlockNumber(metadata, '');
      if (cutoff === undefined) throw new Error('Could not reserve a mutation block number');
      const mutation: TableMutation = {
        id: `mutation_${cutoff}.txt`, command, createdAt: Date.now(), cutoff,
        ...(partitionId === undefined ? {} : { partitionId }),
        ...(byId ? { partitionName: partition as string } : {}),
        ...(legacyParts.length === 0 ? {} : { legacyParts }),
        ...(rowMutation === undefined ? {} : { rowMutation }),
      };
      const mutations = [...(this.tableMutations.get(key) ?? []), mutation];
      if (hooks !== undefined) await hooks.enqueueTableMutation(metadata, mutation);
      await this.writeTableMutations(database, table, mutations);
      this.tableMutations.set(key, mutations);
      return mutation.id;
    });
    let id: string;
    if (hooks === undefined) {
      id = await enqueue();
    } else {
      await hooks.acquireMutation(initialMetadata);
      try {
        id = await enqueue();
      } finally {
        await hooks.releaseMutation(initialMetadata);
      }
    }
    this.scheduleTableMutationForKey(key);
    if (wait) await this.waitForTableMutation(key, id, initialMetadata, wait);
  }

  private async waitForTableMutation(
    key: string, id: string, metadata: TableMetadata, wait: boolean | bigint,
  ): Promise<void> {
    const mode = typeof wait === 'boolean' ? BigInt(wait) : wait;
    const hooks = metadata.engine === 'ReplicatedMergeTree' ? this.replicatedTableHooks : undefined;
    if (hooks !== undefined && mode > 3n) return;
    while (true) {
      this.assertOpen();
      const mutations = this.tableMutations.get(key) ?? [];
      const position = mutations.findIndex((candidate) => candidate.id === id);
      if (position < 0) throw new Error(`Mutation ${id} no longer exists`);
      if (mutations[position]!.finishedAt !== undefined) break;
      // Mutations run one after the other, so one that fails also stops those after it.
      const waiting = mutations.slice(0, position + 1).filter((candidate) => candidate.finishedAt === undefined);
      const failed = waiting.find((candidate) => candidate.failure !== undefined);
      if (failed !== undefined) {
        throw new ClickHouseError('UNFINISHED', `Exception happened during execution of mutation${waiting.length > 1 ? 's' : ''} ` +
          `'${waiting.map((candidate) => candidate.id).join(', ')}' with part '${failed.failedPart ?? ''}' reason: '${failed.failure}'`);
      }
      await new Promise<void>((resolveWaiter) => setTimeout(resolveWaiter, 20));
    }
    if (hooks !== undefined && (mode === 2n || mode === 3n)) {
      await hooks.waitForReplicatedTableMutation(metadata, id, mode === 3n);
    }
  }

  async importReplicatedTableMutations(
    database: string, table: string, incoming: readonly unknown[],
  ): Promise<void> {
    const key = tableKey(database, table);
    const parsed = incoming.map((value) => {
      const mutation = validateTableMutation(value);
      const { id, command, createdAt, cutoff, partitionId, partitionName, rowMutation } = mutation;
      return { id, command, createdAt, cutoff,
        ...(partitionId === undefined ? {} : { partitionId }),
        ...(partitionName === undefined ? {} : { partitionName }),
        ...(rowMutation === undefined ? {} : { rowMutation }) };
    });
    await this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const metadata = await this.describeTable(database, table);
      if (metadata.engine !== 'ReplicatedMergeTree') throw new Error('Expected a replicated table');
      const current = this.tableMutations.get(key) ?? [];
      const known = new Set(current.map((mutation) => mutation.id));
      const added = parsed.filter((mutation) => {
        if (known.has(mutation.id)) return false;
        known.add(mutation.id);
        return true;
      });
      if (added.length === 0) return;
      const updated = [...current, ...added].sort((left, right) => left.cutoff - right.cutoff);
      await this.writeTableMutations(database, table, updated);
      this.tableMutations.set(key, updated);
    });
    this.scheduleTableMutationForKey(key);
  }

  async hasCompletedTableMutation(database: string, table: string, id: string): Promise<boolean> {
    return (await this.readActivePartsManifest(database, table))?.completedTtlMutations?.includes(id) ?? false;
  }

  tableMutationIds(database: string, table: string): readonly string[] {
    return (this.tableMutations.get(tableKey(database, table)) ?? []).map((mutation) => mutation.id);
  }

  async removeTableMutation(database: string, table: string, id: string, publish = true): Promise<boolean> {
    const key = tableKey(database, table);
    if (!(this.tableMutations.get(key) ?? []).some((mutation) => mutation.id === id)) return false;
    const cancelled = this.cancelledTableMutations.get(key) ?? new Set<string>();
    if (cancelled.has(id)) return false;
    cancelled.add(id);
    this.cancelledTableMutations.set(key, cancelled);
    try {
      if (publish) {
        const metadata = await this.describeTable(database, table);
        if (metadata.engine === 'ReplicatedMergeTree') {
          if (this.replicatedTableHooks === undefined) throw withoutKeeper();
          await this.replicatedTableHooks.cancelTableMutation(metadata, id);
        }
      }
      return await this.withTableLock(key, async () => {
        const current = this.tableMutations.get(key);
        if (current === undefined || !current.some((mutation) => mutation.id === id)) return false;
        const updated = current.filter((mutation) => mutation.id !== id);
        await this.writeTableMutations(database, table, updated);
        this.tableMutations.set(key, updated);
        return true;
      });
    } finally {
      cancelled.delete(id);
      if (cancelled.size === 0) this.cancelledTableMutations.delete(key);
      this.scheduleTableMutationForKey(key);
    }
  }

  private assertTableMutationActive(key: string, id: string): void {
    if (this.cancelledTableMutations.get(key)?.has(id) ||
        !(this.tableMutations.get(key) ?? []).some((mutation) => mutation.id === id && mutation.finishedAt === undefined)) {
      throw new Error(`Mutation ${id} was cancelled`);
    }
  }

  completedTableMutationIds(database: string, table: string): readonly string[] {
    return (this.tableMutations.get(tableKey(database, table)) ?? [])
      .filter((mutation) => mutation.finishedAt !== undefined).map((mutation) => mutation.id);
  }

  async tableMutationSnapshots(database: string, table: string): Promise<readonly TableMutationSnapshot[]> {
    const key = tableKey(database, table);
    const result: TableMutationSnapshot[] = [];
    for (const mutation of this.tableMutations.get(key) ?? []) {
      const parts = mutation.finishedAt === undefined ? await this.tableMutationParts(database, table, mutation) : [];
      const running = this.tableMutationRunning.get(key);
      result.push({
        id: mutation.id, command: mutation.command, createdAt: mutation.createdAt,
        finishedAt: mutation.finishedAt ?? 0, cutoff: mutation.cutoff,
        partsToDo: parts,
        partsInProgress: running?.id === mutation.id ? running.parts.filter((part) => parts.includes(part)) : [],
        failedAt: mutation.failedAt ?? 0, failedPart: mutation.failedPart ?? '', failure: mutation.failure ?? '',
      });
    }
    return result;
  }

  /** Lets the changes of an operation wait: with 2 for all replicas, with 3 only for the active ones. */
  waitingForReplicas<T>(wait: bigint, operation: () => Promise<T>): Promise<T> {
    return this.replicaWait.run(wait, operation);
  }

  /** Runs a change that all replicas of a table make. It returns its position in the log, or nothing if there was nothing to do. */
  private async changeShared(metadata: TableMetadata, change: (hooks?: ReplicatedTableHooks) => Promise<number | undefined>): Promise<void> {
    if (metadata.engine !== 'ReplicatedMergeTree') {
      await change();
      return;
    }
    const hooks = this.replicatedTableHooks;
    if (hooks === undefined) throw withoutKeeper();
    let position: number | undefined;
    await hooks.acquireMutation(metadata);
    try {
      position = await change(hooks);
    } finally {
      await hooks.releaseMutation(metadata);
    }
    const wait = this.replicaWait.getStore() ?? 1n;
    if (position !== undefined && wait >= 2n) await hooks.waitForPublishedMutation(metadata, position, wait === 3n);
  }

  /** Changes the definition of a table. `alter` gets the current definition and returns nothing if there is nothing to do. */
  async alterTable(database: string, table: string, alter: (metadata: TableMetadata) => TableAlteration | undefined): Promise<void> {
    this.assertOpen();
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    const metadata = await this.describeTable(database, table);
    const change = (hooks?: ReplicatedTableHooks) => this.withTableLock(key, () => this.alterTableLocked(database, table, alter, hooks));
    if (metadata.engine === 'ReplicatedMergeTree' && await this.altersOneReplica(metadata, alter)) await change();
    else await this.changeShared(metadata, change);
  }

  /** Whether a change concerns only what each replica has for itself, such as the settings. */
  private async altersOneReplica(metadata: TableMetadata, alter: (metadata: TableMetadata) => TableAlteration | undefined): Promise<boolean> {
    try {
      const alteration = alter(metadata);
      return alteration === undefined || alteration.onlyComments === true ||
        sharedDefinition(await this.alteredMetadata(metadata, alteration)) === sharedDefinition(metadata);
    } catch {
      // It can be possible after the changes of other replicas.
      return false;
    }
  }

  private async alterTableLocked(
    database: string, table: string, alter: (metadata: TableMetadata) => TableAlteration | undefined, hooks: ReplicatedTableHooks | undefined,
  ): Promise<number | undefined> {
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    const metadata = await this.describeTable(database, table);
    const alteration = alter(metadata);
    if (alteration === undefined) return undefined;
    let next = await this.alteredMetadata(metadata, alteration);
    this.assertColumnsAreFree(key, metadata, alteration.origins);
    if (this.isInMemory(metadata)) {
      const chunks = (this.memoryRows.get(key) ?? []).map((chunk) => ({ id: chunk.id, rows: chunk.rows.map((row) => alteredMemoryRow(next, alteration, row)) }));
      await this.whileUnread(key, async () => {
        await writeJsonAtomic(join(this.tablePath(database, table), 'metadata.json'), next);
        this.memoryRows.set(key, chunks);
      });
      return undefined;
    }
    const isInvalid = ({ name }: MinMaxIndexDefinition): boolean => !alteration.keptIndexes.has(name);
    let position: number | undefined;
    let publish: PublishParts | undefined;
    if (metadata.engine === 'ReplicatedMergeTree' && alteration.onlyComments !== true && sharedDefinition(next) !== sharedDefinition(metadata)) {
      if (hooks === undefined) throw new TableChangedError(database, table, 'ALTER');
      next = { ...next, definitionVersion: (metadata.definitionVersion ?? 0) + 1 };
      const removedIndexes = [...new Set([...metadata.skipIndexes, ...next.skipIndexes].filter(isInvalid).map((index) => index.name))];
      publish = async (replacedParts, parts) => {
        position = await hooks.publishChange(metadata, { next, replacedParts, parts, ...(removedIndexes.length === 0 ? {} : { removedIndexes }) });
      };
    }
    const activeParts = await this.listActiveParts(database, table);
    const converted = convertedColumns(metadata, next, alteration.origins);
    const compute = new Set([...expressionColumns(next)].filter((name) => converted.has(name) || this.readsColumn(next, name, converted)));
    const store = alteration.added ?? new Set();
    if (converted.size > 0 || store.size > 0 && activeParts.length > 0 || await this.losesCodec(metadata, next, alteration.origins, activeParts)) {
      await this.rewriteParts(metadata, next, activeParts, { ...alteration, compute, omit: new Set(), store }, publish);
    } else {
      await publish?.([], []);
      await this.removeIndexFiles(database, table, metadata.skipIndexes.filter(isInvalid).map((index) => index.name));
      await writeJsonAtomic(join(this.tablePath(database, table), 'metadata.json'), next);
    }
    await this.trimDeduplicationKeys(metadata, next);
    this.definitionChanged(metadata, next);
    return position;
  }

  /** Brings what is known about the TTL of a table up to date. */
  private definitionChanged(metadata: TableMetadata, next: TableMetadata): void {
    const { database, name: table } = metadata;
    const key = tableKey(database, table);
    const oldTimeout = metadata.mergeWithTtlTimeout ?? DEFAULT_TTL_MERGE_TIMEOUT;
    const newTimeout = next.mergeWithTtlTimeout ?? DEFAULT_TTL_MERGE_TIMEOUT;
    if (rowTtlText(metadata) !== rowTtlText(next) || JSON.stringify(metadata.columns) !== JSON.stringify(next.columns)) this.forgetTtlState(key);
    else if (oldTimeout !== newTimeout) {
      const allowed = this.ttlNextAllowed.get(key);
      for (const [partition, time] of allowed ?? []) {
        allowed!.set(partition, Math.min(Number.MAX_SAFE_INTEGER, time - oldTimeout * 1000 + newTimeout * 1000));
      }
    }
    this.ttlCache(next);
    this.scheduleTtlCheck(database, table, 0);
  }

  /**
   * Makes the change of a definition that another replica has published, together with its parts.
   * A definition that is not newer than the one of the table has been replaced by now, so only the parts count.
   */
  async applyReplicatedDefinition(
    database: string, table: string, definition: string, parts: readonly string[], replacedParts: readonly string[], removedIndexes?: readonly string[],
  ): Promise<void> {
    this.assertOpen();
    const key = tableKey(database, table);
    await this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const metadata = await this.describeTable(database, table);
      if (metadata.engine !== 'ReplicatedMergeTree') throw new Error(`${database}.${table} is not a ReplicatedMergeTree table`);
      const isNewer = definitionVersion(definition) > (metadata.definitionVersion ?? 0);
      const active = await this.listActiveParts(database, table);
      const replaced = new Set(replacedParts);
      const kept = active.filter((part) => !replaced.has(part));
      const activeParts = [...kept, ...missingParts(kept, parts)];
      const changesParts = activeParts.length !== active.length || activeParts.some((part, index) => part !== active[index]);
      if (!isNewer && !changesParts) return;
      const path = this.tablePath(database, table);
      for (const part of parts) await this.partMetadataAt(join(path, part, 'part.json'), part);
      if (!isNewer) {
        await this.keepValidIndexes(metadata, activeParts.filter((part) => !active.includes(part)));
        await this.writeActiveParts(database, table, activeParts);
        return;
      }
      const { ttlUnmaterializedParts: old = [], ...next } = withSharedDefinition(definition, metadata);
      const unmaterialized = rowTtlText(metadata) !== rowTtlText(next) ? activeParts : activeParts.filter((part) =>
        old.some((source) => source === part || replaced.has(source) && isPartOf(source, part)));
      const changed = validateTableMetadata({ ...next, ...(hasRowTtl(next) && (metadata.ttlUnmaterializedParts !== undefined || unmaterialized.length > 0) ?
        { ttlUnmaterializedParts: unmaterialized } : {}) });
      await this.removeIndexFiles(database, table, removedIndexes ?? changedIndexes(metadata, changed), active);
      await this.keepValidIndexes(changed, parts);
      if (changesParts) {
        await this.whileUnread(key, async () => {
          await writeJsonAtomic(join(path, ALTERATION_JOURNAL), { metadata: changed, parts: activeParts } satisfies AlterationJournal);
          await this.finishAlteration(database, table);
        });
      } else await writeJsonAtomic(join(path, 'metadata.json'), changed);
      this.definitionChanged(metadata, changed);
    });
  }

  /**
   * A part can come from a replica with another definition of the table, where an index of the same name was another one.
   * `installReplicatedPart` notes the definition that its files belong to.
   */
  private async keepValidIndexes(metadata: TableMetadata, parts: readonly string[]): Promise<void> {
    const { database, name: table, definitionVersion: version = 0 } = metadata;
    for (const part of parts) {
      const id = `${tableKey(database, table)}/${part}`;
      const fetched = this.fetchedDefinitions.get(id);
      this.fetchedDefinitions.delete(id);
      if (fetched !== version) await this.removeIndexFiles(database, table, metadata.skipIndexes.map((index) => index.name), [part]);
    }
  }

  /** Whether the stored values of a table get other types with a shared definition. */
  async convertsColumns(database: string, table: string, definition: string): Promise<boolean> {
    return convertsColumns(await this.describeTable(database, table), definition);
  }

  /**
   * Writes parts again without some columns, so that reading gives their default values, or with the values of their default expressions.
   * Without columns the new parts only lose their deleted rows.
   */
  async rewriteColumns(
    database: string, table: string, columns: readonly string[], action: 'clear' | 'materialize', partition?: PartitionValue, byId = false,
  ): Promise<void> {
    this.assertOpen();
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    await this.changeShared(await this.describeTable(database, table), (hooks) => this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const metadata = await this.describeTable(database, table);
      assertMutationSupported(metadata, `ALTER TABLE ${action.toUpperCase()} COLUMN`);
      const changed = metadata.columns.filter((column) => columns.includes(column.name) && isStored(column));
      if (changed.length === 0 && columns.length > 0) return undefined;
      const names = new Set(changed.map((column) => column.name));
      if (this.isInMemory(metadata)) {
        const rows = (this.memoryRows.get(key) ?? []).map((chunk) => ({ id: chunk.id, rows: chunk.rows.map((row) => {
          if (action === 'clear') return { ...row, ...emptyRow(changed, defaultValueForType) };
          const result = { ...row };
          this.defaultColumnResolver?.resolve(metadata.columns, result, [...names]);
          return result;
        }) }));
        await this.whileUnread(key, () => Promise.resolve(void this.memoryRows.set(key, rows)));
        return undefined;
      }
      const parts = partition === undefined ? await this.listActiveParts(database, table) : await this.partsOfPartition(metadata, partition, byId);
      const sized = action === 'clear' ? sizedByNested(metadata.columns, names) : new Set<string>();
      const computed = action === 'clear' ? [...sized] :
        changed.filter((column) => column.defaultKind === 'MATERIALIZED').map((column) => column.name);
      return this.rewriteSharedParts(metadata, parts, {
        origins: new Map(metadata.columns.map((column) => [column.name, column.name])), convert: (_column, value) => value,
        compute: new Set([...expressionColumns(metadata)].filter((name) => this.readsColumn(metadata, name, names)).concat(computed)),
        omit: new Set(action === 'clear' ? [...names].filter((name) => !sized.has(name)) : []), store: action === 'clear' ? sized : names,
      }, hooks);
    }));
  }

  /** Writes parts again under the same definition, in all replicas. Returns the position in the log. */
  private async rewriteSharedParts(
    metadata: TableMetadata, parts: readonly string[], rewrite: PartRewrite, hooks: ReplicatedTableHooks | undefined, omittedIndex?: string,
  ): Promise<number | undefined> {
    let position: number | undefined;
    if (hooks !== undefined && parts.length === 0) return undefined;
    await this.rewriteParts(metadata, metadata, parts, rewrite, hooks === undefined ? undefined : async (replacedParts, added) => {
      position = await hooks.publishChange(metadata, { replacedParts, parts: added });
    }, omittedIndex);
    return position;
  }

  /** Whether parts of the first format, whose files do not say how they are compressed, have a column that gets another codec. */
  private async losesCodec(
    metadata: TableMetadata, next: TableMetadata, origins: ReadonlyMap<string, string>, parts: readonly string[],
  ): Promise<boolean> {
    const methods = new Map(metadata.columns.map((column) => [column.name, column.codec?.method]));
    if (next.columns.every((column) => {
      const method = methods.get(origins.get(column.name) ?? '');
      return method === undefined || method === column.codec?.method;
    })) return false;
    for (const name of parts) if ((await this.readPartMetadata(metadata, name)).formatVersion === 1) return true;
    return false;
  }

  private isInMemory(metadata: TableMetadata): boolean {
    return isMemoryEngine(metadata.engine) || metadata.engine === 'Join' && metadata.joinTable?.persistent === false ||
      metadata.engine === 'Set' && metadata.setPersistent === false;
  }

  private async alteredMetadata(metadata: TableMetadata, alteration: TableAlteration): Promise<TableMetadata> {
    const { database, name, engine } = metadata;
    const codec: CompressionCodec = isMemoryEngine(engine) || engine === 'Dictionary' ? { method: 'NONE' } : { method: 'ZSTD', level: 3 };
    const columns = withStorageNames(metadata, alteration, () => '@' + randomUUID())
      .map((column) => column.codec === undefined && engine !== 'GenerateRandom' ? { ...column, codec } : column);
    const { ttlUnmaterializedParts: _parts, ...next } = alteration.metadata;
    const parts = !hasRowTtl(next) ? undefined :
      alteration.changesTtl !== true ? metadata.ttlUnmaterializedParts : await this.listActiveParts(database, name);
    return validateTableMetadata({ ...next, database, name, engine, columns, ...(parts === undefined ? {} : { ttlUnmaterializedParts: parts }),
      ...(metadata.definitionVersion === undefined ? {} : { definitionVersion: metadata.definitionVersion }) });
  }

  private assertColumnsAreFree(key: string, metadata: TableMetadata, origins: ReadonlyMap<string, string>): void {
    for (const { name } of metadata.columns) {
      if (origins.get(name) === name) continue;
      const pending = this.tableMutations.get(key)?.find((mutation) =>
        mutation.finishedAt === undefined && mutation.rowMutation?.columns.includes(name));
      if (pending !== undefined) {
        throw new Error(`Cannot ${[...origins.values()].includes(name) ? 'rename' : 'drop'} column ${name} because it is affected by mutation ` +
          `${pending.id} which is not finished yet. Wait for the mutation or kill it with KILL MUTATION WHERE mutation_id = '${pending.id}'`);
      }
    }
  }

  /** Whether the expression of a hidden column reads one of the columns. */
  private readsColumn(metadata: TableMetadata, name: string, columns: ReadonlySet<string>): boolean {
    return (this.defaultColumnResolver?.columnsToRead(metadata.columns, [name]) ?? []).some((read) => columns.has(read)) ||
      this.expressionReads(metadata, name).some((read) => columns.has(read));
  }

  private expressionReads(metadata: TableMetadata, name: string): readonly string[] {
    const expression = metadata.columns.find((column) => column.name === name)?.defaultExpression;
    return expression === undefined ? [] : this.defaultColumnResolver?.expressionColumns(expression, metadata.columns) ?? [];
  }

  private async partsOfPartition(metadata: TableMetadata, partition: PartitionValue, byId: boolean): Promise<string[]> {
    const { database, name } = metadata;
    const partitionId = byId ? undefined : partitionIdForDropValue(metadata, partition);
    const parts: string[] = [];
    for (const partName of await this.listActiveParts(database, name)) {
      const part = await this.readPartMetadata(metadata, partName);
      if (byId ? part.partitionName === partition : part.partitionId === partitionId) parts.push(partName);
    }
    return parts;
  }

  private async readPartMetadata(metadata: TableMetadata, partName: string): Promise<PartMetadata> {
    const path = join(this.tablePath(metadata.database, metadata.name), partName, 'part.json');
    return this.partMetadataAt(path, partName);
  }

  private async partMetadataAt(path: string, partName: string): Promise<PartMetadata> {
    const data = await this.files.read(path);
    let part = this.partMetadata.get(data);
    if (part?.name !== partName) {
      part = deepFreeze(validatePartMetadata(JSON.parse(data.toString('utf8')) as unknown, partName));
      this.partMetadata.set(data, part);
    }
    return part;
  }

  private async removeIndexFiles(database: string, table: string, indexes: readonly string[], parts?: readonly string[]): Promise<void> {
    if (indexes.length === 0) return;
    const tablePath = this.tablePath(database, table);
    if (parts !== undefined) {
      for (const part of parts) for (const index of indexes) await rm(minMaxIndexPath(join(tablePath, part), index), { force: true });
      return;
    }
    for (const path of [tablePath, join(tablePath, DETACHED_PARTS_DIRECTORY)]) {
      if (!await isDirectory(path)) continue;
      for (const entry of await readdir(path, { withFileTypes: true })) {
        if (!entry.isDirectory() || !isValidPartName(entry.name)) continue;
        for (const index of indexes) await rm(minMaxIndexPath(join(path, entry.name), index), { force: true });
      }
    }
  }

  private async trimDeduplicationKeys(metadata: TableMetadata, next: TableMetadata): Promise<void> {
    const window = next.nonReplicatedDeduplicationWindow;
    if (window === metadata.nonReplicatedDeduplicationWindow) return;
    const manifest = await this.readActivePartsManifest(metadata.database, metadata.name);
    if (manifest?.deduplicationKeys === undefined) return;
    const { deduplicationKeys, ...other } = manifest;
    const retained = window === 0 ? [] : deduplicationKeys.slice(-window);
    await writeJsonAtomic(join(this.tablePath(metadata.database, metadata.name), 'active_parts.json'), {
      ...other, ...(retained.length === 0 ? {} : { deduplicationKeys: retained }),
    });
  }

  /** Runs a change that must not happen while queries read the table. */
  private async whileUnread(key: string, change: () => Promise<void>): Promise<void> {
    this.alteringTables.add(key);
    try {
      await this.waitForReaders(key);
      await change();
    } finally {
      this.alteringTables.delete(key);
      const waiters = this.alterWaiters.get(key) ?? [];
      this.alterWaiters.delete(key);
      for (const resolve of waiters) resolve();
    }
  }

  /** Writes parts again and puts them in place together with the new definition, after `publish` has told the other replicas. */
  private async rewriteParts(
    metadata: TableMetadata, next: TableMetadata, names: readonly string[], rewrite: PartRewrite, publish?: PublishParts, omittedIndex?: string,
  ): Promise<void> {
    const { database, name: table } = metadata;
    const key = tableKey(database, table);
    const staged = new Map<string, PartMetadata | undefined>();
    const written = omittedIndex === undefined ? next : { ...next, skipIndexes: next.skipIndexes.filter((index) => index.name !== omittedIndex) };
    let committed = false;
    try {
      let rewriteVersion: number | undefined;
      for (const name of names) {
        const part = await this.readPartMetadata(metadata, name);
        const plan = planRewrite(metadata, next, part, rewrite);
        const rows = await this.rewrittenRows(metadata, next, part, plan, rewrite);
        // Deleted rows are not copied, and a part cannot be empty.
        if (rows.length === 0) {
          staged.set(name, undefined);
          continue;
        }
        const identity = await this.allocateRewrittenPartIdentity(database, table, part, rewriteVersion);
        rewriteVersion ??= identity.dataVersion;
        staged.set(name, await this.writePart(written, rows, part.partitionId, identity, part.appliedMutationCutoff, plan.omitted));
      }
      await this.whileUnread(key, async () => {
        if (publish !== undefined) {
          // Without an answer the change can be in the log, and needs its parts then.
          committed = true;
          try {
            await publish([...staged.keys()], [...staged.values()].flatMap((part) => part?.name ?? []));
          } catch (error) {
            committed = !(error instanceof NotPublishedError);
            throw error;
          }
        }
        const parts = (await this.listActiveParts(database, table)).flatMap((name) => staged.has(name) ? staged.get(name)?.name ?? [] : [name]);
        const unmaterialized = next.ttlUnmaterializedParts?.flatMap((name) => staged.has(name) ? staged.get(name)?.name ?? [] : [name]);
        const path = this.tablePath(database, table);
        const journal: AlterationJournal = { metadata: { ...next, ...(unmaterialized === undefined ? {} : { ttlUnmaterializedParts: unmaterialized }) }, parts };
        await writeJsonAtomic(join(path, ALTERATION_JOURNAL), journal);
        committed = true;
        await this.finishAlteration(database, table);
        // Other replicas can still ask for the parts from before.
        if (publish === undefined) await this.removeParts(key, [...staged.keys()]);
      });
    } finally {
      if (!committed) await this.removeParts(key, [...staged.values()].flatMap((part) => part === undefined ? [] : [part.name]));
    }
  }

  private async rewrittenRows(
    metadata: TableMetadata, next: TableMetadata, part: PartMetadata, plan: RewritePlan, rewrite: PartRewrite, stored?: StoredPart,
  ): Promise<Record<string, ColumnValue>[]> {
    const definitions = new Map(next.columns.map((column) => [column.name, column]));
    const types = new Map(metadata.columns.map((column) => [column.name, column.type]));
    const missing = next.columns.map((column) => column.name).filter((name) => !plan.read.has(name));
    // Without a column to read, the scan still says how many rows the part has.
    const wanted = plan.read.size > 0 ? [...new Set(plan.read.values())] :
      metadata.columns.filter((column) => part.columns.includes(storageNameOf(column))).slice(0, 1).map((column) => column.name);
    const rows: Record<string, ColumnValue>[] = [];
    for await (const block of this.scanBlocks(metadata.database, metadata.name, wanted, undefined, undefined, undefined, undefined, undefined, false,
      undefined, new Set([part.name]), stored)) {
      for (let rowIndex = 0; rowIndex < block.rowCount; rowIndex += 1) {
        const row = emptyRow(next.columns, defaultValueForType);
        const pending: ColumnDefinition[] = [];
        for (const [name, source] of plan.read) {
          const value = block.columns.get(source)?.[rowIndex];
          if (value === undefined) throw new Error(`Part ${part.name} is missing ${source} row ${rowIndex}`);
          row[name] = value;
          const column = definitions.get(name)!;
          if (types.get(source) !== column.type) pending.push(column);
        }
        const converted = pending.map((column) => [column, rewrite.convert(column, row[column.name]!, row)] as const);
        for (const [column, value] of converted) row[column.name] = value;
        this.defaultColumnResolver?.resolve(next.columns, row, missing);
        rows.push(row);
      }
    }
    sortRows(rows, tableSortingKey(next));
    assignJsonPathLayouts(next.columns.filter((column) => plan.read.has(column.name) && types.get(plan.read.get(column.name)!) !== column.type), rows, false, true);
    return rows;
  }

  /** Puts a new definition and its parts in place. After a crash this happens when the server starts. */
  private async finishAlteration(database: string, table: string): Promise<void> {
    const path = this.tablePath(database, table);
    let journal: AlterationJournal;
    try {
      journal = JSON.parse(await readFile(join(path, ALTERATION_JOURNAL), 'utf8')) as AlterationJournal;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return;
      throw error;
    }
    await writeJsonAtomic(join(path, 'metadata.json'), validateTableMetadata(journal.metadata));
    await this.writeActiveParts(database, table, journal.parts);
    await rm(join(path, ALTERATION_JOURNAL));
  }

  async truncateTable(
    database: string,
    table: string,
    options: { readonly sync?: boolean; readonly removePartsImmediately?: boolean } = {},
  ): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    const key = tableKey(safeDatabase, safeTable);
    this.assertTableAvailable(safeDatabase, safeTable);
    const initialMetadata = await this.describeTable(safeDatabase, safeTable);
    if (initialMetadata.engine === 'Dictionary' || initialMetadata.engine === 'Merge' || initialMetadata.engine === 'Null' || initialMetadata.engine === 'Alias' || initialMetadata.engine === 'GenerateRandom') {
      throw new Error(`${initialMetadata.engine} tables do not support TRUNCATE`);
    }
    const replicatedHooks = initialMetadata.engine === 'ReplicatedMergeTree'
      ? this.replicatedTableHooks
      : undefined;
    if (initialMetadata.engine === 'ReplicatedMergeTree' && replicatedHooks === undefined) {
      throw withoutKeeper();
    }
    if (replicatedHooks !== undefined) await replicatedHooks.acquireMutation(initialMetadata);
    let changed = false;
    try {
      await this.withTableLock(key, async () => {
        this.assertTableAvailable(safeDatabase, safeTable);
        const metadata = await this.describeTable(safeDatabase, safeTable);
        // The change of another replica is no reason to fail: it has just been waited for.
        if (metadata.engine !== initialMetadata.engine || replicatedHooks === undefined && !isSameDefinition(metadata, initialMetadata)) {
          throw new TableChangedError(safeDatabase, safeTable, 'TRUNCATE');
        }
        if (isMemoryEngine(metadata.engine) || (metadata.engine === 'Join' && metadata.joinTable?.persistent === false) ||
            (metadata.engine === 'Set' && metadata.setPersistent === false)) {
          this.memoryRows.set(key, []);
          if (metadata.engine === 'Join') this.invalidateJoinTable(key);
          if (metadata.engine === 'Set') this.invalidateSetTable(key);
          changed = true;
          return;
        }
        if (metadata.engine === 'Distributed') return;

        const activeParts = await this.listActiveParts(safeDatabase, safeTable);
        if (activeParts.length === 0 && replicatedHooks === undefined && metadata.nonReplicatedDeduplicationWindow === 0) return;
        if (replicatedHooks !== undefined) {
          await replicatedHooks.publishChange(metadata, { replacedParts: activeParts, parts: [], forgotten: 'all' });
        }
        await this.writeActiveParts(safeDatabase, safeTable, [], { forgotten: 'all' });
        if (activeParts.length === 0) return;
        if (metadata.engine === 'Join') this.invalidateJoinTable(key);
        if (metadata.engine === 'Set') this.invalidateSetTable(key);
        changed = true;
        if (replicatedHooks !== undefined || options.removePartsImmediately === true) {
          await this.deleteWhenReadersFinish(key, activeParts);
        }
      });
      if (options.sync === true && replicatedHooks !== undefined && changed) {
        await replicatedHooks.waitForReplicas(initialMetadata);
      }
    } finally {
      if (replicatedHooks !== undefined) await replicatedHooks.releaseMutation(initialMetadata);
    }
  }

  /** Drops a table. With `undropSeconds` its files stay for UNDROP TABLE for that time. */
  async dropTable(database: string, table: string, undropSeconds = 0): Promise<void> {
    if (undropSeconds <= 0) return this.removeTable(database, table, (path) => rm(path, { recursive: true }));
    const metadata = await this.describeTable(database, table);
    const id = randomUUID();
    await this.removeTable(database, table, () => this.droppedTables.add(id, {
      database, name: table, engine: metadata.engine, archivedAt: Date.now(),
      ...(metadata.description?.uuid === undefined ? {} : { uuid: metadata.description.uuid }),
    }, { table: this.relativePath(this.tablePath(database, table)) }));
    this.forgetDroppedTableLater(id, undropSeconds * 1000);
  }

  private forgetDroppedTableLater(id: string, milliseconds: number): void {
    setTimeout(() => {
      void this.droppedTables.remove(id).catch(this.onBackgroundError);
    }, Math.max(0, milliseconds)).unref();
  }

  /** The tables that UNDROP TABLE can restore. */
  async listDroppedTables(): Promise<readonly (ArchivedObject & { readonly id: string; readonly path: string })[]> {
    return this.droppedTables.list();
  }

  /** Restores the table that was dropped last under a name, or the one with a UUID. Returns false if there is none. */
  async undropTable(database: string, table: string, uuid?: string): Promise<boolean> {
    this.assertOpen();
    const key = tableKey(database, table);
    return this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const candidates = (await this.droppedTables.list()).filter((candidate) => candidate.database === database &&
        candidate.name === table && (uuid === undefined || candidate.uuid === uuid));
      const last = candidates.sort((left, right) => left.archivedAt - right.archivedAt).at(-1);
      if (last === undefined) return false;
      await this.assertNameIsFree(database, table);
      await this.droppedTables.restore(last.id);
      await this.startTable(database, table);
      return true;
    });
  }

  private async assertNameIsFree(database: string, name: string): Promise<void> {
    if (!(await isDirectory(this.databasePath(database)))) throw new Error(`Database ${database} does not exist`);
    if (await isDirectory(this.tablePath(database, name)) || await this.getView(database, name) !== undefined ||
        await this.getMaterializedView(database, name) !== undefined) {
      throw new Error(`Table or view ${database}.${name} already exists`);
    }
  }

  private detachedTables(database: string): TableArchive {
    return new TableArchive(this.root, join(this.databasePath(database), '.detached'), writeJsonAtomic);
  }

  /** Moves a table or view aside until ATTACH TABLE or, unless it is permanently detached, until the next start. */
  async detachTable(database: string, name: string, permanently: boolean): Promise<void> {
    this.assertOpen();
    const view = await this.getView(database, name);
    const materializedView = await this.getMaterializedView(database, name);
    const metadata = view === undefined && (materializedView === undefined || materializedView.ownsTarget)
      ? await this.describeTable(database, name) : undefined;
    const uuid = (view ?? materializedView)?.uuid ?? metadata?.description?.uuid;
    const files = await this.objectFiles(database, name) ?? {};
    const detach = () => this.detachedTables(database).add(escapeFileName(name), {
      database, name, archivedAt: Date.now(), engine: view !== undefined ? 'View' : materializedView !== undefined ? 'MaterializedView' : metadata!.engine,
      ...(uuid === undefined ? {} : { uuid }), ...(permanently ? { permanently: true as const } : {}),
    }, files);
    if (metadata === undefined) await this.withTableLock(tableKey(database, name), detach);
    else await this.removeTable(database, name, detach);
  }

  async attachTable(database: string, name: string): Promise<void> {
    this.assertOpen();
    await this.withTableLock(tableKey(database, name), async () => {
      this.assertTableAvailable(database, name);
      await this.assertNameIsFree(database, name);
      await this.detachedTables(database).restore(escapeFileName(name));
      await this.startTable(database, name);
    });
  }

  async dropDetachedTable(database: string, name: string): Promise<void> {
    await this.detachedTables(database).remove(escapeFileName(name));
  }

  async listDetachedTables(database: string): Promise<readonly (ArchivedObject & { readonly path: string })[]> {
    return this.detachedTables(database).list();
  }

  /** The definitions of the detached tables of a database, with the files that hold them. */
  async describeDetachedTables(database: string): Promise<readonly { readonly metadata: TableMetadata; readonly file: string }[]> {
    const tables = [];
    for (const { path } of await this.listDetachedTables(database)) {
      const file = join(path, 'table', 'metadata.json');
      const data = await readFile(file, 'utf8').catch(() => undefined);
      if (data !== undefined) tables.push({ metadata: validateTableMetadata(JSON.parse(data) as unknown), file });
    }
    return tables;
  }

  /** The parts that DETACH PARTITION has moved to the directory `detached` of a table. */
  async listDetachedParts(database: string, table: string): Promise<readonly DetachedPart[]> {
    this.assertOpen();
    const directory = join(this.tablePath(database, table), DETACHED_PARTS_DIRECTORY);
    if (!(await isDirectory(directory))) return [];
    const parts: DetachedPart[] = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const identity = entry.isDirectory() ? parsePartNameIdentity(entry.name) : undefined;
      if (identity === undefined) continue;
      const path = join(directory, entry.name);
      const [files, stats] = await Promise.all([directoryFileStatistics(path), stat(path)]);
      parts.push({ name: entry.name, partitionId: identity.partitionName, path, bytesOnDisk: files.bytes,
        modificationTime: Math.floor(stats.mtimeMs / 1000), minBlockNumber: identity.minBlockNumber,
        maxBlockNumber: identity.maxBlockNumber, level: identity.level });
    }
    return parts.sort((left, right) => left.name < right.name ? -1 : 1);
  }

  private createPartitions(): TablePartitions {
    /** New parts that other replicas can know about, although it is not certain yet that they are in use. */
    const sharedParts = new Set<string>();
    return new TablePartitions({
      root: this.root,
      tablePath: ({ database, name }) => this.tablePath(database, name),
      describe: ({ database, name }) => this.describeTable(database, name),
      bytesOnDisk: async ({ database, name }, parts) => (await this.getTableParts(database, name))
        .reduce((bytes, part) => bytes + (parts.has(part.metadata.name) ? Number(part.bytesOnDisk) : 0), 0),
      lock: async (tables, operation, changed) => {
        this.assertOpen();
        const locked = async () => {
          let result: Awaited<ReturnType<typeof operation>>;
          await this.withTableLocks([...new Set(tables.map(({ database, name }) => tableKey(database, name)))].sort(), async () => {
            for (const { database, name } of tables) {
              this.assertTableAvailable(database, name);
              assertMutationSupported(await this.describeTable(database, name), 'ALTER TABLE ... PARTITION');
            }
            result = await operation();
          });
          return result!;
        };
        return this.lockReplicas(await Promise.all((changed ?? tables).map(({ database, name }) => this.describeTable(database, name))), locked);
      },
      activeParts: async (metadata) => {
        const { database, name } = metadata;
        const masks = (await this.readActivePartsManifest(database, name))?.deleteMasks ?? {};
        return Promise.all((await this.listActiveParts(database, name)).map(async (part) => {
          const deleteMask = masks[part];
          return { metadata: await this.readPartMetadata(metadata, part), ...(deleteMask === undefined ? {} : { deleteMask }) };
        }));
      },
      partitionId: partitionIdForDropValue,
      partitionName: (metadata, value) => partitionInfoForId(metadata, partitionIdForDropValue(metadata, value)).partitionName,
      partitionNameOf: (part) => parsePartNameIdentity(part)?.partitionName,
      blockNumbers: async ({ database, name }, count) => (await this.reservePartSequence(database, name, count, 0)).blockNumbers,
      exchangeParts: async ({ database, name }, removed, added, { cleared, ...detachment } = {}) => {
        const metadata = await this.describeTable(database, name);
        const parts = (await this.listActiveParts(database, name)).filter((part) => !removed.has(part));
        const blocksOf = (partNames: Iterable<string>) => Promise.all([...partNames].map(async (part) => {
          const stored = await this.readPartMetadata(metadata, part);
          return { ...stored, partitionName: partitionInfoForPart(metadata, stored).partitionName };
        }));
        const deduplicates = metadata.engine === 'ReplicatedMergeTree' || metadata.nonReplicatedDeduplicationWindow > 0;
        const forgotten = !deduplicates ? [] : cleared === 'all' ? cleared : [
          ...(cleared === undefined ? [] : [insertsOfPartition(cleared.partitionName)]),
          ...(removed.size === 0 ? [] : insertsOfParts(await blocksOf(removed), new Set((await blocksOf(parts)).map((part) => part.partitionName)))),
        ];
        if (removed.size === 0 && added.length === 0 && forgotten.length === 0) return;
        const names = added.map((part) => part.name);
        if (metadata.engine === 'ReplicatedMergeTree') {
          if (this.replicatedTableHooks === undefined) throw withoutKeeper();
          for (const part of names) sharedParts.add(part);
          try {
            const position = await this.replicatedTableHooks.publishChange(metadata, {
              replacedParts: [...removed], parts: names, ...detachment, ...(forgotten.length === 0 ? {} : { forgotten }),
            });
            if (position !== undefined) this.exchangePositions.getStore()?.set(tableKey(database, name), position);
          } catch (error) {
            if (error instanceof NotPublishedError) for (const part of names) sharedParts.delete(part);
            throw error;
          }
        }
        const masks = Object.fromEntries(added.flatMap((part) => part.deleteMask === undefined ? [] : [[part.name, part.deleteMask]]));
        await this.writeActiveParts(database, name, [...parts, ...names], { forgotten }, masks);
        for (const part of names) sharedParts.delete(part);
        this.forgetTtlState(tableKey(database, name));
        this.scheduleTtlCheck(database, name, 0);
        if (parts.length + added.length >= this.mergeAfterParts) this.scheduleMerge(database, name);
      },
      copyPart: (source, part, target, block) => this.copyPart(source, part, target, block),
      convertPart: (part, target, block, convert) => this.convertPart(part, target, block, convert),
      removeParts: ({ database, name }, parts) => this.removeParts(tableKey(database, name), parts.filter((part) => !sharedParts.has(part))),
      writeJson: writeJsonAtomic,
    });
  }

  /** Keeps the other replicas of tables from changing them, and waits for them afterwards if the statement wants that. */
  private async lockReplicas<T>(tables: readonly TableMetadata[], operation: () => Promise<T>): Promise<T> {
    const [first, ...others] = [...new Map(tables.filter((metadata) => metadata.engine === 'ReplicatedMergeTree')
      .map((metadata) => [metadata.replicationPath!, metadata]))].sort(([left], [right]) => left < right ? -1 : 1).map(([, metadata]) => metadata);
    if (first === undefined) return operation();
    const positions = this.exchangePositions.getStore() ?? new Map<string, number>();
    let result: T;
    await this.changeShared(first, async () => {
      result = await this.exchangePositions.run(positions, () => this.lockReplicas(others, operation));
      return positions.get(tableKey(first.database, first.name));
    });
    return result!;
  }

  /** Does with parts that another replica has detached what that replica did. */
  async detachReplicatedParts(database: string, table: string, parts: readonly string[]): Promise<void> {
    await this.withTableLock(tableKey(database, table), () => this.partitions.keepCopies({ database, name: table }, parts));
  }

  /** Deletes the detached copies of parts that another replica has attached. */
  async forgetAttachedParts(database: string, table: string, parts: readonly AttachedPart[]): Promise<void> {
    await this.withTableLock(tableKey(database, table), () => this.partitions.forgetDetached({ database, name: table }, parts));
  }

  /** The columns that a part does not store and that an UPDATE of other columns does not add to it: reading computes their values. */
  private columnsLeftOut(metadata: TableMetadata, part: PartMetadata, assigned: ReadonlySet<string>): ReadonlySet<string> {
    const names = [...assigned];
    const written = new Set([...names, ...dependentColumns(metadata.columns, names, this.defaultColumnResolver)]);
    return new Set(metadata.columns.filter((column) => isStored(column) && !part.columns.includes(storageNameOf(column)) && !written.has(column.name))
      .map((column) => column.name));
  }

  private async copyPart(source: TableMetadata, part: PartMetadata, target: TableMetadata, block: number): Promise<string | undefined> {
    const hidden = expressionColumns(target);
    const names = target.columns.filter((column) => isStored(column) && !hidden.has(column.name)).map((column) => column.name);
    const stored = new Set(source.columns.filter((column) => part.columns.includes(storageNameOf(column))).map((column) => column.name));
    const omitted = new Set(names.filter((name) => !stored.has(name)));
    for (const name of hidden) if (this.readsColumn(target, name, omitted)) omitted.add(name);
    const rows: Record<string, ColumnValue>[] = [];
    for await (const { columns, rowCount } of this.scanBlocks(source.database, source.name, names, undefined, undefined, undefined, undefined, undefined,
      false, undefined, new Set([part.name]))) {
      for (let index = 0; index < rowCount; index += 1) {
        const row = emptyRow(target.columns, defaultValueForType);
        for (const name of names) row[name] = columns.get(name)![index]!;
        this.defaultColumnResolver?.resolve(target.columns, row, [...hidden]);
        rows.push(row);
      }
    }
    if (rows.length === 0) return undefined;
    const identity = { minBlockNumber: block, maxBlockNumber: block, level: part.level ?? 0, dataVersion: 0,
      groupedTtl: rowTtlText(source) === rowTtlText(target) ? part.groupedTtl : undefined };
    return (await this.writePart(target, rows, partitionIdForRow(target, rows[0]!), identity, undefined, omitted)).name;
  }

  private async convertPart(stored: StoredPart, target: TableMetadata, block: number, convert: ConvertValue): Promise<string | undefined> {
    const { metadata, name, path } = stored;
    const part = await this.partMetadataAt(join(path, 'part.json'), name);
    const types = new Map(metadata.columns.map((column) => [column.name, column.type]));
    const origins = new Map(target.columns.map((column) => [column.name, column.name]));
    const converted = convertedColumns(metadata, target, origins);
    const compute = new Set([...expressionColumns(target)].filter((column) => converted.has(column) || this.readsColumn(target, column, converted)));
    const rewrite: PartRewrite = {
      origins, compute, omit: new Set(), store: new Set(),
      convert: (column, value, row) => convert(column, types.get(column.name)!, value, row),
    };
    const plan = planRewrite(metadata, target, part, rewrite);
    const rows = await this.rewrittenRows(metadata, target, part, plan, rewrite, stored);
    if (rows.length === 0) return undefined;
    const identity = { minBlockNumber: block, maxBlockNumber: block, level: part.level ?? 0, dataVersion: 0,
      groupedTtl: rowTtlText(metadata) === rowTtlText(target) ? part.groupedTtl : undefined };
    return (await this.writePart(target, rows, partitionIdForRow(target, rows[0]!), identity, undefined, plan.omitted)).name;
  }

  /** Starts the background work of a table that has come back. */
  private async startTable(database: string, table: string): Promise<void> {
    if (!await isFile(join(this.tablePath(database, table), 'metadata.json'))) return;
    const metadata = await this.describeTable(database, table);
    if (metadata.database !== database || metadata.name !== table) throw new Error(`Table metadata does not match ${database}.${table}`);
    if (isMemoryEngine(metadata.engine) || metadata.joinTable?.persistent === false || metadata.setPersistent === false) {
      this.memoryRows.set(tableKey(database, table), []);
    }
    await this.loadTableMutations(database, table);
    this.scheduleTableMutationForKey(tableKey(database, table));
    this.scheduleTtlCheck(database, table, 0);
    if (await isDirectory(join(this.tablePath(database, table), INACTIVE_PARTS_DIRECTORY))) {
      this.scheduleInactivePartCleanup(database, table, 0);
    }
  }

  private async recoverArchives(): Promise<void> {
    await this.detachedDatabases.recover();
    for (const database of await this.detachedDatabases.list()) await this.detachedDatabases.restore(database.id);
    await this.tableMoves.recover();
    await this.droppedTables.recover();
    for (const table of await this.droppedTables.list()) {
      this.forgetDroppedTableLater(table.id, table.archivedAt + DROPPED_TABLE_LIFETIME_MS - Date.now());
    }
    for (const database of await readdir(this.root, { withFileTypes: true })) {
      if (!database.isDirectory() || database.name.startsWith('.')) continue;
      const archive = this.detachedTables(unescapeFileName(database.name));
      await archive.recover();
      for (const table of await archive.list()) {
        if (table.permanently !== true) await archive.restore(table.id);
      }
    }
  }

  private async removeTable(database: string, table: string, remove: (path: string) => Promise<void>): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    this.assertTableAvailable(safeDatabase, safeTable);
    const key = tableKey(safeDatabase, safeTable);
    if (this.droppingTables.has(key)) throw new Error(`Table ${database}.${table} is being dropped`);
    this.droppingTables.add(key);
    try {
      await this.withTableLock(key, async () => {
        const tablePath = this.tablePath(safeDatabase, safeTable);
        if (!(await isDirectory(tablePath))) {
          throw new Error(`Table ${database}.${table} does not exist`);
        }
        await this.waitForReaders(key);
        await remove(tablePath);
        const cleanupTimer = this.inactivePartCleanupTimers.get(key);
        if (cleanupTimer !== undefined) clearTimeout(cleanupTimer);
        this.inactivePartCleanupTimers.delete(key);
        this.stoppedActions.delete(key);
        this.resumeScheduledMerges.delete(key);
        this.forgetTtlState(key);
        this.forgetTableMutations(key);
        this.tableGenerations.set(key, (this.tableGenerations.get(key) ?? 0) + 1);
        this.memoryRows.delete(key);
        this.invalidateJoinTable(key);
        this.invalidateSetTable(key);
      });
    } finally {
      this.droppingTables.delete(key);
    }
  }

  async renameTableLike(fromDatabase: string, fromName: string, toDatabase: string, toName: string): Promise<void> {
    if (fromDatabase === toDatabase && fromName === toName) {
      throw new Error('The source and destination of RENAME TABLE must be different');
    }
    await this.moveTables([{ from: { database: fromDatabase, name: fromName }, to: { database: toDatabase, name: toName } }]);
  }

  /** Creates a table without rows that has the definition of another one of the same database. */
  async createEmptyCopy(database: string, name: string, copy: string): Promise<void> {
    this.assertOpen();
    await this.assertNameIsFree(database, copy);
    const { ttlUnmaterializedParts: _parts, ...metadata } = await this.describeTable(database, name);
    const path = this.tablePath(database, copy);
    await mkdir(path);
    try {
      await writeJsonAtomic(join(path, 'metadata.json'), { ...metadata, name: copy, description: { ...metadata.description, uuid: randomUUID() } });
      await this.writeActiveParts(database, copy, []);
      if (this.memoryRows.has(tableKey(database, name))) this.memoryRows.set(tableKey(database, copy), []);
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  }

  /** Replaces all rows of a table by the ones of its copy in one step. Fails if an ALTER has changed the table since it was copied. */
  async replaceRows(database: string, name: string, copy: string): Promise<void> {
    const definition = ({ ttlUnmaterializedParts: _parts, name: _name, description, ...metadata }: TableMetadata): string =>
      JSON.stringify({ ...metadata, description: { ...description, uuid: '' } });
    const [key, copyKey] = [tableKey(database, name), tableKey(database, copy)];
    await this.withTableLocks([key, copyKey].sort(), async () => {
      this.assertTableAvailable(database, name);
      const [source, target] = [await this.describeTable(database, copy), await this.describeTable(database, name)];
      if (definition(source) !== definition(target)) throw new Error(`Table ${database}.${name} was changed during the refresh`);
      const rows = this.memoryRows.get(copyKey);
      if (rows === undefined) await this.partitions.replaceAll(source, target);
      else this.memoryRows.set(key, rows);
    });
    this.invalidateJoinTable(key);
    this.invalidateSetTable(key);
  }

  /** Renames tables and views in one step. A name can become free and taken again, as in EXCHANGE TABLES. */
  async moveTables(moves: readonly { readonly from: TableName; readonly to: TableName }[]): Promise<void> {
    this.assertOpen();
    for (const { database, name } of moves.flatMap((move) => [move.from, move.to])) {
      validateIdentifier(database);
      validateIdentifier(name);
    }
    const key = ({ database, name }: TableName) => tableKey(database, name);
    const guardedKeys = [...new Set(moves.flatMap((move) => [key(move.from), key(move.to)]))].sort();
    await this.withTableLocks(guardedKeys, async () => {
      for (const { from, to } of moves) {
        this.assertTableAvailable(from.database, from.name);
        this.assertTableAvailable(to.database, to.name);
      }
      for (const guarded of guardedKeys) {
        this.droppingTables.add(guarded);
        this.alteringTables.add(guarded);
      }
      try {
        const sources = new Set(moves.map((move) => key(move.from)));
        const planned: TableMove[] = [];
        for (const { from, to } of moves) {
          await this.listTables(to.database);
          const source = await this.objectFiles(from.database, from.name);
          if (source === undefined) throw new Error(`Table or view ${from.database}.${from.name} does not exist`);
          if (!sources.has(key(to))) await this.assertNameIsFree(to.database, to.name);
          planned.push({ from, to, source, destination: {
            ...(source.table === undefined ? {} : { table: this.relativePath(this.tablePath(to.database, to.name)) }),
            ...(source.view === undefined ? {} : { view: this.relativePath(this.viewPath(to.database, to.name)) }),
            ...(source.materializedView === undefined ? {} :
              { materializedView: this.relativePath(this.materializedViewPath(to.database, to.name)) }),
          } });
        }
        await Promise.all(guardedKeys.map((guarded) => this.waitForReaders(guarded)));
        await this.tableMoves.run(planned);
        await this.renameTableStates(planned.map((move) => ({ from: key(move.from), to: key(move.to) })));
        for (const { to, destination } of planned) {
          if (destination.table === undefined) continue;
          this.ttlCache(await this.describeTable(to.database, to.name));
          this.scheduleTtlCheck(to.database, to.name, 0);
          this.scheduleTableMutationForKey(key(to));
          if (await isDirectory(join(this.tablePath(to.database, to.name), INACTIVE_PARTS_DIRECTORY))) {
            this.scheduleInactivePartCleanup(to.database, to.name, 0);
          }
        }
      } finally {
        for (const guarded of guardedKeys) {
          this.droppingTables.delete(guarded);
          this.alteringTables.delete(guarded);
          const waiters = this.alterWaiters.get(guarded) ?? [];
          this.alterWaiters.delete(guarded);
          for (const resolve of waiters) resolve();
        }
      }
    });
  }

  async readMemoryRows(database: string, table: string): Promise<readonly Readonly<Record<string, ColumnValue>>[]> {
    return (this.memoryRows.get(tableKey(database, table)) ?? []).flatMap((chunk) => chunk.rows);
  }

  reportBackgroundError(error: unknown): void {
    this.onBackgroundError(error);
  }

  /** Removes the rows of a table that is kept in memory and returns them. */
  async takeMemoryRows(database: string, table: string): Promise<readonly Readonly<Record<string, ColumnValue>>[]> {
    const key = tableKey(database, table);
    return this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const chunks = this.memoryRows.get(key) ?? [];
      this.memoryRows.set(key, []);
      return chunks.flatMap((chunk) => chunk.rows);
    });
  }

  /** Puts rows back before those that have been written since. */
  async restoreMemoryRows(database: string, table: string, rows: readonly Readonly<Record<string, ColumnValue>>[]): Promise<void> {
    const key = tableKey(database, table);
    await this.withTableLock(key, async () => {
      this.memoryRows.set(key, [{ id: randomUUID(), rows }, ...this.memoryRows.get(key) ?? []]);
    });
  }

  /** Gives what the store keeps in memory about tables to their new names. */
  private async renameTableStates(keys: readonly { readonly from: string; readonly to: string }[]): Promise<void> {
    const states = keys.map(({ from, to }) => ({ to, rows: this.memoryRows.get(from), actions: this.stoppedActions.get(from),
      mutations: this.tableMutations.get(from) }));
    for (const { from, to } of keys) {
      for (const key of [from, to]) {
        const timer = this.inactivePartCleanupTimers.get(key);
        if (timer !== undefined) clearTimeout(timer);
        this.inactivePartCleanupTimers.delete(key);
        this.memoryRows.delete(key);
        this.stoppedActions.delete(key);
        this.forgetTtlState(key);
        this.forgetTableMutations(key);
        this.invalidateJoinTable(key);
        this.invalidateSetTable(key);
        this.tableGenerations.set(key, (this.tableGenerations.get(key) ?? 0) + 1);
      }
    }
    for (const { to, rows, actions, mutations } of states) {
      if (rows !== undefined) this.memoryRows.set(to, rows);
      if (actions !== undefined) this.stoppedActions.set(to, actions);
      if (mutations !== undefined) this.tableMutations.set(to, mutations);
    }
  }

  /** The files of a table or view, or undefined if there is none with this name. */
  private async objectFiles(database: string, name: string): Promise<ObjectFiles | undefined> {
    const view = await this.getView(database, name);
    const materializedView = await this.getMaterializedView(database, name);
    const hasTable = view === undefined && await isDirectory(this.tablePath(database, name));
    if (materializedView?.ownsTarget === true && !hasTable) {
      throw new Error(`Materialized view ${database}.${name} is missing its target table`);
    }
    if (view === undefined && materializedView === undefined && !hasTable) return undefined;
    return {
      ...(view === undefined ? {} : { view: this.relativePath(this.viewPath(database, name)) }),
      ...(hasTable ? { table: this.relativePath(this.tablePath(database, name)) } : {}),
      ...(materializedView === undefined ? {} : { materializedView: this.relativePath(this.materializedViewPath(database, name)) }),
    };
  }

  /** Registers a table that exists only until a statement ends, so that a crash does not leave it behind. */
  async addTemporaryTable(database: string, name: string): Promise<void> {
    await this.temporaryTables.add({ database, name });
  }

  /** Drops such a table, if it exists. */
  async removeTemporaryTable(database: string, name: string): Promise<void> {
    const files = await this.objectFiles(database, name);
    if (files?.materializedView !== undefined) await this.dropMaterializedView(database, name);
    if (files?.view !== undefined) await this.dropView(database, name);
    if (files?.table !== undefined && await isDirectory(this.tablePath(database, name))) await this.dropTable(database, name);
    await this.temporaryTables.remove({ database, name });
  }

  async createView(database: string, name: string, query: string, replace = false, queryDatabase = database,
    columns?: readonly Pick<ColumnDefinition, 'name' | 'type' | 'comment'>[], description: ViewDescription = {}): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeName = validateIdentifier(name);
    this.assertTableAvailable(safeDatabase, safeName);
    const databasePath = this.databasePath(safeDatabase);
    if (!(await isDirectory(databasePath))) {
      throw new Error(`Database ${safeDatabase} does not exist`);
    }
    if (await isDirectory(this.tablePath(safeDatabase, safeName))) {
      throw new Error(`Table ${safeDatabase}.${safeName} already exists`);
    }
    if (await this.getMaterializedView(safeDatabase, safeName) !== undefined) {
      throw new Error(`Materialized view ${safeDatabase}.${safeName} already exists`);
    }
    const viewPath = this.viewPath(safeDatabase, safeName);
    if (!replace && await isFile(viewPath)) {
      throw new Error(`View ${safeDatabase}.${safeName} already exists`);
    }
    this.assertTableAvailable(safeDatabase, safeName);
    await mkdir(join(databasePath, '.views'), { recursive: true });
    await writeJsonAtomic(viewPath, {
      formatVersion: 1,
      database: safeDatabase,
      name: safeName,
      query,
      queryDatabase: validateIdentifier(queryDatabase),
      ...(columns === undefined ? {} : { columns: storedViewColumns(columns) }),
      ...viewDescription(description, randomUUID()),
    });
  }

  /** Replaces the definition of an existing view. */
  async updateView(view: StoredView | StoredMaterializedView): Promise<void> {
    this.assertOpen();
    const { database, name } = view;
    this.assertTableAvailable(database, name);
    const path = 'ownsTarget' in view ? this.materializedViewPath(database, name) : this.viewPath(database, name);
    if (!await isFile(path)) throw new Error(`View ${database}.${name} does not exist`);
    await writeJsonAtomic(path, {
      formatVersion: 1, ...view, ...(view.columns === undefined ? {} : { columns: storedViewColumns(view.columns) }), ...viewDescription(view),
    });
  }

  async dropView(database: string, name: string): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeName = validateIdentifier(name);
    this.assertTableAvailable(safeDatabase, safeName);
    await rm(this.viewPath(safeDatabase, safeName));
  }

  async getView(database: string, name: string): Promise<StoredView | undefined> {
    this.assertOpen();
    if (this.builtinViews?.list(database) !== undefined) return this.builtinViews.get(database, name);
    const safeDatabase = validateIdentifier(database);
    const safeName = validateIdentifier(name);
    let data: string;
    try {
      data = await this.files.text(this.viewPath(safeDatabase, safeName));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    const metadata = JSON.parse(data) as Partial<StoredView> & { formatVersion?: unknown };
    if (
      metadata.formatVersion !== 1 || metadata.database !== safeDatabase ||
      metadata.name !== safeName || typeof metadata.query !== 'string' ||
      (metadata.queryDatabase !== undefined && typeof metadata.queryDatabase !== 'string')
    ) {
      throw new Error(`View metadata does not match ${safeDatabase}.${safeName}`);
    }
    const columns = storedViewColumns(metadata.columns);
    return {
      database: safeDatabase,
      name: safeName,
      query: metadata.query,
      queryDatabase: validateIdentifier(metadata.queryDatabase === undefined ? safeDatabase : metadata.queryDatabase),
      ...(columns === undefined ? {} : { columns }),
      ...viewDescription(metadata),
    };
  }

  async listViews(database: string): Promise<string[]> {
    this.assertOpen();
    const builtin = this.builtinViews?.list(database);
    if (builtin !== undefined) return [...builtin];
    const safeDatabase = validateIdentifier(database);
    const databasePath = this.databasePath(safeDatabase);
    if (!(await isDirectory(databasePath))) {
      throw new Error(`Database ${safeDatabase} does not exist`);
    }
    const viewsPath = join(databasePath, '.views');
    if (!(await isDirectory(viewsPath))) return [];
    const entries = await readdir(viewsPath, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const name = unescapeFileName(entry.name.slice(0, -'.json'.length));
      if (await this.getView(safeDatabase, name) !== undefined) names.push(name);
    }
    return names.sort();
  }

  async createMaterializedView(view: StoredMaterializedView): Promise<void> {
    this.assertOpen();
    const database = validateIdentifier(view.database);
    const name = validateIdentifier(view.name);
    this.assertTableAvailable(database, name);
    if ((view.sourceDatabase === undefined) !== (view.sourceTable === undefined)) throw new Error('Invalid materialized view source');
    const sourceDatabase = view.sourceDatabase === undefined ? undefined : validateIdentifier(view.sourceDatabase);
    const sourceTable = view.sourceTable === undefined ? undefined : validateIdentifier(view.sourceTable);
    const targetDatabase = validateIdentifier(view.targetDatabase);
    const targetTable = validateIdentifier(view.targetTable);
    const viewsPath = join(this.databasePath(database), '.materialized-views');
    if (!(await isDirectory(this.databasePath(database)))) {
      throw new Error(`Database ${database} does not exist`);
    }
    if (await this.getMaterializedView(database, name) !== undefined) {
      throw new Error(`Materialized view ${database}.${name} already exists`);
    }
    if (await this.getView(database, name) !== undefined) {
      throw new Error(`View ${database}.${name} already exists`);
    }
    if (!view.ownsTarget && await isDirectory(this.tablePath(database, name))) {
      throw new Error(`Table ${database}.${name} already exists`);
    }
    this.assertTableAvailable(database, name);
    await mkdir(viewsPath, { recursive: true });
    await writeJsonAtomic(this.materializedViewPath(database, name), {
      formatVersion: 1,
      database,
      name,
      ...(sourceDatabase === undefined ? {} : { sourceDatabase, sourceTable }),
      targetDatabase,
      targetTable,
      ownsTarget: view.ownsTarget,
      ...(view.refresh === undefined ? {} : { refresh: view.refresh }),
      query: view.query,
      queryDatabase: view.queryDatabase ?? database,
      ...(view.columns === undefined ? {} : { columns: storedViewColumns(view.columns) }),
      ...viewDescription(view, randomUUID()),
    });
  }

  async dropMaterializedView(database: string, name: string): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeName = validateIdentifier(name);
    this.assertTableAvailable(safeDatabase, safeName);
    await rm(this.materializedViewPath(safeDatabase, safeName));
  }

  async getMaterializedView(database: string, name: string): Promise<StoredMaterializedView | undefined> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeName = validateIdentifier(name);
    let data: string;
    try {
      data = await this.files.text(this.materializedViewPath(safeDatabase, safeName));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    const metadata = JSON.parse(data) as Partial<StoredMaterializedView> & { formatVersion?: unknown };
    if (
      metadata.formatVersion !== 1 || metadata.database !== safeDatabase || metadata.name !== safeName ||
      (metadata.sourceDatabase === undefined) !== (metadata.sourceTable === undefined) ||
      (metadata.sourceDatabase !== undefined && typeof metadata.sourceDatabase !== 'string') ||
      (metadata.sourceTable !== undefined && typeof metadata.sourceTable !== 'string') ||
      typeof metadata.targetDatabase !== 'string' || typeof metadata.targetTable !== 'string' ||
      typeof metadata.ownsTarget !== 'boolean' || typeof metadata.query !== 'string' ||
      (metadata.queryDatabase !== undefined && typeof metadata.queryDatabase !== 'string')
    ) {
      throw new Error(`Materialized view metadata does not match ${safeDatabase}.${safeName}`);
    }
    const columns = storedViewColumns(metadata.columns);
    const refresh = validateViewRefresh(metadata.refresh);
    return {
      database: safeDatabase,
      name: safeName,
      ...(metadata.sourceDatabase === undefined || metadata.sourceTable === undefined ? {} : {
        sourceDatabase: validateIdentifier(metadata.sourceDatabase), sourceTable: validateIdentifier(metadata.sourceTable),
      }),
      targetDatabase: validateIdentifier(metadata.targetDatabase),
      targetTable: validateIdentifier(metadata.targetTable),
      ownsTarget: metadata.ownsTarget,
      ...(refresh === undefined ? {} : { refresh }),
      query: metadata.query,
      queryDatabase: validateIdentifier(metadata.queryDatabase === undefined ? safeDatabase : metadata.queryDatabase),
      ...(columns === undefined ? {} : { columns }),
      ...viewDescription(metadata),
    };
  }

  async listMaterializedViews(database: string): Promise<string[]> {
    this.assertOpen();
    if (this.builtinViews?.list(database) !== undefined) return [];
    const safeDatabase = validateIdentifier(database);
    const databasePath = this.databasePath(safeDatabase);
    if (!(await isDirectory(databasePath))) {
      throw new Error(`Database ${safeDatabase} does not exist`);
    }
    const viewsPath = join(databasePath, '.materialized-views');
    if (!(await isDirectory(viewsPath))) return [];
    const entries = await readdir(viewsPath, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const name = unescapeFileName(entry.name.slice(0, -'.json'.length));
      if (await this.getMaterializedView(safeDatabase, name) !== undefined) names.push(name);
    }
    return names.sort();
  }

  async listTables(database: string): Promise<string[]> {
    this.assertOpen();
    if (this.builtinViews?.list(database) !== undefined) return [];
    const safeDatabase = validateIdentifier(database);
    const databasePath = this.databasePath(safeDatabase);
    if (!(await isDirectory(databasePath))) {
      throw new Error(`Database ${safeDatabase} does not exist`);
    }
    const entries = await readdir(databasePath, { withFileTypes: true });
    const tables: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (await isFile(join(databasePath, entry.name, 'metadata.json'))) {
        tables.push(unescapeFileName(entry.name));
      }
    }
    return tables.sort();
  }

  async getJoinTable(database: string, table: string): Promise<JoinTableData> {
    const metadata = await this.describeTable(database, table);
    const definition = metadata.joinTable;
    if (metadata.engine !== 'Join' || definition === undefined) {
      throw new Error(`${database}.${table} is not a Join table`);
    }
    const key = tableKey(database, table);
    const parts = definition.persistent === false ? [] : await this.listActiveParts(database, table);
    const signature = JSON.stringify([metadata, parts, this.joinTableVersions.get(key) ?? 0]);
    const cached = this.joinTableCache.get(key);
    if (cached?.signature === signature) return cached.data;

    const rows: Readonly<Record<string, ColumnValue>>[] = [];
    const index = new Map<string, Readonly<Record<string, ColumnValue>>>();
    for await (const block of this.scanBlocks(database, table)) {
      for (let rowIndex = 0; rowIndex < block.rowCount; rowIndex += 1) {
        const row: Record<string, ColumnValue> = {};
        for (const [name, values] of block.columns) {
          const value = values[rowIndex];
          if (value === undefined) throw new Error(`Join row is missing column ${name}`);
          row[name] = value;
        }
        rows.push(row);
        const rowKey = joinTableValueKey(definition.keys.map((name) => row[name]!));
        if (rowKey !== undefined && !index.has(rowKey)) index.set(rowKey, row);
      }
    }
    const data: JoinTableData = { metadata, rows, index };
    this.joinTableCache.set(key, { signature, data });
    return data;
  }

  async getSetTable(database: string, table: string): Promise<SetTableData> {
    const metadata = await this.describeTable(database, table);
    if (metadata.engine !== 'Set') throw new Error(`${database}.${table} is not a Set table`);
    const key = tableKey(database, table);
    const parts = metadata.setPersistent === false ? [] : await this.listActiveParts(database, table);
    const signature = JSON.stringify([metadata, parts, this.setTableVersions.get(key) ?? 0]);
    const cached = this.setTableCache.get(key);
    if (cached?.signature === signature) return cached.data;
    const columns = metadata.columns.filter((column) => column.defaultKind !== 'ALIAS');
    const rows: Readonly<Record<string, ColumnValue>>[] = [];
    const keys = new Set<string>();
    for await (const block of this.scanBlocks(database, table)) {
      for (let rowIndex = 0; rowIndex < block.rowCount; rowIndex += 1) {
        const row: Record<string, ColumnValue> = {};
        for (const column of columns) {
          const value = block.columns.get(column.name)?.[rowIndex];
          if (value === undefined) throw new Error(`Set row is missing column ${column.name}`);
          row[column.name] = value;
        }
        rows.push(row);
        keys.add(setTableValueKey(columns.map((column) => row[column.name]!)));
      }
    }
    const data: SetTableData = { metadata, types: columns.map((column) => column.type), rows, keys };
    this.setTableCache.set(key, { signature, data });
    return data;
  }

  private invalidateSetTable(key: string): void {
    this.setTableCache.delete(key);
    this.setTableVersions.set(key, (this.setTableVersions.get(key) ?? 0) + 1);
  }

  private updateSetTableCache(
    key: string, metadata: TableMetadata, current: SetTableData,
    added: readonly Readonly<Record<string, ColumnValue>>[], parts: readonly string[],
  ): void {
    this.invalidateSetTable(key);
    const columns = metadata.columns.filter((column) => column.defaultKind !== 'ALIAS');
    const keys = new Set(current.keys);
    const rows = [...current.rows];
    for (const input of added) {
      const row: Record<string, ColumnValue> = {};
      for (const column of columns) row[column.name] = input[column.name]!;
      rows.push(row);
      keys.add(setTableValueKey(columns.map((column) => row[column.name]!)));
    }
    const signature = JSON.stringify([metadata, parts, this.setTableVersions.get(key)]);
    this.setTableCache.set(key, { signature, data: { metadata, types: current.types, rows, keys } });
  }

  private invalidateJoinTable(key: string): void {
    this.joinTableCache.delete(key);
    this.joinTableVersions.set(key, (this.joinTableVersions.get(key) ?? 0) + 1);
  }

  private updateJoinTableCache(
    key: string,
    metadata: TableMetadata,
    current: JoinTableData | undefined,
    added: readonly Readonly<Record<string, ColumnValue>>[],
    parts: readonly string[],
    replacedKeys: ReadonlySet<string> = new Set(),
  ): void {
    this.invalidateJoinTable(key);
    if (current === undefined || metadata.columns.some((column) => column.defaultKind === 'ALIAS')) return;
    const keys = metadata.joinTable!.keys;
    const keyFor = (row: Readonly<Record<string, ColumnValue>>) => joinTableValueKey(keys.map((name) => row[name]!));
    const rows = replacedKeys.size === 0 ? [...current.rows] :
      current.rows.filter((row) => !replacedKeys.has(keyFor(row)!));
    const index = new Map(current.index);
    for (const replaced of replacedKeys) index.delete(replaced);
    for (const input of added) {
      const row = { ...input };
      rows.push(row);
      const rowKey = keyFor(row);
      if (rowKey !== undefined && !index.has(rowKey)) index.set(rowKey, row);
    }
    const signature = JSON.stringify([metadata, parts, this.joinTableVersions.get(key)]);
    this.joinTableCache.set(key, { signature, data: { metadata, rows, index } });
  }

  async getTableStatistics(database: string, table: string): Promise<TableStatistics> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    const metadata = await this.describeTable(safeDatabase, safeTable);
    if (metadata.engine === 'Merge' || metadata.engine === 'Alias' || metadata.engine === 'GenerateRandom') return { rows: 0n, bytes: 0n, parts: 0, activeParts: 0 };
    if (metadata.engine === 'Join' || metadata.engine === 'Set') {
      return { rows: await this.getVisibleRowCount(database, table), bytes: 0n, parts: 0, activeParts: 0 };
    }
    if (isMemoryEngine(metadata.engine)) {
      const key = tableKey(safeDatabase, safeTable);
      await this.acquireReader(key);
      try {
        const currentMetadata = await this.describeTable(safeDatabase, safeTable);
        const chunks = this.memoryRows.get(key) ?? [];
        const rows = chunks.reduce((count, chunk) => count + BigInt(chunk.rows.length), 0n);
        return {
          rows,
          bytes: memoryChunksBytes(currentMetadata, chunks),
          parts: 0,
          activeParts: 0,
        };
      } finally {
        await this.releaseReader(key);
      }
    }
    const parts = await this.getTableParts(database, table);
    let rows = 0n;
    let bytes = 0n;
    const activeParts = parts.filter((part) => part.active);
    for (const part of activeParts) {
      rows += BigInt(part.metadata.rows);
      bytes += part.bytesOnDisk;
    }
    return { rows, bytes, parts: parts.length, activeParts: activeParts.length };
  }

  async getVisibleRowCount(database: string, table: string, includeDeleted = false): Promise<bigint> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    const key = tableKey(safeDatabase, safeTable);
    this.assertTableAvailable(safeDatabase, safeTable);
    await this.acquireReader(key);
    try {
      const metadata = await this.describeTable(safeDatabase, safeTable);
      if (metadata.engine === 'Distributed' || metadata.engine === 'Merge' || metadata.engine === 'Alias') {
        throw new Error(`${metadata.engine} tables have no local row count`);
      }
      if (isMemoryEngine(metadata.engine) || (metadata.engine === 'Join' && metadata.joinTable?.persistent === false) ||
          (metadata.engine === 'Set' && metadata.setPersistent === false)) {
        return (this.memoryRows.get(key) ?? []).reduce((count, chunk) => count + BigInt(chunk.rows.length), 0n);
      }
      const manifest = await this.readActivePartsManifest(safeDatabase, safeTable);
      const parts = manifest === undefined ? await this.listActiveParts(safeDatabase, safeTable) : manifest.parts;
      let count = 0n;
      for (const partName of parts) {
        const partPath = join(this.tablePath(safeDatabase, safeTable), partName);
        const part = await this.partMetadataAt(join(partPath, 'part.json'), partName);
        const mask = includeDeleted ? undefined : await readPartDeleteMask(partPath, part, manifest?.deleteMasks?.[partName]);
        let deleted = 0;
        if (mask !== undefined) {
          for (let byte of mask) {
            byte -= (byte >>> 1) & 0x55;
            byte = (byte & 0x33) + ((byte >>> 2) & 0x33);
            deleted += (byte + (byte >>> 4)) & 0x0f;
          }
        }
        count += BigInt(part.rows - deleted);
      }
      return count;
    } finally {
      await this.releaseReader(key);
    }
  }

  async estimateRead(
    database: string,
    table: string,
    primaryKeyPredicate?: PrimaryKeyCondition,
    minMaxIndexPredicates: readonly MinMaxIndexCondition[] = [],
    empty = false,
    partitionFilter?: PartitionReadFilter,
  ): Promise<ReadEstimate> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    const key = tableKey(safeDatabase, safeTable);
    this.assertTableAvailable(safeDatabase, safeTable);
    await this.acquireReader(key);
    try {
      const metadata = await this.describeTable(safeDatabase, safeTable);
      if (isMemoryEngine(metadata.engine) || metadata.engine === 'Distributed' || metadata.engine === 'Merge') {
        return { hasActiveParts: false, parts: 0n, rows: 0n, marks: 0n, partitions: 0 };
      }
      const manifest = await this.readActivePartsManifest(safeDatabase, safeTable);
      const active = manifest?.parts ?? await this.listActiveParts(safeDatabase, safeTable);
      let parts = 0n;
      let rows = 0n;
      let marks = 0n;
      const partitions = new Set<string>();
      if (!empty) for (const name of active) {
        const path = join(this.tablePath(safeDatabase, safeTable), name);
        const part = await this.partMetadataAt(join(path, 'part.json'), name);
        if (partitionFilter !== undefined && !partitionFilter(partitionReadContext(metadata, part))) continue;
        const granuleCount = Math.ceil(part.rows / metadata.indexGranularity);
        if (primaryKeyPredicate === undefined && minMaxIndexPredicates.length === 0) {
          parts += 1n;
          rows += BigInt(part.rows);
          marks += BigInt(granuleCount);
          partitions.add(part.partitionId);
          continue;
        }
        const selected = await this.selectPartGranules(
          path, part, metadata, granuleCount, primaryKeyPredicate, minMaxIndexPredicates,
        );
        if (selected.length === 0) continue;
        parts += 1n;
        partitions.add(part.partitionId);
        marks += BigInt(selected.length);
        for (const granule of selected) {
          rows += BigInt(Math.min(metadata.indexGranularity, part.rows - granule * metadata.indexGranularity));
        }
      }
      return { hasActiveParts: active.length > 0, parts, rows, marks, partitions: partitions.size };
    } finally {
      await this.releaseReader(key);
    }
  }

  async getTableParts(database: string, table: string): Promise<readonly PartStatistics[]> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    const key = tableKey(safeDatabase, safeTable);
    this.assertTableAvailable(safeDatabase, safeTable);
    return this.withTableLock(key, async () => {
      this.assertTableAvailable(safeDatabase, safeTable);
      await this.acquireReader(key);
      try {
        const metadata = await this.describeTable(safeDatabase, safeTable);
        if (isMemoryEngine(metadata.engine) || metadata.engine === 'Join' || metadata.engine === 'Set') return [];
        const activeParts = new Set(await this.listActiveParts(safeDatabase, safeTable));
        const tablePath = this.tablePath(safeDatabase, safeTable);
        const entries = await readdir(tablePath, { withFileTypes: true });
        const partNames = entries
          .filter((entry) => entry.isDirectory() && isValidPartName(entry.name))
          .map((entry) => entry.name)
          .sort();
        const discoveredParts = new Set(partNames);
        for (const activePart of activeParts) {
          if (!discoveredParts.has(activePart)) {
            throw new Error(`Active part ${activePart} is missing from ${safeDatabase}.${safeTable}`);
          }
        }
        const partStatistics = await Promise.all(partNames.map(async (partName): Promise<PartStatistics> => {
          const partPath = join(tablePath, partName);
          const part = await this.partMetadataAt(join(partPath, 'part.json'), partName);
          const [partStats, directoryStats] = await Promise.all([
            directoryFileStatistics(partPath),
            stat(partPath),
          ]);
          const partition = partitionInfoForPart(metadata, part);
          return {
            metadata: part,
            partition: partition.partition,
            partitionId: partition.partitionName,
            active: activeParts.has(partName),
            path: partPath,
            modificationTime: Math.floor(directoryStats.mtimeMs / 1000),
            marks: BigInt(Math.ceil(part.rows / metadata.indexGranularity)),
            files: partStats.files,
            bytesOnDisk: partStats.bytes,
            dataCompressedBytes: partStats.dataBytes,
            marksBytes: partStats.marksBytes,
          };
        }));
        return partStatistics;
      } finally {
        await this.releaseReader(key);
      }
    }, true);
  }

  async getTablePartColumns(database: string, table: string): Promise<readonly PartColumnStatistics[]> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    const key = tableKey(safeDatabase, safeTable);
    const parts = await this.getTableParts(safeDatabase, safeTable);
    const output: PartColumnStatistics[] = [];
    for (const part of parts) {
      const partColumns = await this.withTableLock(key, async () => {
        this.assertTableAvailable(safeDatabase, safeTable);
        await this.acquireReader(key);
        try {
          if (!(await isDirectory(part.path))) return [];
          const metadata = await this.describeTable(safeDatabase, safeTable);
          const storedColumns = new Set(part.metadata.columns);
          const columns: {
            readonly column: ColumnDefinition;
            readonly position: number;
            readonly columnBytesOnDisk: bigint;
            readonly columnDataCompressedBytes: bigint;
            readonly columnDataUncompressedBytes: bigint;
            readonly columnMarksBytes: bigint;
            readonly columnModificationTime: number;
            readonly filenames: readonly string[];
          }[] = [];

          for (let index = 0; index < metadata.columns.length; index += 1) {
            const column = metadata.columns[index];
            if (column === undefined || column.defaultKind === 'ALIAS') continue;
            const storageName = column.storageName ?? column.name;
            if (!storedColumns.has(storageName)) continue;
            const dataName = `${storageName}.bin`;
            const marksName = `${storageName}.mrk`;
            const nativeLayout = part.metadata.formatVersion === 5;
            const dataPath = nativeLayout ? join(part.path, dataName) : join(part.path, 'columns', dataName);
            const marksPath = nativeLayout ? join(part.path, marksName) : join(part.path, 'marks', marksName);
            if (!(await isFile(dataPath)) || !(await isFile(marksPath))) {
              throw new Error(`Part ${part.metadata.name} is missing files for column ${column.name}`);
            }
            const [dataStats, marksStats] = await Promise.all([stat(dataPath), stat(marksPath)]);
            const expectedMarks = Math.ceil(part.metadata.rows / metadata.indexGranularity);
            const marksData = await readFile(marksPath);
            const marks = nativeLayout
              ? validateNativeColumnMarks(
                marksData,
                expectedMarks,
                metadata.indexGranularity,
                part.metadata.rows,
                dataStats.size,
              )
              : validateColumnMarks(
                JSON.parse(marksData.toString('utf8')) as unknown,
                expectedMarks,
                metadata.indexGranularity,
                part.metadata.rows,
                dataStats.size,
              );
            const dataFile = await openFile(dataPath, 'r');
            let columnDataUncompressedBytes = 0n;
            try {
              for (let markIndex = 0; markIndex < marks.length; markIndex += 1) {
                const mark = marks[markIndex];
                if (mark === undefined) throw new Error(`Part ${part.metadata.name} is missing mark ${markIndex}`);
                const nextMark = marks[markIndex + 1];
                const endOffset = nextMark?.offset ?? dataStats.size;
                const blockSize = endOffset - mark.offset;
                if (
                  !Number.isSafeInteger(mark.offset) || !Number.isSafeInteger(endOffset) ||
                  mark.offset < 0 || blockSize <= 0 || endOffset > dataStats.size
                ) {
                  throw new Error(`Part ${part.metadata.name} has invalid data offsets for column ${column.name}`);
                }
                const block = Buffer.allocUnsafe(blockSize);
                const { bytesRead } = await dataFile.read(block, 0, blockSize, mark.offset);
                if (bytesRead !== blockSize) {
                  throw new Error(`Part ${part.metadata.name} has truncated data for column ${column.name}`);
                }
                columnDataUncompressedBytes += uncompressedColumnBlockBytes(
                  block,
                  column.codec ?? { method: 'NONE' },
                  part.metadata.formatVersion === 1
                    ? 'legacy'
                    : nativeLayout
                      ? 'native'
                      : 'clickhouse',
                );
              }
            } finally {
              await dataFile.close();
            }

            const filenames = nativeLayout
              ? [dataName, marksName]
              : [`columns/${dataName}`, `marks/${marksName}`];
            let columnBytesOnDisk = BigInt(dataStats.size + marksStats.size);
            let columnDataCompressedBytes = BigInt(dataStats.size);
            let columnDataUncompressedBytesWithNullMap = columnDataUncompressedBytes;
            let columnModificationTime = Math.max(dataStats.mtimeMs, marksStats.mtimeMs);
            if (isNullableDataType(simpleAggregateFunctionInfo(column.type)?.argumentType ?? column.type)) {
              const nullName = `${storageName}.null.bin`;
              const nullPath = join(part.path, 'columns', nullName);
              if (!(await isFile(nullPath))) {
                throw new Error(`Part ${part.metadata.name} is missing the null map for ${column.name}`);
              }
              const nullStats = await stat(nullPath);
              if (nullStats.size !== part.metadata.rows) {
                throw new Error(`Part ${part.metadata.name} has an invalid null map for ${column.name}`);
              }
              columnBytesOnDisk += BigInt(nullStats.size);
              columnDataCompressedBytes += BigInt(nullStats.size);
              columnDataUncompressedBytesWithNullMap += BigInt(nullStats.size);
              columnModificationTime = Math.max(columnModificationTime, nullStats.mtimeMs);
              filenames.push(`columns/${nullName}`);
            }
            columns.push({
              column,
              position: index + 1,
              columnBytesOnDisk,
              columnDataCompressedBytes,
              columnDataUncompressedBytes: columnDataUncompressedBytesWithNullMap,
              columnMarksBytes: BigInt(marksStats.size),
              columnModificationTime: Math.floor(columnModificationTime / 1000),
              filenames,
            });
          }

          const partDataUncompressedBytes = columns.reduce(
            (total, column) => total + column.columnDataUncompressedBytes,
            0n,
          );
          return columns.map((column) => ({
            part,
            ...column,
            partDataUncompressedBytes,
          }));
        } finally {
          await this.releaseReader(key);
        }
      }, true);
      output.push(...partColumns);
    }
    return output;
  }

  async describeTable(database: string, table: string): Promise<TableMetadata> {
    this.assertOpen();
    const metadataPath = join(this.tablePath(database, table), 'metadata.json');
    let data: Buffer;
    try {
      data = await this.files.read(metadataPath);
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        throw new Error(await isDirectory(this.databasePath(database)) ? `Table ${database}.${table} does not exist` : `Database ${database} does not exist`);
      }
      throw error;
    }
    let metadata = this.tableMetadata.get(data);
    if (metadata === undefined) {
      // Many queries share the description, so nobody may change it.
      metadata = deepFreeze(validateTableMetadata(JSON.parse(data.toString('utf8')) as unknown));
      this.tableMetadata.set(data, metadata);
    }
    if (metadata.database !== validateIdentifier(database) || metadata.name !== validateIdentifier(table)) {
      throw new Error(`Table metadata does not match ${database}.${table}`);
    }
    const loading = this.definitionLoader?.(metadata);
    if (loading !== undefined) await loading;
    return metadata;
  }

  async listReplicatedPartFiles(database: string, table: string, part: string): Promise<readonly string[]> {
    return (await this.getReplicatedPartManifest(database, table, part)).map((file) => file.name);
  }

  async getReplicatedPartManifest(
    database: string,
    table: string,
    part: string,
    detached = false,
  ): Promise<readonly ReplicatedPartFileManifest[]> {
    this.assertOpen();
    if (!isValidPartName(part)) throw new Error(`Invalid part name ${part}`);
    const metadata = await this.describeTable(database, table);
    if (metadata.engine !== 'ReplicatedMergeTree') throw new Error(`${database}.${table} is not a ReplicatedMergeTree table`);
    const partPath = await this.sharedPartPath(database, table, part, detached);
    if (partPath === undefined) throw new Error(`Part ${part} does not exist in ${database}.${table}`);
    const files: string[] = [];
    const visit = async (directory: string, prefix: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await visit(join(directory, entry.name), relative);
        else if (entry.isFile()) files.push(relative);
        else throw new Error(`Part ${part} contains an unsupported filesystem entry`);
      }
    };
    await visit(partPath, '');
    return Promise.all(files.filter((name) => name !== DETACHED_INFO).sort().map(async (name) => ({
      name,
      size: (await stat(join(partPath, ...name.split('/')))).size,
    })));
  }

  /** The files of a part, or of its detached copy if the table has no other files of it any more. */
  private async sharedPartPath(database: string, table: string, part: string, detached: boolean): Promise<string | undefined> {
    const directory = this.tablePath(database, table);
    for (const path of [join(directory, part), ...detached ? [join(directory, DETACHED_PARTS_DIRECTORY, part)] : []]) {
      if (await isDirectory(path)) return path;
    }
    return undefined;
  }

  async openReplicatedPartFile(
    database: string,
    table: string,
    part: string,
    file: string,
    detached = false,
  ): Promise<Readable> {
    this.assertOpen();
    if (!isValidPartName(part) || !isSafePartRelativePath(file)) {
      throw new Error('Invalid replicated part file request');
    }
    const metadata = await this.describeTable(database, table);
    if (metadata.engine !== 'ReplicatedMergeTree') throw new Error(`${database}.${table} is not a ReplicatedMergeTree table`);
    const partPath = await this.sharedPartPath(database, table, part, detached);
    const filePath = partPath === undefined ? undefined : join(partPath, ...file.split('/'));
    if (filePath === undefined || !await isFile(filePath)) throw new Error(`Part ${part} does not contain file ${file}`);
    return createReadStream(filePath);
  }

  async hasActivePart(database: string, table: string, part: string): Promise<boolean> {
    this.assertOpen();
    if (!isValidPartName(part)) return false;
    return (await this.listActiveParts(validateIdentifier(database), validateIdentifier(table))).includes(part);
  }

  async activePartNames(database: string, table: string): Promise<readonly string[]> {
    return this.listActiveParts(validateIdentifier(database), validateIdentifier(table));
  }

  /** The numbers for the next part of a table with these parts. */
  nextPartNumbers(parts: readonly string[]): { readonly block: number; readonly dataVersion: number } {
    const identities = parts.flatMap((part) => parsePartNameIdentity(part) ?? []);
    return {
      block: identities.reduce((next, { maxBlockNumber }) => Math.max(next, maxBlockNumber + 1), 0),
      dataVersion: identities.reduce((next, { dataVersion }) => Math.max(next, dataVersion + 1), 1),
    };
  }

  async hasStoredReplicatedPart(database: string, table: string, part: string): Promise<boolean> {
    if (!isValidPartName(part)) return false;
    return isDirectory(join(this.tablePath(validateIdentifier(database), validateIdentifier(table)), part));
  }

  /** Deletes a part that was fetched, and that the table does not need since another one has taken its place. */
  async discardReplicatedPart(database: string, table: string, part: string): Promise<void> {
    if (!await this.hasStoredReplicatedPart(database, table, part)) return;
    const key = tableKey(database, table);
    await this.withTableLock(key, async () => {
      if ((await this.listActiveParts(database, table)).includes(part) || await isFile(this.inactivePartMarkerPath(database, table, part))) return;
      await this.removeParts(key, [part]);
    });
  }

  async installReplicatedPart(
    database: string,
    table: string,
    part: string,
    files: readonly ReplicatedPartFile[],
    activate = true,
    definition = 0,
  ): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    if (!isValidPartName(part)) throw new Error(`Invalid part name ${part}`);
    const key = tableKey(safeDatabase, safeTable);
    this.assertTableAvailable(safeDatabase, safeTable);
    const metadata = await this.describeTable(safeDatabase, safeTable);
    if (metadata.engine !== 'ReplicatedMergeTree') {
      throw new Error(`${safeDatabase}.${safeTable} is not a ReplicatedMergeTree table`);
    }
    if (await this.hasActivePart(safeDatabase, safeTable, part)) return;
    const tablePath = this.tablePath(safeDatabase, safeTable);
    const partPath = join(tablePath, part);
    if (await isDirectory(partPath)) {
      await this.partMetadataAt(join(partPath, 'part.json'), part);
      if (activate) {
        await this.withTableLock(key, async () => {
          this.assertTableAvailable(safeDatabase, safeTable);
          await this.activateReplicatedParts(metadata.database, metadata.name, [part]);
        });
      }
      return;
    }
    const names = new Set<string>();
    for (const file of files) {
      if (!isSafePartRelativePath(file.name)) throw new Error(`Invalid filename in replicated part ${part}`);
      if (names.has(file.name)) throw new Error(`Duplicate filename ${file.name} in replicated part ${part}`);
      if (!Number.isSafeInteger(file.size) || file.size < 0) {
        throw new Error(`Invalid file size for ${file.name} in replicated part ${part}`);
      }
      names.add(file.name);
    }
    if (!names.has('part.json')) throw new Error(`Replicated part ${part} is missing part.json`);

    const temporaryPath = join(tablePath, `.tmp-replicated-${randomUUID()}`);
    await mkdir(temporaryPath);
    try {
      for (const file of files) {
        const destination = join(temporaryPath, ...file.name.split('/'));
        await mkdir(dirname(destination), { recursive: true });
        let receivedBytes = 0;
        await pipeline(
          Readable.from(file.data),
          new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              receivedBytes += chunk.byteLength;
              callback(null, chunk);
            },
          }),
          createWriteStream(destination, { flags: 'wx' }),
        );
        if (receivedBytes !== file.size) {
          throw new Error(`Replicated part file ${file.name} has ${receivedBytes} bytes; expected ${file.size}`);
        }
      }
      const checksumPath = join(temporaryPath, 'checksums.txt');
      if (await isFile(checksumPath)) {
        validateNativePartChecksums(await readFile(checksumPath, 'utf8'), files);
      }
      validatePartMetadata(
        JSON.parse(await readFile(join(temporaryPath, 'part.json'), 'utf8')) as unknown,
        part,
      );
      await this.withTableLock(key, async () => {
        this.assertTableAvailable(safeDatabase, safeTable);
        const currentMetadata = await this.describeTable(safeDatabase, safeTable);
        if (currentMetadata.engine !== 'ReplicatedMergeTree') {
          throw new Error(`${safeDatabase}.${safeTable} is not a ReplicatedMergeTree table`);
        }
        if ((await this.listActiveParts(safeDatabase, safeTable)).includes(part)) return;
        if (await isDirectory(partPath)) {
          await this.partMetadataAt(join(partPath, 'part.json'), part);
          if (activate) await this.activateReplicatedParts(safeDatabase, safeTable, [part]);
          return;
        }
        await rename(temporaryPath, partPath);
        this.fetchedDefinitions.set(`${key}/${part}`, definition);
        if (activate) {
          try {
            await this.activateReplicatedParts(safeDatabase, safeTable, [part]);
          } catch (error) {
            await rm(partPath, { recursive: true, force: true });
            throw error;
          }
        }
      });
    } finally {
      await rm(temporaryPath, { recursive: true, force: true });
    }
  }

  /** Makes parts visible that the log has added, if nothing has taken their place yet. The caller has locked the table. */
  private async activateReplicatedParts(database: string, table: string, parts: readonly string[]): Promise<void> {
    const activeParts = await this.listActiveParts(database, table);
    const added = missingParts(activeParts, parts);
    if (added.length === 0) return;
    await this.keepValidIndexes(await this.describeTable(database, table), added);
    await this.writeActiveParts(database, table, [...activeParts, ...added]);
  }

  async replaceReplicatedParts(
    database: string,
    table: string,
    parts: readonly string[],
    replacedParts: readonly string[],
    ttl?: ReplicatedTtlMerge,
    ttlMutationId?: string,
    partialMutation?: true,
  ): Promise<void> {
    this.assertOpen();
    const safeDatabase = validateIdentifier(database);
    const safeTable = validateIdentifier(table);
    if (parts.some((part) => !isValidPartName(part)) || replacedParts.some((part) => !isValidPartName(part))) {
      throw new Error('Invalid part transition in replicated log entry');
    }
    const replaced = new Set(replacedParts);
    if (new Set(parts).size !== parts.length || replaced.size !== replacedParts.length || parts.some((part) => replaced.has(part))) {
      throw new Error('Replicated part transition contains duplicate or overlapping parts');
    }
    const key = tableKey(safeDatabase, safeTable);
    await this.withTableLock(key, async () => {
      this.assertTableAvailable(safeDatabase, safeTable);
      const metadata = await this.describeTable(safeDatabase, safeTable);
      if (metadata.engine !== 'ReplicatedMergeTree') {
        throw new Error(`${safeDatabase}.${safeTable} is not a ReplicatedMergeTree table`);
      }
      const activeParts = await this.listActiveParts(safeDatabase, safeTable);
      const active = new Set(activeParts);
      if (parts.every((part) => active.has(part)) && replacedParts.every((part) => !active.has(part))) {
        if (ttlMutationId !== undefined && !partialMutation &&
            !await this.hasCompletedTableMutation(safeDatabase, safeTable, ttlMutationId)) {
          await this.writeActiveParts(safeDatabase, safeTable, activeParts, undefined, undefined, ttlMutationId);
        }
        if (ttl !== undefined) this.recordTtlMergeTime(key, metadata, ttl);
        return;
      }

      const tablePath = this.tablePath(safeDatabase, safeTable);
      for (const part of parts) {
        const partPath = join(tablePath, part);
        if (!await isDirectory(partPath)) throw new Error(`Replacement part ${part} is missing locally`);
        await this.partMetadataAt(join(partPath, 'part.json'), part);
      }
      const kept = activeParts.filter((part) => !replaced.has(part));
      const added = missingParts(kept, parts);
      await this.keepValidIndexes(metadata, added.filter((part) => !active.has(part)));
      const nextParts = [...kept, ...added];
      await this.writeActiveParts(safeDatabase, safeTable, nextParts, undefined, undefined,
        partialMutation ? undefined : ttlMutationId);
      if (ttl !== undefined) this.recordTtlMergeTime(key, metadata, ttl);
    });
  }

  async insert(
    database: string,
    table: string,
    inputRows: readonly InsertRow[],
    normalizeInputRow?: InsertRowNormalizer,
    deduplicationToken?: string,
    options: InsertOptions = {},
  ): Promise<PartMetadata | undefined> {
    return (await this.insertWithResult(database, table, inputRows, normalizeInputRow, deduplicationToken, options)).part;
  }

  /** Refuses an INSERT when the merges cannot keep up with the inserts. */
  private async checkPartCount(database: string, table: string, activeParts: readonly string[], limit = Infinity): Promise<void> {
    if (activeParts.length < limit) return;
    const counts = new Map<string, number>();
    const directory = this.tablePath(database, table);
    let most = 0;
    for (const name of activeParts) {
      const { partitionId } = await this.partMetadataAt(join(directory, name, 'part.json'), name);
      const count = (counts.get(partitionId) ?? 0) + 1;
      counts.set(partitionId, count);
      most = Math.max(most, count);
    }
    if (most >= limit) {
      throw new ClickHouseError('TOO_MANY_PARTS',
        `Too many parts (${most}) in table '${database}.${table}'. Merges are processing significantly slower than inserts`);
    }
  }

  async insertWithResult(
    database: string,
    table: string,
    inputRows: readonly InsertRow[],
    normalizeInputRow?: InsertRowNormalizer,
    deduplicationToken?: string,
    options: InsertOptions = {},
  ): Promise<InsertResult> {
    this.assertOpen();
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    const initialMetadata = await this.describeTable(database, table);
    if (initialMetadata.engine === 'Dictionary' || initialMetadata.engine === 'Merge' || initialMetadata.engine === 'Alias' || initialMetadata.engine === 'GenerateRandom') {
      throw new Error('Method write is not supported by storage ' + initialMetadata.engine);
    }
    if (inputRows.length === 0) return { inserted: false };
    const deduplication = options.deduplication ?? new InsertDeduplication(deduplicationToken === undefined ? {} : { token: deduplicationToken });
    if (initialMetadata.keyExpressions !== undefined && normalizeInputRow === undefined) {
      throw new Error('Expression-key tables require a row normalizer');
    }
    if (initialMetadata.engine === 'ReplicatedMergeTree') {
      const hooks = this.replicatedTableHooks;
      if (hooks === undefined) throw withoutKeeper();
      const part = await this.insertReplicated(
        key,
        database,
        table,
        inputRows,
        normalizeInputRow,
        initialMetadata,
        hooks,
        deduplication,
        options,
      );
      return part === undefined ? { inserted: false } : { inserted: true, part };
    }
    return this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const metadata = await this.describeTable(database, table);
      if (metadata.engine !== initialMetadata.engine || !isPreparedFor(metadata.columns, options.preparedFor)) {
        throw new TableChangedError(database, table, 'INSERT');
      }
      const columnNames = new Set(metadata.columns.map((column) => column.name));
      let rows = inputRows.map((input, rowIndex) => normalizeInputRow === undefined
        ? normalizeRow(metadata.columns, input, rowIndex)
        : validateMutationRow(metadata.columns, normalizeInputRow(metadata.columns, input, rowIndex), rowIndex, columnNames));
      assignJsonPathLayouts(metadata.columns, rows);
      if (metadata.engine === 'Null') return { inserted: true };
      let joinData: JoinTableData | undefined;
      let setData: SetTableData | undefined;
      if (metadata.engine === 'Set') {
        setData = await this.getSetTable(database, table);
        const columns = metadata.columns.filter((column) => column.defaultKind !== 'ALIAS');
        const keys = new Set(setData.keys);
        rows = rows.filter((row) => {
          const rowKey = setTableValueKey(columns.map((column) => row[column.name]!));
          if (keys.has(rowKey)) return false;
          keys.add(rowKey);
          return true;
        });
        // The input block still reaches materialized views when every key already exists.
        if (rows.length === 0) return { inserted: true };
      }
      if (metadata.engine === 'Join' && metadata.joinTable !== undefined) {
        const definition = metadata.joinTable;
        const keyFor = (row: Readonly<Record<string, ColumnValue>>) =>
          joinTableValueKey(definition.keys.map((name) => row[name]!));
        rows = rows.filter((row) => keyFor(row) !== undefined);
        const unique = (definition.strictness === 'ANY' && (definition.type === 'LEFT' || definition.type === 'INNER')) ||
          ((definition.strictness === 'SEMI' || definition.strictness === 'ANTI') && definition.type === 'LEFT');
        if (rows.length > 0 && (unique || this.joinTableCache.has(key))) {
          joinData = await this.getJoinTable(database, table);
        }
        if (unique && rows.length > 0) {
          const current = joinData!;
          const takeLast = definition.strictness === 'ANY' && (definition.takeLastRow ?? false);
          const incoming = new Map<string, Record<string, ColumnValue>>();
          for (const row of rows) {
            const rowKey = keyFor(row)!;
            if (takeLast || (!current.index.has(rowKey) && !incoming.has(rowKey))) incoming.set(rowKey, row);
          }
          rows = [...incoming.values()];
          if (takeLast && [...incoming.keys()].some((rowKey) => current.index.has(rowKey))) {
            const replacement = [
              ...current.rows.filter((row) => !incoming.has(keyFor(row)!)),
              ...rows,
            ];
            if (definition.persistent === false) {
              this.memoryRows.set(key, [{
                id: randomUUID(),
                rows: replacement.map((row) => removeAliasValues(metadata.columns, row)),
              }]);
              this.updateJoinTableCache(key, metadata, current, rows, [], new Set(incoming.keys()));
              return { inserted: true };
            }
            const part = await this.writePart(metadata, replacement);
            try {
              await this.writeActiveParts(database, table, [part.name]);
            } catch (error) {
              await this.removeParts(key, [part.name]);
              throw error;
            }
            this.updateJoinTableCache(key, metadata, current, rows, [part.name], new Set(incoming.keys()));
            return { inserted: true, part };
          }
        }
        if (rows.length === 0) return { inserted: true };
      }
      if (isMemoryEngine(metadata.engine) || (metadata.engine === 'Join' && metadata.joinTable?.persistent === false) ||
          (metadata.engine === 'Set' && metadata.setPersistent === false)) {
        const retainedChunks: MemoryChunk[] = [
          ...(this.memoryRows.get(key) ?? []),
          { id: randomUUID(), rows: rows.map((row) => removeAliasValues(metadata.columns, row)) },
        ];
        const maxRows = BigInt(metadata.maxRowsToKeep ?? 0);
        const minRows = BigInt(metadata.minRowsToKeep ?? 0);
        if (maxRows > 0n) {
          let rowCount = retainedChunks.reduce((count, chunk) => count + BigInt(chunk.rows.length), 0n);
          while (rowCount > maxRows && retainedChunks.length > 0) {
            const oldest = retainedChunks[0];
            if (oldest === undefined) break;
            const rowsAfterRemoval = rowCount - BigInt(oldest.rows.length);
            if (rowsAfterRemoval < minRows) break;
            retainedChunks.shift();
            rowCount = rowsAfterRemoval;
          }
        }
        this.memoryRows.set(key, retainedChunks);
        if (metadata.engine === 'Join') this.updateJoinTableCache(key, metadata, joinData, rows, []);
        if (setData !== undefined) this.updateSetTableCache(key, metadata, setData, rows, []);
        return { inserted: true };
      }
      let activeManifest = await this.readActivePartsManifest(database, table);
      const merge = this.backgroundMerges.get(key);
      if (merge !== undefined && (activeManifest?.parts.length ?? 0) >= MANY_PARTS) {
        // Like in ClickHouse, inserts have to wait when they are faster than the merges. A merge reports its own errors.
        await merge.finish().catch(() => {});
        activeManifest = await this.readActivePartsManifest(database, table);
      }
      const activeParts = activeManifest === undefined
        ? await this.listActiveParts(database, table)
        : [...activeManifest.parts];
      const rowsByPartition = new Map<string, Record<string, ColumnValue>[]>();
      const partitionIdOf = partitionIdReader(metadata);
      for (const row of rows) {
        const partitionId = partitionIdOf(row);
        const partitionRows = rowsByPartition.get(partitionId) ?? [];
        partitionRows.push(row);
        rowsByPartition.set(partitionId, partitionRows);
      }
      checkPartitionCount(rowsByPartition.size, options.maxPartitions);
      await this.checkPartCount(database, table, activeParts, options.maxParts);
      const keys = new Map<string, string>();
      if (metadata.nonReplicatedDeduplicationWindow > 0 && deduplication !== false) {
        const known = new Set(activeManifest?.deduplicationKeys?.map((text) => parseInsert(text)?.key));
        deduplication.identify(metadata.columns, rows);
        for (const [partitionId, partitionRows] of rowsByPartition) {
          const insert = deduplication.keyOf(partitionInfoForRows(metadata, partitionRows).partitionName);
          if (known.has(insert)) rowsByPartition.delete(partitionId);
          else keys.set(partitionId, insert);
        }
        if (rowsByPartition.size === 0) return { inserted: false };
      }
      // Without the list, all parts of a table are active. A crash between two parts of its first insert would show only one of them.
      if (activeManifest === undefined) await this.writeActiveParts(database, table, activeParts);
      const createdParts: PartMetadata[] = [];
      const optimize = options.optimizeOnInsert !== false && isMergingEngine(metadata.engine);
      try {
        for (const [partitionId, partitionRows] of rowsByPartition) {
          sortRows(partitionRows, tableSortingKey(metadata));
          const storedRows = optimize ? optimizeInsertedRows(metadata, partitionRows) : partitionRows;
          if (storedRows.length === 0) continue;
          const identity = optimize
            ? { ...await this.allocateInsertedPartIdentity(database, table), level: 1 }
            : undefined;
          createdParts.push(await this.writePart(metadata, storedRows, partitionId, identity));
        }
        if (createdParts.length > 0) {
          await this.writeActiveParts(
            database,
            table,
            [...activeParts, ...createdParts.map((part) => part.name)],
            keys.size === 0 ? undefined : {
              added: createdParts.map((part) => rememberedInsert(keys.get(part.partitionId)!, part)), window: metadata.nonReplicatedDeduplicationWindow,
            },
          );
        }
      } catch (error) {
        await this.removeParts(key, createdParts.map((part) => part.name));
        throw error;
      }
      const part = createdParts[0];
      if (part === undefined) return { inserted: true };
      const nextParts = [...activeParts, ...createdParts.map((created) => created.name)];
      if (metadata.engine === 'Join') this.updateJoinTableCache(key, metadata, joinData, rows, nextParts);
      if (setData !== undefined) this.updateSetTableCache(key, metadata, setData, rows, nextParts);
      if (metadata.engine !== 'Join' && metadata.engine !== 'Set' && nextParts.length >= this.mergeAfterParts) {
        this.scheduleMerge(database, table);
      }
      return { inserted: true, part };
    }, true);
  }

  /** Inserts rows for all replicas. Without an effect it starts again, for example when Keeper was restarted. */
  private async insertReplicated(...insert: Parameters<MergeTreeStore['insertReplicatedOnce']>): Promise<PartMetadata | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.insertReplicatedOnce(...insert);
      } catch (error) {
        if (!(error instanceof NotPublishedError) || attempt >= REPLICATED_INSERT_ATTEMPTS) throw error;
      }
    }
  }

  private async insertReplicatedOnce(
    key: string,
    database: string,
    table: string,
    inputRows: readonly InsertRow[],
    normalizeInputRow: InsertRowNormalizer | undefined,
    initialMetadata: TableMetadata,
    hooks: ReplicatedTableHooks,
    deduplication: InsertDeduplication | false,
    { preparedFor, maxPartitions, maxParts }: InsertOptions,
  ): Promise<PartMetadata | undefined> {
    let operationLeaseAcquired = false;
    try {
      await hooks.acquireInsert(initialMetadata);
      operationLeaseAcquired = true;
      return await this.withTableLock(key, async () => {
        this.assertTableAvailable(database, table);
        // Another replica can have changed the definition in the meantime.
        const metadata = await this.describeTable(database, table);
        if (metadata.engine !== initialMetadata.engine || !isPreparedFor(metadata.columns, preparedFor)) {
          throw new TableChangedError(database, table, 'INSERT');
        }
        const rows = inputRows.map((input, rowIndex) => normalizeInputRow === undefined
          ? normalizeRow(metadata.columns, input, rowIndex)
          : validateMutationRow(metadata.columns, normalizeInputRow(metadata.columns, input, rowIndex), rowIndex));
        assignJsonPathLayouts(metadata.columns, rows);
        const rowsByPartition = new Map<string, Record<string, ColumnValue>[]>();
        for (const row of rows) {
          const partitionId = partitionIdForRow(metadata, row);
          const partitionRows = rowsByPartition.get(partitionId) ?? [];
          partitionRows.push(row);
          rowsByPartition.set(partitionId, partitionRows);
        }
        checkPartitionCount(rowsByPartition.size, maxPartitions);
        const keys = new Map<string, string>();
        if (deduplication !== false) {
          deduplication.identify(metadata.columns, rows);
          for (const [partitionId, partitionRows] of rowsByPartition) {
            keys.set(partitionId, deduplication.keyOf(partitionInfoForRows(metadata, partitionRows).partitionName));
          }
        }
        const known = keys.size === 0 ? new Set() : await hooks.knownInserts(metadata, [...keys.values()]);
        for (const [partitionId, insert] of keys) if (known.has(insert)) rowsByPartition.delete(partitionId);
        if (rowsByPartition.size === 0) return undefined;
        const activeParts = await this.listActiveParts(database, table);
        await this.checkPartCount(database, table, activeParts, maxParts);
        const createdParts: PartMetadata[] = [];
        let replicationPublishAttempted = false;
        try {
          for (const [partitionId, partitionRows] of rowsByPartition) {
            sortRows(partitionRows, tableSortingKey(metadata));
            const blockNumber = await hooks.allocateBlockNumber(metadata, partitionId);
            if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) {
              throw new Error('Keeper returned an invalid replicated block number');
            }
            const identity: PartIdentity = {
              minBlockNumber: blockNumber,
              maxBlockNumber: blockNumber,
              level: 0,
              dataVersion: 0,
            };
            createdParts.push(await this.writePart(metadata, partitionRows, partitionId, identity));
          }
          const nextParts = [...activeParts, ...createdParts.map((part) => part.name)];
          replicationPublishAttempted = true;
          await hooks.publishParts(metadata, createdParts.map((part) => part.name),
            keys.size === 0 ? [] : createdParts.map((part) => rememberedInsert(keys.get(part.partitionId)!, part)));
          await this.writeActiveParts(database, table, nextParts);
          const part = createdParts[0];
          if (part === undefined) return undefined;
          if (nextParts.length >= this.mergeAfterParts) this.scheduleMerge(database, table);
          return part;
        } catch (error) {
          // A Keeper reply can be lost after the sequential event commits.
          // Retain its part files so local replay can finish activation.
          if (!replicationPublishAttempted || error instanceof NotPublishedError) {
            await this.removeParts(key, createdParts.map((part) => part.name));
          }
          throw error;
        }
      });
    } finally {
      if (operationLeaseAcquired) await hooks.releaseInsert(initialMetadata);
    }
  }

  async readRows(
    database: string,
    table: string,
    requestedColumns?: readonly string[],
    primaryKeyPredicate?: PrimaryKeyCondition,
    final = false,
    columnsSnapshot?: readonly ColumnDefinition[],
    minMaxIndexPredicates?: readonly MinMaxIndexCondition[],
    onScan?: ScanStatisticsCallback,
    separateFinalPartitions = false,
    includeDeleted = false,
  ): Promise<ReadonlyArray<Readonly<Record<string, ColumnValue>>>> {
    const rows: Record<string, ColumnValue>[] = [];
    const metadata = final ? await this.describeTable(database, table) : undefined;
    const rowsByPartition = new Map<string, Record<string, ColumnValue>[]>();
    for await (const block of this.scanBlocks(
      database,
      table,
      final && requestedColumns !== undefined
        ? [...new Set([...metadata!.columns.map((column) => column.name), ...requestedColumns])]
        : final ? undefined : requestedColumns,
      final ? undefined : primaryKeyPredicate,
      undefined,
      columnsSnapshot,
      final ? undefined : minMaxIndexPredicates,
      onScan,
      includeDeleted,
    )) {
      for (let rowIndex = 0; rowIndex < block.rowCount; rowIndex += 1) {
        const row: Record<string, ColumnValue> = {};
        for (const [name, values] of block.columns) {
          const value = values[rowIndex];
          if (value === undefined) {
            throw new Error(`Part ${block.part} granule ${block.granule} is missing ${name} row ${rowIndex}`);
          }
          row[name] = value;
        }
        if (metadata !== undefined && isMergingEngine(metadata.engine)) {
          const partition = separateFinalPartitions ? block.partitionId : '';
          const partitionRows = rowsByPartition.get(partition) ?? [];
          partitionRows.push(row);
          rowsByPartition.set(partition, partitionRows);
        } else {
          rows.push(row);
        }
      }
    }
    if (!final) return rows;
    if (metadata !== undefined && isMergingEngine(metadata.engine)) {
      return [...rowsByPartition.values()].flatMap((partitionRows) => {
        switch (metadata.engine) {
          case 'ReplacingMergeTree': return deduplicateReplacingRows(metadata, partitionRows, true);
          case 'SummingMergeTree': return sumSummingRows(metadata, partitionRows);
          case 'CollapsingMergeTree': return collapseCollapsingRows(metadata, partitionRows, true);
          case 'VersionedCollapsingMergeTree': return collapseVersionedCollapsingRows(metadata, partitionRows);
          case 'CoalescingMergeTree': return coalesceRows(metadata, partitionRows);
          case 'AggregatingMergeTree': return aggregateRows(metadata, partitionRows);
          default: return partitionRows;
        }
      });
    }
    return rows;
  }

  async *scanBlocks(
    database: string,
    table: string,
    requestedColumns?: readonly string[],
    primaryKeyPredicate?: PrimaryKeyCondition,
    earlyReadFilter?: EarlyReadFilter,
    columnsSnapshot?: readonly ColumnDefinition[],
    minMaxIndexPredicates?: readonly MinMaxIndexCondition[],
    onScan?: ScanStatisticsCallback,
    includeDeleted = false,
    partitionFilter?: PartitionReadFilter,
    onlyParts?: ReadonlySet<string>,
    stored?: StoredPart,
  ): AsyncGenerator<ColumnBlock, void, void> {
    const control = currentQuery();
    this.assertOpen();
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    await this.acquireReader(key);
    try {
      const metadata = stored?.metadata ?? await this.describeTable(database, table);
      const hasSameColumnNames = columnsSnapshot !== undefined &&
        columnsSnapshot.length === metadata.columns.length &&
        columnsSnapshot.every((column, index) => column.name === metadata.columns[index]?.name);
      const columns = columnsSnapshot === undefined || hasSameColumnNames
        ? metadata.columns
        : columnsSnapshot;
      const requested = requestedColumns === undefined
        ? columns.map((column) => column.name)
        : [...new Set(requestedColumns)];
      const definitions = new Map(columns.map((column) => [column.name, column]));
      const outputNames = [...new Set([
        ...requested,
        ...(earlyReadFilter?.columns ?? []),
      ])];
      const virtualNames = new Set<PartVirtualColumn>();
      if (metadata.engine.endsWith('MergeTree')) {
        for (const name of outputNames) {
          if (!definitions.has(name) && isPartVirtualColumn(name) &&
              (name !== '_partition_value' || partitionKeyTypes(metadata).length > 0)) virtualNames.add(name);
        }
      }
      const baseSelected = outputNames.filter((name) => !virtualNames.has(name as PartVirtualColumn));
      const selectedWithDefaults = this.defaultColumnResolver?.columnsToRead(columns, baseSelected) ?? baseSelected;
      const selected = [...new Set([
        ...baseSelected,
        ...selectedWithDefaults,
      ])];
      const storageNames = new Map(columns.map((column) => [column.name, column.storageName ?? column.name]));
      for (const name of selected) {
        if (!definitions.has(name)) {
          throw new Error(`Unknown column ${name} in ${database}.${table}`);
        }
      }

      if (isMemoryEngine(metadata.engine) || (metadata.engine === 'Join' && metadata.joinTable?.persistent === false) ||
          (metadata.engine === 'Set' && metadata.setPersistent === false)) {
        const chunks = this.memoryRows.get(key) ?? [];
        const outputColumns = [...new Set([
          ...requested,
          ...(earlyReadFilter?.columns ?? []),
        ])];
        for (const chunk of chunks) {
          for (let rowStart = 0, granule = 0; rowStart < chunk.rows.length; rowStart += metadata.indexGranularity, granule += 1) {
            const rowEnd = Math.min(rowStart + metadata.indexGranularity, chunk.rows.length);
            onScan?.(rowEnd - rowStart, 0);
            const outputRows: Record<string, ColumnValue>[] = [];
            const outputRowOffsets: number[] = [];
            for (let rowIndex = rowStart; rowIndex < rowEnd; rowIndex += 1) {
              const storedRow = chunk.rows[rowIndex];
              if (storedRow === undefined) throw new Error(`Memory chunk ${chunk.id} is missing row ${rowIndex}`);
              const row: Record<string, ColumnValue> = {};
              for (const name of selected) {
                const definition = definitions.get(name);
                if (definition === undefined) throw new Error(`Unknown column ${name} in ${database}.${table}`);
                row[name] = definition.defaultKind !== 'ALIAS' && Object.prototype.hasOwnProperty.call(storedRow, name)
                  ? storedRow[name]!
                  : defaultValueForType(definition.type);
              }
              const missingColumns = selected.filter((name) =>
                definitions.get(name)?.defaultKind === 'ALIAS' ||
                !Object.prototype.hasOwnProperty.call(storedRow, name));
              this.defaultColumnResolver?.resolve(columns, row, missingColumns);
              if (earlyReadFilter !== undefined && !earlyReadFilter.test(row)) continue;
              const outputRow: Record<string, ColumnValue> = {};
              for (const name of outputColumns) {
                const value = row[name];
                if (value === undefined) throw new Error(`Memory chunk ${chunk.id} is missing ${name} row ${rowIndex}`);
                outputRow[name] = value;
              }
              outputRows.push(outputRow);
              outputRowOffsets.push(rowIndex);
            }
            if (outputRows.length === 0) continue;
            const output = new Map<string, readonly ColumnValue[]>();
            for (const name of outputColumns) {
              output.set(name, mapPreservingFloatBits(outputRows, (row) => {
                const value = row[name];
                if (value === undefined) throw new Error(`Memory chunk ${chunk.id} is missing ${name} row`);
                return value;
              }));
            }
            await control.rest();
            yield {
              part: chunk.id,
              partitionId: UNPARTITIONED_PARTITION_ID,
              granule,
              rowCount: outputRows.length,
              rowOffsets: outputRowOffsets,
              columns: output,
            };
          }
        }
        return;
      }

      const activeManifest = stored === undefined ? await this.readActivePartsManifest(database, table) :
        { parts: [stored.name], deleteMasks: stored.deleteMask === undefined ? {} : { [stored.name]: stored.deleteMask } };
      const activeParts = activeManifest === undefined
        ? await this.listActiveParts(database, table)
        : [...activeManifest.parts];
      const tablePath = this.tablePath(database, table);
      const partPositions = new Map<string, { readonly index: number; readonly offset: bigint }>();
      if (virtualNames.has('_part_index') || virtualNames.has('_part_starting_offset')) {
        let offset = 0n;
        const ordered = sortPartNames(activeParts);
        for (const [index, name] of ordered.entries()) {
          partPositions.set(name, { index, offset });
          if (virtualNames.has('_part_starting_offset')) {
            const part = await this.partMetadataAt(join(tablePath, name, 'part.json'), name);
            offset += BigInt(part.rows);
          }
        }
      }
      for (const partName of activeParts) {
        if (onlyParts !== undefined && !onlyParts.has(partName)) continue;
        const partPath = stored?.path ?? join(tablePath, partName);
        const part = await this.partMetadataAt(join(partPath, 'part.json'), partName);
        if (partitionFilter !== undefined && !partitionFilter(partitionReadContext(metadata, part))) continue;
        const deleteMask = await readPartDeleteMask(partPath, part, activeManifest?.deleteMasks?.[partName]);
        let virtualContext: PartVirtualContext | undefined;
        if (virtualNames.size > 0) {
          const partition = partitionInfoForPart(metadata, part);
          const value = virtualNames.has('_partition_value')
            ? JSON.parse(part.partitionId, bigintJsonReviver) as ColumnValue
            : null;
          const position = partPositions.get(partName);
          virtualContext = {
            part, partitionId: partition.partitionName,
            partitionValue: virtualNames.has('_partition_value')
              ? partitionFieldsForValue(metadata, value).map((field) => field.value) : [],
            partIndex: position?.index ?? 0, startingOffset: position?.offset ?? 0n,
            granularity: metadata.indexGranularity,
          };
        }
        const missingColumns = selected.filter((name) => !part.columns.includes(storageNames.get(name) ?? name));
        const direct = missingColumns.length === 0 && virtualContext === undefined &&
          selected.every((name) => definitions.get(name)?.defaultKind !== 'ALIAS');

        const granuleCount = Math.ceil(part.rows / metadata.indexGranularity);
        const selectedGranules = await this.selectPartGranules(
          partPath, part, metadata, granuleCount, primaryKeyPredicate, minMaxIndexPredicates,
        );
        if (selectedGranules.length === 0) continue;

        const markFiles = new Map<string, readonly ColumnMark[]>();
        const columnSizes = new Map<string, number>();
        const columnFiles = new Map<string, StoredFile>();
        const nullFiles = new Map<string, StoredFile>();
        try {
          for (const name of selected) {
            const definition = definitions.get(name);
            if (definition === undefined) throw new Error(`Unknown column ${name} in ${database}.${table}`);
            const storageName = storageNames.get(name) ?? name;
            if (!part.columns.includes(storageName)) continue;
            const nativeLayout = part.formatVersion === 5;
            const marksPath = nativeLayout
              ? join(partPath, `${storageName}.mrk`)
              : join(partPath, 'marks', `${storageName}.mrk`);
            const dataPath = nativeLayout
              ? join(partPath, `${storageName}.bin`)
              : join(partPath, 'columns', `${storageName}.bin`);
            const markData = await this.files.read(marksPath);
            const file = await this.files.open(dataPath);
            columnFiles.set(name, file);
            const fileSize = file.size;
            const marks = nativeLayout
              ? validateNativeColumnMarks(markData, granuleCount, metadata.indexGranularity, part.rows, fileSize)
              : validateColumnMarks(
                JSON.parse(markData.toString('utf8')) as unknown,
                granuleCount,
                metadata.indexGranularity,
                part.rows,
                fileSize,
              );
            markFiles.set(name, marks);
            columnSizes.set(name, fileSize);
            if (isNullableDataType(simpleAggregateFunctionInfo(definition.type)?.argumentType ?? definition.type)) {
              const nullFile = await this.files.open(join(partPath, nativeLayout ? `${storageName}.null.bin` : `columns/${storageName}.null.bin`));
              nullFiles.set(name, nullFile);
              if (nullFile.size !== part.rows) {
                throw new Error(`Part ${part.name} has an invalid null map for ${name}`);
              }
            }
          }

          for (const granule of selectedGranules) {
            const rowStart = granule * metadata.indexGranularity;
            const rowCount = Math.min(metadata.indexGranularity, part.rows - rowStart);
            let bytesRead = 0;
            const decoded = new Map<string, readonly ColumnValue[]>();
            const readGranuleColumn = async (name: string): Promise<readonly ColumnValue[]> => {
              const definition = definitions.get(name);
              const storageName = storageNames.get(name) ?? name;
              if (definition !== undefined && !part.columns.includes(storageName)) {
                return Array.from({ length: rowCount }, () => defaultValueForType(definition.type));
              }
              const marks = markFiles.get(name);
              const fileSize = columnSizes.get(name);
              const file = columnFiles.get(name);
              const nullFile = nullFiles.get(name);
              const startMark = marks?.[granule];
              if (definition === undefined || marks === undefined || fileSize === undefined || file === undefined || startMark === undefined) {
                throw new Error(`Part ${part.name} is missing storage metadata for ${name}`);
              }
              const endMark = marks[granule + 1];
              const endOffset = endMark?.offset ?? fileSize;
              const data = await file.read(startMark.offset, endOffset);
              bytesRead += data.byteLength;
              const nullMap = nullFile === undefined
                ? undefined
                : await nullFile.read(rowStart, rowStart + rowCount);
              if (nullMap !== undefined) bytesRead += nullMap.byteLength;
              const storageFormat: ColumnStorageFormat = part.formatVersion === 1
                ? 'legacy'
                : part.formatVersion === 5
                  ? 'native'
                  : 'clickhouse';
              return decodeColumn(definition.type, data, rowCount, nullMap, definition.codec, storageFormat);
            };
            // An absent selection means the whole granule. Most scans never need a row index.
            let rowIndexes: number[] | undefined;
            if (!includeDeleted && deleteMask !== undefined) {
              rowIndexes = [];
              for (let i = 0; i < rowCount; i += 1) {
                if (!isRowMasked(deleteMask, rowStart + i)) rowIndexes.push(i);
              }
            }
            if (rowIndexes?.length === 0) {
              onScan?.(rowCount, bytesRead);
              continue;
            }
            if (earlyReadFilter !== undefined) {
              const earlyPhysical = earlyReadFilter.columns.filter((name) => !virtualNames.has(name as PartVirtualColumn));
              const earlyReadColumns = this.defaultColumnResolver?.columnsToRead(
                columns,
                earlyPhysical,
              ) ?? earlyPhysical;
              for (const name of earlyReadColumns) {
                decoded.set(name, await readGranuleColumn(name));
              }
              // Missing defaults, aliases and virtual columns need the same resolution as the output rows.
              const bound = direct ? earlyReadFilter.bindColumns?.(decoded) : undefined;
              rowIndexes = filterOffsets(rowCount, rowIndexes, bound ?? ((rowIndex) => {
                const row: Record<string, ColumnValue> = {};
                for (const [name, values] of decoded) {
                  const value = values[rowIndex];
                  if (value === undefined) {
                    throw new Error(`Part ${part.name} granule ${granule} is missing ${name} row ${rowIndex}`);
                  }
                  row[name] = value;
                }
                if (virtualContext !== undefined) {
                  for (const name of earlyReadFilter.columns) {
                    if (virtualNames.has(name as PartVirtualColumn)) {
                      row[name] = partVirtualValue(name as PartVirtualColumn, virtualContext, rowStart + rowIndex,
                        !isRowMasked(deleteMask, rowStart + rowIndex));
                    }
                  }
                }
                this.defaultColumnResolver?.resolve(columns, row, missingColumns);
                return earlyReadFilter.test(row);
              }));
              if (rowIndexes?.length === 0) {
                onScan?.(rowCount, bytesRead);
                continue;
              }
            }
            for (const name of selected) {
              if (decoded.has(name)) continue;
              decoded.set(name, await readGranuleColumn(name));
            }
            // Without computed columns the decoded columns are the answer, except for rows that were deleted or filtered.
            if (direct) {
              const selection = rowIndexes?.length === rowCount ? undefined : rowIndexes;
              const output = new Map<string, readonly ColumnValue[]>(outputNames.map((name) => {
                const values = decoded.get(name);
                if (values?.length !== rowCount) {
                  throw new Error(`Part ${part.name} granule ${granule} is missing rows of ${name}`);
                }
                return [name, selection === undefined ? values : mapPreservingFloatBits(selection, (rowIndex) => values[rowIndex]!)];
              }));
              onScan?.(rowCount, bytesRead);
              await control.rest();
              // DELETE needs physical offsets, but ordinary SELECTs only consume the columns.
              let offsets: number[] | undefined;
              yield {
                part: partName,
                partitionId: part.partitionId,
                granule,
                rowCount: selection?.length ?? rowCount,
                get rowOffsets() {
                  return offsets ??= selection === undefined ? consecutiveOffsets(rowStart, rowCount) : selection.map((i) => rowStart + i);
                },
                columns: output,
              };
              continue;
            }
            rowIndexes ??= consecutiveOffsets(0, rowCount);
            const outputRows = rowIndexes.map((rowIndex) => {
              const row: Record<string, ColumnValue> = {};
              for (const name of selected) {
                const value = decoded.get(name)?.[rowIndex];
                if (value === undefined) {
                  throw new Error(`Part ${part.name} granule ${granule} is missing ${name} row ${rowIndex}`);
                }
                row[name] = value;
              }
              this.defaultColumnResolver?.resolve(columns, row, missingColumns);
              if (virtualContext !== undefined) {
                for (const name of virtualNames) {
                  row[name] = partVirtualValue(name, virtualContext, rowStart + rowIndex, !isRowMasked(deleteMask, rowStart + rowIndex));
                }
              }
              return row;
            });
            const output = new Map<string, readonly ColumnValue[]>(outputNames.map((name) => [
              name,
              mapPreservingFloatBits(outputRows, (row) => {
                const value = row[name];
                if (value === undefined) {
                  throw new Error(`Part ${part.name} granule ${granule} is missing ${name} row`);
                }
                return value;
              }),
            ]));
            onScan?.(rowCount, bytesRead);
            await control.rest();
            yield {
              part: partName,
              partitionId: part.partitionId,
              granule,
              rowCount: outputRows.length,
              rowOffsets: rowIndexes.map((rowIndex) => rowStart + rowIndex),
              columns: output,
            };
          }
        } finally {
          await Promise.all([
            ...[...columnFiles.values()].map((file) => file.close()),
            ...[...nullFiles.values()].map((file) => file.close()),
          ]);
        }
      }
    } finally {
      await this.releaseReader(key);
    }
  }

  private async allocateInsertedPartIdentity(database: string, table: string): Promise<PartIdentity> {
    const sequence = await this.reservePartSequence(database, table, 1, 0);
    const block = sequence.blockNumbers[0];
    if (block === undefined) throw new Error('Could not reserve a MergeTree block number');
    return { minBlockNumber: block, maxBlockNumber: block, level: 0, dataVersion: 0 };
  }

  private async allocateRewrittenPartIdentity(
    database: string,
    table: string,
    part: PartMetadata,
    existingVersion?: number,
  ): Promise<PartIdentity> {
    const identity = partIdentityFromMetadata(part);
    if (identity === undefined) {
      const inserted = await this.allocateInsertedPartIdentity(database, table);
      return existingVersion === undefined ? inserted : { ...inserted, dataVersion: existingVersion };
    }
    if (existingVersion !== undefined) return { ...identity, dataVersion: existingVersion };
    const sequence = await this.reservePartSequence(database, table, 0, 1);
    const dataVersion = sequence.dataVersions[0];
    if (dataVersion === undefined) throw new Error('Could not reserve a MergeTree data version');
    return { ...identity, dataVersion };
  }

  private async allocateMergedPartIdentity(
    database: string,
    table: string,
    partNames: readonly string[],
    columns: readonly ColumnDefinition[],
  ): Promise<{ readonly identity: PartIdentity; readonly appliedMutationCutoff: number }> {
    const parts = await Promise.all(partNames.map(async (partName) => {
      const partPath = join(this.tablePath(database, table), partName);
      return this.partMetadataAt(join(partPath, 'part.json'), partName);
    }));
    const appliedMutationCutoff = parts.reduce((minimum, part) => Math.min(minimum, part.appliedMutationCutoff ?? 0),
      parts.length === 0 ? 0 : Number.MAX_SAFE_INTEGER);
    const identities = parts.map(partIdentityFromMetadata);
    if (identities.length === 0 || identities.some((identity) => identity === undefined)) {
      return { identity: await this.allocateInsertedPartIdentity(database, table), appliedMutationCutoff };
    }
    const known = identities as PartIdentity[];
    const range = known.reduce((current, identity) => ({
      minBlockNumber: Math.min(current.minBlockNumber, identity.minBlockNumber),
      maxBlockNumber: Math.max(current.maxBlockNumber, identity.maxBlockNumber),
      level: Math.max(current.level, identity.level),
      dataVersion: Math.max(current.dataVersion, identity.dataVersion),
    }), known[0]!);
    return { identity: {
      minBlockNumber: range.minBlockNumber,
      maxBlockNumber: range.maxBlockNumber,
      level: range.level + 1,
      dataVersion: range.dataVersion,
    }, appliedMutationCutoff };
  }

  private async reservePartSequence(
    database: string,
    table: string,
    blockCount: number,
    dataVersionCount: number,
  ): Promise<{ readonly blockNumbers: readonly number[]; readonly dataVersions: readonly number[] }> {
    if (
      !Number.isSafeInteger(blockCount) || blockCount < 0 ||
      !Number.isSafeInteger(dataVersionCount) || dataVersionCount < 0
    ) {
      throw new Error('MergeTree sequence reservation counts must be non-negative integers');
    }
    const metadata = await this.describeTable(database, table);
    if (metadata.engine === 'ReplicatedMergeTree') {
      const hooks = this.replicatedTableHooks;
      if (hooks === undefined) throw withoutKeeper();
      const numbers = async (count: number, next: () => Promise<number>): Promise<readonly number[]> => {
        const result: number[] = [];
        while (result.length < count) result.push(await next());
        return result;
      };
      return {
        blockNumbers: await numbers(blockCount, () => hooks.allocateBlockNumber(metadata, '')),
        dataVersions: await numbers(dataVersionCount, () => hooks.allocateDataVersion(metadata)),
      };
    }
    const tablePath = this.tablePath(database, table);
    const sequencePath = join(tablePath, 'part_sequence.json');
    let nextBlockNumber = 1;
    let nextDataVersion = 1;
    try {
      const sequence = JSON.parse(await this.files.text(sequencePath)) as Partial<PartSequenceMetadata>;
      if (
        sequence.formatVersion !== 1 ||
        !Number.isSafeInteger(sequence.nextBlockNumber) || sequence.nextBlockNumber! < 1 ||
        !Number.isSafeInteger(sequence.nextDataVersion) || sequence.nextDataVersion! < 1
      ) {
        throw new Error(`Invalid part sequence metadata for ${database}.${table}`);
      }
      nextBlockNumber = sequence.nextBlockNumber!;
      nextDataVersion = sequence.nextDataVersion!;
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
      const entries = await readdir(tablePath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const identity = parsePartNameIdentity(entry.name);
        if (identity === undefined) continue;
        nextBlockNumber = Math.max(nextBlockNumber, identity.maxBlockNumber + 1);
        nextDataVersion = Math.max(nextDataVersion, identity.dataVersion + 1);
      }
    }
    const nextNumber = Math.max(nextBlockNumber, nextDataVersion);
    const blockNumbers = Array.from({ length: blockCount }, (_unused, index) => nextNumber + index);
    const dataVersions = Array.from({ length: dataVersionCount }, (_unused, index) => nextNumber + blockCount + index);
    const next = {
      formatVersion: 1 as const,
      nextBlockNumber: nextNumber + blockCount + dataVersionCount,
      nextDataVersion: nextNumber + blockCount + dataVersionCount,
    };
    if (
      !Number.isSafeInteger(next.nextBlockNumber) ||
      !Number.isSafeInteger(next.nextDataVersion)
    ) {
      throw new Error('MergeTree part sequence exceeded the safe integer range');
    }
    await writeJsonAtomic(sequencePath, next);
    return { blockNumbers, dataVersions };
  }

  private async selectPartGranules(
    partPath: string,
    part: PartMetadata,
    metadata: TableMetadata,
    granuleCount: number,
    primaryKeyPredicate?: PrimaryKeyCondition,
    minMaxIndexPredicates?: readonly MinMaxIndexCondition[],
  ): Promise<number[]> {
    let keys: Promise<ColumnValue[] | undefined> | undefined;
    const loadKeys = (): Promise<ColumnValue[] | undefined> => keys ??= (part.formatVersion === 5
      ? this.files.read(join(partPath, 'primary.idx')).then((data) => decodeNativePrimaryIndex(data, metadata, granuleCount))
      : this.files.text(join(partPath, 'primary.idx')).then((data) => {
        const parsed: unknown = JSON.parse(data, bigintJsonReviver);
        if (hasLegacyNonFinitePrimaryKey(parsed, metadata)) return undefined;
        return validatePrimaryIndex(parsed, granuleCount, metadata.indexGranularity, metadata.primaryKey.length);
      })).then((entries) => entries?.map((entry) => entry.key[0]!));
    const select = async (condition: PrimaryKeyCondition): Promise<number[]> => {
      if (condition.operator === 'IN') {
        const column = metadata.columns.find((candidate) => candidate.name === metadata.primaryKey[0]);
        if (column === undefined || condition.column !== column.name) return allGranules(granuleCount);
        const base = baseDataType(column.type);
        const integer = integerTypeInfo(base) !== undefined;
        if ((!integer && base !== 'String') || condition.values.some((value) =>
          integer ? typeof value === 'string' || integerIndexValue(value) === undefined : typeof value !== 'string')) {
          return allGranules(granuleCount);
        }
        const distinct = new Map<string, string | number | bigint>();
        for (const value of condition.values) distinct.set(integer ? String(integerIndexValue(value)) : String(value), value);
        const selected = new Set<number>();
        for (const value of distinct.values()) {
          const granules = await this.selectGranules(part, metadata, { column: column.name, operator: '=', value }, granuleCount, loadKeys);
          for (const granule of granules) selected.add(granule);
          if (selected.size === granuleCount) break;
        }
        return [...selected].sort((left, right) => left - right);
      }
      if (!('left' in condition)) return this.selectGranules(part, metadata, condition, granuleCount, loadKeys);
      const left = await select(condition.left);
      if ((condition.operator === 'AND' && left.length === 0) ||
          (condition.operator === 'OR' && left.length === granuleCount)) {
        return left;
      }
      const right = await select(condition.right);
      return combineGranules(left, right, condition.operator);
    };
    let selected = primaryKeyPredicate === undefined ? allGranules(granuleCount) : await select(primaryKeyPredicate);
    if (minMaxIndexPredicates !== undefined && minMaxIndexPredicates.length > 0 && selected.length > 0) {
      selected = await this.selectMinMaxIndexGranules(partPath, metadata, minMaxIndexPredicates, granuleCount, selected);
    }
    return selected;
  }

  private async selectGranules(
    part: PartMetadata,
    table: TableMetadata,
    predicate: PrimaryKeyPredicate,
    granuleCount: number,
    loadKeys: () => Promise<ColumnValue[] | undefined>,
  ): Promise<number[]> {
    const leadingKey = table.primaryKey[0];
    if (leadingKey === undefined || leadingKey !== predicate.column) return allGranules(granuleCount);
    const keyColumn = table.columns.find((column) => column.name === leadingKey);
    if (keyColumn === undefined) throw new Error(`Missing primary key column ${leadingKey}`);
    const base = baseDataType(keyColumn.type);
    if ((base === 'Float32' || base === 'Float64' || base === 'BFloat16') &&
        (part.primaryKeyFloatOrder?.column !== (keyColumn.storageName ?? keyColumn.name) ||
         part.primaryKeyFloatOrder.type !== keyColumn.type)) return allGranules(granuleCount);

    const value = primaryIndexPredicateValue(keyColumn.type, predicate.value);
    if (value === undefined) return allGranules(granuleCount);
    const maximum = part.primaryKeyMax;
    if (maximum !== undefined && maximum.column === (keyColumn.storageName ?? keyColumn.name) &&
        maximum.type === keyColumn.type) {
      const limit = BigInt(maximum.value);
      const target = integerIndexValue(predicate.value);
      if (target !== undefined && (
        (predicate.operator === '=' || predicate.operator === '>=') && limit < target ||
        predicate.operator === '>' && limit <= target
      )) return [];
    }

    const keys = await loadKeys();
    if (keys === undefined) return allGranules(granuleCount);
    const lower = bound(keys, value, false);
    const upper = bound(keys, value, true);
    let start: number;
    let end: number;

    switch (predicate.operator) {
      case '=':
        start = Math.max(0, lower - 1);
        end = upper;
        if (lower === keys.length) start = Math.max(0, keys.length - 1);
        break;
      case '<':
        start = 0;
        end = lower;
        break;
      case '<=':
        start = 0;
        end = upper;
        break;
      case '>':
        start = Math.max(0, upper - 1);
        end = keys.length;
        break;
      case '>=':
        start = Math.max(0, lower - 1);
        end = keys.length;
        break;
    }

    start = Math.min(start, granuleCount);
    end = Math.min(end, granuleCount);
    if (end <= start) return [];
    return Array.from({ length: end - start }, (_, offset) => start + offset);
  }

  private async selectMinMaxIndexGranules(
    partPath: string,
    table: TableMetadata,
    predicates: readonly MinMaxIndexCondition[],
    granuleCount: number,
    candidates: readonly number[],
  ): Promise<number[]> {
    let selected = [...candidates];
    for (const predicate of predicates) {
      if (selected.length === 0) return selected;
      if (predicate.operator === 'OR') {
        const matches = new Set<number>();
        for (const alternative of predicate.alternatives) {
          for (const granule of await this.selectMinMaxIndexGranules(
            partPath, table, alternative, granuleCount, selected,
          )) matches.add(granule);
        }
        selected = selected.filter((granule) => matches.has(granule));
        continue;
      }
      for (const index of table.skipIndexes.filter((candidate) => candidate.column === predicate.column)) {
        if (selected.length === 0) return selected;
        if ('tokens' in predicate) {
          if (predicate.indexName !== undefined && predicate.indexName !== index.name) continue;
          if (index.textBloom !== undefined) {
            let rawIndex: string;
            try {
              rawIndex = await this.files.text(minMaxIndexPath(partPath, index.name));
            } catch (error) {
              if (isNodeError(error) && error.code === 'ENOENT') continue;
              throw error;
            }
            const entries = validateMembershipIndexEntries(JSON.parse(rawIndex) as unknown, granuleCount, index);
            const seed = index.textBloom.seed;
            selected = selected.filter((granule) => {
              const entry = entries[Math.floor(granule / index.granularity)];
              if (entry === undefined || !('bloom' in entry)) throw new Error('Invalid text Bloom entry ' + index.name);
              if (entry.bloom === null) return true;
              const matches = (token: string): boolean => bloomIndexMayContain(entry.bloom!, token, seed);
              return predicate.tokens.length > 0 && (predicate.operator === 'TEXT_ALL'
                ? predicate.tokens.every(matches) : predicate.tokens.some(matches));
            });
            continue;
          }
          if (index.type !== 'text') continue;
          let rawIndex: string;
          try {
            rawIndex = await this.files.text(minMaxIndexPath(partPath, index.name));
          } catch (error) {
            if (isNodeError(error) && error.code === 'ENOENT') continue;
            throw error;
          }
          const entries = validateTextIndexEntries(JSON.parse(rawIndex) as unknown, granuleCount, index, table.indexGranularity);
          const fingerprint = index.textTokenizer?.kind === 'japanese' ? this.japaneseTokenizer?.fingerprint() : undefined;
          selected = selected.filter((granule) => {
            const entry = entries[Math.floor(granule / index.granularity)];
            if (entry === undefined) throw new Error('Missing text index granule for ' + index.name);
            if (entry.postings === null || predicate.requiresValidUtf8 && entry.utf8Valid !== true ||
                index.textTokenizer?.kind === 'japanese' && (fingerprint === undefined || entry.tokenizerFingerprint !== fingerprint)) return true;
            const start = (granule - entry.granule) * table.indexGranularity;
            const end = start + table.indexGranularity;
            const lowerBound = (offsets: readonly number[], target: number): number => {
              let low = 0;
              let high = offsets.length;
              while (low < high) {
                const middle = Math.floor((low + high) / 2);
                if (offsets[middle]! < target) low = middle + 1;
                else high = middle;
              }
              return low;
            };
            if (predicate.tokens.length === 0) return false;
            const lists = predicate.tokens.map((token) => entry.postings![token]);
            if (predicate.operator === 'TEXT_ANY') {
              return lists.some((offsets) => {
                if (offsets === undefined) return false;
                const position = lowerBound(offsets, start);
                return position < offsets.length && offsets[position]! < end;
              });
            }
            if (lists.some((offsets) => offsets === undefined)) return false;
            const postings = lists as readonly (readonly number[])[];
            const shortest = postings.reduce((left, right) => left.length <= right.length ? left : right);
            for (let position = lowerBound(shortest, start); position < shortest.length && shortest[position]! < end; position++) {
              const row = shortest[position]!;
              if (postings.every((offsets) => offsets[lowerBound(offsets, row)] === row)) return true;
            }
            return false;
          });
          continue;
        }
        if (index.type === 'text') continue;
        if (index.textBloom !== undefined) {
          if (predicate.component !== undefined || !['=', 'IN', 'HAS'].includes(predicate.operator)) continue;
          const column = table.columns.find((candidate) => candidate.name === index.column);
          if (column === undefined || isArrayDataType(column.type) !== (predicate.operator === 'HAS')) continue;
          const literals = predicate.operator === 'IN' ? predicate.values :
            'value' in predicate ? [predicate.value] : [];
          if (literals.some((value) => typeof value !== 'string' && !(value instanceof Uint8Array))) continue;
          const inputs = literals.map(textBytes);
          if (inputs.some((input) => !isUtf8(input))) continue;
          const groups = inputs.map((input) => tokenizeText(input, index.textBloom!.tokenizer).map((token) => token.toString('hex')));
          if (groups.some((group) => group.length === 0)) continue;
          let rawIndex: string;
          try {
            rawIndex = await this.files.text(minMaxIndexPath(partPath, index.name));
          } catch (error) {
            if (isNodeError(error) && error.code === 'ENOENT') continue;
            throw error;
          }
          const entries = validateMembershipIndexEntries(JSON.parse(rawIndex) as unknown, granuleCount, index);
          const seed = index.textBloom.seed;
          selected = selected.filter((granule) => {
            const entry = entries[Math.floor(granule / index.granularity)];
            if (entry === undefined || !('bloom' in entry)) throw new Error('Invalid text Bloom entry ' + index.name);
            if (entry.bloom === null) return true;
            return groups.some((group) => group.every((token) => bloomIndexMayContain(entry.bloom!, token, seed)));
          });
          continue;
        }
        const operator = predicate.operator === 'IN' || predicate.operator === 'HAS' ? '=' : predicate.operator;
        if (index.type === 'bloom_filter' && operator !== '=') continue;
        const column = table.columns.find((candidate) => candidate.name === index.column);
        if (column === undefined) throw new Error(`Missing indexed column ${index.column}`);
        let type = column.type;
        let componentCount: number | undefined;
        if (isTupleDataType(type)) {
          if (predicate.component === undefined) continue;
          const fields = tupleFields(type);
          componentCount = fields.length;
          const field = fields[predicate.component];
          if (field === undefined) continue;
          type = field.type;
        } else if (predicate.component !== undefined) continue;
        if (isArrayDataType(type)) {
          if (predicate.operator !== 'HAS') continue;
          type = arrayElementDataType(type);
          if (isArrayDataType(type) || isTupleDataType(type)) continue;
        } else if (predicate.operator === 'HAS') continue;
        const base = baseDataType(type);
        const literals = predicate.operator === 'IN' ? predicate.values : [predicate.value];
        const values: ColumnValue[] = [];
        let valid = true;
        for (const literal of literals) {
          if (isExactNumericLiteral(literal)) {
            if (/[.eE]/.test(literal.text)) { valid = false; break; }
            const numeric = Number(literal.text);
            if ((base === 'BFloat16' && (!Number.isFinite(numeric) || roundBFloat16(numeric) !== numeric)) ||
                (base === 'Float32' && (!Number.isFinite(numeric) || Math.fround(numeric) !== numeric)) ||
                (base === 'Float64' && !Number.isSafeInteger(numeric))) { valid = false; break; }
          }
          try {
            values.push(normalizeValue(type, literal));
          } catch {
            valid = false;
            break;
          }
        }
        if (!valid) continue;
        let rawIndex: string;
        try {
          rawIndex = await this.files.text(minMaxIndexPath(partPath, index.name));
        } catch (error) {
          if (isNodeError(error) && error.code === 'ENOENT') continue;
          throw error;
        }
        let parsed: unknown = JSON.parse(rawIndex, bigintJsonReviver);
        if (componentCount !== undefined) {
          parsed = selectIndexComponent(parsed, predicate.component!, Math.ceil(granuleCount / index.granularity), index, componentCount);
        }
        if (index.type === 'set' || index.type === 'bloom_filter') {
          const entries = validateMembershipIndexEntries(parsed, granuleCount, index);
          const keys = values.map(skippingIndexValueKey);
          if (keys.some((key) => key === undefined)) continue;
          selected = selected.filter((granule) => {
            const entry = entries[Math.floor(granule / index.granularity)];
            if (entry === undefined) throw new Error(`Index ${index.name} is missing granule ${granule}`);
            if ('bloom' in entry) {
              return entry.bloom === null || keys.some((key) => bloomIndexMayContain(entry.bloom!, key!));
            }
            if (entry.values === null) return true;
            return entry.values.some((member) => values.some((value) => {
              const comparison = compareStorageValues(member, value);
              switch (operator) {
                case '=': return comparison === 0;
                case '<': return comparison < 0;
                case '<=': return comparison <= 0;
                case '>': return comparison > 0;
                case '>=': return comparison >= 0;
              }
            }));
          });
          continue;
        }
        if ((base === 'Float32' || base === 'Float64' || base === 'BFloat16') && Array.isArray(parsed) && parsed.some((entry: unknown) =>
          typeof entry === 'object' && entry !== null &&
          ((entry as { readonly min?: unknown }).min === null || (entry as { readonly max?: unknown }).max === null))) continue;
        const entries = validateMinMaxIndexEntries(parsed, granuleCount, index.granularity);
        selected = selected.filter((granule) => {
          const entry = entries[Math.floor(granule / index.granularity)];
          if (entry === undefined) throw new Error(`Minmax index ${index.name} is missing granule ${granule}`);
          if (!entry.hasValues) return false;
          if (!entry.canPrune) return true;
          if (entry.min === undefined || entry.max === undefined) throw new Error(`Minmax index ${index.name} is missing bounds`);
          return values.some((value) => {
            const minComparison = compareStorageValues(entry.min!, value);
            const maxComparison = compareStorageValues(entry.max!, value);
            switch (operator) {
              case '=': return minComparison <= 0 && maxComparison >= 0;
              case '<': return minComparison < 0;
              case '<=': return minComparison <= 0;
              case '>': return maxComparison > 0;
              case '>=': return maxComparison >= 0;
            }
          });
        });
      }
    }
    return selected;
  }

  /** Reads all rows of some active parts and says which parts are damaged. */
  async checkParts(table: TableName, selection: { readonly partitionId?: string; readonly part?: string }): Promise<readonly PartCheck[]> {
    const { database, name } = table;
    const metadata = await this.describeTable(database, name);
    const results: PartCheck[] = [];
    for (const part of await this.listActiveParts(database, name)) {
      if (selection.part !== undefined && part !== selection.part) continue;
      try {
        if (selection.partitionId !== undefined && (await this.readPartMetadata(metadata, part)).partitionId !== selection.partitionId) continue;
        for await (const _block of this.scanBlocks(database, name, undefined, undefined, undefined, undefined, undefined, undefined,
          true, undefined, new Set([part])));
        results.push({ part });
      } catch (error) {
        results.push({ part, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  }

  /** The ID of the partition with a value. */
  async partitionId(table: TableName, value: PartitionValue): Promise<string> {
    return partitionIdForDropValue(await this.describeTable(table.database, table.name), value);
  }

  /** The bytes of the columns of a part. Parts do not change, so they are only counted once. */
  private async partSize(path: string, { uuid, formatVersion, columns }: PartMetadata): Promise<number> {
    const known = uuid === undefined ? undefined : this.partSizes.get(uuid);
    if (known !== undefined) return known;
    let size = 0;
    for (const column of columns) size += (await statPath(join(path, formatVersion === 5 ? '' : 'columns', `${column}.bin`)))?.size ?? 0;
    if (this.partSizes.size >= MAX_KNOWN_PART_SIZES) this.partSizes.clear();
    if (uuid !== undefined) this.partSizes.set(uuid, size);
    return size;
  }

  /** Chooses the parts for a merge in the background. */
  private async chooseMerge(metadata: TableMetadata, parts: readonly string[]): Promise<readonly string[]> {
    const partitions = new Map<string, MergeCandidate[]>();
    // The files of a part do not change, unless the table does.
    const known = this.mergeCandidates.get(metadata);
    const current = new Map<string, MergeCandidate & { readonly partitionId: string }>();
    for (const name of parts) {
      let candidate = known?.get(name);
      if (candidate === undefined) {
        const part = await this.readPartMetadata(metadata, name);
        candidate = { name, partitionId: part.partitionId, rows: part.rows,
          bytes: await this.partSize(join(this.tablePath(metadata.database, metadata.name), name), part) };
      }
      current.set(name, candidate);
      const candidates = partitions.get(candidate.partitionId) ?? [];
      partitions.set(candidate.partitionId, candidates);
      candidates.push(candidate);
    }
    this.mergeCandidates.set(metadata, current);
    return selectMerge([...partitions.values()], {
      parts: this.mergeAfterParts, memory: memoryGuard.backgroundLimit, columns: metadata.columns.length,
    });
  }

  async mergeParts(
    database: string,
    table: string,
    final = false,
    expectedGeneration?: number,
    ttlOnly = false,
    options: MergeOptions = {},
  ): Promise<PartMetadata | undefined> {
    this.assertOpen();
    const key = tableKey(database, table);
    if (expectedGeneration !== undefined && (this.tableGenerations.get(key) ?? 0) !== expectedGeneration) {
      return undefined;
    }
    while ((this.tableMutations.get(key) ?? []).some((mutation) => mutation.finishedAt === undefined)) {
      if (expectedGeneration !== undefined) return undefined;
      if (this.volumeMergesStopped || this.actionStopped(key, 'MERGES')) throw new Error('Cancelled merging parts. (ABORTED)');
      const failure = this.tableMutations.get(key)?.find((mutation) => mutation.finishedAt === undefined)?.failure;
      if (failure !== undefined) throw new ClickHouseError('UNFINISHED', failure);
      await new Promise<void>((resolveWaiter) => setTimeout(resolveWaiter, 20));
    }
    this.assertTableAvailable(database, table);
    let position: number | undefined;
    const start = () => this.withTableLock(key, async (): Promise<PartMetadata | BackgroundMerge | 'busy' | undefined> => {
      if (expectedGeneration !== undefined && (this.tableGenerations.get(key) ?? 0) !== expectedGeneration) {
        return undefined;
      }
      this.assertTableAvailable(database, table);
      if ((this.tableMutations.get(key) ?? []).some((mutation) => mutation.finishedAt === undefined)) return undefined;
      const metadata = await this.describeTable(database, table);
      if (metadata.engine === 'Set' || metadata.engine === 'Dictionary' || metadata.engine === 'Merge' || metadata.engine === 'Null' || metadata.engine === 'Alias' || metadata.engine === 'GenerateRandom') {
        throw new Error('OPTIMIZE is not supported by ' + metadata.engine);
      }
      if (metadata.engine === 'Join') {
        if (final) throw new Error('FINAL cannot be specified when optimizing a Join table');
        return undefined;
      }
      const replicatedHooks = metadata.engine === 'ReplicatedMergeTree'
        ? this.replicatedTableHooks
        : undefined;
      if (metadata.engine === 'ReplicatedMergeTree' && replicatedHooks === undefined) {
        throw withoutKeeper();
      }
      const activeManifest = await this.readActivePartsManifest(database, table);
      const allParts = activeManifest === undefined
        ? await this.listActiveParts(database, table)
        : [...activeManifest.parts];
      const { partitionId: onlyPartition, deduplicateBy } = options;
      const isChosen = expectedGeneration !== undefined && !ttlOnly && !final;
      const currentParts: string[] = [];
      if (isChosen) currentParts.push(...await this.chooseMerge(metadata, allParts));
      else {
        for (const part of allParts) {
          if (onlyPartition === undefined || (await this.readPartMetadata(metadata, part)).partitionId === onlyPartition) currentParts.push(part);
        }
      }
      if (final && currentParts.length === 0) return undefined;
      if (this.actionStopped(key, 'MERGES') || expectedGeneration !== undefined && this.volumeMergesStopped) {
        if (expectedGeneration !== undefined) return undefined;
        throw new Error('Cancelled merging parts. (ABORTED)');
      }
      if (ttlOnly && this.actionStopped(key, 'TTL MERGES')) return undefined;
      const activeDeleteMasks = Object.fromEntries(Object.entries(activeManifest?.deleteMasks ?? {}).filter(([part]) => currentParts.includes(part)));
      const hasTableTtl = hasTtl(metadata) && !this.actionStopped(key, 'TTL MERGES');
      if (currentParts.length < 2 && !final && !ttlOnly) return undefined;
      if (replicatedHooks !== undefined && !await replicatedHooks.acquireMerge(metadata)) return 'busy';

      const replacedParts: string[] = [];
      const createdParts: PartMetadata[] = [];
      const ttlPartitions = new Set<string>();
      let mergePublishAttempted = false;
      const writeMergedParts = async (): Promise<void> => {
        const ttlEvaluationTime = Date.now();
        const groups = new Map<string, {
          readonly partitionId: string;
          readonly parts: Set<string>;
          readonly rows: Record<string, ColumnValue>[];
        }>();
        const tablePath = this.tablePath(database, table);
        for (const partName of Object.keys(activeDeleteMasks)) {
          const partPath = join(tablePath, partName);
          const part = await this.partMetadataAt(join(partPath, 'part.json'), partName);
          const groupKey = ttlOnly ? partName : part.partitionId;
          let group = groups.get(groupKey);
          if (group === undefined) {
            group = { partitionId: part.partitionId, parts: new Set(), rows: [] };
            groups.set(groupKey, group);
          }
          group.parts.add(partName);
        }
        const onlyParts = onlyPartition === undefined && !isChosen ? undefined : new Set(currentParts);
        for await (const block of this.scanBlocks(database, table, undefined, undefined, undefined, undefined, undefined, undefined,
          false, undefined, onlyParts)) {
          const groupKey = ttlOnly ? block.part : block.partitionId;
          let group = groups.get(groupKey);
          if (group === undefined) {
            group = { partitionId: block.partitionId, parts: new Set(), rows: [] };
            groups.set(groupKey, group);
          }
          group.parts.add(block.part);
          for (let rowIndex = 0; rowIndex < block.rowCount; rowIndex += 1) {
            const row: Record<string, ColumnValue> = {};
            for (const [name, values] of block.columns) {
              const value = values[rowIndex];
              if (value === undefined) {
                throw new Error(`Part ${block.part} granule ${block.granule} is missing ${name} row ${rowIndex}`);
              }
              row[name] = value;
            }
            if (this.defaultColumnResolver !== undefined) {
              const missingColumns = metadata.columns
                .filter((column) => column.defaultKind === 'ALIAS' || !Object.prototype.hasOwnProperty.call(row, column.name))
                .map((column) => column.name);
              this.defaultColumnResolver.resolve(metadata.columns, row, missingColumns);
            }
            group.rows.push(row);
          }
        }

        for (const group of groups.values()) {
          const partitionId = group.partitionId;
          const partitionParts = [...group.parts];
          const groupedTime = ttlOnly && partitionParts.length === 1 && groupTtls(metadata).length > 0
            ? groupedUntil(metadata, await this.readPartMetadata(metadata, partitionParts[0]!)) : undefined;
          const rowExpired = (row: Readonly<Record<string, ColumnValue>>): boolean =>
            (metadata.ttlRules ?? []).some((rule) =>
              this.tableTtlRuleEvaluator!.isExpired(rule, metadata.columns, row, ttlEvaluationTime),
            ) || groupedTime !== undefined && this.hasRowsToGroup(metadata, row, ttlEvaluationTime, groupedTime) || withoutExpiredValues(metadata, row, ttlEvaluationTime, this.columnTtlTools()) !== undefined;
          const wholePartExpiry = ttlOnly && metadata.ttlOnlyDropParts
            ? this.ttlExpiryForRows(metadata, group.rows, ttlEvaluationTime, groupedTime).allExpireAt : undefined;
          const ttlDue = ttlOnly && (this.ttlNextAllowed.get(key)?.get(partitionId) ?? 0) <= ttlEvaluationTime &&
            (metadata.ttlOnlyDropParts ? wholePartExpiry !== undefined && wholePartExpiry <= ttlEvaluationTime : group.rows.some(rowExpired));
          // As in ClickHouse, FINAL also writes the only part of a partition again.
          const shouldMerge = ttlOnly ? ttlDue : partitionParts.length >= 2 || final &&
            (options.skipMerged !== true || ((await this.readPartMetadata(metadata, partitionParts[0]!)).level ?? 0) === 0 || group.rows.some(rowExpired));
          if (!shouldMerge) continue;
          replacedParts.push(...partitionParts);
          if (ttlOnly) ttlPartitions.add(partitionId);
          const mergedRows = metadata.engine === 'ReplacingMergeTree'
            ? deduplicateReplacingRows(metadata, group.rows, options.cleanup)
            : metadata.engine === 'SummingMergeTree'
              ? sumSummingRows(metadata, group.rows, true)
              : metadata.engine === 'CollapsingMergeTree'
                ? collapseCollapsingRows(metadata, group.rows)
                : metadata.engine === 'VersionedCollapsingMergeTree'
                  ? collapseVersionedCollapsingRows(metadata, group.rows)
                  : metadata.engine === 'CoalescingMergeTree'
                    ? coalesceRows(metadata, group.rows)
                    : metadata.engine === 'AggregatingMergeTree'
                      ? aggregateRows(metadata, group.rows)
                    : group.rows;
          const ttlRules = this.actionStopped(key, 'TTL MERGES') ? [] : metadata.ttlRules ?? [];
          if (ttlRules.length > 0 && this.tableTtlRuleEvaluator === undefined) {
            throw new Error('A table TTL evaluator is required to merge a table with TTL rules');
          }
          let rows = ttlRules.length === 0
            ? mergedRows
            : mergedRows.filter((row) => !ttlRules.some((rule) =>
              this.tableTtlRuleEvaluator!.isExpired(rule, metadata.columns, row, ttlEvaluationTime),
            ));
          if (hasTableTtl) rows = this.groupTtlRows(metadata, rows, ttlEvaluationTime);
          if (hasTableTtl && hasColumnTtl(metadata)) {
            rows.forEach((row, index) => { rows[index] = withoutExpiredValues(metadata, row, ttlEvaluationTime, this.columnTtlTools()) ?? row; });
          }
          sortRows(rows, tableSortingKey(metadata));
          if (deduplicateBy !== undefined) rows = distinctRows(rows, deduplicateBy);
          if (rows.length === 0) continue;
          assignJsonPathLayouts(metadata.columns, rows, true);
          const { identity, appliedMutationCutoff } = await this.allocateMergedPartIdentity(
            database,
            table,
            [...group.parts],
            metadata.columns,
          );
          const mergedPart = await this.writePart(
            metadata,
            rows,
            partitionId,
            hasTableTtl ? { ...identity, ...groupedTtl(metadata, ttlEvaluationTime) } : identity,
            appliedMutationCutoff,
          );
          createdParts.push(mergedPart);
        }
      };
      const publish = async (activeParts: readonly string[]): Promise<PartMetadata | undefined> => {
        if (replacedParts.length === 0) return undefined;
        if (this.actionStopped(key, 'MERGES') || ttlOnly && this.actionStopped(key, 'TTL MERGES') ||
            expectedGeneration !== undefined && this.volumeMergesStopped) {
          throw new Error('Cancelled merging parts. (ABORTED)');
        }
        const ttlMerge = ttlOnly ? { partitions: [...ttlPartitions], time: Date.now() } : undefined;
        if (replicatedHooks !== undefined) {
          mergePublishAttempted = true;
          position = await replicatedHooks.publishMerge(metadata, replacedParts, createdParts, ttlMerge);
        }
        await this.writeActiveParts(database, table,
          [...activeParts.filter((part) => !replacedParts.includes(part)), ...createdParts.map((part) => part.name)]);
        if (ttlMerge !== undefined) this.recordTtlMergeTime(key, metadata, ttlMerge);
        return createdParts[0];
      };
      const giveUp = async (error: unknown): Promise<never> => {
        if (!mergePublishAttempted || error instanceof NotPublishedError) await this.removeParts(key, createdParts.map((part) => part.name));
        throw error;
      };
      if (isChosen && replicatedHooks === undefined) {
        const written = writeMergedParts();
        let finished: Promise<PartMetadata | undefined> | undefined;
        const merge: BackgroundMerge = {
          written: written.catch(() => {}),
          finish: () => finished ??= written.then(async () => publish(await this.listActiveParts(database, table))).catch(giveUp)
            .finally(() => { this.backgroundMerges.delete(key); }),
        };
        this.backgroundMerges.set(key, merge);
        return merge;
      }
      try {
        await writeMergedParts();
        return await publish(allParts);
      } catch (error) {
        return await giveUp(error);
      } finally {
        if (replicatedHooks !== undefined) await replicatedHooks.releaseMerge(metadata);
      }
    });
    let started = await start();
    // Another replica merges, or one has not caught up yet. A merge in the background tries it again later.
    for (const deadline = Date.now() + REPLICATED_OPTIMIZE_WAIT_MS; started === 'busy' && expectedGeneration === undefined && Date.now() < deadline;) {
      await delay(REPLICATED_OPTIMIZE_PAUSE_MS);
      currentQuery().check();
      started = await start();
    }
    if (started === undefined || started === 'busy') return undefined;
    if (!('finish' in started)) {
      const wait = this.replicaWait.getStore() ?? 1n;
      if (position !== undefined && wait >= 2n) {
        await this.replicatedTableHooks?.waitForPublishedMutation(await this.describeTable(database, table), position, wait === 3n);
      }
      return started;
    }
    await started.written;
    return this.withTableLock(key, started.finish, true);
  }

  async markRowsDeleted(
    database: string,
    table: string,
    predicate: (
      row: Readonly<Record<string, ColumnValue>>,
      metadata: TableMetadata,
    ) => boolean,
    virtualColumns: readonly string[] = [],
    preparedFor?: TableMetadata,
  ): Promise<RowMutationResult> {
    this.assertOpen();
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    const initialMetadata = preparedFor ?? await this.describeTable(database, table);
    if (isMemoryEngine(initialMetadata.engine) || initialMetadata.engine === 'Join' || initialMetadata.engine === 'Set' ||
        initialMetadata.engine === 'Distributed' || initialMetadata.engine === 'Merge' || initialMetadata.engine === 'Null' || initialMetadata.engine === 'Alias' || initialMetadata.engine === 'GenerateRandom' ||
        initialMetadata.engine === 'ReplicatedMergeTree') {
      throw new Error('Lightweight deletes require a standalone MergeTree table');
    }
    return this.withTableLock(key, async () => {
      this.assertTableAvailable(database, table);
      const metadata = await this.describeTable(database, table);
      if (!isSameDefinition(metadata, initialMetadata)) throw new TableChangedError(database, table, 'DELETE');
      const activeManifest = await this.readActivePartsManifest(database, table);
      const activeParts = activeManifest === undefined
        ? await this.listActiveParts(database, table)
        : [...activeManifest.parts];
      if (activeParts.length === 0) return { affectedRows: 0, partsRewritten: 0 };

      const deletedRowsByPart = new Map<string, number[]>();
      let affectedRows = 0;
      const columns = virtualColumns.length === 0 ? undefined : [...metadata.columns.map((column) => column.name), ...virtualColumns];
      for await (const block of this.scanBlocks(database, table, columns)) {
        if (block.rowOffsets.length !== block.rowCount) {
          throw new Error(`Part ${block.part} returned an invalid row offset list`);
        }
        for (let rowIndex = 0; rowIndex < block.rowCount; rowIndex += 1) {
          const row: Record<string, ColumnValue> = {};
          for (const [name, values] of block.columns) {
            const value = values[rowIndex];
            if (value === undefined) {
              throw new Error(`Part ${block.part} granule ${block.granule} is missing ${name} row ${rowIndex}`);
            }
            row[name] = value;
          }
          if (!predicate(row, metadata)) continue;
          const rowOffset = block.rowOffsets[rowIndex];
          if (rowOffset === undefined || !Number.isSafeInteger(rowOffset) || rowOffset < 0) {
            throw new Error(`Part ${block.part} returned an invalid row offset`);
          }
          const offsets = deletedRowsByPart.get(block.part) ?? [];
          offsets.push(rowOffset);
          deletedRowsByPart.set(block.part, offsets);
          affectedRows += 1;
        }
      }
      if (affectedRows === 0) return { affectedRows: 0, partsRewritten: 0 };

      const tablePath = this.tablePath(database, table);
      const deleteMaskUpdates: Record<string, string> = {};
      const createdMaskPaths: string[] = [];
      try {
        for (const [partName, rowOffsets] of deletedRowsByPart) {
          const partPath = join(tablePath, partName);
          const part = await this.partMetadataAt(join(partPath, 'part.json'), partName);
          const expectedBytes = Math.ceil(part.rows / 8);
          const previousMaskName = activeManifest?.deleteMasks?.[partName];
          const previousMask = previousMaskName === undefined
            ? undefined
            : await readFile(join(partPath, 'delete_masks', previousMaskName));
          if (previousMask !== undefined && previousMask.byteLength !== expectedBytes) {
            throw new Error(`Part ${partName} has an invalid delete mask`);
          }
          const mask = previousMask === undefined
            ? Buffer.alloc(expectedBytes)
            : Buffer.from(previousMask);
          for (const rowOffset of rowOffsets) {
            if (rowOffset >= part.rows) throw new Error(`Part ${partName} returned an out-of-range row offset`);
            const byteIndex = rowOffset >> 3;
            const byte = mask[byteIndex];
            if (byte === undefined) throw new Error(`Part ${partName} has an invalid delete mask`);
            mask[byteIndex] = byte | (1 << (rowOffset & 7));
          }

          const masksDirectory = join(partPath, 'delete_masks');
          await mkdir(masksDirectory, { recursive: true });
          const fileName = `mask-${randomUUID()}.bin`;
          const destination = join(masksDirectory, fileName);
          const temporaryPath = join(masksDirectory, `.tmp-${randomUUID()}`);
          try {
            await writeFile(temporaryPath, mask);
            await rename(temporaryPath, destination);
          } catch (error) {
            await rm(temporaryPath, { force: true });
            throw error;
          }
          createdMaskPaths.push(destination);
          deleteMaskUpdates[partName] = fileName;
        }
        await this.writeActiveParts(database, table, activeParts, undefined, deleteMaskUpdates);
      } catch (error) {
        await Promise.all(createdMaskPaths.map((path) => rm(path, { force: true })));
        throw error;
      }

      if (activeParts.length >= this.mergeAfterParts) this.scheduleMerge(database, table);
      return { affectedRows, partsRewritten: 0 };
    });
  }

  async mutateRows(
    database: string,
    table: string,
    mutate: (row: Readonly<Record<string, ColumnValue>>, metadata: TableMetadata) => RowMutationDecision,
    materialization?: MutationPartScope,
    virtualColumns: readonly string[] = [],
    assigned?: ReadonlySet<string>,
    preparedFor?: TableMetadata,
  ): Promise<RowMutationResult> {
    this.assertOpen();
    const control = currentQuery();
    const key = tableKey(database, table);
    this.assertTableAvailable(database, table);
    const initialMetadata = preparedFor ?? await this.describeTable(database, table);
    if (initialMetadata.engine === 'Set' || initialMetadata.engine === 'Dictionary' || initialMetadata.engine === 'Merge' || initialMetadata.engine === 'Null' || initialMetadata.engine === 'Alias' || initialMetadata.engine === 'GenerateRandom') {
      throw new Error(initialMetadata.engine + ' tables do not support mutations');
    }
    const replicatedHooks = initialMetadata.engine === 'ReplicatedMergeTree'
      ? this.replicatedTableHooks
      : undefined;
    if (initialMetadata.engine === 'ReplicatedMergeTree' && replicatedHooks === undefined) {
      throw withoutKeeper();
    }
    if (replicatedHooks !== undefined) await replicatedHooks.acquireMutation(initialMetadata);
    try {
      return await this.withTableLock(key, async () => {
        this.assertTableAvailable(database, table);
        if (materialization !== undefined && this.backgroundWorkPaused(key)) {
          throw new Error('Table mutation is paused');
        }
        if (materialization !== undefined) this.assertTableMutationActive(key, materialization.id);
        const metadata = await this.describeTable(database, table);
        if (!isSameDefinition(metadata, initialMetadata)) throw new TableChangedError(database, table, 'mutation');
        const jsonColumns = metadata.columns.filter((column) =>
          isJsonDataType(isNullableDataType(column.type) ? column.type.slice(9, -1) : column.type));
        if (isMemoryEngine(metadata.engine) || (metadata.engine === 'Join' && metadata.joinTable?.persistent === false)) {
          let affectedRows = 0;
          let changed = false;
          const updatedChunks: MemoryChunk[] = [];
          for (const chunk of this.memoryRows.get(key) ?? []) {
            let chunkChanged = false;
            const changedJsonColumns = new Set<string>();
            const updatedRows: Record<string, ColumnValue>[] = [];
            for (let rowIndex = 0; rowIndex < chunk.rows.length; rowIndex += 1) {
              if (control.tick()) await control.pause();
              const storedRow = chunk.rows[rowIndex];
              if (storedRow === undefined) throw new Error(`Memory chunk ${chunk.id} is missing row ${rowIndex}`);
              const row: Record<string, ColumnValue> = {};
              for (const column of metadata.columns) {
                row[column.name] = column.defaultKind !== 'ALIAS' &&
                  Object.prototype.hasOwnProperty.call(storedRow, column.name)
                  ? storedRow[column.name]!
                  : defaultValueForType(column.type);
              }
              const missingColumns = metadata.columns
                .filter((column) => column.defaultKind === 'ALIAS' ||
                  !Object.prototype.hasOwnProperty.call(storedRow, column.name))
                .map((column) => column.name);
              this.defaultColumnResolver?.resolve(metadata.columns, row, missingColumns);
              const decision = mutate(row, metadata);
              if (!decision.matched) {
                updatedRows.push(storedRow as Record<string, ColumnValue>);
                continue;
              }
              affectedRows += 1;
              if (decision.row === null) {
                chunkChanged = true;
                continue;
              }
              const updated = validateMutationRow(metadata.columns, decision.row, rowIndex);
              for (const column of jsonColumns) {
                if (row[column.name] !== updated[column.name]) changedJsonColumns.add(column.name);
              }
              const rowChanged = !rowsEqual(row, updated, metadata.columns);
              if (rowChanged) chunkChanged = true;
              updatedRows.push(rowChanged ? removeAliasValues(metadata.columns, updated) : storedRow as Record<string, ColumnValue>);
            }
            if (!chunkChanged) {
              updatedChunks.push(chunk);
              continue;
            }
            changed = true;
            assignJsonPathLayouts(jsonColumns.filter((column) => changedJsonColumns.has(column.name)), updatedRows, false, true);
            if (updatedRows.length > 0) updatedChunks.push({ id: randomUUID(), rows: updatedRows });
          }
          if (changed) {
            this.memoryRows.set(key, updatedChunks);
            if (metadata.engine === 'Join') this.invalidateJoinTable(key);
          }
          return { affectedRows, partsRewritten: 0 };
        }
        const manifest = materialization === undefined ? undefined : await this.readActivePartsManifest(database, table);
        if (materialization !== undefined && manifest?.completedTtlMutations?.includes(materialization.id)) {
          return { affectedRows: 0, partsRewritten: 0 };
        }
        if (materialization !== undefined && materialization.rowMutation === undefined && !hasTtl(metadata)) {
          throw new Error(`Cannot MATERIALIZE TTL as there is no TTL set for table ${database}.${table}`);
        }
        const allParts = await this.listActiveParts(database, table);
        const eligibleParts = materialization === undefined
          ? allParts
          : await this.tableMutationParts(database, table, materialization, materialization.inSteps && replicatedHooks === undefined ? 2 : undefined);
        const currentParts = !materialization?.inSteps ? eligibleParts :
          replicatedHooks === undefined ? eligibleParts.slice(0, 1) : await this.mutationBatch(metadata, eligibleParts);
        const lastMutationPart = currentParts.length === eligibleParts.length;
        if (materialization !== undefined) this.tableMutationRunning.set(key, { id: materialization.id, parts: currentParts });
        if (materialization?.finalizeOnly && eligibleParts.length > 0) return { affectedRows: 0, partsRewritten: 0 };
        if (currentParts.length === 0) {
          if (materialization !== undefined) {
            this.assertTableMutationActive(key, materialization.id);
            await this.writeActiveParts(database, table, allParts, undefined, undefined, materialization.id);
          }
          return { affectedRows: 0, partsRewritten: 0 };
        }

        const columns = virtualColumns.length === 0 ? undefined : [...metadata.columns.map((column) => column.name), ...virtualColumns];
        const readRows = async (partName: string): Promise<Record<string, ColumnValue>[]> => {
          const partRows: Record<string, ColumnValue>[] = [];
          for await (const block of this.scanBlocks(database, table, columns, undefined, undefined, undefined,
            undefined, undefined, false, undefined, new Set([partName]))) {
            const names = [...block.columns.keys()];
            const values = [...block.columns.values()];
            for (let rowIndex = 0; rowIndex < block.rowCount; rowIndex += 1) {
              const row: Record<string, ColumnValue> = {};
              for (let index = 0; index < names.length; index += 1) {
                const value = values[index]![rowIndex];
                if (value === undefined) {
                  throw new Error(`Part ${block.part} granule ${block.granule} is missing ${names[index]} row ${rowIndex}`);
                }
                row[names[index]!] = value;
              }
              partRows.push(row);
            }
          }
          return partRows;
        };

        let affectedRows = 0;
        const replacedParts: string[] = [];
        const createdParts: PartMetadata[] = [];
        const nextParts: string[] = [];
        let replicationPublishAttempted = false;
        let replicationLogSequence: number | undefined;
        let rewriteVersion: number | undefined = materialization?.cutoff;
        let replicatedVersion: number | undefined;
        try {
          for (const partName of currentParts) {
            if (materialization !== undefined) {
              this.assertTableMutationActive(key, materialization.id);
              const running = this.tableMutationRunning.get(key);
              if (running !== undefined) running.current = partName;
            }
            const partRows = await readRows(partName);
            const appliesTtl = materialization !== undefined && materialization.rowMutation === undefined;
            const groupsRows = appliesTtl && !metadata.materializeTtlRecalculateOnly && groupTtls(metadata).length > 0;
            const wholePartTtl = materialization !== undefined && materialization.rowMutation === undefined && metadata.ttlOnlyDropParts &&
              metadata.ttlRules?.length === 1 && metadata.ttlRules[0]?.condition === undefined && !hasColumnTtl(metadata);
            const dropWholePart = wholePartTtl && !metadata.materializeTtlRecalculateOnly && partRows.length > 0 &&
              partRows.every((row) => this.tableTtlRuleEvaluator!.isExpired(metadata.ttlRules![0]!, metadata.columns, row, Date.now()));
            let changed = materialization !== undefined;
            const changedJsonColumns = new Set<string>();
            const affectedBefore = affectedRows;
            let updatedRows: Record<string, ColumnValue>[] = [];
            for (let rowIndex = 0; rowIndex < partRows.length; rowIndex += 1) {
              if (control.tick()) await control.pause();
              const row = partRows[rowIndex];
              if (row === undefined) throw new Error(`Part ${partName} is missing row ${rowIndex}`);
              const decision: RowMutationDecision = wholePartTtl
                ? dropWholePart ? { matched: true, row: null } : { matched: false }
                : mutate(row, metadata);
              if (!decision.matched) {
                updatedRows.push(row);
                continue;
              }
              affectedRows += 1;
              if (decision.row === null) {
                changed = true;
                continue;
              }
              const updated = validateMutationRow(metadata.columns, decision.row, rowIndex);
              for (const column of jsonColumns) {
                if (row[column.name] !== updated[column.name]) changedJsonColumns.add(column.name);
              }
              if (!rowsEqual(row, updated, metadata.columns)) changed = true;
              updatedRows.push(updated);
            }
            const isUntouched = !appliesTtl && affectedRows === affectedBefore;
            // The TTL of columns changes nothing else in a part.
            const written = appliesTtl && !hasRowTtl(metadata)
              ? new Set(metadata.columns.flatMap((column) => column.ttlExpression === undefined ? [] : [column.name])) : assigned;
            const mutationTime = Date.now();
            if (groupsRows) {
              updatedRows = this.groupTtlRows(metadata, updatedRows, mutationTime)
                .map((row) => withoutExpiredValues(metadata, row, mutationTime, this.columnTtlTools()) ?? row);
            }

            if (!changed) {
              nextParts.push(partName);
              continue;
            }
            replacedParts.push(partName);
            const partPath = join(this.tablePath(database, table), partName);
            const partMetadata = await this.partMetadataAt(join(partPath, 'part.json'), partName);
            let identity: PartIdentity;
            if (replicatedHooks === undefined) {
              identity = await this.allocateRewrittenPartIdentity(database, table, partMetadata, rewriteVersion);
              rewriteVersion ??= identity.dataVersion;
            } else {
              let baseIdentity = partIdentityFromMetadata(partMetadata);
              if (baseIdentity === undefined) {
                const blockNumber = await replicatedHooks.allocateBlockNumber(metadata, partMetadata.partitionId);
                baseIdentity = {
                  minBlockNumber: blockNumber,
                  maxBlockNumber: blockNumber,
                  level: 0,
                  dataVersion: 0,
                };
              }
              replicatedVersion ??= await replicatedHooks.allocateDataVersion(metadata);
              identity = { ...baseIdentity, dataVersion: replicatedVersion };
            }
            if (partMetadata.groupedTtl !== undefined || groupsRows) {
              const groupedAgain = groupsRows ? groupedTtl(metadata, mutationTime).groupedTtl : undefined;
              // The new values of an UPDATE can let other rows expire.
              identity = { ...identity, groupedTtl: groupedAgain ?? (appliesTtl ||
                this.changesTtlTime(metadata, partRows, updatedRows, mutationTime) ? undefined : partMetadata.groupedTtl) };
            }
            if (updatedRows.length > 0) {
              const rowsByPartition = new Map<string, Record<string, ColumnValue>[]>();
              const partitionIdOf = partitionIdReader(metadata);
              for (const updatedRow of updatedRows) {
                const partitionId = partitionIdOf(updatedRow);
                const partitionRows = rowsByPartition.get(partitionId) ?? [];
                partitionRows.push(updatedRow);
                rowsByPartition.set(partitionId, partitionRows);
              }
              for (const [partitionId, partitionRows] of rowsByPartition) {
                sortRows(partitionRows, tableSortingKey(metadata));
                assignJsonPathLayouts(jsonColumns.filter((column) => changedJsonColumns.has(column.name)), partitionRows, false, true);
                const appliedMutationCutoff = Math.max(partMetadata.appliedMutationCutoff ?? 0, materialization?.cutoff ?? 0);
                const part = await this.writePart(metadata, partitionRows, partitionId, identity, appliedMutationCutoff,
                  isUntouched || written !== undefined ? this.columnsLeftOut(metadata, partMetadata, isUntouched ? new Set() : written!) : undefined);
                createdParts.push(part);
                nextParts.push(part.name);
              }
            }
          }
          if (replacedParts.length > 0) {
            if (materialization !== undefined && this.backgroundWorkPaused(key)) {
              throw new Error('Table mutation is paused');
            }
            if (materialization !== undefined) this.assertTableMutationActive(key, materialization.id);
            if (replicatedHooks !== undefined) {
              replicationPublishAttempted = true;
              const sequence = await replicatedHooks.publishMutation(metadata, replacedParts, createdParts, materialization?.id,
                lastMutationPart ? undefined : true);
              if (typeof sequence === 'number') replicationLogSequence = sequence;
            }
            await this.writeActiveParts(database, table,
              materialization === undefined ? nextParts : [...allParts.filter((part) => !currentParts.includes(part)), ...nextParts],
              undefined, undefined, lastMutationPart ? materialization?.id : undefined);
            if (metadata.engine === 'Join') this.invalidateJoinTable(key);
          }
        } catch (error) {
          if (!replicationPublishAttempted || error instanceof NotPublishedError) {
            await this.removeParts(key, createdParts.map((part) => part.name));
          }
          throw error;
        }

        return { affectedRows, partsRewritten: replacedParts.length,
          ...(replicationLogSequence === undefined ? {} : { replicationLogSequence }) };
      });
    } finally {
      if (replicatedHooks !== undefined) await replicatedHooks.releaseMutation(initialMetadata);
    }
  }

  private async writePart(
    metadata: TableMetadata,
    rows: readonly Readonly<Record<string, ColumnValue>>[],
    partitionId?: string,
    identity?: PartIdentity,
    appliedMutationCutoff?: number,
    omitted: ReadonlySet<string> = new Set(),
  ): Promise<PartMetadata> {
    if (rows.length === 0) throw new Error('Cannot write an empty part');
    const expectedPartitionId = partitionIdForRows(metadata, rows);
    if (partitionId !== undefined && partitionId !== expectedPartitionId) {
      throw new Error('Part rows do not match the requested partition');
    }
    if (metadata.deletedColumn !== undefined) {
      rows.forEach((row, rowIndex) => {
        const value = row[metadata.deletedColumn!];
        if (value !== 0 && value !== 1) {
          throw new Error(`ReplacingMergeTree deleted column must be 0 or 1 at row ${rowIndex}`);
        }
      });
    }
    if (metadata.signColumn !== undefined) {
      rows.forEach((row, rowIndex) => {
        const value = row[metadata.signColumn!];
        if (value !== 1 && value !== -1) {
          throw new Error(`CollapsingMergeTree sign column must be -1 or 1 at row ${rowIndex}`);
        }
      });
    }
    const id = randomUUID();
    const partIdentity = identity ?? await this.allocateInsertedPartIdentity(metadata.database, metadata.name);
    const partition = partitionInfoForRows(metadata, rows);
    const partName = formatPartName(partition.partitionName, partIdentity);
    const ttlCache = this.ttlCache(metadata);
    const ttlExpiry = ttlCache === undefined ? undefined : this.ttlExpiryForRows(metadata, rows, Date.now(), groupedUntil(metadata, partIdentity));
    const tablePath = this.tablePath(metadata.database, metadata.name);
    const temporaryPath = join(tablePath, `.tmp-${id}`);
    const partPath = join(tablePath, partName);
    const columnPath = join(temporaryPath, 'columns');
    const marksPath = join(temporaryPath, 'marks');
    const indexesPath = join(temporaryPath, 'indexes');
    const nativeLayout = canWriteNativePart(metadata);
    const nativeFiles = new Map<string, { readonly data: Buffer; readonly uncompressedData?: Buffer }>();
    const writes = new FileWrites();
    if (nativeLayout) {
      await makeDirectory(temporaryPath);
    } else {
      await makeDirectory(columnPath);
      await makeDirectory(marksPath);
      if (metadata.skipIndexes.length > 0) await makeDirectory(indexesPath);
    }

    try {
      const writtenColumns = metadata.columns.filter((column) => column.defaultKind !== 'ALIAS' && !omitted.has(column.name));
      const control = currentQuery();
      for (const column of writtenColumns) {
        await control.rest();
        const storageName = column.storageName ?? column.name;
        const values = mapPreservingFloatBits(rows, (row) => {
          const value = row[column.name];
          if (value === undefined) throw new Error(`Missing ${column.name} while writing part ${partName}`);
          return value;
        });
        const encoded = encodeColumn(
          column.type,
          values,
          metadata.indexGranularity,
          column.codec,
          nativeLayout ? 'native' : 'clickhouse',
          nativeLayout,
        );
        const dataName = `${storageName}.bin`;
        const marksName = `${storageName}.mrk`;
        const dataPath = nativeLayout ? join(temporaryPath, dataName) : join(columnPath, dataName);
        const marksPathForColumn = nativeLayout
          ? join(temporaryPath, marksName)
          : join(marksPath, marksName);
        await writes.add(dataPath, encoded.data);
        const markData = nativeLayout
          ? encodeNativeColumnMarks(encoded.marks)
          : Buffer.from(JSON.stringify(encoded.marks), 'utf8');
        await writes.add(marksPathForColumn, markData);
        if (nativeLayout) {
          nativeFiles.set(dataName, {
            data: encoded.data,
            uncompressedData: encoded.uncompressedData!,
          });
          nativeFiles.set(marksName, { data: markData });
        }
        if (encoded.nullMap !== undefined) {
          await writes.add(join(columnPath, `${storageName}.null.bin`), encoded.nullMap);
        }
      }

      for (const index of metadata.skipIndexes) {
        const values = mapPreservingFloatBits(rows, (row) => {
          const value = row[index.column];
          if (value === undefined) throw new Error(`Missing ${index.column} while writing minmax index ${index.name}`);
          return value;
        });
        const type = metadata.columns.find((column) => column.name === index.column)?.type;
        if (type === undefined) throw new Error(`Missing index column ${index.column}`);
        await writeMinMaxIndexFile(temporaryPath, index, values, metadata.indexGranularity, type,
          this.textIndexTransformer, this.japaneseTokenizer);
      }

      const primaryIndexPath = join(temporaryPath, 'primary.idx');
      const primaryIndex = nativeLayout
        ? encodeNativePrimaryIndex(metadata, rows)
        : Buffer.from(JSON.stringify(
          rows
            .filter((_, index) => index % metadata.indexGranularity === 0)
            .map((row, mark) => ({
              row: mark * metadata.indexGranularity,
              key: metadata.primaryKey.map((column) => row[column]),
            })),
          bigintJsonReplacer,
        ), 'utf8');
      await writes.add(primaryIndexPath, primaryIndex);
      if (nativeLayout) {
        nativeFiles.set('primary.idx', { data: primaryIndex });
        const columnsText = renderNativeColumnsFile(writtenColumns);
        const countText = Buffer.from(`${rows.length}\n`, 'utf8');
        const partitionData = Buffer.alloc(0);
        nativeFiles.set('columns.txt', { data: columnsText });
        nativeFiles.set('count.txt', { data: countText });
        nativeFiles.set('partition.dat', { data: partitionData });
        await writes.add(join(temporaryPath, 'columns.txt'), columnsText);
        await writes.add(join(temporaryPath, 'count.txt'), countText);
        await writes.add(join(temporaryPath, 'partition.dat'), partitionData);
      }

      const primaryKeyMax = integerPrimaryKeyMaximum(metadata, rows);
      const primaryKeyFloatOrder = orderedFloatPrimaryKey(metadata, rows);
      const partMetadata: PartMetadata = {
        formatVersion: nativeLayout ? 5 : 4,
        name: partName,
        uuid: id,
        rows: rows.length,
        createdAt: new Date().toISOString(),
        columns: writtenColumns.map((column) => column.storageName ?? column.name),
        partitionId: expectedPartitionId,
        partition: partition.partition,
        partitionName: partition.partitionName,
        minBlockNumber: partIdentity.minBlockNumber,
        maxBlockNumber: partIdentity.maxBlockNumber,
        level: partIdentity.level,
        dataVersion: partIdentity.dataVersion,
        ...(appliedMutationCutoff === undefined || appliedMutationCutoff === 0 ? {} : { appliedMutationCutoff }),
        ...(partIdentity.groupedTtl === undefined ? {} : { groupedTtl: partIdentity.groupedTtl }),
        ...(primaryKeyMax === undefined ? {} : { primaryKeyMax }),
        ...(primaryKeyFloatOrder === undefined ? {} : { primaryKeyFloatOrder }),
      };
      const partMetadataText = Buffer.from(JSON.stringify(partMetadata, bigintJsonReplacer), 'utf8');
      await writes.add(join(temporaryPath, 'part.json'), partMetadataText);
      if (nativeLayout) {
        nativeFiles.set('part.json', { data: partMetadataText });
        await writes.add(join(temporaryPath, 'checksums.txt'), renderNativeChecksums(nativeFiles));
      }
      await writes.finish();
      // A crash can have left a part that was never recorded as active.
      if (await isDirectory(partPath)) {
        if (await this.hasActivePart(metadata.database, metadata.name, partName)) {
          throw new Error(`Part ${partName} is already active`);
        }
        await rm(partPath, { recursive: true, force: true });
      }
      await renamePath(temporaryPath, partPath);
      ttlCache?.parts.set(partName, {
        partitionId: expectedPartitionId, expiresAt: ttlExpiry?.expiresAt, allExpireAt: ttlExpiry?.allExpireAt,
      });
      return partMetadata;
    } catch (error) {
      await writes.finish().catch(() => {});
      await rm(temporaryPath, { recursive: true, force: true });
      throw error;
    }
  }

  private async listActiveParts(database: string, table: string): Promise<string[]> {
    const tablePath = this.tablePath(database, table);
    const manifest = await this.readActivePartsManifest(database, table);
    if (manifest !== undefined) return [...manifest.parts];
    const entries = await readdir(tablePath, { withFileTypes: true });
    return sortPartNames(entries.filter((entry) => entry.isDirectory() && isValidPartName(entry.name)).map((entry) => entry.name));
  }

  private async readActivePartsManifest(
    database: string,
    table: string,
  ): Promise<ActivePartsMetadata | undefined> {
    const manifestPath = join(this.tablePath(database, table), 'active_parts.json');
    try {
      const data = await this.files.read(manifestPath);
      const known = this.activePartsManifests.get(manifestPath);
      if (known !== undefined && (known.data === data || known.data.equals(data))) return known.manifest;
      const manifest = JSON.parse(data.toString('utf8')) as {
        readonly formatVersion?: unknown;
        readonly parts?: unknown;
        readonly deduplicationKeys?: unknown;
        readonly deleteMasks?: unknown;
        readonly completedTtlMutations?: unknown;
      };
      if (manifest.formatVersion !== 1 || !Array.isArray(manifest.parts)) {
        throw new Error(`Invalid active parts manifest for ${database}.${table}`);
      }
      const parts = sortPartNames(manifest.parts.map((name) => {
        if (typeof name !== 'string' || !isValidPartName(name)) {
          throw new Error(`Invalid part name in ${database}.${table} manifest`);
        }
        return name;
      }));
      if (new Set(parts).size !== parts.length) {
        throw new Error(`Duplicate part name in ${database}.${table} manifest`);
      }
      if (manifest.deduplicationKeys !== undefined &&
          (!Array.isArray(manifest.deduplicationKeys) ||
           manifest.deduplicationKeys.some((key) => typeof key !== 'string' || parseInsert(key) === undefined))) {
        throw new Error(`Invalid deduplication history in ${database}.${table} manifest`);
      }
      if (manifest.completedTtlMutations !== undefined && (!Array.isArray(manifest.completedTtlMutations) ||
          manifest.completedTtlMutations.some((id) => typeof id !== 'string' || !/^mutation_\d+\.txt$/.test(id)) ||
          new Set(manifest.completedTtlMutations).size !== manifest.completedTtlMutations.length)) {
        throw new Error(`Invalid mutation receipts in ${database}.${table} manifest`);
      }
      let deleteMasks: Record<string, string> | undefined;
      if (manifest.deleteMasks !== undefined) {
        if (typeof manifest.deleteMasks !== 'object' || manifest.deleteMasks === null ||
            Array.isArray(manifest.deleteMasks)) {
          throw new Error(`Invalid delete masks in ${database}.${table} manifest`);
        }
        deleteMasks = {};
        const known = new Set(parts);
        for (const [partName, fileName] of Object.entries(manifest.deleteMasks)) {
          if (!known.has(partName) || !isValidDeleteMaskFileName(fileName)) {
            throw new Error(`Invalid delete mask reference in ${database}.${table} manifest`);
          }
          deleteMasks[partName] = fileName;
        }
      }
      const result: ActivePartsMetadata = deepFreeze({
        formatVersion: 1,
        parts,
        ...(manifest.deduplicationKeys === undefined
          ? {}
          : { deduplicationKeys: manifest.deduplicationKeys as string[] }),
        ...(deleteMasks === undefined || Object.keys(deleteMasks).length === 0 ? {} : { deleteMasks }),
        ...(manifest.completedTtlMutations === undefined ? {} : { completedTtlMutations: manifest.completedTtlMutations as string[] }),
      });
      this.keepManifest(manifestPath, data, result);
      return result;
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  private keepManifest(path: string, data: Buffer, manifest: ActivePartsMetadata): void {
    this.activePartsManifests.delete(path);
    this.activePartsManifests.set(path, { data, manifest });
    if (this.activePartsManifests.size > MAX_KNOWN_MANIFESTS) this.activePartsManifests.delete(this.activePartsManifests.keys().next().value!);
  }

  private async writeActiveParts(
    database: string,
    table: string,
    parts: readonly string[],
    inserts?: { readonly added?: readonly RememberedInsert[]; readonly window?: number; readonly forgotten?: ForgottenInserts },
    deleteMaskUpdates?: Readonly<Record<string, string>>,
    completedTableMutation?: string,
  ): Promise<void> {
    const previous = await this.readActivePartsManifest(database, table);
    let deduplicationKeys = [...(previous?.deduplicationKeys ?? [])];
    if (inserts?.forgotten !== undefined) deduplicationKeys = deduplicationKeys.filter((text) => !isForgotten(inserts.forgotten!, parseInsert(text)!));
    if (inserts?.added !== undefined) deduplicationKeys = [...deduplicationKeys, ...inserts.added.map(insertText)].slice(-inserts.window!);
    const activeParts = new Set(parts);
    const deactivatedParts = (previous?.parts ?? []).filter((part) => !activeParts.has(part));
    await this.markInactiveParts(database, table, deactivatedParts);
    const deleteMasks: Record<string, string> = {};
    for (const [partName, fileName] of Object.entries(previous?.deleteMasks ?? {})) {
      if (activeParts.has(partName)) deleteMasks[partName] = fileName;
    }
    for (const [partName, fileName] of Object.entries(deleteMaskUpdates ?? {})) {
      if (!activeParts.has(partName) || !isValidDeleteMaskFileName(fileName)) {
        throw new Error('Invalid local delete mask entry');
      }
      deleteMasks[partName] = fileName;
    }
    const manifest: ActivePartsMetadata = deepFreeze({
      formatVersion: 1,
      // The order of the parts is the order of their rows, also for engines that keep the last one.
      parts: sortPartNames(parts),
      ...(deduplicationKeys.length === 0 ? {} : { deduplicationKeys }),
      ...(Object.keys(deleteMasks).length === 0 ? {} : { deleteMasks }),
      ...((previous?.completedTtlMutations?.length ?? 0) === 0 && completedTableMutation === undefined ? {} : {
        completedTtlMutations: [...new Set([...(previous?.completedTtlMutations ?? []),
          ...(completedTableMutation === undefined ? [] : [completedTableMutation])])],
      }),
    });
    const manifestPath = join(this.tablePath(database, table), 'active_parts.json');
    const data = Buffer.from(JSON.stringify(manifest), 'utf8');
    await writeAtomic(manifestPath, data);
    this.keepManifest(manifestPath, data, manifest);
    await this.clearInactivePartMarkers(database, table, parts);
    if (this.ttlCaches.has(tableKey(database, table))) this.scheduleTtlCheck(database, table, 0);
  }

  private async releaseReader(key: string): Promise<void> {
    const readers = this.activeReaders.get(key) ?? 0;
    if (readers <= 1) {
      this.activeReaders.delete(key);
      const parts = this.deleteAfterReaders.get(key);
      try {
        if (parts !== undefined) {
          this.deleteAfterReaders.delete(key);
          // A close can start after the last reader leaves the map and before its deferred deletes finish.
          const cleanup = this.removeParts(key, [...parts]);
          this.backgroundTasks.add(cleanup);
          try { await cleanup; }
          finally { this.backgroundTasks.delete(cleanup); }
        }
      } finally {
        const waiters = this.readerWaiters.get(key) ?? [];
        this.readerWaiters.delete(key);
        for (const resolve of waiters) resolve();
      }
      return;
    }
    this.activeReaders.set(key, readers - 1);
  }

  private async acquireReader(key: string): Promise<void> {
    while (true) {
      if (this.closing) throw new ClickHouseError('ABORTED', 'The store is closing');
      if (this.alteringTables.has(key)) {
        await new Promise<void>((resolveWaiter) => {
          const waiters = this.alterWaiters.get(key) ?? [];
          waiters.push(resolveWaiter);
          this.alterWaiters.set(key, waiters);
        });
        continue;
      }
      this.activeReaders.set(key, (this.activeReaders.get(key) ?? 0) + 1);
      if (!this.alteringTables.has(key)) return;
      await this.releaseReader(key);
    }
  }

  private async deleteWhenReadersFinish(key: string, parts: readonly string[]): Promise<void> {
    if ((this.activeReaders.get(key) ?? 0) === 0) {
      await this.removeParts(key, parts);
      return;
    }
    const deferred = this.deleteAfterReaders.get(key) ?? new Set<string>();
    for (const part of parts) deferred.add(part);
    this.deleteAfterReaders.set(key, deferred);
  }

  private inactivePartMarkerPath(database: string, table: string, part: string): string {
    return join(this.tablePath(database, table), INACTIVE_PARTS_DIRECTORY, part);
  }

  private async markInactiveParts(database: string, table: string, parts: readonly string[]): Promise<void> {
    if (parts.length === 0) return;
    const directory = join(this.tablePath(database, table), INACTIVE_PARTS_DIRECTORY);
    await makeDirectory(directory);
    const markedAt = String(Date.now());
    for (const part of parts) {
      try {
        await writeData(this.inactivePartMarkerPath(database, table, part), markedAt, 'wx');
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') throw error;
      }
    }
    this.scheduleInactivePartCleanup(database, table, this.oldPartsLifetimeMs);
  }

  private async clearInactivePartMarkers(database: string, table: string, parts: readonly string[]): Promise<void> {
    let markers: readonly Dirent[];
    try {
      markers = await this.files.list(join(this.tablePath(database, table), INACTIVE_PARTS_DIRECTORY));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return;
      throw error;
    }
    if (markers.length === 0) return;
    const marked = new Set(markers.map((marker) => marker.name));
    await Promise.all(parts.filter((part) => marked.has(part))
      .map((part) => rm(this.inactivePartMarkerPath(database, table, part), { force: true })));
  }

  private scheduleInactivePartCleanup(
    database: string,
    table: string,
    delayMs: number,
  ): void {
    const key = tableKey(database, table);
    if (this.closing || this.actionStopped(key, 'CLEANUP')) return;
    const current = this.inactivePartCleanupTimers.get(key);
    if (current !== undefined) {
      if (delayMs !== 0) return;
      clearTimeout(current);
    }
    const timer = setTimeout(() => {
      this.inactivePartCleanupTimers.delete(key);
      this.inBackground(this.cleanupExpiredInactiveParts(database, table).catch((error: unknown) =>
        this.onBackgroundError(error),
      ));
    }, Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS));
    timer.unref();
    this.inactivePartCleanupTimers.set(key, timer);
  }

  private async cleanupExpiredInactiveParts(database: string, table: string): Promise<void> {
    const key = tableKey(database, table);
    let nextCleanupDelay: number | undefined;
    await this.withTableLock(key, async () => {
      if (this.actionStopped(key, 'CLEANUP')) return;
      const tablePath = this.tablePath(database, table);
      if (!await isDirectory(tablePath)) return;
      const directory = join(tablePath, INACTIVE_PARTS_DIRECTORY);
      let entries: Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isNodeError(error) && error.code === 'ENOENT') return;
        throw error;
      }
      const activeParts = new Set(await this.listActiveParts(database, table));
      const expiredParts: string[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !isValidPartName(entry.name)) continue;
        if (activeParts.has(entry.name)) {
          await rm(join(directory, entry.name), { force: true });
          continue;
        }
        let markedAt: number;
        try {
          markedAt = Number(await readFile(join(directory, entry.name), 'utf8'));
        } catch (error) {
          // The last reader has just removed the part.
          if (isNodeError(error) && error.code === 'ENOENT') continue;
          throw error;
        }
        if (!Number.isSafeInteger(markedAt) || markedAt < 0) {
          throw new Error(`Invalid inactive part timestamp for ${database}.${table}.${entry.name}`);
        }
        const remaining = this.oldPartsLifetimeMs - (Date.now() - markedAt);
        if (remaining <= 0) expiredParts.push(entry.name);
        else nextCleanupDelay = Math.min(nextCleanupDelay ?? remaining, remaining);
      }
      if (expiredParts.length > 0) await this.deleteWhenReadersFinish(key, expiredParts);
    }, true);
    if (nextCleanupDelay !== undefined) {
      this.scheduleInactivePartCleanup(database, table, nextCleanupDelay);
    }
  }

  private async removeParts(key: string, parts: readonly string[]): Promise<void> {
    const separator = key.indexOf('.');
    const database = key.slice(0, separator);
    const table = key.slice(separator + 1);
    await Promise.all(parts.map(async (part) => {
      await rm(join(this.tablePath(database, table), part), { recursive: true, force: true });
      await rm(this.inactivePartMarkerPath(database, table, part), { force: true });
      this.fetchedDefinitions.delete(`${key}/${part}`);
    }));
  }

  private async waitForReaders(key: string): Promise<void> {
    if ((this.activeReaders.get(key) ?? 0) === 0) return;
    await new Promise<void>((resolveWaiter) => {
      const waiters = this.readerWaiters.get(key) ?? [];
      waiters.push(resolveWaiter);
      this.readerWaiters.set(key, waiters);
    });
  }

  private ttlCache(metadata: TableMetadata): TtlTableCache | undefined {
    if (!hasTtl(metadata) || this.tableTtlRuleEvaluator?.expiresAt === undefined) {
      return undefined;
    }
    const key = tableKey(metadata.database, metadata.name);
    const signature = JSON.stringify([rowTtlText(metadata), metadata.columns]);
    const existing = this.ttlCaches.get(key);
    if (existing?.signature === signature) return existing;
    const cache: TtlTableCache = { signature, parts: new Map() };
    this.ttlCaches.set(key, cache);
    return cache;
  }

  private recordTtlMergeTime(key: string, metadata: TableMetadata, ttl: ReplicatedTtlMerge): void {
    const allowed = this.ttlNextAllowed.get(key) ?? new Map<string, number>();
    const next = ttl.time + (metadata.mergeWithTtlTimeout ?? DEFAULT_TTL_MERGE_TIMEOUT) * 1000;
    for (const partition of ttl.partitions) allowed.set(partition, Math.max(allowed.get(partition) ?? 0, next));
    this.ttlNextAllowed.set(key, allowed);
  }

  private async loadTableMutations(database: string, table: string): Promise<void> {
    let data: string;
    try {
      data = await this.files.text(join(this.tablePath(database, table), 'ttl_mutations.json'));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return;
      throw error;
    }
    const journal = JSON.parse(data) as { readonly formatVersion?: unknown; readonly mutations?: unknown };
    if (journal.formatVersion !== 1 || !Array.isArray(journal.mutations)) {
      throw new Error(`Invalid mutation journal for ${database}.${table}`);
    }
    const mutations = journal.mutations.map(validateTableMutation);
    if (new Set(mutations.map((mutation) => mutation.id)).size !== mutations.length) {
      throw new Error('Duplicate table mutation');
    }
    this.tableMutations.set(tableKey(database, table), mutations);
  }

  private async writeTableMutations(database: string, table: string, mutations: readonly TableMutation[]): Promise<void> {
    // Keep the original journal path so existing tables can recover their TTL mutations.
    await writeJsonAtomic(join(this.tablePath(database, table), 'ttl_mutations.json'), { formatVersion: 1, mutations });
  }

  private async tableMutationParts(
    database: string, table: string, mutation: MutationPartScope, limit = Infinity,
  ): Promise<string[]> {
    const metadata = await this.describeTable(database, table);
    const parts: string[] = [];
    for (const name of await this.listActiveParts(database, table)) {
      const part = await this.partMetadataAt(join(this.tablePath(database, table), name, 'part.json'), name);
      const identity = partIdentityFromMetadata(part);
      if (identity === undefined ? !mutation.legacyParts?.includes(name) : identity.maxBlockNumber >= mutation.cutoff) continue;
      if ((part.appliedMutationCutoff ?? 0) >= mutation.cutoff) continue;
      if (mutation.partitionId !== undefined && part.partitionId !== mutation.partitionId) continue;
      if (mutation.partitionName !== undefined && partitionInfoForPart(metadata, part).partitionName !== mutation.partitionName) continue;
      parts.push(name);
      if (parts.length >= limit) break;
    }
    return parts;
  }

  /** The parts of a replicated table that a mutation rewrites next. Every step has fixed costs in Keeper. */
  private async mutationBatch(metadata: TableMetadata, names: readonly string[]): Promise<readonly string[]> {
    let bytes = 0;
    for (const [index, name] of names.entries()) {
      const path = join(this.tablePath(metadata.database, metadata.name), name);
      const part = await this.partMetadataAt(join(path, 'part.json'), name);
      bytes += await this.partSize(path, part);
      if (index > 0 && bytes > MUTATION_BATCH_BYTES || index >= MUTATION_BATCH_PARTS) return names.slice(0, index);
    }
    return names;
  }

  private clearTableMutationTimer(key: string): void {
    const timer = this.tableMutationTimers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.tableMutationTimers.delete(key);
  }

  private forgetTableMutations(key: string): void {
    this.clearTableMutationTimer(key);
    this.tableMutations.delete(key);
  }

  private scheduleTableMutationForKey(key: string, delayMs = 0): void {
    const next = this.tableMutations.get(key)?.find((mutation) => mutation.finishedAt === undefined);
    if (!this.opened || this.tableTtlRuleEvaluator === undefined || this.backgroundWorkPaused(key) ||
        this.tableMutationRunning.has(key) ||
        this.tableMutationTimers.has(key) || next === undefined || this.cancelledTableMutations.get(key)?.has(next.id) ||
        (next.rowMutation !== undefined && this.tableMutationExecutor === undefined)) return;
    const timer = setTimeout(() => {
      this.tableMutationTimers.delete(key);
      if (this.backgroundWorkPaused(key)) return;
      const mutation = this.tableMutations.get(key)?.find((candidate) => candidate.finishedAt === undefined);
      if (mutation === undefined) return;
      this.tableMutationRunning.set(key, { id: mutation.id, parts: [] });
      this.inBackground(withSessionTimeZone(undefined, () => runInBackground(() => this.runTableMutation(key)))
        .catch((error: unknown) => this.onBackgroundError(error)));
    }, delayMs);
    timer.unref();
    this.tableMutationTimers.set(key, timer);
  }

  private async runTableMutation(key: string): Promise<void> {
    const separator = key.indexOf('.');
    const database = key.slice(0, separator);
    const table = key.slice(separator + 1);
    const generation = this.tableGenerations.get(key) ?? 0;
    const mutation = this.tableMutations.get(key)?.find((candidate) => candidate.finishedAt === undefined);
    let retryDelay = 0;
    try {
      if (mutation === undefined) return;
      while (!await this.hasCompletedTableMutation(database, table, mutation.id)) {
        this.assertTableMutationActive(key, mutation.id);
        const parts = await this.tableMutationParts(database, table, mutation, 1);
        this.tableMutationRunning.set(key, { id: mutation.id, parts });
        await this.mutatePart(database, table, { ...mutation, inSteps: true }, parts.length === 0).catch((error: unknown) => {
          // The next attempt uses the new definition.
          if (!(error instanceof TableChangedError)) throw error;
        });
      }
      await this.withTableLock(key, async () => {
        if ((this.tableGenerations.get(key) ?? 0) !== generation || !this.tableMutations.has(key)) return;
        const updated = (this.tableMutations.get(key) ?? []).map((candidate) => candidate.id === mutation.id
          ? { ...candidate, finishedAt: Date.now() } : candidate);
        await this.writeTableMutations(database, table, updated);
        this.tableMutations.set(key, updated);
      });
      this.replicatedTableHooks?.tableMutationFinished?.(database, table);
    } catch (error) {
      if (mutation !== undefined && !this.cancelledTableMutations.get(key)?.has(mutation.id) &&
          this.tableMutations.get(key)?.some((candidate) => candidate.id === mutation.id) &&
          (this.tableGenerations.get(key) ?? 0) === generation && this.tableMutations.has(key) &&
          !this.droppingTables.has(key) && !this.droppingDatabases.has(database) &&
          !this.backgroundWorkPaused(key)) {
        retryDelay = 5000;
        await this.withTableLock(key, async () => {
          const current = this.tableMutations.get(key);
          if (current === undefined || mutation === undefined) return;
          const updated = current.map((candidate) => candidate.id === mutation.id ? {
            ...candidate, failedAt: Date.now(),
            failedPart: this.tableMutationRunning.get(key)?.current ?? this.tableMutationRunning.get(key)?.parts[0] ?? '',
            failure: failureText(error),
          } : candidate);
          await this.writeTableMutations(database, table, updated);
          this.tableMutations.set(key, updated);
        });
      }
    } finally {
      this.tableMutationRunning.delete(key);
      this.scheduleTableMutationForKey(key, retryDelay);
      if (this.tableMutations.has(key) && (this.tableGenerations.get(key) ?? 0) === generation &&
          !(this.tableMutations.get(key) ?? []).some((candidate) => candidate.finishedAt === undefined)) {
        this.resumeMerges(database, table);
        this.scheduleTtlCheck(database, table, 0);
      }
    }
  }

  private async mutatePart(database: string, table: string, scope: MutationPartScope, isFinished: boolean): Promise<void> {
    if (isFinished) {
      await this.mutateRows(database, table, () => ({ matched: false }), { ...scope, finalizeOnly: true });
      return;
    }
    if (scope.rowMutation !== undefined) {
      if (this.tableMutationExecutor === undefined) throw new Error('Table mutation executor is unavailable');
      await this.tableMutationExecutor(database, table, scope, scope.rowMutation);
      return;
    }
    const now = Date.now();
    await this.mutateRows(database, table, (row, metadata) => {
      const expired = !metadata.materializeTtlRecalculateOnly && (metadata.ttlRules ?? []).some((rule) =>
        this.tableTtlRuleEvaluator!.isExpired(rule, metadata.columns, row, now));
      if (expired) return { matched: true, row: null };
      const updated = metadata.materializeTtlRecalculateOnly || groupTtls(metadata).length > 0 ? undefined :
        withoutExpiredValues(metadata, row, now, this.columnTtlTools());
      return updated === undefined ? { matched: false } : { matched: true, row: updated };
    }, scope);
  }

  /** Whether a row has expired for a rule with GROUP BY after the rows of its part have been grouped the last time. */
  private hasRowsToGroup(metadata: TableMetadata, row: Readonly<Record<string, ColumnValue>>, now: number, groupedTime: number): boolean {
    return groupTtls(metadata).some(({ expression }) => {
      const expiry = this.tableTtlRuleEvaluator?.expiresAt?.({ expression }, metadata.columns, row, now);
      return expiry !== undefined && expiry <= now && expiry > groupedTime;
    });
  }

  private changesTtlTime(metadata: TableMetadata, before: readonly Record<string, ColumnValue>[], after: readonly Record<string, ColumnValue>[], now: number): boolean {
    const times = (rows: readonly Record<string, ColumnValue>[]) => new Set(rows.map((row) => groupTtls(metadata)
      .map(({ expression }) => this.tableTtlRuleEvaluator?.expiresAt?.({ expression }, metadata.columns, row, now)).join()));
    const known = times(before);
    return [...times(after)].some((time) => !known.has(time));
  }

  private groupTtlRows(metadata: TableMetadata, rows: Record<string, ColumnValue>[], now: number): Record<string, ColumnValue>[] {
    if (groupTtls(metadata).length === 0) return rows;
    if (this.tableTtlRuleEvaluator?.group === undefined) throw new Error('A table TTL evaluator is required for TTL rules with GROUP BY');
    sortRows(rows, tableSortingKey(metadata));
    return this.tableTtlRuleEvaluator.group(metadata, rows, now);
  }

  private columnTtlTools(): ColumnTtlTools {
    if (this.tableTtlRuleEvaluator === undefined) throw new Error('A table TTL evaluator is required for columns with a TTL');
    return { evaluator: this.tableTtlRuleEvaluator, defaults: this.defaultColumnResolver, equal: columnValuesEqual, emptyValue: defaultValueForType };
  }

  private ttlExpiryForRows(
    metadata: TableMetadata,
    rows: readonly Readonly<Record<string, ColumnValue>>[],
    now: number,
    groupedTime = -Infinity,
  ): TtlExpiry {
    const expiresAt = this.tableTtlRuleEvaluator?.expiresAt;
    if (expiresAt === undefined) return { expiresAt: undefined, allExpireAt: undefined };
    return withSessionTimeZone(undefined, () => {
      let earliest: number | undefined;
      let latest: number | undefined;
      for (const input of rows) {
        const row = { ...input };
        if (this.defaultColumnResolver !== undefined) {
          const missing = metadata.columns
            .filter((column) => column.defaultKind === 'ALIAS' || !Object.prototype.hasOwnProperty.call(row, column.name))
            .map((column) => column.name);
          this.defaultColumnResolver.resolve(metadata.columns, row, missing);
        }
        let rowExpiry: number | undefined;
        for (const rule of metadata.ttlRules ?? []) {
          const expiry = expiresAt(rule, metadata.columns, row, now);
          if (expiry !== undefined) rowExpiry = Math.min(rowExpiry ?? expiry, expiry);
        }
        for (const { expression } of groupTtls(metadata)) {
          const expiry = expiresAt({ expression }, metadata.columns, row, now);
          if (expiry !== undefined && expiry > groupedTime) rowExpiry = Math.min(rowExpiry ?? expiry, expiry);
        }
        const valueExpiry = hasColumnTtl(metadata) ? firstValueExpiry(metadata, row, now, this.columnTtlTools()) : undefined;
        if (valueExpiry !== undefined) earliest = Math.min(earliest ?? valueExpiry, valueExpiry);
        if (rowExpiry === undefined) continue;
        earliest = Math.min(earliest ?? rowExpiry, rowExpiry);
        latest = Math.max(latest ?? rowExpiry, rowExpiry);
      }
      return { expiresAt: earliest, allExpireAt: latest };
    });
  }

  private initializeTtlScheduling(): void {
    void (async () => {
      for (const database of await this.listDatabases()) {
        for (const table of await this.listTables(database)) {
          const key = tableKey(database, table);
          if (this.droppingTables.has(key) || this.droppingDatabases.has(database)) continue;
          try {
            const metadata = await this.describeTable(database, table);
            if (this.ttlCache(metadata) !== undefined) this.scheduleTtlCheck(database, table, 0);
          } catch (error) {
            if (!this.droppingTables.has(key) && !this.droppingDatabases.has(database) &&
                await isDirectory(this.tablePath(database, table))) throw error;
          }
        }
      }
    })().catch((error: unknown) => this.onBackgroundError(error));
  }

  private clearTtlTimer(key: string): void {
    const current = this.ttlTimers.get(key);
    if (current !== undefined) clearTimeout(current.timer);
    this.ttlTimers.delete(key);
  }

  private forgetTtlState(key: string): void {
    this.clearTtlTimer(key);
    this.ttlCaches.delete(key);
    this.ttlNextAllowed.delete(key);
    this.ttlDirty.delete(key);
  }

  private scheduleTtlCheck(database: string, table: string, delayMs: number): void {
    const key = tableKey(database, table);
    if (!this.ttlCaches.has(key) || this.volumeMergesStopped ||
        this.actionStopped(key, 'MERGES') || this.actionStopped(key, 'TTL MERGES')) return;
    if (this.ttlRunning.has(key)) {
      this.ttlDirty.add(key);
      return;
    }
    const delay = Math.min(Math.max(0, delayMs), MAX_TIMER_DELAY_MS);
    const due = Date.now() + delay;
    const current = this.ttlTimers.get(key);
    if (current !== undefined && current.due <= due) return;
    this.clearTtlTimer(key);
    const timer = setTimeout(() => {
      this.ttlTimers.delete(key);
      const cache = this.ttlCaches.get(key);
      if (cache === undefined || this.volumeMergesStopped ||
          this.actionStopped(key, 'MERGES') || this.actionStopped(key, 'TTL MERGES')) return;
      const generation = this.tableGenerations.get(key) ?? 0;
      this.ttlRunning.add(key);
      let nextDelay: number | undefined;
      this.inBackground(withSessionTimeZone(undefined, () => this.checkTableTtl(database, table, cache, generation))
        .then((delay) => { nextDelay = delay; })
        .catch((error: unknown) => {
          if (this.ttlCaches.get(key) === cache && !this.droppingTables.has(key) &&
              !this.droppingDatabases.has(database) && !this.volumeMergesStopped &&
              !this.actionStopped(key, 'MERGES') && !this.actionStopped(key, 'TTL MERGES')) {
            this.onBackgroundError(error);
            nextDelay = 60_000;
          }
        })
        .finally(() => {
          this.ttlRunning.delete(key);
          const dirty = this.ttlDirty.delete(key);
          if (dirty || nextDelay !== undefined) this.scheduleTtlCheck(database, table, dirty ? 0 : nextDelay!);
        }));
    }, delay);
    timer.unref();
    this.ttlTimers.set(key, { timer, due });
  }

  private async checkTableTtl(
    database: string, table: string, cache: TtlTableCache, generation: number,
  ): Promise<number | undefined> {
    const key = tableKey(database, table);
    const metadata = await this.describeTable(database, table);
    const activeParts = new Set(await this.listActiveParts(database, table));
    for (const part of cache.parts.keys()) if (!activeParts.has(part)) cache.parts.delete(part);
    const unmaterialized = new Set(metadata.ttlUnmaterializedParts ?? []);
    const missing = new Set([...activeParts].filter((part) => !cache.parts.has(part) && !unmaterialized.has(part)));
    if (missing.size > 0) {
      const entries = new Map<string, TtlPartExpiry>();
      const now = Date.now();
      for await (const block of this.scanBlocks(database, table, undefined, undefined, undefined, undefined,
        undefined, undefined, false, undefined, missing)) {
        const rows: Record<string, ColumnValue>[] = [];
        for (let index = 0; index < block.rowCount; index++) {
          const row: Record<string, ColumnValue> = {};
          for (const [name, values] of block.columns) {
            const value = values[index];
            if (value === undefined) throw new Error(`Part ${block.part} is missing ${name} row ${index}`);
            row[name] = value;
          }
          rows.push(row);
        }
        const expiry = this.ttlExpiryForRows(metadata, rows, now, groupedUntil(metadata, await this.readPartMetadata(metadata, block.part)));
        const previous = entries.get(block.part);
        entries.set(block.part, {
          partitionId: block.partitionId,
          expiresAt: expiry.expiresAt === undefined ? previous?.expiresAt : Math.min(previous?.expiresAt ?? expiry.expiresAt, expiry.expiresAt),
          allExpireAt: expiry.allExpireAt === undefined ? previous?.allExpireAt :
            Math.max(previous?.allExpireAt ?? expiry.allExpireAt, expiry.allExpireAt),
        });
      }
      if (this.ttlCaches.get(key) !== cache) return undefined;
      for (const part of missing) {
        cache.parts.set(part, entries.get(part) ?? { partitionId: '', expiresAt: undefined, allExpireAt: undefined });
      }
    }
    if (this.ttlCaches.get(key) !== cache || (this.tableGenerations.get(key) ?? 0) !== generation) return undefined;
    let due: number | undefined;
    const allowed = this.ttlNextAllowed.get(key);
    for (const part of cache.parts.values()) {
      const expiry = metadata.ttlOnlyDropParts ? part.allExpireAt : part.expiresAt;
      if (expiry === undefined) continue;
      const partDue = Math.max(expiry, allowed?.get(part.partitionId) ?? 0);
      due = Math.min(due ?? partDue, partDue);
    }
    if (due === undefined) return undefined;
    if (due > Date.now()) return due - Date.now();
    await runInBackground(() => this.mergeParts(database, table, false, generation, true));
    return 1000;
  }

  private scheduleMerge(database: string, table: string): void {
    const key = tableKey(database, table);
    if (this.scheduledMerges.has(key) || this.backgroundWorkPaused(key)) return;
    this.scheduledMerges.add(key);
    const generation = this.tableGenerations.get(key) ?? 0;
    setImmediate(() => {
      this.inBackground(runInBackground(() => this.mergeParts(database, table, false, generation))
        .then((merged) => { if (merged !== undefined) this.mergeAgain.add(key); })
        .catch((error: unknown) => {
          if (this.isCurrentBackgroundTable(database, key, generation) &&
              !this.backgroundWorkPaused(key)) this.onBackgroundError(error);
        })
        .finally(() => {
          this.scheduledMerges.delete(key);
          // Merged parts can form a new group together with others.
          const again = this.mergeAgain.delete(key);
          if (this.resumeScheduledMerges.delete(key)) this.resumeMerges(database, table);
          else if (again && this.isCurrentBackgroundTable(database, key, generation)) this.scheduleMerge(database, table);
        }));
    });
  }

  async scheduleMergeIfNeeded(database: string, table: string): Promise<void> {
    this.assertOpen();
    const key = tableKey(database, table);
    const generation = this.tableGenerations.get(key) ?? 0;
    const metadata = await this.describeTable(database, table);
    if (!metadata.engine.endsWith('MergeTree')) return;
    const activeParts = await this.listActiveParts(database, table);
    if (activeParts.length >= this.mergeAfterParts && this.isCurrentBackgroundTable(database, key, generation)) {
      this.scheduleMerge(database, table);
    }
  }

  /** Takes several locks. Everyone has to take them in the same order, so the keys have to be sorted. */
  private async withTableLocks<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T> {
    const [first, ...rest] = keys;
    return first === undefined ? operation() : this.withTableLock(first, () => this.withTableLocks(rest, operation));
  }

  /** Runs an operation alone. Only those that leave the existing parts as they are may run besides a merge in the background. */
  private async withTableLock<T>(key: string, operation: () => Promise<T>, besideMerge = false): Promise<T> {
    const previous = this.tableLocks.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = previous.then(() => current);
    this.tableLocks.set(key, tail);
    await previous;
    try {
      // A merge reports its own errors.
      if (!besideMerge) await this.backgroundMerges.get(key)?.finish().catch(() => {});
      return await operation();
    } finally {
      release();
      if (this.tableLocks.get(key) === tail) this.tableLocks.delete(key);
    }
  }

  private assertTableAvailable(database: string, table: string): void {
    this.assertDatabaseAvailable(database);
    const key = tableKey(database, table);
    if (this.droppingTables.has(key)) throw new Error(`Table ${database}.${table} is being dropped`);
  }

  private assertDatabaseAvailable(database: string): void {
    if (this.droppingDatabases.has(database)) throw new Error(`Database ${database} is being dropped`);
  }

  private databasePath(database: string): string {
    return join(this.root, escapeFileName(validateIdentifier(database)));
  }

  private tablePath(database: string, table: string): string {
    return join(this.databasePath(database), escapeFileName(validateIdentifier(table)));
  }

  private relativePath(path: string): string {
    return relative(this.root, path);
  }

  /** The directory or file with the definition of an object, for the system tables. */
  objectPath(database: string, name: string, kind: 'table' | 'view' | 'materializedView' = 'table'): string {
    return kind === 'table' ? this.tablePath(database, name) : kind === 'view' ? this.viewPath(database, name)
      : this.materializedViewPath(database, name);
  }

  private viewPath(database: string, name: string): string {
    return join(this.databasePath(database), '.views', `${escapeFileName(validateIdentifier(name))}.json`);
  }

  private materializedViewPath(database: string, name: string): string {
    return join(this.databasePath(database), '.materialized-views', `${escapeFileName(validateIdentifier(name))}.json`);
  }

  private assertOpen(): void {
    if (!this.opened) {
      throw new Error('MergeTreeStore.open() must be called first');
    }
  }
}

interface PrimaryIndexEntry {
  readonly row: number;
  readonly key: readonly ColumnValue[];
}

function allGranules(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}

function combineGranules(left: readonly number[], right: readonly number[], operator: 'AND' | 'OR'): number[] {
  const result: number[] = [];
  let first = 0;
  let second = 0;
  while (first < left.length && second < right.length) {
    const a = left[first]!;
    const b = right[second]!;
    if (a === b) {
      result.push(a);
      first += 1;
      second += 1;
    } else if (a < b) {
      if (operator === 'OR') result.push(a);
      first += 1;
    } else {
      if (operator === 'OR') result.push(b);
      second += 1;
    }
  }
  if (operator === 'OR') {
    while (first < left.length) result.push(left[first++]!);
    while (second < right.length) result.push(right[second++]!);
  }
  return result;
}

function integerTypeInfo(type: string): { readonly signed: boolean; readonly bits: number } | undefined {
  const match = /^(U?Int)(8|16|32|64|128|256|512)$/.exec(type);
  return match === null ? undefined : { signed: match[1] === 'Int', bits: Number(match[2]) };
}

function integerIndexValue(value: ColumnValue | ExactNumericLiteral): bigint | undefined {
  if (isExactNumericLiteral(value)) {
    return value.text.length <= 1024 && /^-?\d+$/.test(value.text) ? BigInt(value.text) : undefined;
  }
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'boolean') return BigInt(Number(value));
  return undefined;
}

function primaryIndexPredicateValue(type: DataType, value: ColumnValue | ExactNumericLiteral): ColumnValue | undefined {
  const base = baseDataType(type);
  if (decimalTypeInfo(type) !== undefined && integerIndexValue(value) === undefined) return undefined;
  const integerType = integerTypeInfo(base);
  if (integerType !== undefined) {
    const integer = integerIndexValue(value);
    if (integer === undefined) return undefined;
    return integerType.bits <= 32 ? Number(integer) : integer;
  }
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
    const numeric = isExactNumericLiteral(value) ? Number(value.text) :
      typeof value === 'number' ? value : typeof value === 'bigint' &&
        value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
    if (numeric === undefined || !Number.isFinite(numeric) ||
        (base === 'Float32' && Math.fround(numeric) !== numeric) ||
        (base === 'BFloat16' && roundBFloat16(numeric) !== numeric)) return undefined;
    return numeric;
  }
  try {
    return normalizeValue(type, value);
  } catch {
    return undefined;
  }
}

function integerPrimaryKeyMaximum(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): PartMetadata['primaryKeyMax'] {
  const column = metadata.columns.find((candidate) => candidate.name === metadata.primaryKey[0]);
  if (column === undefined || column.defaultKind === 'ALIAS' || integerTypeInfo(column.type) === undefined) return undefined;
  let maximum: bigint | undefined;
  for (const row of rows) {
    const value = row[column.name];
    if (value === undefined) return undefined;
    const integer = integerIndexValue(value);
    if (integer === undefined) return undefined;
    if (maximum === undefined || integer > maximum) maximum = integer;
  }
  return maximum === undefined ? undefined : {
    column: column.storageName ?? column.name,
    type: column.type,
    value: maximum.toString(),
  };
}

function orderedFloatPrimaryKey(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): PartMetadata['primaryKeyFloatOrder'] {
  const column = metadata.columns.find((candidate) => candidate.name === metadata.primaryKey[0]);
  if (column === undefined || column.defaultKind === 'ALIAS' ||
      (column.type !== 'Float32' && column.type !== 'Float64' && column.type !== 'BFloat16')) {
    return undefined;
  }
  const type = column.type === 'Float32' ? 'Float32' : column.type === 'Float64' ? 'Float64' : 'BFloat16';
  let previous: number | undefined;
  for (const row of rows) {
    const value = row[column.name];
    if (typeof value !== 'number' || (previous !== undefined && compareSortingNumbers(previous, value) > 0)) return undefined;
    previous = value;
  }
  return previous === undefined ? undefined : { column: column.storageName ?? column.name, type };
}

function compareSortingNumbers(left: number, right: number): number {
  const leftNaN = Number.isNaN(left);
  const rightNaN = Number.isNaN(right);
  if (leftNaN || rightNaN) return leftNaN === rightNaN ? 0 : leftNaN ? 1 : -1;
  return left < right ? -1 : left > right ? 1 : 0;
}

const SURROGATE_OR_ABOVE = /[\ud800-\uffff]/;

function compareStringBytes(left: ColumnValue, right: ColumnValue): number | undefined {
  if (!(typeof left === 'string' || left instanceof Uint8Array) ||
      !(typeof right === 'string' || right instanceof Uint8Array)) return undefined;
  if (left === right) return 0;
  // UTF-16 and UTF-8 only order text differently from the surrogates on.
  if (typeof left === 'string' && typeof right === 'string' && !SURROGATE_OR_ABOVE.test(left) && !SURROGATE_OR_ABOVE.test(right)) {
    return left < right ? -1 : 1;
  }
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function canWriteNativePart(metadata: TableMetadata): boolean {
  return metadata.partitionBy === undefined && metadata.skipIndexes.length === 0 &&
    metadata.columns
      .filter((column) => column.defaultKind !== 'ALIAS')
      .every((column) => isNativePartValueType(column.type));
}

function isNativePartValueType(type: DataType): boolean {
  if (
    isNullableValueType(type) || isLowCardinalityDataType(type) || isArrayDataType(type) ||
    isMapDataType(type) || isTupleDataType(type) || isAggregateFunctionDataType(type) ||
    simpleAggregateFunctionInfo(type) !== undefined
  ) return false;
  const base = baseDataType(type);
  return isFixedStringDataType(base) || [
    'String', 'Bool', 'UInt8', 'UInt16', 'UInt32', 'UInt64', 'UInt128', 'UInt256', 'UInt512',
    'Int8', 'Int16', 'Int32', 'Int64', 'Int128', 'Int256', 'Int512', 'Float32', 'Float64', 'BFloat16',
    'Date', 'Date32', 'DateTime', 'DateTime64', 'Time', 'Time64', 'Decimal32', 'Decimal64',
    'Decimal128', 'Decimal256', 'Enum8', 'Enum16', 'UUID', 'IPv4', 'IPv6',
  ].includes(base);
}

function encodeNativeColumnMarks(marks: readonly ColumnMark[]): Buffer {
  const data = Buffer.allocUnsafe(marks.length * 16);
  marks.forEach((mark, index) => {
    const offset = index * 16;
    data.writeBigUInt64LE(BigInt(mark.offset), offset);
    data.writeBigUInt64LE(0n, offset + 8);
  });
  return data;
}

function validateNativeColumnMarks(
  data: Buffer,
  granuleCount: number,
  indexGranularity: number,
  rows: number,
  fileSize: number,
): ColumnMark[] {
  if (data.byteLength !== granuleCount * 16) {
    throw new Error('Native column mark count does not match the part granularity');
  }
  let previousOffset = -1;
  return Array.from({ length: granuleCount }, (_, index) => {
    const offset = data.readBigUInt64LE(index * 16);
    const decompressedOffset = data.readBigUInt64LE(index * 16 + 8);
    const row = index * indexGranularity;
    if (
      offset > BigInt(Number.MAX_SAFE_INTEGER) || decompressedOffset !== 0n ||
      (index === 0 && offset !== 0n) || Number(offset) < previousOffset ||
      Number(offset) > fileSize || row >= rows
    ) {
      throw new Error(`Invalid native column mark ${index}`);
    }
    previousOffset = Number(offset);
    return { row, offset: previousOffset };
  });
}

function encodeNativePrimaryIndex(metadata: TableMetadata, rows: readonly Readonly<Record<string, ColumnValue>>[]): Buffer {
  const keyColumns = metadata.primaryKey.map((name) => {
    const column = metadata.columns.find((candidate) => candidate.name === name);
    if (column === undefined) throw new Error(`Missing primary key column ${name}`);
    return column;
  });
  const values: Buffer[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += metadata.indexGranularity) {
    const row = rows[rowIndex];
    if (row === undefined) throw new Error(`Missing row ${rowIndex} while writing primary index`);
    for (const column of keyColumns) {
      const value = row[column.name];
      if (value === undefined) throw new Error(`Missing primary key value ${column.name} at row ${rowIndex}`);
      values.push(encodeNativeValue(column.type, value));
    }
  }
  return Buffer.concat(values);
}

function decodeNativePrimaryIndex(
  data: Buffer,
  table: TableMetadata,
  granuleCount: number,
): PrimaryIndexEntry[] {
  const keyColumns = table.primaryKey.map((name) => {
    const column = table.columns.find((candidate) => candidate.name === name);
    if (column === undefined) throw new Error(`Missing primary key column ${name}`);
    return column;
  });
  const entries: PrimaryIndexEntry[] = [];
  let offset = 0;
  for (let granule = 0; granule < granuleCount; granule += 1) {
    const key: ColumnValue[] = [];
    for (const column of keyColumns) {
      const decoded = decodeNativeValue(column.type, data, offset);
      key.push(decoded.value);
      offset = decoded.nextOffset;
    }
    entries.push({ row: granule * table.indexGranularity, key });
  }
  if (offset !== data.byteLength) throw new Error('Native primary index has trailing data');
  return validatePrimaryIndex(entries, granuleCount, table.indexGranularity, keyColumns.length);
}

function renderNativeColumnsFile(columns: readonly ColumnDefinition[]): Buffer {
  const storedColumns = columns.filter((column) => column.defaultKind !== 'ALIAS');
  const lines = [
    'columns format version: 1',
    `${storedColumns.length} columns:`,
    ...storedColumns.map((column) => `${quoteNativeIdentifier(column.storageName ?? column.name)} ${column.type}`),
  ];
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

function quoteNativeIdentifier(value: string): string {
  return `\`${value.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``;
}

function renderNativeChecksums(
  files: ReadonlyMap<string, { readonly data: Buffer; readonly uncompressedData?: Buffer }>,
): Buffer {
  const entries = [...files.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const lines = ['checksums format version: 2', `${entries.length} files:`];
  for (const [name, file] of entries) {
    const fileHash = sipHash128(file.data);
    const compressed = file.uncompressedData !== undefined;
    lines.push(
      `${name}`,
      `\tsize: ${file.data.byteLength}`,
      `\thash: ${fileHash.readBigUInt64LE(0)} ${fileHash.readBigUInt64LE(8)}`,
      `\tcompressed: ${compressed ? 1 : 0}`,
    );
    if (file.uncompressedData !== undefined) {
      const uncompressedHash = sipHash128(file.uncompressedData);
      lines.push(
        `\tuncompressed size: ${file.uncompressedData.byteLength}`,
        `\tuncompressed hash: ${uncompressedHash.readBigUInt64LE(0)} ${uncompressedHash.readBigUInt64LE(8)}`,
      );
    }
  }
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

function validateColumnMarks(
  value: unknown,
  granuleCount: number,
  indexGranularity: number,
  rows: number,
  fileSize: number,
): ColumnMark[] {
  if (!Array.isArray(value) || value.length !== granuleCount) {
    throw new Error('Column mark count does not match the part granularity');
  }
  let previousOffset = -1;
  return value.map((markValue, index) => {
    if (typeof markValue !== 'object' || markValue === null) {
      throw new Error(`Invalid column mark ${index}`);
    }
    const mark = markValue as Partial<ColumnMark>;
    const expectedRow = index * indexGranularity;
    if (
      mark.row !== expectedRow ||
      !Number.isSafeInteger(mark.offset) ||
      (mark.offset as number) < 0 ||
      (mark.offset as number) > fileSize ||
      (index === 0 && mark.offset !== 0) ||
      (mark.offset as number) < previousOffset ||
      expectedRow >= rows
    ) {
      throw new Error(`Invalid column mark ${index}`);
    }
    previousOffset = mark.offset as number;
    return { row: expectedRow, offset: previousOffset };
  });
}

function validatePrimaryIndex(
  value: unknown,
  granuleCount: number,
  indexGranularity: number,
  keyWidth: number,
): PrimaryIndexEntry[] {
  if (!Array.isArray(value) || value.length !== granuleCount) {
    throw new Error('Primary index entry count does not match the part granularity');
  }
  let previousKey: ColumnValue | undefined;
  return value.map((entryValue, index) => {
    if (typeof entryValue !== 'object' || entryValue === null) {
      throw new Error(`Invalid primary index entry ${index}`);
    }
    const entry = entryValue as Partial<PrimaryIndexEntry>;
    if (entry.row !== index * indexGranularity || !Array.isArray(entry.key) || entry.key.length !== keyWidth) {
      throw new Error(`Invalid primary index entry ${index}`);
    }
    const key = entry.key as ColumnValue[];
    for (const value of key) {
      if (!isPrimaryIndexValue(value)) {
        throw new Error(`Invalid primary index key in entry ${index}`);
      }
    }
    const leading = key[0];
    if (leading !== undefined && previousKey !== undefined && compareStorageValues(previousKey, leading) > 0) {
      throw new Error('Primary index keys are not sorted');
    }
    if (leading !== undefined) previousKey = leading;
    return { row: entry.row as number, key };
  });
}

function hasLegacyNonFinitePrimaryKey(value: unknown, table: TableMetadata): boolean {
  if (!Array.isArray(value)) return false;
  const types = table.primaryKey.map((name) => table.columns.find((column) => column.name === name)?.type);
  const lostFloat = (item: unknown, type: DataType | undefined): boolean => {
    if (type === undefined) return false;
    if (isTupleDataType(type) && Array.isArray(item)) {
      return tupleFields(type).some((field, index) => lostFloat(item[index], field.type));
    }
  if (item !== null || (type !== 'Float32' && type !== 'Float64' && type !== 'BFloat16' && !isLowCardinalityDataType(type))) return false;
    const base = baseDataType(type);
  return base === 'Float32' || base === 'Float64' || base === 'BFloat16';
  };
  return value.some((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const key = (entry as { readonly key?: unknown }).key;
    return Array.isArray(key) && key.length === types.length &&
      key.some((item: unknown, index: number) => lostFloat(item, types[index]));
  });
}

function bound(keys: readonly ColumnValue[], value: ColumnValue, strictlyGreater: boolean): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const comparison = compareStorageValues(keys[middle]!, value);
    if (comparison > 0 || (!strictlyGreater && comparison === 0)) high = middle;
    else low = middle + 1;
  }
  return low;
}

function compareStorageValues(left: ColumnValue, right: ColumnValue): number {
  if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
  if (Array.isArray(left) && Array.isArray(right)) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const compared = compareStorageValues(left[index] ?? null, right[index] ?? null);
      if (compared !== 0) return compared;
    }
    return left.length - right.length;
  }
  const bytes = compareStringBytes(left, right);
  if (bytes !== undefined) return bytes;
  if (typeof left !== typeof right) throw new Error('Index values must have a consistent type');
  if (typeof left === 'number' && typeof right === 'number') return compareSortingNumbers(left, right);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function validateSamplingKeys(
  expressions: unknown,
  sample: unknown,
  engine: TableEngine,
  columns: ReadonlyMap<string, ColumnDefinition>,
  orderBy: readonly string[],
  primaryKey: readonly string[],
  partitionBy: PartitionExpression | undefined,
): { readonly keyExpressions?: readonly KeyExpressionDefinition[]; readonly samplingKey?: string } {
  if (expressions !== undefined && !Array.isArray(expressions)) {
    throw new Error('Invalid key expressions in table metadata');
  }
  const seen = new Set<string>();
  const keyExpressions: KeyExpressionDefinition[] = [];
  for (const value of expressions ?? []) {
    if (typeof value !== 'object' || value === null ||
        typeof value.column !== 'string' || typeof value.expression !== 'string') {
      throw new Error('Invalid key expression in table metadata');
    }
    const column = validateIdentifier(value.column);
    const definition = columns.get(column);
    const isPartition = partitionBy?.kind === 'expression' && partitionBy.column === column &&
      partitionBy.expression === value.expression;
    if (seen.has(column) || (!orderBy.includes(column) && !isPartition) || definition?.defaultKind !== 'MATERIALIZED' ||
        definition.defaultExpression !== value.expression || value.expression.trim() === '') {
      throw new Error('Invalid key expression column ' + column);
    }
    seen.add(column);
    keyExpressions.push({ column, expression: value.expression });
  }
  if (partitionBy?.kind === 'expression' && partitionBy.column !== '' &&
      !keyExpressions.some((key) => key.column === partitionBy.column && key.expression === partitionBy.expression)) {
    throw new Error('Invalid PARTITION BY expression column ' + partitionBy.column);
  }
  if (sample !== undefined) {
    if (typeof sample !== 'string' || engine === 'Memory' || engine === 'Distributed' || !primaryKey.includes(sample)) {
      throw new Error('Sampling expression must be present in the primary key');
    }
    const type = columns.get(sample)?.type;
    if (type === undefined || !/^UInt(?:8|16|32|64)$/.test(type)) {
      throw new Error('Sampling expression must have an unsigned integer type up to UInt64');
    }
  }
  return {
    ...(keyExpressions.length === 0 ? {} : { keyExpressions }),
    ...(sample === undefined ? {} : { samplingKey: sample as string }),
  };
}

function validateColumns(
  columns: readonly ColumnDefinition[],
  defaultCodec?: CompressionCodec,
  allowMissingCodec = false,
): ColumnDefinition[] {
  if (!Array.isArray(columns)) throw new Error('Invalid table column metadata');
  if (columns.length === 0) {
    throw new Error('A table must have at least one column');
  }
  const names = new Set<string>();
  const storageNames = new Set<string>();
  return columns.map((columnValue) => {
    if (typeof columnValue !== 'object' || columnValue === null) {
      throw new Error('Invalid table column metadata');
    }
    const column = columnValue as ColumnDefinition;
    const name = validateIdentifier(column.name);
    if (names.has(name)) throw new Error(`Duplicate column ${name}`);
    const storageName = column.storageName === undefined
      ? undefined
      : validateStorageName(column.storageName);
    const physicalName = storageName ?? name;
    if (storageNames.has(physicalName)) throw new Error(`Duplicate physical column ${physicalName}`);
    if (typeof column.type !== 'string' || !isDataType(column.type)) {
      throw new Error(`Unsupported column type ${String(column.type)}`);
    }
    if (column.defaultExpression !== undefined &&
        (typeof column.defaultExpression !== 'string' || column.defaultExpression.trim() === '')) {
      throw new Error(`Invalid DEFAULT expression for column ${name}`);
    }
    const defaultKind = column.defaultKind ??
      (column.defaultExpression === undefined ? undefined : 'DEFAULT');
    if ((column.ephemeral !== undefined && (column.ephemeral !== true || defaultKind !== 'ALIAS')) ||
        [column.comment, column.codecText, column.ttlExpression, column.statistics].some((text) =>
          text !== undefined && typeof text !== 'string') ||
        (column.settings !== undefined && !isSettingList(column.settings))) throw new Error(`Invalid metadata of column ${name}`);
    if (
      defaultKind !== undefined && defaultKind !== 'DEFAULT' &&
      defaultKind !== 'MATERIALIZED' && defaultKind !== 'ALIAS'
    ) {
      throw new Error(`Invalid default kind for column ${name}`);
    }
    const codec = allowMissingCodec && column.codec === undefined && defaultCodec === undefined ? undefined :
      validateCompressionCodec(column.codec ?? defaultCodec);
    names.add(name);
    storageNames.add(physicalName);
    return {
      name,
      type: column.type,
      ...(codec === undefined ? {} : { codec }),
      ...(column.codecExplicit === true ? { codecExplicit: true as const } : {}),
      ...(defaultKind === undefined ? {} : { defaultKind }),
      ...(column.defaultExpression === undefined ? {} : { defaultExpression: column.defaultExpression }),
      ...(storageName === undefined ? /^\w+$/.test(name) ? {} : { storageName: specialStorageName(name) } : { storageName }),
      ...(column.ephemeral === undefined ? {} : { ephemeral: column.ephemeral }),
      ...(column.comment === undefined ? {} : { comment: column.comment }),
      ...(column.codecText === undefined ? {} : { codecText: column.codecText }),
      ...(column.ttlExpression === undefined ? {} : { ttlExpression: column.ttlExpression }),
      ...(column.settings === undefined ? {} : { settings: column.settings }),
      ...(column.statistics === undefined ? {} : { statistics: column.statistics }),
    };
  });
}

/** The name of the files of a column whose name has characters that a file name should not have. */
function specialStorageName(name: string): string {
  return '@' + Buffer.from(name, 'utf8').toString('hex');
}

function validateCompressionCodec(value: unknown): CompressionCodec {
  if (typeof value !== 'object' || value === null || !('method' in value)) {
    throw new Error('Invalid column compression codec');
  }
  const codec = value as { readonly method?: unknown; readonly level?: unknown };
  if (codec.method === 'NONE') return { method: 'NONE' };
  if (codec.method === 'ZSTD') {
    if (!Number.isSafeInteger(codec.level) || (codec.level as number) < 1 || (codec.level as number) > 22) {
      throw new Error('Invalid ZSTD compression level in column metadata');
    }
    return { method: 'ZSTD', level: codec.level as number };
  }
  throw new Error(`Unsupported column compression codec ${String(codec.method)}`);
}

function validateTableEngine(
  engine: TableMetadata['engine'],
  versionColumn: string | undefined,
  deletedColumn: string | undefined,
  summingColumns: readonly string[] | undefined,
  signColumn: string | undefined,
  coalescingColumns: readonly string[] | undefined,
  partitionBy: PartitionExpression | undefined,
  columns: ReadonlyMap<string, ColumnDefinition>,
  orderBy: readonly string[],
): void {
  if (engine === 'Distributed') {
    if (versionColumn !== undefined || deletedColumn !== undefined || summingColumns !== undefined ||
        signColumn !== undefined || coalescingColumns !== undefined) {
      throw new Error('Distributed does not accept MergeTree engine columns');
    }
    if (partitionBy !== undefined || orderBy.length > 0) {
      throw new Error('Distributed tables do not define PARTITION BY or ORDER BY');
    }
    return;
  }
  if (engine === 'MergeTree' || engine === 'ReplicatedMergeTree') {
    if (versionColumn !== undefined || deletedColumn !== undefined || summingColumns !== undefined ||
        signColumn !== undefined || coalescingColumns !== undefined) {
      throw new Error('MergeTree does not accept engine-specific columns');
    }
    return;
  }
  if (isMemoryEngine(engine) || isLogEngine(engine) || engine === 'Join' || engine === 'Set' || engine === 'Dictionary' || engine === 'Merge' || engine === 'Null' || engine === 'Alias' || engine === 'GenerateRandom') {
    if (versionColumn !== undefined || deletedColumn !== undefined || summingColumns !== undefined ||
        signColumn !== undefined || coalescingColumns !== undefined) {
      throw new Error(`${engine} does not accept engine-specific columns`);
    }
    if (orderBy.length > 0 || partitionBy !== undefined) throw new Error(`${engine} does not support ORDER BY or PARTITION BY`);
    return;
  }
  if (engine === 'SummingMergeTree') {
    if (versionColumn !== undefined || deletedColumn !== undefined || signColumn !== undefined ||
        coalescingColumns !== undefined) {
      throw new Error('SummingMergeTree does not accept version, deleted, sign, or coalescing columns');
    }
    const seen = new Set<string>();
    for (const rawColumn of summingColumns ?? []) {
      const column = validateIdentifier(rawColumn);
      if (seen.has(column)) throw new Error(`SummingMergeTree column ${column} is repeated`);
      seen.add(column);
      const definition = columns.get(column);
      if (definition === undefined) throw new Error(`SummingMergeTree column ${column} does not exist`);
      if (definition.defaultKind === 'ALIAS') {
        throw new Error(`SummingMergeTree column ${column} cannot be an ALIAS`);
      }
      if (orderBy.includes(column)) {
        throw new Error(`SummingMergeTree column ${column} cannot be part of ORDER BY`);
      }
      if (partitionBy?.column === column) {
        throw new Error(`SummingMergeTree column ${column} cannot be part of PARTITION BY`);
      }
    }
    return;
  }
  if (engine === 'CollapsingMergeTree') {
    if (versionColumn !== undefined || deletedColumn !== undefined || summingColumns !== undefined ||
        coalescingColumns !== undefined) {
      throw new Error('CollapsingMergeTree does not accept version, deleted, summing, or coalescing columns');
    }
    if (signColumn === undefined) throw new Error('CollapsingMergeTree requires a sign column');
    const definition = columns.get(signColumn);
    if (definition === undefined) throw new Error(`CollapsingMergeTree sign column ${signColumn} does not exist`);
    if (definition.defaultKind === 'ALIAS') {
      throw new Error(`CollapsingMergeTree sign column ${signColumn} cannot be an ALIAS`);
    }
    if (definition.type !== 'Int8') {
      throw new Error(`CollapsingMergeTree sign column ${signColumn} must be Int8`);
    }
    return;
  }
  if (engine === 'VersionedCollapsingMergeTree') {
    if (deletedColumn !== undefined || summingColumns !== undefined || coalescingColumns !== undefined) {
      throw new Error('VersionedCollapsingMergeTree does not accept deleted, summing, or coalescing columns');
    }
    if (signColumn === undefined) throw new Error('VersionedCollapsingMergeTree requires a sign column');
    if (versionColumn === undefined) throw new Error('VersionedCollapsingMergeTree requires a version column');
    if (signColumn === versionColumn) {
      throw new Error('VersionedCollapsingMergeTree sign and version columns must differ');
    }
    const signDefinition = columns.get(signColumn);
    if (signDefinition === undefined) {
      throw new Error(`VersionedCollapsingMergeTree sign column ${signColumn} does not exist`);
    }
    if (signDefinition.defaultKind === 'ALIAS') {
      throw new Error(`VersionedCollapsingMergeTree sign column ${signColumn} cannot be an ALIAS`);
    }
    if (signDefinition.type !== 'Int8') {
      throw new Error(`VersionedCollapsingMergeTree sign column ${signColumn} must be Int8`);
    }
    const versionDefinition = columns.get(versionColumn);
    if (versionDefinition === undefined) {
      throw new Error(`VersionedCollapsingMergeTree version column ${versionColumn} does not exist`);
    }
    if (versionDefinition.defaultKind === 'ALIAS') {
      throw new Error(`VersionedCollapsingMergeTree version column ${versionColumn} cannot be an ALIAS`);
    }
    if (!isVersionColumnType(versionDefinition.type)) {
      throw new Error(`VersionedCollapsingMergeTree version column ${versionColumn} must have an integer or date/time type`);
    }
    return;
  }
  if (engine === 'CoalescingMergeTree') {
    if (versionColumn !== undefined || deletedColumn !== undefined || summingColumns !== undefined ||
        signColumn !== undefined) {
      throw new Error('CoalescingMergeTree does not accept other engine-specific columns');
    }
    const seen = new Set<string>();
    for (const rawColumn of coalescingColumns ?? []) {
      const column = validateIdentifier(rawColumn);
      if (seen.has(column)) throw new Error(`CoalescingMergeTree column ${column} is repeated`);
      seen.add(column);
      const definition = columns.get(column);
      if (definition === undefined) throw new Error(`CoalescingMergeTree column ${column} does not exist`);
      if (definition.defaultKind === 'ALIAS') {
        throw new Error(`CoalescingMergeTree column ${column} cannot be an ALIAS`);
      }
      if (orderBy.includes(column)) {
        throw new Error(`CoalescingMergeTree column ${column} cannot be part of ORDER BY`);
      }
      if (partitionBy?.column === column) {
        throw new Error(`CoalescingMergeTree column ${column} cannot be part of PARTITION BY`);
      }
    }
    return;
  }
  if (engine === 'AggregatingMergeTree') {
    if (versionColumn !== undefined || deletedColumn !== undefined || summingColumns !== undefined ||
        signColumn !== undefined || coalescingColumns !== undefined) {
      throw new Error('AggregatingMergeTree does not accept other engine-specific columns');
    }
    const aggregateColumns = [...columns.values()].filter((column) =>
      column.defaultKind !== 'ALIAS' &&
      (simpleAggregateFunctionInfo(column.type) !== undefined || aggregateFunctionInfo(column.type) !== undefined),
    );
    for (const column of aggregateColumns) {
      if (orderBy.includes(column.name)) {
        throw new Error(`AggregatingMergeTree column ${column.name} cannot be part of ORDER BY`);
      }
      if (partitionBy?.column === column.name) {
        throw new Error(`AggregatingMergeTree column ${column.name} cannot be part of PARTITION BY`);
      }
      const simpleInfo = simpleAggregateFunctionInfo(column.type);
      if (simpleInfo !== undefined) {
        if (simpleInfo.functionName === 'sum' && !isSummableColumn(simpleInfo.argumentType, true)) {
          throw new Error(`AggregatingMergeTree sum column ${column.name} must have a numeric argument type`);
        }
        if ((simpleInfo.functionName === 'min' || simpleInfo.functionName === 'max') &&
            (isArrayDataType(simpleInfo.argumentType) || isMapDataType(simpleInfo.argumentType) || simpleInfo.argumentType === 'Nothing')) {
          throw new Error(`AggregatingMergeTree ${simpleInfo.functionName} column ${column.name} must have an orderable argument type`);
        }
        continue;
      }
      const info = aggregateFunctionInfo(column.type);
      if (info === undefined) continue;
      const valueType = info.argumentTypes[0];
      if ((info.functionName === 'sum' || info.functionName === 'sumif') &&
          valueType !== undefined && !isSummableColumn(valueType, true)) {
        throw new Error(`AggregatingMergeTree ${info.functionName} column ${column.name} must have a numeric argument type`);
      }
      if ((info.functionName === 'min' || info.functionName === 'max') && valueType !== undefined &&
          (isArrayDataType(valueType) || isMapDataType(valueType) || valueType === 'Nothing')) {
        throw new Error(`AggregatingMergeTree ${info.functionName} column ${column.name} must have an orderable argument type`);
      }
    }
    return;
  }
  if (signColumn !== undefined) throw new Error('ReplacingMergeTree does not accept a sign column');
  if (coalescingColumns !== undefined) throw new Error('ReplacingMergeTree does not accept coalescing columns');
  if (engine !== 'ReplacingMergeTree') throw new Error(`Unsupported table engine ${String(engine)}`);
  if (summingColumns !== undefined) throw new Error('ReplacingMergeTree does not accept summing columns');
  if (versionColumn === undefined && deletedColumn !== undefined) {
    throw new Error('ReplacingMergeTree requires a version column when a deleted column is specified');
  }
  if (versionColumn !== undefined) {
    const definition = columns.get(versionColumn);
    if (definition === undefined) throw new Error(`ReplacingMergeTree version column ${versionColumn} does not exist`);
    if (definition.defaultKind === 'ALIAS') {
      throw new Error(`ReplacingMergeTree version column ${versionColumn} cannot be an ALIAS`);
    }
    if (!isVersionColumnType(definition.type)) {
      throw new Error(`ReplacingMergeTree version column ${versionColumn} must have an integer or date/time type`);
    }
  }
  if (deletedColumn !== undefined) {
    if (deletedColumn === versionColumn) throw new Error('ReplacingMergeTree version and deleted columns must differ');
    const definition = columns.get(deletedColumn);
    if (definition === undefined) throw new Error(`ReplacingMergeTree deleted column ${deletedColumn} does not exist`);
    if (definition.defaultKind === 'ALIAS') {
      throw new Error(`ReplacingMergeTree deleted column ${deletedColumn} cannot be an ALIAS`);
    }
    if (definition.type !== 'UInt8') throw new Error(`ReplacingMergeTree deleted column ${deletedColumn} must be UInt8`);
  }
}

function validateSetPersistent(engine: TableEngine, value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (engine !== 'Set' || typeof value !== 'boolean') throw new Error('Invalid Set table setting');
  return value;
}

function validateAliasColumns(columns: readonly ColumnDefinition[]): ColumnDefinition[] {
  if (!Array.isArray(columns) || columns.length !== 0) throw new Error('Alias does not support explicit column definitions');
  return [];
}

function validateAliasTableDefinition(engine: TableMetadata['engine'], value: unknown): AliasTableDefinition | undefined {
  if (engine !== 'Alias') {
    if (value !== undefined) throw new Error('Alias options require the Alias engine');
    return undefined;
  }
  if (typeof value !== 'object' || value === null) throw new Error('Alias requires a target table');
  const definition = value as Record<string, unknown>;
  const args = definition.arguments;
  if (!Array.isArray(args) || (args.length !== 1 && args.length !== 2) || args.some((arg) => typeof arg !== 'string')) {
    throw new Error('Alias requires a target table and an optional database');
  }
  const names = args.length === 1 ? (args[0] as string).split('.') : args as string[];
  if (names.length < 1 || names.length > 2) throw new Error('Invalid Alias target');
  names.forEach(validateIdentifier);
  if (typeof definition.database !== 'string') throw new Error('Invalid Alias database');
  return { arguments: args as string[], database: validateIdentifier(definition.database) };
}

function validateRandomTableDefinition(
  engine: TableMetadata['engine'], value: unknown, creating = false,
): GenerateRandomTableDefinition | undefined {
  if (engine !== 'GenerateRandom') {
    if (value !== undefined) throw new Error('GenerateRandom options require the GenerateRandom engine');
    return undefined;
  }
  if (value === undefined && creating) value = { arguments: [] };
  if (typeof value !== 'object' || value === null) throw new Error('Invalid GenerateRandom definition');
  const definition = value as Record<string, unknown>;
  const args = definition.arguments;
  const unsigned = (value: unknown): string => {
    if (typeof value !== 'string' || !/^\d+$/.test(value) || BigInt(value) >= 1n << 64n) {
      throw new Error('Invalid GenerateRandom argument');
    }
    return BigInt(value).toString();
  };
  if (!Array.isArray(args) || args.length > 3) throw new Error('GenerateRandom accepts up to three arguments');
  const arguments_ = args.map(unsigned);
  if (arguments_.slice(1).some((value) => BigInt(value) > 1n << 30n)) {
    throw new Error('GenerateRandom lengths cannot exceed 1073741824');
  }
  const settings: { nullRatio?: number; maxJsonDepth?: number; maxJsonKeys?: number } = {};
  if (definition.settings !== undefined) {
    if (typeof definition.settings !== 'object' || definition.settings === null) throw new Error('Invalid GenerateRandom settings');
    const raw = definition.settings as Record<string, unknown>;
    for (const [name, item] of Object.entries(raw)) {
      if (item === undefined) continue;
      if (name !== 'nullRatio' && name !== 'maxJsonDepth' && name !== 'maxJsonKeys') {
        throw new Error('Invalid GenerateRandom setting ' + name);
      }
      const [min, max, integer] = name === 'nullRatio' ? [0, 1, false] as const :
        name === 'maxJsonDepth' ? [1, 32, true] as const : [0, 1000, true] as const;
      if (typeof item !== 'number' || !Number.isFinite(item) || item < min || item > max || integer && !Number.isSafeInteger(item)) {
        throw new Error('Invalid GenerateRandom setting ' + name);
      }
      settings[name] = item;
    }
  }
  const implicitSeed = arguments_.length > 0 ? undefined : creating
    ? randomBytes(8).readBigUInt64LE().toString() : unsigned(definition.implicitSeed);
  return { arguments: arguments_, ...(Object.keys(settings).length === 0 ? {} : { settings }),
    ...(implicitSeed === undefined ? {} : { implicitSeed }) };
}

function validateMergeTableDefinition(engine: TableMetadata['engine'], value: unknown): MergeTableDefinition | undefined {
  if (engine !== 'Merge') {
    if (value !== undefined) throw new Error('Merge options require the Merge engine');
    return undefined;
  }
  if (typeof value !== 'object' || value === null) throw new Error('Merge requires a database and table pattern');
  const definition = value as Record<string, unknown>;
  if (typeof definition.database !== 'string' || typeof definition.tableRegexp !== 'string' ||
      (definition.databaseRegexp !== undefined && definition.databaseRegexp !== true)) {
    throw new Error('Invalid Merge table definition');
  }
  return { database: definition.database, tableRegexp: definition.tableRegexp,
    ...(definition.databaseRegexp === true ? { databaseRegexp: true } : {}) };
}

function validateJoinTableDefinition(
  engine: TableEngine,
  value: unknown,
  columns: ReadonlyMap<string, ColumnDefinition>,
): JoinTableDefinition | undefined {
  if (engine !== 'Join') {
    if (value !== undefined) throw new Error('Join settings require a Join table');
    return undefined;
  }
  if (typeof value !== 'object' || value === null) throw new Error('Join requires strictness, type, and keys');
  const definition = value as Partial<JoinTableDefinition>;
  if (!['ANY', 'ALL', 'SEMI', 'ANTI'].includes(definition.strictness ?? '') ||
      !['INNER', 'LEFT', 'RIGHT', 'FULL'].includes(definition.type ?? '') ||
      !Array.isArray(definition.keys) || definition.keys.length === 0) {
    throw new Error('Invalid Join definition');
  }
  if (definition.strictness === 'ANY' && definition.type === 'FULL') {
    throw new Error('ANY FULL Join is not supported');
  }
  if ((definition.strictness === 'SEMI' || definition.strictness === 'ANTI') &&
      definition.type !== 'LEFT' && definition.type !== 'RIGHT') {
    throw new Error('SEMI and ANTI Join require LEFT or RIGHT');
  }
  const keys = definition.keys.map((key: unknown) => {
    if (typeof key !== 'string') throw new Error('Invalid Join key');
    const name = validateIdentifier(key);
    const column = columns.get(name);
    if (column === undefined || column.defaultKind === 'ALIAS') throw new Error(`Invalid Join key ${name}`);
    return name;
  });
  if (new Set(keys).size !== keys.length) throw new Error('Join keys must be unique');
  for (const setting of [definition.useNulls, definition.takeLastRow, definition.persistent]) {
    if (setting !== undefined && typeof setting !== 'boolean') throw new Error('Invalid Join setting');
  }
  return { ...definition, keys } as JoinTableDefinition;
}

function validateMemoryRetentionSettings(
  engine: TableMetadata['engine'],
  minRowsToKeep: number | undefined,
  maxRowsToKeep: number | undefined,
): void {
  if (engine !== 'Memory') {
    if (minRowsToKeep !== undefined || maxRowsToKeep !== undefined) {
      throw new Error('Row retention settings are only supported by Memory');
    }
    return;
  }
  for (const [name, value] of [
    ['minRowsToKeep', minRowsToKeep],
    ['maxRowsToKeep', maxRowsToKeep],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`${name} must be a non-negative safe integer`);
    }
  }
  if (
    maxRowsToKeep !== undefined && maxRowsToKeep > 0 &&
    (minRowsToKeep ?? 0) > maxRowsToKeep
  ) {
    throw new Error('minRowsToKeep cannot be greater than maxRowsToKeep');
  }
}

function validateMinMaxIndexDefinitions(
  indexes: readonly MinMaxIndexDefinition[],
  engine: TableMetadata['engine'],
  columnsByName: ReadonlyMap<string, ColumnDefinition>,
  indexGranularity: number,
): MinMaxIndexDefinition[] {
  if (indexes.length > 0 && (engine === 'Memory' || engine === 'Join' || engine === 'Set' || engine === 'Distributed' || engine === 'Merge' || engine === 'Null' || engine === 'Alias' || engine === 'GenerateRandom')) {
    throw new Error(`${engine} does not support skipping indexes`);
  }
  const names = new Set<string>();
  const textColumns = new Set<string>();
  return indexes.map((index) => {
    const name = validateIdentifier(index.name);
    const column = validateIdentifier(index.column);
    if (names.has(name)) throw new Error(`Skipping index ${name} is defined more than once`);
    names.add(name);
    const definition = columnsByName.get(column);
    if (definition === undefined) throw new Error(`Skipping index ${name} references unknown column ${column}`);
    if (definition.defaultKind === 'ALIAS') {
      throw new Error(`Skipping index ${name} cannot reference ALIAS column ${column}`);
    }
    const type = index.type ?? 'minmax';
    if (type !== 'minmax' && type !== 'set' && type !== 'bloom_filter' && type !== 'text' &&
        type !== 'tokenbf_v1' && type !== 'ngrambf_v1' && type !== 'sparse_grams') {
      throw new Error(`Unsupported skipping index type ${String(type)}`);
    }
    const legacyTextBloom = type === 'tokenbf_v1' || type === 'ngrambf_v1' || type === 'sparse_grams';
    if (type === 'text' || legacyTextBloom ? !isTextIndexableType(definition.type) : !isMinMaxIndexableType(definition.type)) {
      throw new Error('Invalid column type for skipping index ' + name);
    }
    if (legacyTextBloom) {
      const bloom = index.textBloom;
      if (bloom === undefined || !isValidTextTokenizer(bloom.tokenizer) ||
          (type === 'tokenbf_v1' ? bloom.tokenizer.kind !== 'splitByNonAlpha' :
            type === 'ngrambf_v1' ? bloom.tokenizer.kind !== 'ngrams' : bloom.tokenizer.kind !== 'sparseGrams') ||
          !Number.isSafeInteger(bloom.sizeBytes) || bloom.sizeBytes < 1 || bloom.sizeBytes > 2 ** 30 ||
          !Number.isSafeInteger(bloom.hashFunctions) || bloom.hashFunctions < 1 ||
          !Number.isSafeInteger(bloom.seed) || bloom.seed < 0) throw new Error('Invalid text Bloom index ' + name);
    }
    if (type === 'text') {
      const key = index.expression ?? column;
      if (textColumns.has(key)) throw new Error('A column or expression can have only one text index');
      textColumns.add(key);
    }
    if (type === 'text' && (!isValidTextTokenizer(index.textTokenizer) ||
        typeof index.textTokenizerSql !== 'string' || index.textTokenizerSql.length === 0 ||
        index.textPreprocessor !== undefined && (typeof index.textPreprocessor !== 'string' || index.textPreprocessor.length === 0) ||
        index.textPostprocessor !== undefined && (typeof index.textPostprocessor !== 'string' || index.textPostprocessor.length === 0) ||
        [index.textDictionaryBlockSize, index.textPostingListBlockSize].some((size) =>
          size !== undefined && (!Number.isSafeInteger(size) || size < 1)))) {
      throw new Error('Invalid text index ' + name);
    }
    if (((type === 'minmax' || type === 'text' || legacyTextBloom) && index.parameter !== undefined) ||
        (type === 'set' && (!Number.isSafeInteger(index.parameter) || index.parameter! < 0)) ||
        (type === 'bloom_filter' && index.parameter !== undefined &&
          (!Number.isFinite(index.parameter) || index.parameter <= 0 || index.parameter >= 1))) {
      throw new Error(`Invalid arguments for skipping index ${name}`);
    }
    if (index.expression !== undefined &&
        (typeof index.expression !== 'string' || index.expression.trim() === '' ||
          definition.defaultKind !== 'MATERIALIZED' || definition.defaultExpression !== index.expression)) {
      throw new Error(`Invalid expression for skipping index ${name}`);
    }
    if (!Number.isSafeInteger(index.granularity) || index.granularity < 1 ||
        !Number.isSafeInteger(index.granularity * indexGranularity)) {
      throw new Error(`Invalid granularity for skipping index ${name}`);
    }
    return { name, column, granularity: index.granularity,
      ...(type === 'minmax' ? {} : { type }),
      ...(index.parameter === undefined ? {} : { parameter: index.parameter }),
      ...(index.expression === undefined ? {} : { expression: index.expression }),
      ...(index.expressionSql === undefined ? {} : { expressionSql: index.expressionSql }),
      ...(index.typeSql === undefined ? {} : { typeSql: index.typeSql }),
      ...(legacyTextBloom ? { textBloom: index.textBloom! } : {}),
      ...(type !== 'text' ? {} : {
        textTokenizer: index.textTokenizer!, textTokenizerSql: index.textTokenizerSql!,
        ...(index.textPreprocessor === undefined ? {} : { textPreprocessor: index.textPreprocessor }),
        ...(index.textPostprocessor === undefined ? {} : { textPostprocessor: index.textPostprocessor }),
        ...(index.textDictionaryBlockSize === undefined ? {} : { textDictionaryBlockSize: index.textDictionaryBlockSize }),
        ...(index.textPostingListBlockSize === undefined ? {} : { textPostingListBlockSize: index.textPostingListBlockSize }),
      }),
    };
  });
}

function isTextIndexableType(type: DataType): boolean {
  if (isArrayDataType(type)) return isTextIndexableType(arrayElementDataType(type));
  const base = baseDataType(type);
  return base === 'String' || isFixedStringDataType(base);
}

function isMinMaxIndexableType(type: DataType): boolean {
  if (isArrayDataType(type)) return isMinMaxIndexableType(arrayElementDataType(type));
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    return fields.length > 0 && fields.every((field) => isMinMaxIndexableType(field.type));
  }
  if (isAggregateFunctionDataType(type) || isMapDataType(type)) return false;
  const base = baseDataType(type);
  return base !== 'Nothing' && base !== 'Map' && base !== 'Tuple' && base !== 'JSON' && base !== 'Dynamic' && base !== 'Variant';
}

function validateStorageName(value: string): string {
  if (!/^[A-Za-z0-9_@.-]+$/.test(value)) throw new Error('Invalid physical column name');
  return value;
}

function validateTableTtlRules(value: unknown, engine: TableEngine): readonly TableTtlRule[] | undefined {
  if (value === undefined) return undefined;
  if (engine === 'Memory' || engine === 'Join' || engine === 'Set' || engine === 'Distributed' || engine === 'Merge' || engine === 'Null' || engine === 'Alias' || engine === 'GenerateRandom') throw new Error('TTL requires a MergeTree table engine');
  if (!Array.isArray(value) || value.length === 0) throw new Error('Table TTL requires at least one rule');
  return value.map((candidate, index) => {
    if (typeof candidate !== 'object' || candidate === null) {
      throw new Error(`Invalid table TTL rule ${index}`);
    }
    const rule = candidate as { readonly expression?: unknown; readonly condition?: unknown };
    if (typeof rule.expression !== 'string' || rule.expression.trim().length === 0 ||
        (rule.condition !== undefined && (typeof rule.condition !== 'string' || rule.condition.trim().length === 0))) {
      throw new Error(`Invalid table TTL rule ${index}`);
    }
    return {
      expression: rule.expression.trim(),
      ...(typeof rule.condition === 'string' ? { condition: rule.condition.trim() } : {}),
    };
  });
}

function validateTableMetadata(value: unknown): TableMetadata {
  if (typeof value !== 'object' || value === null) {
    throw new Error('Invalid table metadata');
  }
  const metadata = value as {
    readonly formatVersion?: number;
    readonly database?: unknown;
    readonly name?: unknown;
    readonly columns?: unknown;
    readonly orderBy?: unknown;
    readonly primaryKey?: unknown;
    readonly keyExpressions?: unknown;
    readonly samplingKey?: unknown;
    readonly indexGranularity?: unknown;
    readonly nonReplicatedDeduplicationWindow?: unknown;
    readonly nonReplicatedDeduplicationWindowExplicit?: unknown;
    readonly definitionVersion?: unknown;
    readonly mergeWithTtlTimeout?: unknown;
    readonly materializeTtlRecalculateOnly?: unknown;
    readonly ttlOnlyDropParts?: unknown;
    readonly engine?: unknown;
    readonly joinTable?: unknown;
    readonly mergeTable?: unknown;
    readonly bufferTable?: unknown;
    readonly aliasTable?: unknown;
    readonly randomTable?: unknown;
    readonly setPersistent?: unknown;
    readonly dictionary?: unknown;
    readonly versionColumn?: unknown;
    readonly deletedColumn?: unknown;
    readonly signColumn?: unknown;
    readonly partitionBy?: unknown;
    readonly summingColumns?: unknown;
    readonly coalescingColumns?: unknown;
    readonly minRowsToKeep?: unknown;
    readonly maxRowsToKeep?: unknown;
    readonly skipIndexes?: unknown;
    readonly ttlRules?: unknown;
    readonly ttlUnmaterializedParts?: unknown;
    readonly clusterName?: unknown;
    readonly remoteDatabase?: unknown;
    readonly remoteTable?: unknown;
    readonly shardingKey?: unknown;
    readonly replicationPath?: unknown;
    readonly replicaName?: unknown;
    readonly description?: unknown;
  };
  const description = validateTableDescription(metadata.description);
  if (
    (metadata.formatVersion !== 1 && metadata.formatVersion !== 2 && metadata.formatVersion !== 3 &&
      metadata.formatVersion !== 4 && metadata.formatVersion !== 5 && metadata.formatVersion !== 6 &&
      metadata.formatVersion !== 7 && metadata.formatVersion !== 8 && metadata.formatVersion !== 9 &&
      metadata.formatVersion !== 10 && metadata.formatVersion !== 11 && metadata.formatVersion !== 12 &&
      metadata.formatVersion !== 13 && metadata.formatVersion !== 14 && metadata.formatVersion !== 15) ||
    typeof metadata.database !== 'string' ||
    typeof metadata.name !== 'string' ||
    !Array.isArray(metadata.columns) ||
    !Array.isArray(metadata.orderBy) ||
    !Number.isSafeInteger(metadata.indexGranularity)
  ) {
    throw new Error('Invalid table metadata');
  }
  const engine = metadata.formatVersion >= 4
    ? metadata.engine
    : 'MergeTree';
  const columns = engine === 'Alias' ? validateAliasColumns(metadata.columns) : validateColumns(
    metadata.columns, metadata.formatVersion < 3 ? { method: 'NONE' } : undefined,
    engine === 'GenerateRandom',
  );
  if (
    engine !== 'MergeTree' && engine !== 'ReplacingMergeTree' &&
    engine !== 'SummingMergeTree' && engine !== 'CollapsingMergeTree' &&
    engine !== 'VersionedCollapsingMergeTree' && engine !== 'CoalescingMergeTree' &&
    engine !== 'AggregatingMergeTree' && engine !== 'Distributed' && engine !== 'Merge' && engine !== 'Null' && engine !== 'Alias' && engine !== 'GenerateRandom' &&
    engine !== 'Memory' && engine !== 'Join' && engine !== 'Set' && engine !== 'Dictionary' && engine !== 'ReplicatedMergeTree' &&
    engine !== 'Buffer' && engine !== 'Log' && engine !== 'TinyLog' && engine !== 'StripeLog'
  ) {
    throw new Error('Invalid table engine in table metadata');
  }
  const configuredNonReplicatedDeduplicationWindow = metadata.nonReplicatedDeduplicationWindow ?? 0;
  if (typeof configuredNonReplicatedDeduplicationWindow !== 'number' ||
      !Number.isSafeInteger(configuredNonReplicatedDeduplicationWindow) ||
      configuredNonReplicatedDeduplicationWindow < 0) {
    throw new Error('Invalid non-replicated deduplication window in table metadata');
  }
  const nonReplicatedDeduplicationWindow = configuredNonReplicatedDeduplicationWindow;
  if (metadata.definitionVersion !== undefined && (!Number.isSafeInteger(metadata.definitionVersion) || (metadata.definitionVersion as number) < 0)) {
    throw new Error('Invalid definitionVersion in table metadata');
  }
  const nonReplicatedDeduplicationWindowExplicit = metadata.nonReplicatedDeduplicationWindowExplicit;
  if (nonReplicatedDeduplicationWindowExplicit !== undefined &&
      (nonReplicatedDeduplicationWindowExplicit !== true || !engine.endsWith('MergeTree') || engine === 'ReplicatedMergeTree')) {
    throw new Error('Invalid explicit deduplication setting in table metadata');
  }
  const mergeWithTtlTimeout = metadata.mergeWithTtlTimeout;
  const materializeTtlRecalculateOnly = metadata.materializeTtlRecalculateOnly;
  const ttlOnlyDropParts = metadata.ttlOnlyDropParts;
  if (ttlOnlyDropParts !== undefined && (typeof ttlOnlyDropParts !== 'boolean' || !engine.endsWith('MergeTree'))) {
    throw new Error('Invalid TTL part-drop setting in table metadata');
  }
  if (materializeTtlRecalculateOnly !== undefined &&
      (typeof materializeTtlRecalculateOnly !== 'boolean' || !engine.endsWith('MergeTree'))) {
    throw new Error('Invalid TTL recalculation setting in table metadata');
  }
  if (mergeWithTtlTimeout !== undefined && (typeof mergeWithTtlTimeout !== 'number' ||
      !Number.isSafeInteger(mergeWithTtlTimeout) ||
      Math.abs(mergeWithTtlTimeout) > Math.floor(Number.MAX_SAFE_INTEGER / 1000) || !engine.endsWith('MergeTree'))) {
    throw new Error('Invalid TTL merge timeout in table metadata');
  }
  if (nonReplicatedDeduplicationWindow > 0 &&
      (engine === 'Memory' || engine === 'Join' || engine === 'Set' || engine === 'Distributed' || engine === 'Merge' || engine === 'Null' || engine === 'Alias' || engine === 'GenerateRandom' || engine === 'ReplicatedMergeTree')) {
    throw new Error('Invalid non-replicated deduplication window for table engine');
  }
  if (engine === 'SummingMergeTree' && metadata.formatVersion < 6) {
    throw new Error('SummingMergeTree metadata requires format version 6');
  }
  if (engine === 'CollapsingMergeTree' && metadata.formatVersion < 12) {
    throw new Error('CollapsingMergeTree metadata requires format version 12');
  }
  if (engine === 'VersionedCollapsingMergeTree' && metadata.formatVersion < 12) {
    throw new Error('VersionedCollapsingMergeTree metadata requires format version 12');
  }
  if (engine === 'CoalescingMergeTree' && metadata.formatVersion < 13) {
    throw new Error('CoalescingMergeTree metadata requires format version 13');
  }
  if (engine === 'AggregatingMergeTree' && metadata.formatVersion < 14) {
    throw new Error('AggregatingMergeTree metadata requires format version 14');
  }
  const distributedOptions = validateDistributedTableOptions(
    engine,
    metadata.clusterName,
    metadata.remoteDatabase,
    metadata.remoteTable,
    metadata.shardingKey,
  );
  const replicatedOptions = validateReplicatedTableOptions(
    engine,
    metadata.formatVersion >= 15 ? metadata.replicationPath : undefined,
    metadata.formatVersion >= 15 ? metadata.replicaName : undefined,
  );
  if (
    (metadata.versionColumn !== undefined && typeof metadata.versionColumn !== 'string') ||
    (metadata.deletedColumn !== undefined && typeof metadata.deletedColumn !== 'string')
  ) {
    throw new Error('Invalid replacing engine columns in table metadata');
  }
  const versionColumn = metadata.versionColumn === undefined
    ? undefined
    : validateIdentifier(metadata.versionColumn);
  const deletedColumn = metadata.deletedColumn === undefined
    ? undefined
    : validateIdentifier(metadata.deletedColumn);
  if (metadata.summingColumns !== undefined && (!Array.isArray(metadata.summingColumns) ||
      metadata.summingColumns.some((column) => typeof column !== 'string'))) {
    throw new Error('Invalid summing columns in table metadata');
  }
  const summingColumns = metadata.formatVersion >= 6 && Array.isArray(metadata.summingColumns)
    ? metadata.summingColumns.map((column) => validateIdentifier(column as string))
    : undefined;
  if (metadata.coalescingColumns !== undefined && (!Array.isArray(metadata.coalescingColumns) ||
      metadata.coalescingColumns.some((column) => typeof column !== 'string'))) {
    throw new Error('Invalid coalescing columns in table metadata');
  }
  if (metadata.coalescingColumns !== undefined && metadata.formatVersion < 13) {
    throw new Error('Coalescing columns require table metadata format version 13');
  }
  const coalescingColumns = metadata.formatVersion >= 13 && Array.isArray(metadata.coalescingColumns)
    ? metadata.coalescingColumns.map((column) => validateIdentifier(column as string))
    : undefined;
  if (metadata.signColumn !== undefined && typeof metadata.signColumn !== 'string') {
    throw new Error('Invalid collapsing sign column in table metadata');
  }
  const signColumn = metadata.formatVersion >= 12 && metadata.signColumn !== undefined
    ? validateIdentifier(metadata.signColumn)
    : undefined;
  if (
    (metadata.minRowsToKeep !== undefined && typeof metadata.minRowsToKeep !== 'number') ||
    (metadata.maxRowsToKeep !== undefined && typeof metadata.maxRowsToKeep !== 'number')
  ) {
    throw new Error('Invalid Memory row retention settings in table metadata');
  }
  const minRowsToKeep = metadata.minRowsToKeep as number | undefined;
  const maxRowsToKeep = metadata.maxRowsToKeep as number | undefined;
  validateMemoryRetentionSettings(engine, minRowsToKeep, maxRowsToKeep);
  const knownColumns = new Set(columns.map((column) => column.name));
  const columnsByName = new Map(columns.map((column) => [column.name, column]));
  const joinTable = validateJoinTableDefinition(engine, metadata.joinTable, columnsByName);
  const mergeTable = validateMergeTableDefinition(engine, metadata.mergeTable);
  const bufferTable = validateBufferTable(engine, metadata.bufferTable);
  const aliasTable = validateAliasTableDefinition(engine, metadata.aliasTable);
  const randomTable = validateRandomTableDefinition(engine, metadata.randomTable);
  const setPersistent = validateSetPersistent(engine, metadata.setPersistent);
  const dictionary = validateDictionaryDefinition(engine, metadata.dictionary, columns);
  const rawSkipIndexes = metadata.formatVersion >= 10 ? metadata.skipIndexes : [];
  if (!Array.isArray(rawSkipIndexes) || rawSkipIndexes.some((index) =>
    typeof index !== 'object' || index === null ||
    typeof (index as Record<string, unknown>).name !== 'string' ||
    typeof (index as Record<string, unknown>).column !== 'string' ||
    typeof (index as Record<string, unknown>).granularity !== 'number'
  )) {
    throw new Error('Invalid skipping indexes in table metadata');
  }
  const skipIndexes = validateMinMaxIndexDefinitions(
    rawSkipIndexes as MinMaxIndexDefinition[],
    engine,
    columnsByName,
    metadata.indexGranularity as number,
  );
  const ttlRules = metadata.formatVersion >= 11
    ? validateTableTtlRules(metadata.ttlRules, engine)
    : undefined;
  const ttlUnmaterializedParts = metadata.ttlUnmaterializedParts;
  if (ttlUnmaterializedParts !== undefined && (!Array.isArray(ttlUnmaterializedParts) ||
      ttlUnmaterializedParts.some((part) => typeof part !== 'string' || !isValidPartName(part)) ||
      new Set(ttlUnmaterializedParts).size !== ttlUnmaterializedParts.length || !hasRowTtl({ ttlRules, description: metadata.description as TableMetadata['description'] }))) {
    throw new Error('Invalid unmaterialized TTL parts in table metadata');
  }
  const partitionBy = metadata.formatVersion >= 5 && metadata.partitionBy !== undefined
    ? validatePartitionExpression(metadata.partitionBy, columnsByName)
    : undefined;
  if ((engine === 'Memory' || engine === 'Join' || engine === 'Set') && partitionBy !== undefined) {
    throw new Error(`${engine} table metadata cannot include PARTITION BY`);
  }
  const orderBy = metadata.orderBy.map((column) => validateIdentifier(String(column)));
  for (const column of orderBy) {
    if (!knownColumns.has(column)) throw new Error(`Invalid ORDER BY column ${column} in table metadata`);
  }
  validateTableEngine(
    engine,
    versionColumn,
    deletedColumn,
    summingColumns,
    signColumn,
    coalescingColumns,
    partitionBy,
    columnsByName,
    orderBy,
  );
  const primaryKey = Array.isArray(metadata.primaryKey)
    ? metadata.primaryKey.map((column) => validateIdentifier(String(column)))
    : metadata.formatVersion === 1
      ? orderBy
      : undefined;
  if (primaryKey === undefined) throw new Error('Invalid primaryKey in table metadata');
  for (let index = 0; index < primaryKey.length; index += 1) {
    const column = primaryKey[index];
    if (column === undefined || !knownColumns.has(column) || column !== orderBy[index]) {
      throw new Error(`Invalid PRIMARY KEY prefix in table metadata at position ${index}`);
    }
  }
  if (primaryKey.length > orderBy.length) throw new Error('PRIMARY KEY is longer than ORDER BY in table metadata');
  const { keyExpressions, samplingKey } = validateSamplingKeys(
    metadata.keyExpressions, metadata.samplingKey, engine, columnsByName, orderBy, primaryKey, partitionBy,
  );
  if ((metadata.indexGranularity as number) < 1) {
    throw new Error('Invalid indexGranularity in table metadata');
  }
  return {
    formatVersion: 15,
    database: validateIdentifier(metadata.database),
    name: validateIdentifier(metadata.name),
    columns,
    engine,
    ...(joinTable === undefined ? {} : { joinTable }),
    ...(mergeTable === undefined ? {} : { mergeTable }),
    ...(bufferTable === undefined ? {} : { bufferTable }),
    ...(aliasTable === undefined ? {} : { aliasTable }),
    ...(randomTable === undefined ? {} : { randomTable }),
    ...(setPersistent === undefined ? {} : { setPersistent }),
    ...(dictionary === undefined ? {} : { dictionary }),
    ...(distributedOptions.clusterName === undefined ? {} : { clusterName: distributedOptions.clusterName }),
    ...(distributedOptions.remoteDatabase === undefined ? {} : { remoteDatabase: distributedOptions.remoteDatabase }),
    ...(distributedOptions.remoteTable === undefined ? {} : { remoteTable: distributedOptions.remoteTable }),
    ...(distributedOptions.shardingKey === undefined ? {} : { shardingKey: distributedOptions.shardingKey }),
    ...(replicatedOptions.replicationPath === undefined ? {} : { replicationPath: replicatedOptions.replicationPath }),
    ...(replicatedOptions.replicaName === undefined ? {} : { replicaName: replicatedOptions.replicaName }),
    ...(partitionBy === undefined ? {} : { partitionBy }),
    ...(versionColumn === undefined ? {} : { versionColumn }),
    ...(deletedColumn === undefined ? {} : { deletedColumn }),
    ...(summingColumns === undefined || summingColumns.length === 0 ? {} : { summingColumns }),
    ...(signColumn === undefined ? {} : { signColumn }),
    ...(coalescingColumns === undefined || coalescingColumns.length === 0 ? {} : { coalescingColumns }),
    ...(minRowsToKeep === undefined ? {} : { minRowsToKeep }),
    ...(maxRowsToKeep === undefined ? {} : { maxRowsToKeep }),
    ...(ttlRules === undefined ? {} : { ttlRules }),
    ...(ttlUnmaterializedParts === undefined ? {} : { ttlUnmaterializedParts: ttlUnmaterializedParts as string[] }),
    orderBy,
    primaryKey,
    ...(keyExpressions === undefined ? {} : { keyExpressions }),
    ...(samplingKey === undefined ? {} : { samplingKey }),
    indexGranularity: metadata.indexGranularity as number,
    nonReplicatedDeduplicationWindow: nonReplicatedDeduplicationWindow as number,
    ...(nonReplicatedDeduplicationWindowExplicit === undefined ? {} : { nonReplicatedDeduplicationWindowExplicit: true }),
    ...(metadata.definitionVersion === undefined ? {} : { definitionVersion: metadata.definitionVersion as number }),
    ...(mergeWithTtlTimeout === undefined ? {} : { mergeWithTtlTimeout: mergeWithTtlTimeout as number }),
    ...(materializeTtlRecalculateOnly === undefined ? {} : { materializeTtlRecalculateOnly: materializeTtlRecalculateOnly as boolean }),
    ...(ttlOnlyDropParts === undefined ? {} : { ttlOnlyDropParts: ttlOnlyDropParts as boolean }),
    skipIndexes,
    ...(description === undefined ? {} : { description }),
  };
}

function validatePartMetadata(
  value: unknown,
  expectedName: string,
): PartMetadata {
  if (typeof value !== 'object' || value === null) throw new Error(`Invalid metadata for part ${expectedName}`);
  const metadata = value as Partial<PartMetadata>;
  const formatVersion = metadata.formatVersion ?? 1;
  const namedIdentity = parsePartNameIdentity(expectedName);
  const hasPartIdentity =
    Number.isSafeInteger(metadata.minBlockNumber) &&
    Number.isSafeInteger(metadata.maxBlockNumber) &&
    Number.isSafeInteger(metadata.level) &&
    Number.isSafeInteger(metadata.dataVersion);
  if (
    (formatVersion !== 1 && formatVersion !== 2 && formatVersion !== 3 && formatVersion !== 4 && formatVersion !== 5) ||
    metadata.name !== expectedName ||
    !Number.isSafeInteger(metadata.rows) ||
    (metadata.rows as number) < 1 ||
    typeof metadata.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(metadata.createdAt)) ||
    !Array.isArray(metadata.columns) ||
    (metadata.appliedMutationCutoff !== undefined && (!Number.isSafeInteger(metadata.appliedMutationCutoff) ||
      metadata.appliedMutationCutoff < 1)) ||
    (metadata.groupedTtl !== undefined && !isGroupedTtl(metadata.groupedTtl)) ||
    ((formatVersion === 3 || formatVersion === 4 || formatVersion === 5) && typeof metadata.partitionId !== 'string') ||
    ((formatVersion === 4 || formatVersion === 5) && (
      typeof metadata.uuid !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(metadata.uuid) ||
      typeof metadata.partition !== 'string' ||
      typeof metadata.partitionName !== 'string' ||
      !/^[A-Za-z0-9-]+$/.test(metadata.partitionName) ||
      !hasPartIdentity ||
      (metadata.minBlockNumber as number) < 0 ||
      (metadata.maxBlockNumber as number) < (metadata.minBlockNumber as number) ||
      (metadata.level as number) < 0 ||
      (metadata.dataVersion as number) < 0 ||
      namedIdentity === undefined ||
      namedIdentity.partitionName !== metadata.partitionName ||
      namedIdentity.minBlockNumber !== metadata.minBlockNumber ||
      namedIdentity.maxBlockNumber !== metadata.maxBlockNumber ||
      namedIdentity.level !== metadata.level ||
      namedIdentity.dataVersion !== metadata.dataVersion
    ))
  ) {
    throw new Error(`Invalid metadata for part ${expectedName}`);
  }
  const metadataColumnSet = new Set<string>();
  const invalidColumns = metadata.columns.some((name) => {
    if (typeof name !== 'string' || metadataColumnSet.has(name)) return true;
    metadataColumnSet.add(name);
    return false;
  });
  if (metadata.columns.length === 0 || invalidColumns) {
    throw new Error(`Part ${expectedName} does not match the table schema`);
  }
  const primaryKeyMax = validateIntegerPrimaryKeyMaximum(metadata.primaryKeyMax, metadata.columns, expectedName);
  const primaryKeyFloatOrder = validateFloatPrimaryKeyOrder(metadata.primaryKeyFloatOrder, metadata.columns, expectedName);
  return {
    formatVersion,
    name: expectedName,
    rows: metadata.rows as number,
    createdAt: metadata.createdAt,
    columns: metadata.columns,
    partitionId: formatVersion >= 3 ? metadata.partitionId! : UNPARTITIONED_PARTITION_ID,
    ...(metadata.appliedMutationCutoff === undefined ? {} : { appliedMutationCutoff: metadata.appliedMutationCutoff }),
    ...(metadata.groupedTtl === undefined ? {} : { groupedTtl: metadata.groupedTtl }),
    ...(primaryKeyMax === undefined ? {} : { primaryKeyMax }),
    ...(primaryKeyFloatOrder === undefined ? {} : { primaryKeyFloatOrder }),
    ...(formatVersion === 4 || formatVersion === 5 ? {
      uuid: metadata.uuid!,
      partition: metadata.partition!,
      partitionName: metadata.partitionName!,
      minBlockNumber: metadata.minBlockNumber!,
      maxBlockNumber: metadata.maxBlockNumber!,
      level: metadata.level!,
      dataVersion: metadata.dataVersion!,
    } : {}),
  };
}

function validateFloatPrimaryKeyOrder(
  value: unknown,
  columns: readonly string[],
  partName: string,
): PartMetadata['primaryKeyFloatOrder'] {
  if (value === undefined) return undefined;
  if (typeof value === 'object' && value !== null) {
    const order = value as { readonly column?: unknown; readonly type?: unknown };
    if (typeof order.column === 'string' && columns.includes(order.column) &&
        (order.type === 'Float32' || order.type === 'Float64' || order.type === 'BFloat16')) {
      return { column: order.column, type: order.type };
    }
  }
  throw new Error(`Invalid floating-point key order for part ${partName}`);
}

function validateIntegerPrimaryKeyMaximum(
  value: unknown,
  columns: readonly string[],
  partName: string,
): PartMetadata['primaryKeyMax'] {
  if (value === undefined) return undefined;
  const invalid = (): never => { throw new Error(`Invalid primary key maximum for part ${partName}`); };
  if (typeof value !== 'object' || value === null) return invalid();
  const maximum = value as { readonly column?: unknown; readonly type?: unknown; readonly value?: unknown };
  if (typeof maximum.column !== 'string' || !columns.includes(maximum.column) ||
      typeof maximum.type !== 'string' || typeof maximum.value !== 'string' || maximum.value.length > 160 ||
      !/^-?(?:0|[1-9]\d*)$/.test(maximum.value)) return invalid();
  const type = integerTypeInfo(maximum.type);
  if (type === undefined || !isDataType(maximum.type)) return invalid();
  const integer = BigInt(maximum.value);
  const bits = BigInt(type.bits);
  const minimum = type.signed ? -(1n << (bits - 1n)) : 0n;
  const limit = type.signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
  if (integer.toString() !== maximum.value || integer < minimum || integer > limit) return invalid();
  return { column: maximum.column, type: maximum.type, value: maximum.value };
}

type PartNameIdentity = PartIdentity & { readonly partitionName: string };

function parsePartNameIdentity(name: string): PartNameIdentity | undefined {
  const match = /^([A-Za-z0-9-]+)_([0-9]+)_([0-9]+)_([0-9]+)(?:_([0-9]+))?$/.exec(name);
  if (match === null) return undefined;
  const minBlockNumber = Number(match[2]);
  const maxBlockNumber = Number(match[3]);
  const level = Number(match[4]);
  const dataVersion = Number(match[5] ?? 0);
  if (
    !Number.isSafeInteger(minBlockNumber) ||
    !Number.isSafeInteger(maxBlockNumber) ||
    !Number.isSafeInteger(level) ||
    !Number.isSafeInteger(dataVersion) ||
    minBlockNumber < 0 || maxBlockNumber < minBlockNumber || level < 0 || dataVersion < 0
  ) {
    return undefined;
  }
  return {
    partitionName: match[1]!,
    minBlockNumber,
    maxBlockNumber,
    level,
    dataVersion,
  };
}

/** Whether the rows of a part went into another part, by a merge or a mutation. */
export function isPartOf(source: string, result: string): boolean {
  const inner = parsePartNameIdentity(source);
  const outer = parsePartNameIdentity(result);
  return inner !== undefined && outer !== undefined && inner.partitionName === outer.partitionName &&
    inner.minBlockNumber >= outer.minBlockNumber && inner.maxBlockNumber <= outer.maxBlockNumber;
}

/** The parts that are not active, without those whose rows are in an active part already. An entry of the log can be repeated after a crash. */
function missingParts(active: readonly string[], parts: readonly string[]): readonly string[] {
  return parts.filter((part) => !active.some((other) => other === part || isPartOf(part, other)));
}

/** The indexes whose files do not fit after a change that is not known in detail. */
function changedIndexes(metadata: TableMetadata, next: TableMetadata): readonly string[] {
  const texts = (indexes: TableMetadata['skipIndexes']) => new Map(indexes.map((index) => [index.name, JSON.stringify(index)]));
  const old = texts(metadata.skipIndexes);
  const current = texts(next.skipIndexes);
  const hasSameColumns = JSON.stringify(metadata.columns) === JSON.stringify(next.columns);
  return [...new Set([...old.keys(), ...current.keys()])].filter((name) => !hasSameColumns || old.get(name) !== current.get(name));
}

function sortPartNames(names: readonly string[]): string[] {
  const parts = names.map((name) => ({ name, identity: parsePartNameIdentity(name) }));
  return parts.sort((left, right) => comparePartNames(left.name, left.identity, right.name, right.identity)).map(({ name }) => name);
}

function comparePartNames(left: string, a: PartNameIdentity | undefined, right: string, b: PartNameIdentity | undefined): number {
  if (a === undefined || b === undefined) return left < right ? -1 : left > right ? 1 : 0;
  if (a.partitionName !== b.partitionName) return a.partitionName < b.partitionName ? -1 : 1;
  return a.minBlockNumber - b.minBlockNumber || a.maxBlockNumber - b.maxBlockNumber ||
    a.level - b.level || a.dataVersion - b.dataVersion;
}

function partIdentityFromMetadata(part: PartMetadata): PartIdentity | undefined {
  if (
    part.minBlockNumber !== undefined && part.maxBlockNumber !== undefined &&
    part.level !== undefined && part.dataVersion !== undefined
  ) {
    return {
      minBlockNumber: part.minBlockNumber,
      maxBlockNumber: part.maxBlockNumber,
      level: part.level,
      dataVersion: part.dataVersion,
      groupedTtl: part.groupedTtl,
    };
  }
  const namedIdentity = parsePartNameIdentity(part.name);
  if (namedIdentity === undefined) return undefined;
  const { minBlockNumber, maxBlockNumber, level, dataVersion } = namedIdentity;
  return { minBlockNumber, maxBlockNumber, level, dataVersion };
}

function isValidPartName(name: string): boolean {
  return /^part-[0-9]+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name) ||
    parsePartNameIdentity(name) !== undefined;
}

function isSafePartRelativePath(name: string): boolean {
  if (name === '' || name.includes('\\') || name.includes('\u0000') || name.startsWith('/')) return false;
  return name.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function validateNativePartChecksums(
  value: string,
  files: readonly ReplicatedPartFile[],
): void {
  const lines = value.trimEnd().split('\n');
  const countMatch = /^([0-9]+) files:$/.exec(lines[1] ?? '');
  if (lines[0] !== 'checksums format version: 2' || countMatch === null) {
    throw new Error('Replicated native part has an invalid checksums header');
  }
  const expectedCount = Number(countMatch[1]);
  const sizes = new Map(files.map((file) => [file.name, file.size]));
  const seen = new Set<string>();
  let position = 2;
  while (position < lines.length) {
    const name = lines[position++];
    const sizeLine = lines[position++];
    const hashLine = lines[position++];
    const compressedLine = lines[position++];
    const sizeMatch = /^\tsize: ([0-9]+)$/.exec(sizeLine ?? '');
    const compressedMatch = /^\tcompressed: ([01])$/.exec(compressedLine ?? '');
    if (name === undefined || name === '' || seen.has(name) || sizeMatch === null ||
        !/^\thash: [0-9]+ [0-9]+$/.test(hashLine ?? '') || compressedMatch === null) {
      throw new Error('Replicated native part has an invalid checksum entry');
    }
    const expectedSize = sizes.get(name);
    if (expectedSize === undefined || expectedSize !== Number(sizeMatch[1])) {
      throw new Error(`Replicated native part checksum size does not match ${name}`);
    }
    if (compressedMatch[1] === '1') {
      const uncompressedSizeLine = lines[position++];
      const uncompressedHashLine = lines[position++];
      if (!/^\tuncompressed size: [0-9]+$/.test(uncompressedSizeLine ?? '') ||
          !/^\tuncompressed hash: [0-9]+ [0-9]+$/.test(uncompressedHashLine ?? '')) {
        throw new Error(`Replicated native part checksum entry is incomplete for ${name}`);
      }
    }
    seen.add(name);
  }
  if (seen.size !== expectedCount || [...sizes.keys()].some((name) => name !== 'checksums.txt' && !seen.has(name))) {
    throw new Error('Replicated native part checksums do not cover every part file');
  }
}

function formatPartName(partitionName: string, identity: PartIdentity): string {
  const base = `${partitionName}_${identity.minBlockNumber}_${identity.maxBlockNumber}_${identity.level}`;
  return identity.dataVersion === 0 ? base : `${base}_${identity.dataVersion}`;
}

function partitionInfoForRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): { readonly partition: string; readonly partitionName: string } {
  const row = rows[0];
  if (row === undefined) throw new Error('Cannot determine the partition for an empty part');
  if (metadata.partitionBy === undefined) return { partition: 'tuple()', partitionName: 'all' };
  return partitionKeyInfo(partitionFieldsForValue(metadata, partitionValueForRow(metadata, row)));
}

function partitionFieldsForValue(metadata: TableMetadata, value: ColumnValue): readonly PartitionField[] {
  const types = partitionKeyTypes(metadata);
  if (types.length === 0) return [];
  const key = metadata.partitionBy;
  const values = key?.kind === 'expression' && key.tuple ? value : [value];
  if (!Array.isArray(values) || values.length !== types.length) throw new Error('Invalid partition tuple');
  return types.map((type, index) => ({ type, value: values[index]! }));
}

function partitionInfoForId(metadata: TableMetadata, partitionId: string): { readonly partition: string; readonly partitionName: string } {
  if (metadata.partitionBy === undefined) return { partition: 'tuple()', partitionName: 'all' };
  return partitionKeyInfo(partitionFieldsForValue(metadata, JSON.parse(partitionId, bigintJsonReviver) as ColumnValue));
}

function partitionInfoForPart(
  metadata: TableMetadata,
  part: PartMetadata,
): { readonly partition: string; readonly partitionName: string } {
  if (part.partition !== undefined && part.partitionName !== undefined) {
    return { partition: part.partition, partitionName: part.partitionName };
  }
  if (metadata.partitionBy === undefined) return { partition: 'tuple()', partitionName: 'all' };
  let value: ColumnValue;
  try {
    value = JSON.parse(part.partitionId, bigintJsonReviver) as ColumnValue;
  } catch {
    return { partition: part.partitionId, partitionName: part.name.split('_')[0]! };
  }
  return partitionKeyInfo(partitionFieldsForValue(metadata, value));
}

function partitionReadContext(metadata: TableMetadata, part: PartMetadata): PartitionReadContext {
  const values = partitionKeyTypes(metadata).length === 0 ? [] :
    partitionFieldsForValue(metadata, JSON.parse(part.partitionId, bigintJsonReviver) as ColumnValue)
      .map((field) => field.value);
  return {
    name: part.name,
    partitionId: partitionInfoForPart(metadata, part).partitionName,
    values,
    dataVersion: BigInt(part.dataVersion || part.minBlockNumber || 0),
  };
}

function validatePartitionExpression(
  value: unknown,
  columns: ReadonlyMap<string, ColumnDefinition>,
): PartitionExpression {
  if (typeof value !== 'object' || value === null) throw new Error('Invalid PARTITION BY expression');
  const candidate = value as {
    readonly kind?: unknown; readonly column?: unknown; readonly expression?: unknown; readonly tuple?: unknown;
  };
  if (candidate.kind === 'expression' && candidate.column === '' && candidate.tuple === true &&
      typeof candidate.expression === 'string' && /^tuple\s*\(\s*\)$/i.test(candidate.expression)) {
    return { kind: 'expression', column: '', expression: candidate.expression, tuple: true };
  }
  if (
    (candidate.kind !== 'column' && candidate.kind !== 'toDate' && candidate.kind !== 'toYYYYMM' &&
      candidate.kind !== 'expression') ||
    typeof candidate.column !== 'string'
  ) {
    throw new Error('Invalid PARTITION BY expression');
  }
  const column = validateIdentifier(candidate.column);
  const definition = columns.get(column);
  if (definition === undefined) throw new Error(`PARTITION BY column ${column} does not exist`);
  if (definition.defaultKind === 'ALIAS') {
    throw new Error(`PARTITION BY column ${column} cannot be an ALIAS`);
  }
  if (isAggregateFunctionDataType(definition.type) || isVariantDataType(definition.type) || isJsonDataType(definition.type)) {
    throw new Error(`PARTITION BY does not support ${definition.type} column ${column}`);
  }
  if (candidate.kind === 'expression') {
    if (typeof candidate.expression !== 'string' || candidate.expression.trim() === '' ||
        (candidate.tuple !== undefined && candidate.tuple !== true) ||
        (candidate.tuple && !isTupleDataType(definition.type))) {
      throw new Error('Invalid PARTITION BY expression');
    }
  } else if (candidate.kind !== 'column') {
    const base = baseDataType(definition.type);
    const allowed = [
      'Date', 'Date32', 'DateTime', 'DateTime64', 'String',
      'UInt8', 'UInt16', 'UInt32', 'UInt64', 'UInt128', 'UInt256', 'UInt512',
      'Int8', 'Int16', 'Int32', 'Int64', 'Int128', 'Int256', 'Int512',
    ];
    if (!allowed.includes(base)) {
      throw new Error(`${candidate.kind} partitioning does not support ${definition.type} column ${column}`);
    }
  }
  const fieldTypes = candidate.kind === 'expression' && candidate.tuple && isTupleDataType(definition.type)
    ? tupleFields(definition.type).map((field) => field.type)
    : [definition.type];
  for (const type of fieldTypes) {
    if (!isArrayDataType(type) && !isMapDataType(type) && !isTupleDataType(type) &&
        /^(?:Float32|Float64|BFloat16)$/.test(baseDataType(type))) {
      throw new Error('Floating point partition keys are not supported');
    }
  }
  if (candidate.kind === 'expression') {
    return { kind: candidate.kind, column, expression: candidate.expression as string,
      ...(candidate.tuple ? { tuple: true } : {}) };
  }
  return { kind: candidate.kind, column };
}

function partitionIdForRow(
  metadata: TableMetadata,
  row: Readonly<Record<string, ColumnValue>>,
): string {
  if (metadata.partitionBy === undefined) return UNPARTITIONED_PARTITION_ID;
  return encodePartitionValue(partitionValueForRow(metadata, row));
}

function partitionIdForRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): string {
  const firstRow = rows[0];
  if (firstRow === undefined) throw new Error('Cannot determine the partition for an empty part');
  const partitionIdOf = partitionIdReader(metadata);
  const partitionId = partitionIdOf(firstRow);
  for (const row of rows) {
    if (partitionIdOf(row) !== partitionId) throw new Error('A part cannot contain rows from multiple partitions');
  }
  return partitionId;
}

const MAX_REMEMBERED_PARTITIONS = 4_096;
const DATE_BLOCK_SECONDS = 900;

/** Many rows share a partition, so the answers for the last values are kept. */
function partitionIdReader(metadata: TableMetadata): (row: Readonly<Record<string, ColumnValue>>) => string {
  const column = metadata.partitionBy?.column;
  if (metadata.partitionBy === undefined) return () => UNPARTITIONED_PARTITION_ID;
  const kind = metadata.partitionBy.kind;
  const type = metadata.columns.find((definition) => definition.name === column)?.type;
  const usesDate = (kind === 'toYYYYMM' || kind === 'toDate') && type !== undefined && baseDataType(type) === 'DateTime';
  const ids = new Map<ColumnValue, string>();
  const remember = (key: ColumnValue, id: string): string => {
    if (ids.size >= MAX_REMEMBERED_PARTITIONS) ids.clear();
    ids.set(key, id);
    return id;
  };
  return (row) => {
    const value = column === undefined ? undefined : row[column];
    if (usesDate && typeof value === 'number') {
      const block = Math.floor(value / DATE_BLOCK_SECONDS);
      const known = ids.get(block);
      if (known !== undefined) return known;
      // Both ends of the quarter of an hour have the same date, except around a change of the clock.
      const first = partitionIdForRow(metadata, { ...row, [column!]: block * DATE_BLOCK_SECONDS });
      const last = partitionIdForRow(metadata, { ...row, [column!]: Math.min((block + 1) * DATE_BLOCK_SECONDS - 1, 0xffff_ffff) });
      return first === last ? remember(block, first) : partitionIdForRow(metadata, row);
    }
    if (typeof value !== 'string' && typeof value !== 'bigint' && !(typeof value === 'number' && value !== 0)) {
      return partitionIdForRow(metadata, row);
    }
    return ids.get(value) ?? remember(value, partitionIdForRow(metadata, row));
  };
}

function partitionValueForRow(
  metadata: TableMetadata,
  row: Readonly<Record<string, ColumnValue>>,
): ColumnValue {
  const expression = metadata.partitionBy;
  if (expression === undefined) return UNPARTITIONED_PARTITION_ID;
  if (expression.kind === 'expression' && expression.tuple && expression.column === '') return [];
  const definition = metadata.columns.find((column) => column.name === expression.column);
  if (definition === undefined) throw new Error(`PARTITION BY column ${expression.column} does not exist`);
  const value = row[expression.column];
  if (value === undefined) throw new Error(`Missing ${expression.column} while evaluating PARTITION BY`);
  if (expression.kind === 'column' || expression.kind === 'expression' || value === null) return value;
  const dateText = partitionDateText(value, definition.type);
  if (expression.kind === 'toDate') return dateToDayNumber(dateText.slice(0, 10));
  return Number(`${dateText.slice(0, 4)}${dateText.slice(5, 7)}`);
}

function partitionDateText(value: ColumnValue, type: DataType): string {
  const base = baseDataType(type);
  if (base === 'Date') {
    return dayNumberToDate(value as number);
  }
  if (base === 'Date32') {
    return dayNumberToDate32(value as number);
  }
  if (base === 'DateTime') {
    if (typeof value !== 'number') throw new Error(`Invalid ${type} value for date partition`);
    return secondNumberToDateTime(value, timeZoneOf(type));
  }
  if (base === 'DateTime64') {
    if (typeof value !== 'bigint') throw new Error(`Invalid ${type} value for date partition`);
    const precision = dateTime64PrecisionOf(type);
    if (precision === undefined) throw new Error(`Missing precision for ${type}`);
    return formatDateTime64Value(value, precision, timeZoneOf(type));
  }
  const days = normalizeValue('Date', value);
  if (typeof days !== 'number') throw new Error(`Invalid ${type} value for date partition`);
  return dayNumberToDate(days);
}

function partitionIdForDropValue(metadata: TableMetadata, value: PartitionValue): string {
  const expression = metadata.partitionBy;
  const fields = partitionFieldValues(partitionKeyTypes(metadata), value, normalizeValue);
  if (fields.length === 0) return UNPARTITIONED_PARTITION_ID;
  return encodePartitionValue(expression?.kind === 'expression' && expression.tuple ? [...fields] : fields[0]!);
}

function encodePartitionValue(value: ColumnValue): string {
  const encoded = JSON.stringify(value, bigintJsonReplacer);
  if (encoded === undefined) throw new Error('Could not encode partition value');
  return encoded;
}

function checkPartitionCount(count: number, limit = Infinity): void {
  if (count <= limit) return;
  throw new ClickHouseError('TOO_MANY_PARTS', `Too many partitions for single INSERT block (more than ${limit}). The limit is controlled by ` +
    "'max_partitions_per_insert_block' setting. Large number of partitions is a common misconception. It will lead to severe negative performance " +
    'impact, including slow server startup, slow INSERT queries and slow SELECT queries. Recommended total number of partitions for a table is ' +
    'under 1000..10000. Please note, that partitioning is not intended to speed up SELECT queries (ORDER BY key is sufficient to make range ' +
    'queries fast). Partitions are intended for data manipulation (DROP PARTITION, etc).');
}

export function withoutKeeper(): ClickHouseError {
  return new ClickHouseError('TABLE_IS_READ_ONLY', 'Table is in readonly mode, because the server has no connection to Keeper');
}

function rememberedInsert(key: string, { minBlockNumber }: PartMetadata): RememberedInsert {
  return { key, ...(minBlockNumber === undefined ? {} : { block: minBlockNumber }) };
}

function normalizeRow(
  columns: readonly ColumnDefinition[],
  input: InsertRow,
  rowIndex: number,
): Record<string, ColumnValue> {
  const known = new Set(columns.map((column) => column.name));
  for (const name of Object.keys(input)) {
    if (!known.has(name)) throw new Error(`Unknown column ${name} in insert row ${rowIndex}`);
  }
  const row: Record<string, ColumnValue> = {};
  for (const column of columns) {
    row[column.name] = normalizeValue(
      column.type,
      column.name in input ? input[column.name] : defaultValueForType(column.type),
    );
  }
  return row;
}

function removeAliasValues(
  columns: readonly ColumnDefinition[],
  row: Readonly<Record<string, ColumnValue>>,
): Record<string, ColumnValue> {
  const stored: Record<string, ColumnValue> = {};
  for (const column of columns) {
    if (column.defaultKind === 'ALIAS') continue;
    const value = row[column.name];
    if (value === undefined) throw new Error(`Missing ${column.name} in stored row`);
    stored[column.name] = value;
  }
  return stored;
}

function memoryChunksBytes(metadata: TableMetadata, chunks: readonly MemoryChunk[]): bigint {
  let bytes = 0n;
  const columns = metadata.columns.filter((column) => column.defaultKind !== 'ALIAS');
  for (const chunk of chunks) {
    for (const column of columns) {
      const values = mapPreservingFloatBits(chunk.rows, (row) =>
        Object.prototype.hasOwnProperty.call(row, column.name)
          ? row[column.name]!
          : defaultValueForType(column.type));
      const encoded = encodeColumn(column.type, values, metadata.indexGranularity, { method: 'NONE' });
      bytes += BigInt(encoded.data.byteLength + (encoded.nullMap?.byteLength ?? 0));
    }
  }
  return bytes;
}

function validateMutationRow(
  columns: readonly ColumnDefinition[],
  input: Readonly<Record<string, ColumnValue>>,
  rowIndex: number,
  known: ReadonlySet<string> = new Set(columns.map((column) => column.name)),
): Record<string, ColumnValue> {
  const names = Object.keys(input);
  let complete = names.length === columns.length;
  for (let index = 0; index < names.length && complete; index += 1) {
    complete = names[index] === columns[index]!.name && input[names[index]!] !== undefined;
  }
  if (complete) return { ...input };
  for (const name of Object.keys(input)) {
    if (!known.has(name)) throw new Error(`Unknown column ${name} in mutation row ${rowIndex}`);
  }
  const row: Record<string, ColumnValue> = {};
  for (const column of columns) {
    const value = input[column.name];
    if (value === undefined) throw new Error(`Missing ${column.name} in mutation row ${rowIndex}`);
    row[column.name] = value;
  }
  return row;
}

function failureText(error: unknown): string {
  const { code, name, message } = describeError(error);
  return `Code: ${code}. DB::Exception: ${message}. (${name})`;
}

/**
 * What a column holds where nothing was written: the row of an outer join without a match, an element beyond the end of
 * an array, a field that the input leaves out. For Date32 that is day 0, while the default of the type itself, which a
 * column left out of an INSERT gets, is the first day of its range.
 */
export function blankValueForType(type: DataType): ColumnValue {
  return defaultValueForType(type, 0);
}

export function defaultValueForType(type: DataType, date32 = -25_567): ColumnValue {
  if (isVariantDataType(type)) return null;
  if (type === 'Dynamic') return new DynamicValue('Nothing', null);
  if (isAggregateFunctionDataType(type)) return createEmptyAggregateFunctionState(type);
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return defaultValueForType(simpleAggregate.argumentType, date32);
  if (isNullableValueType(type)) return null;
  if (isArrayDataType(type)) return [];
  if (isMapDataType(type)) return [];
  if (isTupleDataType(type)) return tupleFields(type).map((field) => defaultValueForType(field.type, date32));
  const baseType = baseDataType(type);
  if (baseType === 'JSON') return normalizeValue(type, Object.create(null) as Record<string, unknown>);
  if (isFixedStringDataType(baseType)) return Buffer.alloc(fixedStringLength(baseType));
  switch (baseType) {
    case 'String': return '';
    case 'Bool': return false;
    case 'Date32': return date32;
    case 'Enum8':
    case 'Enum16': return enumDefaultValue(type);
    case 'Nothing': return null;
    case 'UInt64':
    case 'Int64':
    case 'UInt128':
    case 'Int128':
    case 'UInt256':
    case 'Int256':
    case 'UInt512':
    case 'Int512':
    case 'DateTime64':
    case 'Time64':
    case 'Decimal32':
    case 'Decimal64':
    case 'Decimal128':
    case 'Decimal256':
    case 'Decimal512': return 0n;
    case 'IPv4': return normalizeAddressValue('IPv4', '0.0.0.0');
    case 'IPv6':
    case 'UUID': return 0n;
    default: return 0;
  }
}

const MAX_RANKED_TEXTS = 4_096;

/** Sorts rows by their key columns. Rows often arrive in order already, which one pass finds out. */
function sortRows(rows: Readonly<Record<string, ColumnValue>>[], orderBy: readonly string[]): void {
  if (orderBy.length === 0) return;
  if (rows.length < 2) return;
  const keys = orderBy.map((name) => sortKeyColumn(rows, name));
  const compare = (left: number, right: number): number => {
    for (let index = 0; index < keys.length; index += 1) {
      const result = keys[index]!(left, right);
      if (result !== 0) return result;
    }
    return 0;
  };
  let sorted = true;
  for (let index = 1; index < rows.length && sorted; index += 1) sorted = compare(index - 1, index) <= 0;
  if (sorted) return;
  const order = Uint32Array.from(rows, (_, index) => index);
  // Equal keys keep their order, which the position decides because typed arrays are not sorted in a stable way everywhere.
  order.sort((left, right) => compare(left, right) || left - right);
  const source = rows.slice();
  for (let index = 0; index < order.length; index += 1) rows[index] = source[order[index]!]!;
}

/** Compares two rows by one key column. The values are copied first, because reading them from the rows costs more than comparing. */
function sortKeyColumn(
  rows: readonly Readonly<Record<string, ColumnValue>>[], name: string,
): (left: number, right: number) => number {
  const first = rows[0]![name];
  if (typeof first === 'number') {
    const numbers = new Float64Array(rows.length);
    let index = 0;
    for (; index < rows.length; index += 1) {
      const value = rows[index]![name];
      if (typeof value !== 'number' || value !== value) break;
      numbers[index] = value;
    }
    if (index === rows.length) return (left, right) => numbers[left]! - numbers[right]! || (numbers[left]! < numbers[right]! ? -1 : numbers[left]! > numbers[right]! ? 1 : 0);
  }
  const values = rows.map((row) => row[name]);
  if (typeof first !== 'string') return (left, right) => compareValues(values[left], values[right]);
  // Texts that repeat are ranked once.
  const ranks = new Map<ColumnValue | undefined, number>();
  for (const value of values) {
    ranks.set(value, 0);
    if (ranks.size > MAX_RANKED_TEXTS || typeof value !== 'string') return (left, right) => compareValues(values[left], values[right]);
  }
  [...ranks.keys()].sort(compareValues).forEach((value, rank) => ranks.set(value, rank));
  const positions = Uint32Array.from(values, (value) => ranks.get(value)!);
  return (left, right) => positions[left]! - positions[right]!;
}

function tableSortingKey(metadata: TableMetadata): readonly string[] {
  if (metadata.engine !== 'VersionedCollapsingMergeTree' || metadata.versionColumn === undefined ||
      metadata.orderBy.includes(metadata.versionColumn)) {
    return metadata.orderBy;
  }
  return [...metadata.orderBy, metadata.versionColumn];
}

function isMergingEngine(engine: TableEngine): boolean {
  return engine === 'ReplacingMergeTree' || engine === 'SummingMergeTree' || engine === 'AggregatingMergeTree' ||
    engine === 'CollapsingMergeTree' || engine === 'VersionedCollapsingMergeTree' || engine === 'CoalescingMergeTree';
}

function optimizeInsertedRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): Record<string, ColumnValue>[] {
  switch (metadata.engine) {
    case 'ReplacingMergeTree': return deduplicateReplacingRows(metadata, rows);
    case 'SummingMergeTree': return sumSummingRows(metadata, rows, true);
    case 'AggregatingMergeTree': return aggregateRows(metadata, rows);
    case 'CollapsingMergeTree': return collapseCollapsingRows(metadata, rows);
    case 'VersionedCollapsingMergeTree': return collapseVersionedCollapsingRows(metadata, rows);
    case 'CoalescingMergeTree': return coalesceRows(metadata, rows);
    default: return rows.map((row) => ({ ...row }));
  }
}

function sumSummingRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
  removeDefaultValues = false,
): Record<string, ColumnValue>[] {
  const excluded = new Set([...metadata.orderBy, ...(metadata.partitionBy === undefined ? [] : [metadata.partitionBy.column])]);
  const requested = metadata.summingColumns === undefined ? undefined : new Set(metadata.summingColumns);
  const summingColumns = metadata.columns.filter((column) => column.defaultKind !== 'ALIAS' && !excluded.has(column.name) &&
    (requested === undefined || requested.has(column.name)) &&
    (simpleAggregateFunctionInfo(column.type) !== undefined || isAggregateFunctionDataType(column.type) ||
      isSummableColumn(column.type, true)));
  const groups = new Map<string, Record<string, ColumnValue>>();
  for (const row of rows) {
    const key = JSON.stringify(
      metadata.orderBy.map((column) => row[column]),
      bigintJsonReplacer,
    );
    let current = groups.get(key);
    if (current === undefined) {
      current = { ...row };
      groups.set(key, current);
      continue;
    }
    for (const definition of summingColumns) {
      const { name, type } = definition;
      const left = current[name];
      const right = row[name];
      if (left === undefined || right === undefined) throw new Error(`SummingMergeTree column ${name} is missing a value`);
      const simple = simpleAggregateFunctionInfo(type);
      if (simple !== undefined) {
        current[name] = mergeSimpleAggregateValues(simple.functionName, simple.argumentType, left, right);
      } else if (isAggregateFunctionDataType(type)) {
        current[name] = mergeAggregateFunctionStates(type, left, right);
      } else if (left === null || right === null) {
        current[name] = left === null ? right : left;
      } else {
        current[name] = addStoredNumeric(type, left, right);
      }
    }
  }
  const result = [...groups.values()];
  if (!removeDefaultValues || summingColumns.length === 0) return result;
  return result.filter((row) => summingColumns.some(({ name, type }) => {
    if (simpleAggregateFunctionInfo(type) !== undefined || isAggregateFunctionDataType(type)) return true;
    const value = row[name];
    return isNullableValueType(type) ? value !== null : value !== false && value !== 0 && value !== 0n;
  }));
}

function aggregateRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): Record<string, ColumnValue>[] {
  type AggregateColumn =
    | { readonly name: string; readonly kind: 'simple'; readonly info: NonNullable<ReturnType<typeof simpleAggregateFunctionInfo>> }
    | {
      readonly name: string;
      readonly kind: 'state';
      readonly info: NonNullable<ReturnType<typeof aggregateFunctionInfo>>;
      readonly type: DataType;
    };
  const aggregateColumns = metadata.columns.reduce<AggregateColumn[]>((result, column) => {
    if (column.defaultKind === 'ALIAS') return result;
    const simpleInfo = simpleAggregateFunctionInfo(column.type);
    if (simpleInfo !== undefined) {
      result.push({ name: column.name, kind: 'simple', info: simpleInfo });
      return result;
    }
    const aggregateInfo = aggregateFunctionInfo(column.type);
    if (aggregateInfo !== undefined) {
      result.push({ name: column.name, kind: 'state', info: aggregateInfo, type: column.type });
    }
    return result;
  }, []);
  // The aggregates of the registry merge all states of a key at once, into a new state.
  const registered = aggregateColumns.filter((column) => column.kind === 'state' && column.info.instance !== undefined);
  const states = new Map<Record<string, ColumnValue>, ColumnValue[][]>();
  const groups = new Map<string, Record<string, ColumnValue>>();
  for (const row of rows) {
    const key = JSON.stringify(metadata.orderBy.map((column) => row[column]), bigintJsonReplacer);
    let current = groups.get(key);
    if (current === undefined) {
      current = { ...row };
      groups.set(key, current);
      if (registered.length > 0) states.set(current, registered.map(({ name }) => [row[name]!]));
      continue;
    }
    registered.forEach(({ name }, index) => states.get(current!)![index]!.push(row[name]!));
    for (const aggregateColumn of aggregateColumns) {
      if (registered.includes(aggregateColumn)) continue;
      const { name } = aggregateColumn;
      const left = current[name];
      const right = row[name];
      if (left === undefined || right === undefined) {
        throw new Error(`AggregatingMergeTree column ${name} is missing a value`);
      }
      current[name] = aggregateColumn.kind === 'simple'
        ? mergeSimpleAggregateValues(aggregateColumn.info.functionName, aggregateColumn.info.argumentType, left, right)
        : mergeAggregateFunctionStates(aggregateColumn.type, left, right);
    }
  }
  for (const [row, columns] of states) {
    registered.forEach((column, index) => {
      if (column.kind === 'state') row[column.name] = Buffer.from(mergeAggregateFunctionStateValues(column.type, columns[index]!));
    });
  }
  return [...groups.values()];
}

function mergeSimpleAggregateValues(
  functionName: string,
  argumentType: DataType,
  left: ColumnValue,
  right: ColumnValue,
): ColumnValue {
  if (/^(?:timeseriesgrouparray|(?:sum|min|max)map)$/.test(functionName) || registeredAggregate(functionName) !== undefined) {
    const type = aggregateFunctionDataType(functionName, [argumentType]);
    return normalizeValue(argumentType, aggregateFunctionValueForRows(type, [[left], [right]]));
  }
  const normalizeInteger = (value: bigint): ColumnValue => {
    const base = baseDataType(argumentType);
    if (base === 'Bool') return normalizeValue(argumentType, value !== 0n);
    return normalizeValue(argumentType, /^(?:U?Int)(?:8|16|32)$/.test(base) ? Number(value) : value);
  };
  if (functionName === 'grouparrayarray') {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      throw new Error(`SimpleAggregateFunction(groupArrayArray, ${argumentType}) requires array values`);
    }
    return normalizeValue(argumentType, [...left, ...right]);
  }
  if (functionName === 'any' || functionName === 'anylast') {
    if (functionName === 'any') {
      return left !== null ? left : right !== null ? right : defaultValueForType(argumentType);
    }
    return right !== null ? right : left !== null ? left : defaultValueForType(argumentType);
  }
  if (functionName === 'min' || functionName === 'max') {
    if (left === null) return right;
    if (right === null) return left;
    const comparison = compareAggregateValues(left, right);
    return functionName === 'min'
      ? comparison <= 0 ? left : right
      : comparison >= 0 ? left : right;
  }
  if (/^groupbit(?:and|or|xor)$/.test(functionName)) {
    if (left === null) return right;
    if (right === null) return left;
    const integer = (value: ColumnValue): bigint => {
      if (typeof value === 'boolean') return value ? 1n : 0n;
      if (typeof value === 'number' || typeof value === 'bigint') return BigInt(value);
      throw new Error(`SimpleAggregateFunction(${functionName}, ${argumentType}) requires integer values`);
    };
    const a = integer(left), b = integer(right);
    const result = functionName === 'groupbitand' ? a & b : functionName === 'groupbitor' ? a | b : a ^ b;
    return normalizeInteger(result);
  }
  if (functionName === 'sumwithoverflow') {
    if (left === null) return right;
    if (right === null) return left;
    const base = baseDataType(argumentType);
    if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
      if (typeof left !== 'number' || typeof right !== 'number') throw new Error('Expected floating point values');
      return normalizeValue(argumentType, left + right);
    }
    const integer = (value: ColumnValue): bigint => {
      if (typeof value === 'boolean') return value ? 1n : 0n;
      if (typeof value === 'number' || typeof value === 'bigint') return BigInt(value);
      throw new Error('Expected integer values');
    };
    const sum = integer(left) + integer(right);
    const decimal = decimalTypeInfo(argumentType);
    if (decimal !== undefined) {
      return BigInt.asIntN(decimal.width, sum);
    }
    if (base === 'Bool') return decodeBoolByte(Number(BigInt.asUintN(8, sum)));
    const width = Number(/\d+$/.exec(base)?.[0]);
    if (!Number.isSafeInteger(width)) throw new Error(`Unsupported sumWithOverflow type ${argumentType}`);
    return normalizeInteger(base.startsWith('Int') ? BigInt.asIntN(width, sum) : BigInt.asUintN(width, sum));
  }
  if (functionName === 'sum') {
    if (left === null) return right ?? normalizeValue(argumentType, 0);
    if (right === null) return left;
    return addStoredNumeric(argumentType, left, right);
  }
  throw new Error(`Unsupported SimpleAggregateFunction ${functionName}`);
}

function addStoredNumeric(type: DataType, left: ColumnValue | undefined, right: ColumnValue | undefined): ColumnValue {
  const base = baseDataType(type);
  if (base === 'Bool') return decodeBoolByte((encodeBoolByte(left) + encodeBoolByte(right)) & 0xff);
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
    if (typeof left !== 'number' || typeof right !== 'number') throw new Error(`Expected ${type} values`);
    return base === 'BFloat16' ? roundBFloat16(left + right) : base === 'Float32' ? Math.fround(left + right) : left + right;
  }
  const decimal = decimalTypeInfo(type);
  const integer = /^(U?)Int(8|16|32|64|128|256|512)$/.exec(base);
  const width = decimal?.width ?? (integer === null ? undefined : Number(integer[2]));
  if (width === undefined ||
      (typeof left !== 'bigint' && (typeof left !== 'number' || !Number.isSafeInteger(left))) ||
      (typeof right !== 'bigint' && (typeof right !== 'number' || !Number.isSafeInteger(right)))) {
    throw new Error(`Expected integer values for ${type}`);
  }
  const sum = BigInt(left) + BigInt(right);
  const wrapped = decimal !== undefined || integer?.[1] !== 'U' ? BigInt.asIntN(width, sum) : BigInt.asUintN(width, sum);
  return decimal !== undefined || width >= 64 ? wrapped : Number(wrapped);
}

function compareAggregateValues(left: ColumnValue, right: ColumnValue): number {
  if (left === null || right === null) {
    if (left === right) return 0;
    return left === null ? -1 : 1;
  }
  if (typeof left === 'boolean') left = Number(left);
  if (typeof right === 'boolean') right = Number(right);
  if (Array.isArray(left) && Array.isArray(right)) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const compared = compareAggregateValues(left[index] ?? null, right[index] ?? null);
      if (compared !== 0) return compared;
    }
    return left.length - right.length;
  }
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return Buffer.compare(Buffer.from(left), Buffer.from(right));
  }
  if (typeof left !== typeof right) throw new Error('SimpleAggregateFunction values must have a consistent type');
  if (typeof left === 'string' && typeof right === 'string') {
    return Buffer.compare(Buffer.from(left), Buffer.from(right));
  }
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function collapseCollapsingRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
  onlyPositiveSign = false,
): Record<string, ColumnValue>[] {
  const signColumn = metadata.signColumn;
  if (signColumn === undefined) throw new Error('CollapsingMergeTree metadata is missing its sign column');
  const groups = new Map<string, Readonly<Record<string, ColumnValue>>[]>();
  for (const row of rows) {
    const key = JSON.stringify(metadata.orderBy.map((column) => row[column]), bigintJsonReplacer);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  const collapsed: Record<string, ColumnValue>[] = [];
  for (const group of groups.values()) {
    let positiveCount = 0;
    let negativeCount = 0;
    let lastSign: ColumnValue | undefined;
    let firstNegative: Readonly<Record<string, ColumnValue>> | undefined;
    let lastPositive: Readonly<Record<string, ColumnValue>> | undefined;
    for (const row of group) {
      const sign = row[signColumn];
      if (sign === 1) {
        positiveCount += 1;
        lastPositive = row;
      } else if (sign === -1) {
        negativeCount += 1;
        firstNegative ??= row;
      } else {
        throw new Error(`CollapsingMergeTree sign column ${signColumn} contains a value other than -1 or 1`);
      }
      lastSign = sign;
    }

    const keepsRows = (lastSign === 1 || positiveCount !== negativeCount) &&
      (positiveCount > 0 || negativeCount > 0);
    if (!keepsRows) continue;
    if (positiveCount <= negativeCount && !onlyPositiveSign && firstNegative !== undefined) {
      collapsed.push({ ...firstNegative });
    }
    if (positiveCount >= negativeCount && lastPositive !== undefined) {
      collapsed.push({ ...lastPositive });
    }
  }
  return collapsed;
}

function collapseVersionedCollapsingRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): Record<string, ColumnValue>[] {
  const signColumn = metadata.signColumn;
  if (signColumn === undefined) {
    throw new Error('VersionedCollapsingMergeTree metadata is missing its sign column');
  }
  const groups = new Map<string, Readonly<Record<string, ColumnValue>>[]>();
  const sortingKey = tableSortingKey(metadata);
  for (const row of rows) {
    const key = JSON.stringify(sortingKey.map((column) => row[column]), bigintJsonReplacer);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  const collapsed: Record<string, ColumnValue>[] = [];
  for (const group of groups.values()) {
    const unmatched: Readonly<Record<string, ColumnValue>>[] = [];
    for (const row of group) {
      const sign = row[signColumn];
      if (sign !== 1 && sign !== -1) {
        throw new Error(`VersionedCollapsingMergeTree sign column ${signColumn} contains a value other than -1 or 1`);
      }
      const previous = unmatched[unmatched.length - 1];
      if (previous === undefined || previous[signColumn] === sign) {
        unmatched.push(row);
      } else {
        unmatched.pop();
      }
    }
    collapsed.push(...unmatched.map((row) => ({ ...row })));
  }
  return collapsed;
}

function coalesceRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
): Record<string, ColumnValue>[] {
  const orderBy = new Set(metadata.orderBy);
  const partitionColumn = metadata.partitionBy?.column;
  const columns = metadata.coalescingColumns?.length
    ? metadata.coalescingColumns
    : metadata.columns
      .filter((column) => column.defaultKind !== 'ALIAS' && !orderBy.has(column.name) &&
        column.name !== partitionColumn)
      .map((column) => column.name);
  const groups = new Map<string, Readonly<Record<string, ColumnValue>>[]>();
  for (const row of rows) {
    const key = JSON.stringify(metadata.orderBy.map((column) => row[column]), bigintJsonReplacer);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  const coalesced: Record<string, ColumnValue>[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    if (first === undefined) continue;
    const result = { ...first };
    for (let rowIndex = 1; rowIndex < group.length; rowIndex += 1) {
      const row = group[rowIndex]!;
      for (const name of columns) {
        const value = row[name];
        if (value !== null && value !== undefined) result[name] = value;
      }
    }
    coalesced.push(result);
  }
  return coalesced;
}

function isSummableColumn(type: DataType, allowNullable = false): boolean {
  return (allowNullable || !isNullableValueType(type)) && !isAggregateFunctionDataType(type) && !isArrayDataType(type) &&
    [
      'UInt8', 'UInt16', 'UInt32', 'UInt64', 'UInt128', 'UInt256', 'UInt512',
      'Int8', 'Int16', 'Int32', 'Int64', 'Int128', 'Int256', 'Int512',
      'Bool', 'Float32', 'Float64', 'BFloat16', 'Decimal32', 'Decimal64', 'Decimal128', 'Decimal256', 'Decimal512',
    ]
      .includes(baseDataType(type));
}

function validateDistributedTableOptions(
  engine: TableEngine,
  clusterName: unknown,
  remoteDatabase: unknown,
  remoteTable: unknown,
  shardingKey: unknown,
): {
  readonly clusterName?: string;
  readonly remoteDatabase?: string;
  readonly remoteTable?: string;
  readonly shardingKey?: string;
} {
  if (engine !== 'Distributed') {
    if (clusterName !== undefined || remoteDatabase !== undefined || remoteTable !== undefined || shardingKey !== undefined) {
      throw new Error('Distributed table options require the Distributed engine');
    }
    return {};
  }
  if (typeof clusterName !== 'string' || typeof remoteDatabase !== 'string' || typeof remoteTable !== 'string') {
    throw new Error('Distributed requires cluster, database, and table arguments');
  }
  if (shardingKey !== undefined && (typeof shardingKey !== 'string' || shardingKey.trim() === '')) {
    throw new Error('Distributed sharding key must be a SQL expression');
  }
  return {
    clusterName: validateIdentifier(clusterName),
    remoteDatabase: validateIdentifier(remoteDatabase),
    remoteTable: validateIdentifier(remoteTable),
    ...(shardingKey === undefined ? {} : { shardingKey: shardingKey.trim() }),
  };
}

function validateReplicatedTableOptions(
  engine: TableEngine,
  replicationPath: unknown,
  replicaName: unknown,
): { readonly replicationPath?: string; readonly replicaName?: string } {
  if (engine !== 'ReplicatedMergeTree') {
    if (replicationPath !== undefined || replicaName !== undefined) {
      throw new Error('Replication options require the ReplicatedMergeTree engine');
    }
    return {};
  }
  if (typeof replicationPath !== 'string' || typeof replicaName !== 'string') {
    throw new Error('ReplicatedMergeTree requires a Keeper path and replica name');
  }
  const pathSegments = replicationPath.split('/');
  if (!replicationPath.startsWith('/') || replicationPath === '/' || replicationPath.endsWith('/') ||
      pathSegments.some((segment, index) => index > 0 && (segment === '' || segment === '.' || segment === '..')) ||
      replicationPath.includes('\u0000')) {
    throw new Error('ReplicatedMergeTree Keeper path must be an absolute path without empty or relative segments');
  }
  if (replicaName.trim() === '' || replicaName === '.' || replicaName === '..' ||
      replicaName.includes('/') || replicaName.includes('\u0000')) {
    throw new Error('ReplicatedMergeTree replica name must be a non-empty Keeper path segment');
  }
  return { replicationPath, replicaName };
}

/** Replaces the TTL clause of a table. `ttl` is the clause with the rules that do not delete rows. */
function withTableTtl(
  metadata: TableMetadata, rules: readonly TableTtlRule[] | undefined, ttl: readonly TableTtl[] | undefined, parts: readonly string[],
): TableMetadata {
  const { ttlRules: _rules, ttlUnmaterializedParts: _parts, description, ...rest } = metadata;
  const { ttl: _ttl, ...text } = description ?? {};
  const validated = validateTableTtlRules(rules, metadata.engine);
  return {
    ...rest, ...(validated === undefined ? {} : { ttlRules: validated }),
    ...(hasRowTtl({ ttlRules: validated, description: { ttl } }) ? { ttlUnmaterializedParts: parts } : {}),
    ...(description === undefined ? {} : { description: { ...text, ...(ttl === undefined ? {} : { ttl }) } }),
  };
}

/** The row of a table in memory after ALTER TABLE. As in ClickHouse, a new column has the default value of its type in existing rows. */
function alteredMemoryRow(
  metadata: TableMetadata, alteration: TableAlteration, row: Readonly<Record<string, ColumnValue>>,
): Record<string, ColumnValue> {
  const result = emptyRow(metadata.columns.filter(isStored), defaultValueForType);
  for (const column of metadata.columns.filter(isStored)) {
    const origin = alteration.origins.get(column.name);
    const value = origin === undefined ? undefined : row[origin];
    if (value !== undefined) result[column.name] = value;
  }
  for (const column of metadata.columns.filter(isStored)) {
    if (alteration.origins.has(column.name)) result[column.name] = alteration.convert(column, result[column.name]!, result);
  }
  return result;
}

function assertMutationSupported(metadata: TableMetadata, operation: string): void {
  if (metadata.engine === 'Join' || metadata.engine === 'Set' || metadata.engine === 'Dictionary' || metadata.engine === 'Alias' || metadata.engine === 'GenerateRandom' ||
      ((metadata.engine === 'Merge' || metadata.engine === 'Null') && !operation.includes('COLUMN'))) {
    throw new Error(`${operation} is not supported by ${metadata.engine}`);
  }
}

function isVersionColumnType(type: DataType): boolean {
  return !isNullableValueType(type) && !isAggregateFunctionDataType(type) && !isArrayDataType(type) &&
    [
      'UInt8', 'UInt16', 'UInt32', 'UInt64', 'UInt128', 'UInt256', 'UInt512',
      'Int8', 'Int16', 'Int32', 'Int64', 'Int128', 'Int256', 'Int512',
      'Date', 'Date32', 'DateTime', 'DateTime64', 'Time', 'Time64',
    ].includes(baseDataType(type));
}

/** Keeps the first of the rows that are equal in some columns. */
function distinctRows(rows: readonly Record<string, ColumnValue>[], columns: readonly string[]): Record<string, ColumnValue>[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = JSON.stringify(columns.map((column) => row[column]), (_name, value: unknown) =>
      typeof value === 'bigint' ? { bigint: value.toString() } :
        typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0)) ? { number: Object.is(value, -0) ? '-0' : String(value) } : value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function deduplicateReplacingRows(
  metadata: TableMetadata,
  rows: readonly Readonly<Record<string, ColumnValue>>[],
  removeDeleted = false,
): Record<string, ColumnValue>[] {
  const winners = new Map<string, Readonly<Record<string, ColumnValue>>>();
  for (const row of rows) {
    const key = JSON.stringify(
      metadata.orderBy.map((column) => row[column]),
      (_name, value: unknown) => typeof value === 'bigint' ? { $bigint: value.toString() } : value,
    );
    const current = winners.get(key);
    if (current !== undefined && metadata.versionColumn !== undefined) {
      const incomingVersion = row[metadata.versionColumn];
      const currentVersion = current[metadata.versionColumn];
      if (compareValues(incomingVersion, currentVersion) < 0) continue;
    }
    winners.set(key, row);
  }
  return [...winners.values()]
    .filter((row) => !removeDeleted || metadata.deletedColumn === undefined || row[metadata.deletedColumn] !== 1)
    .map((row) => ({ ...row }));
}

function rowsEqual(
  left: Readonly<Record<string, ColumnValue>>,
  right: Readonly<Record<string, ColumnValue>>,
  columns: readonly ColumnDefinition[],
): boolean {
  return columns.every((column) => columnValuesEqual(left[column.name]!, right[column.name]!));
}

function columnValuesEqual(left: ColumnValue, right: ColumnValue): boolean {
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return Buffer.compare(Buffer.from(left), Buffer.from(right)) === 0;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) =>
      right[index] !== undefined && columnValuesEqual(value, right[index]),
    );
  }
  return Object.is(left, right);
}

function compareValues(left: ColumnValue | undefined, right: ColumnValue | undefined): number {
  if (left === undefined || right === undefined) {
    throw new Error('Cannot compare a missing sort key');
  }
  // NULL comes after all values.
  if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
  if (typeof left === 'bigint' && typeof right === 'bigint') return left < right ? -1 : left > right ? 1 : 0;
  if (typeof left === 'boolean') left = Number(left);
  if (typeof right === 'boolean') right = Number(right);
  if (Array.isArray(left) && Array.isArray(right)) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const compared = compareValues(left[index], right[index]);
      if (compared !== 0) return compared;
    }
    return left.length - right.length;
  }
  const bytes = compareStringBytes(left, right);
  if (bytes !== undefined) return bytes;
  if (typeof left !== typeof right) {
    throw new Error('Sort keys must have a consistent type');
  }
  if (typeof left === 'number' && typeof right === 'number') return compareSortingNumbers(left, right);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isPrimaryIndexValue(value: unknown): value is ColumnValue {
  if (value === null || typeof value === 'string' || typeof value === 'number' ||
      typeof value === 'bigint' || typeof value === 'boolean' || value instanceof Uint8Array) return true;
  return Array.isArray(value) && value.every(isPrimaryIndexValue);
}

function isSupportedOrderKeyType(type: DataType): boolean {
  if (isArrayDataType(type) || isMapDataType(type)) return false;
  if (isTupleDataType(type)) return tupleFields(type).every((field) => isSupportedOrderKeyType(field.type));
  return true;
}

function isTemporaryArtifactName(name: string): boolean {
  if (name.startsWith('.tmp-')) return true;
  const marker = name.lastIndexOf('.tmp-');
  if (marker < 0) return false;
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name.slice(marker + 5));
}

function isValidDeleteMaskFileName(value: unknown): value is string {
  return typeof value === 'string' &&
    /^mask-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.bin$/i.test(value);
}

async function readPartDeleteMask(
  partPath: string, part: PartMetadata, name: string | undefined,
): Promise<Buffer | undefined> {
  if (name === undefined) return undefined;
  const mask = await readFile(join(partPath, 'delete_masks', name));
  if (mask.byteLength !== Math.ceil(part.rows / 8)) throw new Error(`Part ${part.name} has an invalid delete mask`);
  const trailingBits = part.rows % 8;
  const finalByte = mask[mask.length - 1];
  if (trailingBits !== 0 && (finalByte === undefined || (finalByte & ~((1 << trailingBits) - 1)) !== 0)) {
    throw new Error(`Part ${part.name} has an invalid delete mask`);
  }
  return mask;
}

function consecutiveOffsets(start: number, count: number): number[] {
  const offsets = new Array<number>(count);
  for (let i = 0; i < count; i += 1) offsets[i] = start + i;
  return offsets;
}

/** Keep the implicit whole granule until the first rejection. Masked rows are never tested. */
function filterOffsets(count: number, offsets: number[] | undefined, matches: (index: number) => boolean): number[] | undefined {
  if (offsets !== undefined) return offsets.filter(matches);
  let selected: number[] | undefined;
  for (let i = 0; i < count; i += 1) {
    if (matches(i)) selected?.push(i);
    else selected ??= consecutiveOffsets(0, i);
  }
  return selected;
}

function isRowMasked(mask: Buffer | undefined, rowOffset: number): boolean {
  if (mask === undefined) return false;
  const byte = mask[rowOffset >> 3];
  return byte !== undefined && (byte & (1 << (rowOffset & 7))) !== 0;
}

function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  return writeAtomic(path, JSON.stringify(value, bigintJsonReplacer));
}

async function writeAtomic(path: string, data: string | Buffer): Promise<void> {
  const temporaryPath = `${path}.tmp-${randomUUID()}`;
  try {
    await writeData(temporaryPath, data);
    await renamePath(temporaryPath, path);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function minMaxIndexPath(partPath: string, name: string): string {
  return join(partPath, 'indexes', `${name}.idx`);
}

async function writeMinMaxIndexFile(
  partPath: string,
  index: MinMaxIndexDefinition,
  values: readonly ColumnValue[],
  tableIndexGranularity: number,
  type: DataType,
  textTransform: TextIndexTransformer | undefined,
  japanese: JapaneseTokenizer | null,
): Promise<void> {
  const builder = createMinMaxIndexBuildState(index, tableIndexGranularity, type, textTransform, japanese);
  appendMinMaxIndexValues(builder, index, values);
  await writeMinMaxIndexEntries(partPath, index, finishMinMaxIndexBuild(builder));
}

function createMinMaxIndexBuildState(
  index: MinMaxIndexDefinition,
  tableIndexGranularity: number,
  type: DataType,
  textTransform: TextIndexTransformer | undefined,
  japanese: JapaneseTokenizer | null,
): MinMaxIndexBuildState {
  const rowsPerIndexGranule = tableIndexGranularity * index.granularity;
  if (!Number.isSafeInteger(rowsPerIndexGranule) || rowsPerIndexGranule < 1) {
    throw new Error(`Invalid granularity for skipping index ${index.name}`);
  }
  const components = isTupleDataType(type)
    ? tupleFields(type).map((field) => createMinMaxIndexBuildState(index, tableIndexGranularity, field.type, textTransform, japanese))
    : undefined;
  return { index, rowsPerIndexGranule, components, arrayElements: isArrayDataType(type),
    entries: [], textTransform, japanese, postings: undefined, textUtf8Valid: true, postingCount: 0,
    rowsSeen: 0, current: undefined, members: undefined };
}

function appendMinMaxIndexValues(
  builder: MinMaxIndexBuildState,
  index: MinMaxIndexDefinition,
  values: readonly ColumnValue[],
): void {
  if (builder.components !== undefined) {
    for (const value of values) {
      if (value !== null && !Array.isArray(value)) throw new Error(`Invalid tuple in index ${index.name}`);
      for (const [position, component] of builder.components.entries()) {
        appendMinMaxIndexValues(component, index, [value === null ? null : (value as readonly ColumnValue[])[position] ?? null]);
      }
      builder.rowsSeen += 1;
    }
    return;
  }
  for (const value of values) {
    const group = Math.floor(builder.rowsSeen / builder.rowsPerIndexGranule);
    const granule = group * index.granularity;
    if (builder.current?.granule !== granule) {
      finishSkippingIndexGranule(builder);
      builder.current = { granule, hasValues: false, canPrune: true };
      builder.members = index.type === 'set' || index.type === 'bloom_filter' || index.textBloom !== undefined ? new Map() : undefined;
      builder.postings = index.type === 'text' ? new Map() : undefined;
      builder.textUtf8Valid = true;
      builder.postingCount = 0;
    }
    const current = builder.current;
    if (current === undefined) throw new Error(`Missing index group ${group}`);
    if (builder.arrayElements && value !== null && !Array.isArray(value)) {
      throw new Error(`Invalid array in index ${index.name}`);
    }
    const elements = builder.arrayElements && Array.isArray(value) ? value : [value];
    for (const element of elements) {
      if (element === null) continue;
      if (index.type === 'text') {
        if (!isUtf8(textBytes(element))) builder.textUtf8Valid = false;
        const tokenizer = index.textTokenizer;
        if (tokenizer === undefined) throw new Error('Missing tokenizer for index ' + index.name);
        const transform = (phase: 'preprocessor' | 'postprocessor', value: ColumnValue): ColumnValue => {
          const expression = phase === 'preprocessor' ? index.textPreprocessor : index.textPostprocessor;
          if (expression === undefined) return value;
          if (builder.textTransform === undefined) throw new Error('Text index transformations require a query engine');
          return builder.textTransform(index, phase, value);
        };
        const input = transform('preprocessor', element);
        if (input === null) continue;
        for (const token of tokenizeText(textBytes(input), tokenizer, builder.japanese)) {
          const transformed = transform('postprocessor', token);
          if (transformed === null) continue;
          const key = textBytes(transformed).toString('hex');
          if (key.length === 0 || builder.postings === undefined) continue;
          const offset = builder.rowsSeen % builder.rowsPerIndexGranule;
          const offsets = builder.postings.get(key);
          if (offsets === undefined) builder.postings.set(key, [offset]);
          else if (offsets[offsets.length - 1] === offset) continue;
          else offsets.push(offset);
          builder.postingCount++;
          if (builder.postings.size > MAX_INDEX_DISTINCT_VALUES || builder.postingCount > MAX_INDEX_DISTINCT_VALUES * 8) {
            builder.postings = undefined;
          }
        }
        continue;
      }
      if (index.textBloom !== undefined) {
        if (builder.members === undefined) continue;
        const input = textBytes(element);
        if (!isUtf8(input)) {
          builder.members = undefined;
          continue;
        }
        for (const token of tokenizeText(input, index.textBloom.tokenizer)) {
          builder.members.set(token.toString('hex'), 0);
          if (builder.members.size > MAX_INDEX_DISTINCT_VALUES) {
            builder.members = undefined;
            break;
          }
        }
        continue;
      }
      if (!isMinMaxIndexValue(element)) throw new Error(`Unsupported value in index ${index.name}`);
      if (index.type === 'set' || index.type === 'bloom_filter') {
        const key = skippingIndexValueKey(element);
        if (key === undefined) builder.members = undefined;
        if (key !== undefined && builder.members !== undefined) {
          builder.members.set(key, element);
          const limit = index.type === 'set' && index.parameter !== 0 ? index.parameter! : MAX_INDEX_DISTINCT_VALUES;
          if (builder.members.size > Math.min(limit, MAX_INDEX_DISTINCT_VALUES)) builder.members = undefined;
        }
      } else {
        current.hasValues = true;
        if (hasUnorderedIndexValue(element)) {
          current.canPrune = false;
        } else {
          if (current.min === undefined || compareStorageValues(element, current.min) < 0) current.min = element;
          if (current.max === undefined || compareStorageValues(element, current.max) > 0) current.max = element;
        }
      }
    }
    builder.rowsSeen += 1;
  }
}

function hasUnorderedIndexValue(value: ColumnValue): boolean {
  return value === null || typeof value === 'number' && Number.isNaN(value) ||
    Array.isArray(value) && value.some(hasUnorderedIndexValue);
}

function finishSkippingIndexGranule(builder: MinMaxIndexBuildState): void {
  const current = builder.current;
  if (current === undefined) return;
  const { index, members } = builder;
  if (index.type === 'text') {
    const fingerprint = index.textTokenizer?.kind === 'japanese' ? builder.japanese?.fingerprint() : undefined;
    builder.entries.push({ granule: current.granule, utf8Valid: builder.textUtf8Valid,
      ...(fingerprint === undefined ? {} : { tokenizerFingerprint: fingerprint }),
      postings: builder.postings === undefined ? null : Object.fromEntries(builder.postings) });
  } else if (index.type === 'set') {
    builder.entries.push({ granule: current.granule, values: members === undefined ? null : [...members.values()] });
  } else if (index.textBloom !== undefined) {
    const { sizeBytes, hashFunctions, seed } = index.textBloom;
    const bloom = members === undefined ? null : buildFixedBloomIndex(members.keys(), sizeBytes, hashFunctions, seed);
    builder.entries.push({ granule: current.granule, bloom });
  } else if (index.type === 'bloom_filter') {
    const bloom = members === undefined ? null :
      buildBloomIndex(members.keys(), members.size, index.parameter ?? DEFAULT_BLOOM_FALSE_POSITIVE_RATE);
    builder.entries.push({ granule: current.granule, bloom });
  } else {
    builder.entries.push(current);
  }
  builder.current = undefined;
  builder.members = undefined;
  builder.postings = undefined;
}

function finishMinMaxIndexBuild(builder: MinMaxIndexBuildState): SkippingIndexEntry[] {
  if (builder.components !== undefined) {
    const components = builder.components.map(finishMinMaxIndexBuild);
    const first = components[0] ?? [];
    return first.map((entry, position) => ({
      granule: entry.granule,
      components: components.map((items) => {
        const component = items[position];
        if (component === undefined || component.granule !== entry.granule) throw new Error('Invalid composite index granule');
        return component;
      }),
    }));
  }
  finishSkippingIndexGranule(builder);
  return builder.entries;
}

function selectIndexComponent(
  value: unknown, component: number, granules: number, index: MinMaxIndexDefinition, count: number,
): unknown {
  if (!Array.isArray(value) || value.length !== granules || component < 0 || component >= count) {
    throw new Error(`Invalid composite index ${index.name}`);
  }
  return value.map((entry: unknown, position) => {
    if (typeof entry !== 'object' || entry === null ||
        (entry as { granule?: unknown }).granule !== position * index.granularity ||
        !Array.isArray((entry as { components?: unknown }).components) ||
        (entry as { components: unknown[] }).components.length !== count) {
      throw new Error(`Invalid composite index entry in ${index.name}`);
    }
    return (entry as { components: unknown[] }).components[component];
  });
}

function validateTextIndexEntries(
  value: unknown, granuleCount: number, index: MinMaxIndexDefinition, tableGranularity: number,
): TextIndexEntry[] {
  if (!Array.isArray(value) || value.length !== Math.ceil(granuleCount / index.granularity)) {
    throw new Error('Invalid entry count for text index ' + index.name);
  }
  const rowsPerEntry = index.granularity * tableGranularity;
  return value.map((item: unknown, position) => {
    if (typeof item !== 'object' || item === null) throw new Error('Invalid text index entry ' + index.name);
    const entry = item as { readonly granule?: unknown; readonly postings?: unknown; readonly utf8Valid?: unknown;
      readonly tokenizerFingerprint?: unknown };
    if (entry.granule !== position * index.granularity ||
        entry.utf8Valid !== undefined && typeof entry.utf8Valid !== 'boolean' ||
        entry.tokenizerFingerprint !== undefined && (typeof entry.tokenizerFingerprint !== 'string' ||
          !/^[0-9a-f]{64}$/.test(entry.tokenizerFingerprint))) throw new Error('Invalid text index granule ' + index.name);
    const utf8 = { ...(entry.utf8Valid === undefined ? {} : { utf8Valid: entry.utf8Valid }),
      ...(entry.tokenizerFingerprint === undefined ? {} : { tokenizerFingerprint: entry.tokenizerFingerprint as string }) };
    if (entry.postings === null) return { granule: entry.granule, postings: null, ...utf8 };
    if (typeof entry.postings !== 'object' || Array.isArray(entry.postings)) throw new Error('Invalid text index postings ' + index.name);
    for (const [token, offsets] of Object.entries(entry.postings)) {
      if (!/^(?:[0-9a-f]{2})+$/.test(token) || !Array.isArray(offsets) ||
          offsets.some((offset: unknown, i: number) => !Number.isSafeInteger(offset) || (offset as number) < 0 ||
            (offset as number) >= rowsPerEntry || i > 0 && (offset as number) <= (offsets[i - 1] as number))) {
        throw new Error('Invalid text index posting list ' + index.name);
      }
    }
    return { granule: entry.granule, postings: entry.postings as Record<string, number[]>, ...utf8 };
  });
}

function validateMembershipIndexEntries(
  value: unknown,
  granuleCount: number,
  index: MinMaxIndexDefinition,
): (SetIndexEntry | BloomIndexEntry)[] {
  if (!Array.isArray(value) || value.length !== Math.ceil(granuleCount / index.granularity)) {
    throw new Error(`Invalid entry count for index ${index.name}`);
  }
  return value.map((item: unknown, position) => {
    if (typeof item !== 'object' || item === null ||
        (item as { granule?: unknown }).granule !== position * index.granularity) {
      throw new Error(`Invalid entry in index ${index.name}`);
    }
    if (index.type === 'set') {
      const values = (item as { values?: unknown }).values;
      if (values !== null && (!Array.isArray(values) || !values.every(isMinMaxIndexValue))) {
        throw new Error(`Invalid set entry in index ${index.name}`);
      }
      return { granule: position * index.granularity, values: values as ColumnValue[] | null };
    }
    const bloom = (item as { bloom?: unknown }).bloom;
    if (bloom !== null && !isBloomIndexBits(bloom)) throw new Error(`Invalid Bloom entry in index ${index.name}`);
    return { granule: position * index.granularity, bloom };
  });
}

async function writeMinMaxIndexEntries(
  partPath: string,
  index: MinMaxIndexDefinition,
  entries: readonly SkippingIndexEntry[],
): Promise<void> {
  const indexDirectory = join(partPath, 'indexes');
  await mkdir(indexDirectory, { recursive: true });
  await writeJsonAtomic(minMaxIndexPath(partPath, index.name), entries);
}

function validateMinMaxIndexEntries(
  value: unknown,
  granuleCount: number,
  indexGranularity: number,
): MinMaxIndexEntry[] {
  const expectedLength = Math.ceil(granuleCount / indexGranularity);
  if (!Array.isArray(value) || value.length !== expectedLength) {
    throw new Error('Invalid minmax index entry count');
  }
  return value.map((entryValue, index) => {
    if (typeof entryValue !== 'object' || entryValue === null) {
      throw new Error(`Invalid minmax index entry ${index}`);
    }
    const entry = entryValue as Partial<MinMaxIndexEntry>;
    if (
      entry.granule !== index * indexGranularity ||
      typeof entry.hasValues !== 'boolean' ||
      typeof entry.canPrune !== 'boolean'
    ) {
      throw new Error(`Invalid minmax index entry ${index}`);
    }
    if (!entry.hasValues && (entry.min !== undefined || entry.max !== undefined)) {
      throw new Error(`Empty minmax index entry ${index} has bounds`);
    }
    if (entry.hasValues && entry.canPrune) {
      if (!isMinMaxIndexValue(entry.min) || !isMinMaxIndexValue(entry.max)) {
        throw new Error(`Minmax index entry ${index} is missing bounds`);
      }
      if (compareStorageValues(entry.min, entry.max) > 0) {
        throw new Error(`Minmax index entry ${index} has reversed bounds`);
      }
    }
    if (entry.min !== undefined && !isMinMaxIndexValue(entry.min)) {
      throw new Error(`Minmax index entry ${index} has an invalid minimum`);
    }
    if (entry.max !== undefined && !isMinMaxIndexValue(entry.max)) {
      throw new Error(`Minmax index entry ${index} has an invalid maximum`);
    }
    return entry as MinMaxIndexEntry;
  });
}

function isMinMaxIndexValue(value: unknown): value is ColumnValue {
  return typeof value === 'string' || typeof value === 'number' ||
    typeof value === 'bigint' || typeof value === 'boolean' || value instanceof Uint8Array ||
    Array.isArray(value) && value.every((item: unknown) => item === null || isMinMaxIndexValue(item));
}

function bigintJsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return { $bigint: value.toString() };
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return { $float: Number.isNaN(value) ? 'nan' : value > 0 ? 'inf' : '-inf' };
  }
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') };
  if (
    typeof value === 'object' && value !== null &&
    (value as { readonly type?: unknown }).type === 'Buffer' &&
    Array.isArray((value as { readonly data?: unknown }).data)
  ) {
    return { $bytes: Buffer.from((value as { readonly data: number[] }).data).toString('base64') };
  }
  return value;
}

function bigintJsonReviver(_key: string, value: unknown): unknown {
  if (typeof value === 'object' && value !== null && Object.keys(value).length === 1 && '$float' in value) {
    const number = (value as { $float: unknown }).$float;
    if (number === 'nan') return NaN;
    if (number === 'inf') return Infinity;
    if (number === '-inf') return -Infinity;
  }
  if (
    typeof value === 'object' && value !== null &&
    Object.keys(value).length === 1 && '$bytes' in value &&
    typeof (value as { $bytes: unknown }).$bytes === 'string'
  ) {
    return Buffer.from((value as { $bytes: string }).$bytes, 'base64');
  }
  if (
    typeof value === 'object' && value !== null &&
    Object.keys(value).length === 1 && '$bigint' in value &&
    typeof (value as { $bigint: unknown }).$bigint === 'string'
  ) {
    return BigInt((value as { $bigint: string }).$bigint);
  }
  return value;
}

function tableKey(database: string, table: string): string {
  return `${escapeFileName(validateIdentifier(database))}.${escapeFileName(validateIdentifier(table))}`;
}

function deepFreeze<Value>(value: Value): Value {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value) || ArrayBuffer.isView(value)) return value;
  for (const item of Object.values(value)) deepFreeze(item);
  return Object.freeze(value);
}

async function isDirectory(path: string): Promise<boolean> {
  return (await statPath(path))?.isDirectory() ?? false;
}

async function isFile(path: string): Promise<boolean> {
  return (await statPath(path))?.isFile() ?? false;
}

async function directoryFileStatistics(path: string): Promise<{
  readonly files: bigint;
  readonly bytes: bigint;
  readonly dataBytes: bigint;
  readonly marksBytes: bigint;
}> {
  const totals = { files: 0n, bytes: 0n, dataBytes: 0n, marksBytes: 0n };
  const visit = async (directory: string, area: 'other' | 'columns' | 'marks'): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        const nestedArea = area === 'other' && entry.name === 'columns'
          ? 'columns'
          : area === 'other' && entry.name === 'marks'
            ? 'marks'
            : area;
        await visit(entryPath, nestedArea);
      } else if (entry.isFile()) {
        const size = (await stat(entryPath, { bigint: true })).size;
        totals.files += 1n;
        totals.bytes += size;
        if (area === 'columns' || (area === 'other' && entry.name.endsWith('.bin'))) totals.dataBytes += size;
        if (area === 'marks' || (area === 'other' && /^.+\.mrk[0-9]*$/.test(entry.name))) totals.marksBytes += size;
      }
    }
  };
  await visit(path, 'other');
  return totals;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

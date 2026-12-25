import type { DatabaseDefinition, StoredMaterializedView, StoredView } from '../storage/merge-tree.js';
import type { TableSetting, TableTtl } from '../storage/table-description.js';
import type { ColumnDefinition, TableMetadata } from '../storage/types.js';
import { bufferArguments } from './buffer-tables.js';
import {
  commentText, expressionText, forceQuoteName, indented, keyColumnsText, keyText, multilineTypeText, qualifiedNameText, quoteName,
  projectionText, quoteText as quote, selectText,
} from './definition-text.js';
import { singleLineQuery } from './query-format.js';
import { refreshText } from './refresh-schedule.js';
import { INFORMATION_SCHEMA_DATABASES } from './system-catalog.js';

type SkippingIndex = TableMetadata['skipIndexes'][number];
type ViewColumn = Pick<ColumnDefinition, 'name' | 'type' | 'comment'>;

const DEFAULT_INDEX_GRANULARITY = 8192;
/** The codec of columns without a CODEC clause. */
const IMPLICIT_ZSTD_LEVEL = 3;

/** The columns that the user has defined, without those that hold key and index expressions. */
export function definedColumns(metadata: TableMetadata): readonly ColumnDefinition[] {
  const internal = new Set([
    ...(metadata.keyExpressions ?? []).map((key) => key.column),
    ...metadata.skipIndexes.filter((index) => index.expression !== undefined).map((index) => index.column),
  ]);
  return internal.size === 0 ? metadata.columns : metadata.columns.filter((column) => !internal.has(column.name));
}

/** The text of the CODEC clause without the word CODEC, or an empty text. */
export function columnCodecText(column: ColumnDefinition): string {
  if (column.codecText !== undefined) return column.codecText;
  if (column.codec === undefined) return '';
  if (column.codec.method === 'NONE') return column.codecExplicit === true ? 'NONE' : '';
  // Older versions did not store whether the codec was given.
  return column.codecExplicit === true || column.codec.level !== IMPLICIT_ZSTD_LEVEL ? `ZSTD(${column.codec.level})` : '';
}

export function columnDefaultKind(column: ColumnDefinition): string {
  return column.ephemeral === true ? 'EPHEMERAL' : column.defaultKind ?? '';
}

/** The default expression as DESCRIBE TABLE shows it. */
export function columnDefaultText(column: ColumnDefinition): string {
  if (column.ephemeral === true && column.defaultExpression === undefined) return `defaultValueOfTypeName(${quote(column.type)})`;
  return column.defaultExpression === undefined ? '' : expressionText(column.defaultExpression);
}

export function settingsText(settings: readonly TableSetting[]): string {
  return settings.map((setting) => `${setting.name} = ${setting.value}`).join(', ');
}

/** A column in a column list. */
export function columnDefinitionText(column: ColumnDefinition, levels = 1): string {
  const codec = columnCodecText(column);
  return [
    forceQuoteName(column.name),
    multilineTypeText(column.type, levels),
    ...(column.defaultKind === undefined ? [] : [columnDefaultKind(column)]),
    ...(column.defaultExpression === undefined ? [] : [expressionText(column.defaultExpression)]),
    ...(column.comment === undefined || column.comment === '' ? [] : ['COMMENT ' + quote(column.comment)]),
    ...(codec === '' ? [] : [`CODEC(${codec})`]),
    ...(column.statistics === undefined ? [] : [`STATISTICS(${column.statistics})`]),
    ...(column.ttlExpression === undefined ? [] : ['TTL ' + expressionText(column.ttlExpression)]),
    ...(column.settings === undefined || column.settings.length === 0 ? [] : [`SETTINGS (${settingsText(column.settings)})`]),
  ].join(' ');
}

/** The expression of a skipping index, for system.data_skipping_indices and for the definition of the index. */
export function skippingIndexText(index: SkippingIndex): string {
  return keyText(index.expressionSql ?? index.expression ?? quoteName(index.column));
}

/** The type of a skipping index with its arguments. */
export function skippingIndexTypeText(index: SkippingIndex): string {
  if (index.typeSql !== undefined) return index.typeSql;
  const type = index.type ?? 'minmax';
  if (type === 'tokenbf_v1' || type === 'ngrambf_v1' || type === 'sparse_grams') {
    const bloom = index.textBloom;
    if (bloom === undefined) throw new Error('Missing text Bloom parameters');
    const args = [bloom.sizeBytes, bloom.hashFunctions, bloom.seed];
    if (bloom.tokenizer.kind === 'ngrams') args.unshift(bloom.tokenizer.size);
    if (bloom.tokenizer.kind === 'sparseGrams') {
      if (bloom.tokenizer.cutoff !== undefined) args.unshift(bloom.tokenizer.cutoff);
      args.unshift(bloom.tokenizer.min, bloom.tokenizer.max);
    }
    return `${type}(${args.join(', ')})`;
  }
  if (type === 'text') {
    return 'text(' + [
      'tokenizer = ' + index.textTokenizerSql,
      ...(index.textPreprocessor === undefined ? [] : ['preprocessor = ' + index.textPreprocessor]),
      ...(index.textPostprocessor === undefined ? [] : ['postprocessor = ' + index.textPostprocessor]),
      ...(index.textDictionaryBlockSize === undefined ? [] : ['dictionary_block_size = ' + index.textDictionaryBlockSize]),
      ...(index.textPostingListBlockSize === undefined ? [] : ['posting_list_block_size = ' + index.textPostingListBlockSize]),
    ].join(', ') + ')';
  }
  return index.parameter === undefined ? type : `${type}(${index.parameter})`;
}

export function skippingIndexDefinitionText(index: SkippingIndex): string {
  return `INDEX ${quoteName(index.name)} ${skippingIndexText(index)} TYPE ${skippingIndexTypeText(index)} GRANULARITY ${index.granularity}`;
}

function keySql(metadata: TableMetadata, columns: readonly string[]): string {
  const expressions = new Map(metadata.keyExpressions?.map((key) => [key.column, key.expression]));
  const elements = columns.map((column) => expressions.get(column) ?? quoteName(column));
  return elements.length === 0 ? 'tuple()' : elements.length === 1 ? elements[0]! : `(${elements.join(', ')})`;
}

export interface TableKeys {
  readonly partitionBy?: string;
  readonly primaryKey?: string;
  readonly orderBy?: string;
  readonly sampleBy?: string;
}

/** The keys as SQL. The primary key is absent if the user gave none. */
export function tableKeys(metadata: TableMetadata): TableKeys {
  if (!metadata.engine.endsWith('MergeTree')) return {};
  const { description, partitionBy, samplingKey } = metadata;
  if (description?.orderBy !== undefined) {
    return {
      orderBy: description.orderBy,
      ...(description.partitionBy === undefined ? {} : { partitionBy: description.partitionBy }),
      ...(description.primaryKey === undefined ? {} : { primaryKey: description.primaryKey }),
      ...(description.sampleBy === undefined ? {} : { sampleBy: description.sampleBy }),
    };
  }
  const samePrimaryKey = metadata.primaryKey.length === metadata.orderBy.length;
  return {
    orderBy: keySql(metadata, metadata.orderBy),
    ...(partitionBy === undefined ? {} : {
      partitionBy: partitionBy.kind === 'expression' ? partitionBy.expression :
        partitionBy.kind === 'column' ? quoteName(partitionBy.column) : `${partitionBy.kind}(${quoteName(partitionBy.column)})`,
    }),
    ...(samePrimaryKey ? {} : { primaryKey: keySql(metadata, metadata.primaryKey) }),
    ...(samplingKey === undefined ? {} : { sampleBy: keySql(metadata, [samplingKey]) }),
  };
}

/** The keys as the columns of system.tables show them. */
export function catalogKeys(metadata: TableMetadata): Readonly<Record<'partition_key' | 'sorting_key' | 'primary_key' | 'sampling_key', string>> {
  const keys = tableKeys(metadata);
  // The version of this engine is always the last part of the sorting key.
  const version = metadata.engine === 'VersionedCollapsingMergeTree' && metadata.versionColumn !== undefined &&
    !metadata.orderBy.includes(metadata.versionColumn) ? metadata.versionColumn : undefined;
  const sorting = keys.orderBy === undefined ? '' : keyColumnsText(keys.orderBy);
  return {
    partition_key: keys.partitionBy === undefined ? '' : keyText(keys.partitionBy).replace(/^tuple\(\)$/, ''),
    sorting_key: [sorting, version].filter((text) => text !== undefined && text !== '').join(', '),
    primary_key: keys.primaryKey === undefined ? sorting : keyColumnsText(keys.primaryKey),
    sampling_key: keys.sampleBy === undefined ? '' : expressionText(keys.sampleBy),
  };
}

/** The engine with its arguments. */
export function engineText(metadata: TableMetadata): string {
  if (metadata.description?.engine !== undefined) return metadata.description.engine;
  const call = (args: readonly (string | undefined)[]): string => {
    const given = args.filter((argument) => argument !== undefined);
    return metadata.engine + (given.length === 0 ? '' : `(${given.join(', ')})`);
  };
  const names = (columns: readonly string[] | undefined): string | undefined => columns === undefined || columns.length === 0 ? undefined :
    columns.length === 1 ? quoteName(columns[0]!) : `(${columns.map(quoteName).join(', ')})`;
  const name = (column: string | undefined) => column === undefined ? undefined : quoteName(column);
  switch (metadata.engine) {
    case 'Null': return '`Null`';
    case 'GenerateRandom': return call(metadata.randomTable!.arguments);
    case 'Alias': return call(metadata.aliasTable!.arguments.map(quote));
    case 'Buffer': return call(bufferArguments(metadata.bufferTable!, quote));
    case 'Merge': {
      const { database, databaseRegexp, tableRegexp } = metadata.mergeTable!;
      return call([databaseRegexp ? `REGEXP(${quote(database)})` : quote(database), quote(tableRegexp)]);
    }
    case 'Join': return call([metadata.joinTable!.strictness, metadata.joinTable!.type, ...metadata.joinTable!.keys.map(quoteName)]);
    case 'Distributed':
      return call([quote(metadata.clusterName!), quote(metadata.remoteDatabase!), quote(metadata.remoteTable!), metadata.shardingKey]);
    case 'ReplicatedMergeTree': return call([quote(metadata.replicationPath!), quote(metadata.replicaName!)]);
    case 'CollapsingMergeTree': return call([name(metadata.signColumn)]);
    case 'VersionedCollapsingMergeTree': return call([name(metadata.signColumn), name(metadata.versionColumn)]);
    case 'ReplacingMergeTree': return call([name(metadata.versionColumn), name(metadata.deletedColumn)]);
    case 'CoalescingMergeTree': return call([names(metadata.coalescingColumns)]);
    case 'SummingMergeTree': return call([names(metadata.summingColumns)]);
    default: return metadata.engine;
  }
}

/** The settings of the SETTINGS clause. */
export function tableSettings(metadata: TableMetadata, temporary = false): readonly TableSetting[] {
  const settings: TableSetting[] = [];
  const add = (name: string, value: number | boolean | undefined): void => {
    if (value !== undefined) settings.push({ name, value: String(Number(value)) });
  };
  if (metadata.description?.settings !== undefined) settings.push(...metadata.description.settings);
  else if (metadata.engine === 'GenerateRandom') {
    add('null_ratio', metadata.randomTable?.settings?.nullRatio);
    add('max_json_depth', metadata.randomTable?.settings?.maxJsonDepth);
    add('max_json_keys_per_object', metadata.randomTable?.settings?.maxJsonKeys);
  } else if (metadata.engine === 'Set') add('persistent', metadata.setPersistent);
  else if (metadata.engine === 'Join') {
    add('join_use_nulls', metadata.joinTable!.useNulls);
    add('join_any_take_last_row', metadata.joinTable!.takeLastRow);
    add('persistent', metadata.joinTable!.persistent);
  } else if (metadata.engine === 'Memory') {
    add('min_rows_to_keep', metadata.minRowsToKeep);
    add('max_rows_to_keep', metadata.maxRowsToKeep);
  } else if (metadata.engine.endsWith('MergeTree')) {
    if (metadata.indexGranularity !== DEFAULT_INDEX_GRANULARITY) add('index_granularity', metadata.indexGranularity);
    if (metadata.nonReplicatedDeduplicationWindow > 0 || metadata.nonReplicatedDeduplicationWindowExplicit) {
      add('non_replicated_deduplication_window', metadata.nonReplicatedDeduplicationWindow);
    }
    add('merge_with_ttl_timeout', metadata.mergeWithTtlTimeout);
    add('materialize_ttl_recalculate_only', metadata.materializeTtlRecalculateOnly);
    add('ttl_only_drop_parts', metadata.ttlOnlyDropParts);
  }
  if (!temporary && metadata.engine.endsWith('MergeTree') && !settings.some((setting) => setting.name === 'index_granularity')) {
    add('index_granularity', metadata.indexGranularity);
  }
  return settings;
}

function ttlTexts(metadata: TableMetadata): readonly string[] {
  const rules: readonly TableTtl[] = metadata.description?.ttl ?? metadata.ttlRules ?? [];
  return rules.map((rule) => expressionText(rule.expression) + (rule.action === undefined ? '' : ' ' + rule.action) +
    (rule.condition === undefined ? '' : ' WHERE ' + expressionText(rule.condition)));
}

/** The engine and the clauses after it, one per line. */
function engineClauses(metadata: TableMetadata, temporary = false): readonly string[] {
  const keys = tableKeys(metadata);
  const ttl = ttlTexts(metadata);
  const settings = tableSettings(metadata, temporary);
  return [
    engineText(metadata),
    ...(keys.partitionBy === undefined ? [] : ['PARTITION BY ' + keyText(keys.partitionBy)]),
    ...(keys.primaryKey === undefined ? [] : ['PRIMARY KEY ' + keyText(keys.primaryKey)]),
    ...(keys.orderBy === undefined ? [] : ['ORDER BY ' + keyText(keys.orderBy)]),
    ...(keys.sampleBy === undefined ? [] : ['SAMPLE BY ' + keyText(keys.sampleBy)]),
    ...(ttl.length === 0 ? [] : ['TTL ' + ttl.join(', ')]),
    ...(settings.length === 0 ? [] : ['SETTINGS ' + settingsText(settings)]),
  ];
}

function listText(elements: readonly string[]): readonly string[] {
  return elements.length === 0 ? [] : ['(', elements.map((element) => '    ' + element).join(',\n'), ')'];
}

/** Only the subqueries of a constraint have lines of their own. */
function constraintText(sql: string): string {
  const text = expressionText(sql);
  return /\((?:SELECT|WITH) /.test(text) ? selectText(`SELECT ${sql}`).slice('SELECT '.length) : text;
}

function tableElements(metadata: TableMetadata): readonly string[] {
  const { constraints = [], projections = [] } = metadata.description ?? {};
  return [
    ...definedColumns(metadata).map((column) => columnDefinitionText(column)),
    ...metadata.skipIndexes.map(skippingIndexDefinitionText),
    ...constraints.map((constraint) =>
      `CONSTRAINT ${quoteName(constraint.name)} ${constraint.kind} ${constraintText(constraint.expression)}`),
    ...projections.map((projection) => `PROJECTION ${quoteName(projection.name)}\n    (\n${indented(projectionText(projection.query), 2)}\n    )` +
      (projection.settings === undefined ? '' : ` WITH SETTINGS (${settingsText(projection.settings)})`)),
  ];
}

/** The statement that creates a table, as SHOW CREATE TABLE prints it. */
export function createTableText(metadata: TableMetadata, temporary = false, uuid?: string): string {
  if (metadata.engine === 'Dictionary') return createDictionaryText(metadata);
  const comment = commentText(metadata.description?.comment);
  return [
    temporary ? 'CREATE TEMPORARY TABLE ' + quoteName(metadata.name) :
      'CREATE TABLE ' + qualifiedNameText(metadata.database, metadata.name) + (uuid === undefined ? '' : ` UUID '${uuid}'`),
    ...(metadata.engine === 'Alias' ? [] : listText(tableElements(metadata))),
    'ENGINE = ' + engineClauses(metadata, temporary).join('\n'),
    ...(comment === undefined ? [] : [comment]),
  ].join('\n');
}

/** The column `engine_full` of system.tables. */
export function engineFullText(metadata: TableMetadata): string {
  return metadata.engine === 'Dictionary' ? '' : singleLineQuery(engineClauses(metadata).join('\n'));
}

function createDictionaryText(metadata: TableMetadata): string {
  const definition = metadata.dictionary!;
  const columns = metadata.columns.map((column) => `${forceQuoteName(column.name)} ${multilineTypeText(column.type, 1)}` +
    (column.defaultKind === undefined ? '' : ' ' + column.defaultKind +
      (column.defaultExpression === undefined ? '' : ' ' + expressionText(column.defaultExpression))) +
    (definition.hierarchical === column.name ? ' HIERARCHICAL' : '') +
    (definition.injective?.includes(column.name) ? ' INJECTIVE' : ''));
  const { source, range, layoutParameters = {} } = definition;
  const options = [
    ...(source.table === undefined ? [] : ['TABLE ' + quote(source.table)]),
    ...(source.query === undefined ? [] : ['QUERY ' + quote(source.query)]),
    ...(source.database === undefined ? [] : ['DB ' + quote(source.database)]),
  ];
  const parameters = Object.entries(layoutParameters).map(([name, value]) => `${name} ${typeof value === 'string' ? quote(value) : value}`);
  const comment = commentText(metadata.description?.comment);
  return [
    'CREATE DICTIONARY ' + qualifiedNameText(metadata.database, metadata.name),
    ...listText(columns),
    'PRIMARY KEY ' + definition.keys.map(quoteName).join(', '),
    `SOURCE(CLICKHOUSE(${options.join(' ')}))`,
    `LIFETIME(MIN ${definition.lifetime.min} MAX ${definition.lifetime.max})`,
    `LAYOUT(${definition.layout}(${parameters.join(' ')}))`,
    ...(range === undefined ? [] : [`RANGE(MIN ${quoteName(range.min)} MAX ${quoteName(range.max)})`]),
    ...(comment === undefined ? [] : [comment]),
  ].join('\n');
}

function viewColumnList(columns: readonly ViewColumn[] | undefined): readonly string[] {
  return columns === undefined ? [] : listText(columns.map((column) => `${forceQuoteName(column.name)} ${multilineTypeText(column.type, 1)}` +
    (column.comment === undefined || column.comment === '' ? '' : ' COMMENT ' + quote(column.comment))));
}

function viewEnd(view: Pick<StoredView, 'comment' | 'security' | 'definer'>, query: string): readonly string[] {
  const comment = commentText(view.comment);
  return [...securityText(view), ...(comment === undefined ? [] : [comment]), 'AS ' + selectText(query)];
}

function securityText(view: Pick<StoredView, 'security' | 'definer'>): readonly string[] {
  if (view.definer === undefined && view.security === undefined) return [];
  return [[...(view.definer === undefined ? [] : ['DEFINER = ' + quoteName(view.definer)]),
    ...(view.security === undefined ? [] : ['SQL SECURITY ' + view.security])].join(' ')];
}

/** `query` is the query of the view with the databases of its tables. */
export function createViewText(view: StoredView, query: string): string {
  return ['CREATE VIEW ' + qualifiedNameText(view.database, view.name), ...viewColumnList(view.columns), ...viewEnd(view, query)].join('\n');
}

/** `target` is the table that holds the rows of a view without a TO clause. */
export function createMaterializedViewText(view: StoredMaterializedView, query: string, target?: TableMetadata): string {
  const start = 'CREATE MATERIALIZED VIEW ' + qualifiedNameText(view.database, view.name);
  const name = view.refresh === undefined ? start : `${start}\n${refreshText(view.refresh)}`;
  return [
    target === undefined ? `${name} TO ${qualifiedNameText(view.targetDatabase, view.targetTable)}` : name,
    ...viewColumnList(view.columns ?? (target === undefined ? undefined : definedColumns(target))),
    ...(target === undefined ? [] : ['ENGINE = ' + engineClauses(target).join('\n')]),
    ...viewEnd(view, query),
  ].join('\n');
}

export function createDatabaseText(name: string, definition: DatabaseDefinition | undefined): string {
  const comment = commentText(definition?.comment);
  return [`CREATE DATABASE ${quoteName(name)}`, 'ENGINE = ' + (INFORMATION_SCHEMA_DATABASES.includes(name) ? 'Memory' : definition?.engine ?? 'Atomic'),
    ...(comment === undefined ? [] : [comment])].join('\n');
}

export function singleLineText(text: string): string {
  return singleLineQuery(text);
}

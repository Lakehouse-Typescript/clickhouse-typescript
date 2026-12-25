import { ClickHouseError } from '../error-definitions.js';
import type { TableSetting } from '../storage/table-description.js';
import type { DataType, TableEngine } from '../storage/types.js';
import type { Expression, QuerySetting } from './ast.js';
import { compileCodecs, type CodecCall } from './codecs.js';
import { quoteName, quoteText } from './definition-text.js';
import { tokenize } from './lexer.js';
import { catalogSetting, parseTypedSetting, settingDefinition } from './settings-catalog.js';
import type { StatementCursor } from './statement-cursor.js';

type Value = string | number | bigint | boolean | null;

/** The values of the MergeTree settings that are lists of words. */
const WORDS: Readonly<Record<string, readonly string[]>> = {
  AlterColumnSecondaryIndexMode: ['compatibility', 'rebuild', 'drop', 'throw'],
  CleanDeletedRows: ['Always', 'Never'],
  DeduplicateMergeProjectionMode: ['rebuild', 'throw', 'drop', 'ignore'],
  MergeTreeDynamicSerializationVersion: ['v3', 'v2', 'v1'],
  LightweightMutationProjectionMode: ['rebuild', 'drop', 'throw'],
  MergeTreeMapBucketsStrategy: ['linear', 'sqrt', 'constant'],
  MergeTreeMapSerializationVersion: ['with_buckets', 'basic'],
  MergeSelectorAlgorithm: ['Manual', 'Trivial', 'StochasticSimple', 'Simple'],
  MergeTreeNullableSerializationVersion: ['allow_sparse', 'basic'],
  MergeTreeObjectSerializationVersion: ['v3', 'v2', 'v1'],
  MergeTreeObjectSharedDataSerializationVersion: ['advanced', 'map_with_buckets', 'advanced_chunked', 'map'],
  MergeTreePartMinMaxIndexColumns: ['with_block_number_offset', 'partition_key_only'],
  MergeTreePatchPartsVersion: ['v2', 'v1'],
  SearchOrphanedPartsDisks: ['none', 'local', 'any'],
  MergeTreeSerializationInfoVersion: ['with_missing_columns', 'with_types', 'basic'],
  MergeCoordinatorDistributionAlgorithm: ['sainte_lague', 'water_filling'],
  MergeTreeStringSerializationVersion: ['with_size_stream', 'single_stream'],
  TextIndexPostingListCodec: ['pfor', 'bitpacking', 'none'],
  MergeTreeTextIndexSerializationVersion: ['v2_with_positions', 'v1_with_codec', 'v0_initial'],
  UniqueKeyConflictAction: ['abort', 'ignore', 'overwrite'],
};

const STATISTICS_TYPES = ['basic', 'countmin', 'minmax', 'tdigest', 'uniq', 'uniq_v2'];

const LOG_SETTINGS = { disk: 'String', storage_policy: 'String' };
const JOIN_SETTINGS: Readonly<Record<string, string>> = {
  join_use_nulls: 'Bool', join_any_take_last_row: 'Bool', persistent: 'Bool', disk: 'String', storage_policy: 'String',
  max_rows_in_join: 'UInt64', max_bytes_in_join: 'UInt64', join_overflow_mode: 'OverflowMode',
};
/** The settings of the engines that are not part of the MergeTree family. */
const ENGINE_SETTINGS: Partial<Record<TableEngine, Readonly<Record<string, string>>>> = {
  Memory: {
    compress: 'Bool', min_rows_to_keep: 'UInt64', max_rows_to_keep: 'UInt64', min_bytes_to_keep: 'UInt64', max_bytes_to_keep: 'UInt64',
  },
  Set: { persistent: 'Bool', disk: 'String', storage_policy: 'String' },
  Join: JOIN_SETTINGS,
  Log: LOG_SETTINGS, TinyLog: LOG_SETTINGS, StripeLog: LOG_SETTINGS,
  GenerateRandom: { null_ratio: 'Float', max_json_depth: 'UInt64', max_json_keys_per_object: 'UInt64' },
  Distributed: {
    background_insert_batch: 'Bool', background_insert_split_batch_on_failure: 'Bool', background_insert_sleep_time_ms: 'Milliseconds',
    background_insert_max_sleep_time_ms: 'Milliseconds', bytes_to_delay_insert: 'UInt64', bytes_to_throw_insert: 'UInt64',
    flush_on_detach: 'Bool', fsync_after_insert: 'Bool', fsync_directories: 'Bool', max_delay_to_insert: 'UInt64', skip_unavailable_shards: 'Bool',
  },
};

export function isMergeTreeEngine(engine: string): boolean {
  return engine.endsWith('MergeTree');
}

/** Reads `name = value, ...` after the word SETTINGS. */
export function parseTableSettings(cursor: StatementCursor): readonly TableSetting[] {
  const settings: TableSetting[] = [];
  do settings.push(parseTableSetting(cursor)); while (cursor.symbol(','));
  return settings;
}

export function parseTableSetting(cursor: StatementCursor): TableSetting {
  const name = cursor.identifier();
  if (cursor.operator('=')) return { name, value: settingValueSql(cursor) };
  const type = catalogSetting('mergeTree', name)?.type;
  if (type !== undefined && type !== 'Bool') {
    throw new ClickHouseError('TYPE_MISMATCH',
      `Setting '${name}' has type ${type}, so it cannot be set without a value. Write '${name} = <value>'.`);
  }
  return { name, value: '1' };
}

/** A value as SHOW CREATE TABLE prints it. */
function settingValueSql(cursor: StatementCursor): string {
  const token = cursor.peek();
  if (token.kind === 'string') return quoteText(cursor.string());
  if (token.kind === 'symbol' && token.text === '{') {
    const parameter = cursor.expression();
    if (parameter.kind === 'queryParameter') return `{${quoteName(parameter.name)}:${parameter.dataType}}`;
    throw cursor.error('Expected a query parameter as the value of a setting');
  }
  if (cursor.word('DEFAULT')) throw new ClickHouseError('NOT_IMPLEMENTED', 'The value DEFAULT of table settings is not supported');
  for (const word of ['true', 'false', 'NULL']) if (cursor.word(word.toUpperCase())) return word;
  const negative = cursor.operator('-');
  if (!negative) cursor.operator('+');
  const { kind, position, text } = cursor.peek();
  if (kind === 'word' && /^(?:nan|inf)$/i.test(text)) {
    cursor.identifier();
    return (negative ? '-' : '') + text.toLowerCase();
  }
  if (kind === 'word' && /^disk$/i.test(text)) {
    cursor.expression();
    return cursor.text(position);
  }
  if (kind !== 'number') throw cursor.error('Expected the value of a setting');
  const number = cursor.number();
  const source = cursor.text(position);
  const digits = /^\d+$/.test(source) ? BigInt(source).toString() : Number.isSafeInteger(number) && /[.e]/i.test(source) && !/^0x/i.test(source)
    ? `${number}.` : String(number);
  return (negative ? '-' : '') + digits;
}

/** The query parameter that stands for the value of a setting. */
export function settingParameter({ value }: TableSetting): Extract<Expression, { kind: 'queryParameter' }> | undefined {
  if (!value.startsWith('{')) return undefined;
  const [, name, colon] = tokenize(value);
  return { kind: 'queryParameter', name: name!.text, dataType: value.slice(colon!.end, -1) as DataType };
}

/** The value behind the text of a setting. */
export function tableSettingValue(setting: TableSetting): Value {
  const { value } = setting;
  if (value.startsWith("'")) return tokenize(value)[0]!.text;
  if (value === 'true' || value === 'false') return value === 'true';
  if (value === 'NULL') return null;
  return /^-?\d+$/.test(value) ? BigInt(value) : /^-?(?:inf|nan)$/.test(value) ? Number(value.replace('inf', 'Infinity').replace('nan', 'NaN')) :
    Number(value);
}

/** Separates the settings of the query, such as max_threads, from those of the table. */
export function splitQuerySettings(
  engine: string, settings: readonly TableSetting[],
): { readonly table: readonly TableSetting[]; readonly query: readonly QuerySetting[] } {
  const table: TableSetting[] = [];
  const query: QuerySetting[] = [];
  const own = ENGINE_SETTINGS[engine as TableEngine];
  for (const setting of settings) {
    const known = isMergeTreeEngine(engine) ? catalogSetting('mergeTree', setting.name) !== undefined : own !== undefined && setting.name in own;
    if (known || settingDefinition(setting.name.toLowerCase()) === undefined && setting.name !== 'insert_deduplication_token') table.push(setting);
    else query.push({ name: setting.name.toLowerCase(), value: settingParameter(setting) ?? literal(tableSettingValue(setting)) });
  }
  return { table, query };
}

function literal(value: Value): Expression {
  return { kind: 'literal', value: typeof value === 'bigint' && value <= Number.MAX_SAFE_INTEGER && value >= Number.MIN_SAFE_INTEGER ?
    Number(value) : value } as Expression;
}

/** Checks the settings of a table and returns their values. A later setting replaces an earlier one with the same name. */
export function tableSettingValues(engine: TableEngine, settings: readonly TableSetting[]): ReadonlyMap<string, string | number | bigint | boolean> {
  const values = new Map<string, string | number | bigint | boolean>();
  const own = ENGINE_SETTINGS[engine];
  const mergeTree = isMergeTreeEngine(engine);
  if (settings.length > 0 && !mergeTree && own === undefined) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Engine ${engine} doesn't support SETTINGS clause.`);
  }
  for (const setting of settings) {
    const type = mergeTree ? catalogSetting('mergeTree', setting.name)?.type : own?.[setting.name];
    if (type === undefined) {
      throw engine === 'Join' ? new ClickHouseError('BAD_ARGUMENTS', `Unknown setting ${setting.name} for storage Join.`) :
        new ClickHouseError('UNKNOWN_SETTING', `Unknown setting '${setting.name}': for storage ${engine}.`);
    }
    values.set(setting.name, settingValue(setting, type));
  }
  checkDisk(values);
  if (mergeTree) checkMergeTreeSettings(values);
  if (engine === 'Memory') checkMemorySettings(values);
  if (engine === 'Join') {
    for (const name of ['max_rows_in_join', 'max_bytes_in_join']) {
      if (BigInt(values.get(name) ?? 0) !== 0n) throw new ClickHouseError('NOT_IMPLEMENTED', `The Join setting ${name} is not supported`);
    }
  }
  return values;
}

function settingValue(setting: TableSetting, type: string): string | number | bigint | boolean {
  const { name, value: shown } = setting;
  if (/^disk\s*\(/i.test(shown)) throw new ClickHouseError('NOT_IMPLEMENTED', 'Disks that are defined in the settings of a table are not supported');
  const value = tableSettingValue(setting);
  const words = type === 'OverflowMode' ? ['throw', 'break'] : WORDS[type];
  if (words !== undefined) {
    if (typeof value !== 'string') return parseTypedSetting(name, 'String', value);
    if (!words.includes(value)) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Unexpected value of ${type}: '${value}'. Must be one of [${words.map((word) => `'${word}'`).join(', ')}]: ` +
        `while setting '${name}' to value ${shown}.`);
    }
    return value;
  }
  if (type === 'UInt64Auto') return value === 'auto' ? value : parseTypedSetting(name, 'UInt64', value);
  return parseTypedSetting(name, type === 'Milliseconds' && typeof value !== 'number' ? 'UInt64' : type, value) as string | number | bigint | boolean;
}

function checkDisk(values: ReadonlyMap<string, unknown>): void {
  const disk = values.get('disk');
  if (disk !== undefined && disk !== 'default') throw new ClickHouseError('UNKNOWN_DISK', `Unknown disk ${String(disk)}.`);
  const policy = values.get('storage_policy');
  if (policy !== undefined && policy !== 'default') throw new ClickHouseError('UNKNOWN_POLICY', `Unknown storage policy \`${String(policy)}\`.`);
}

function checkMergeTreeSettings(values: ReadonlyMap<string, string | number | bigint | boolean>): void {
  const bad = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message);
  if (values.get('index_granularity') === 0n) throw bad('index_granularity: value 0 makes no sense.');
  const bytes = values.get('index_granularity_bytes');
  const minimum = values.get('min_index_granularity_bytes') ?? 1024n;
  if (bytes !== undefined && bytes !== 0n && bytes < minimum) {
    throw bad(`index_granularity_bytes: ${bytes} is lower than specified min_index_granularity_bytes: ${minimum}.`);
  }
  if (values.get('table_disk') === true && !values.has('disk')) throw bad('MergeTree settings `table_disk` requires `disk` setting.');
  if (values.get('clean_deleted_rows') === 'Always') {
    throw new ClickHouseError('NOT_IMPLEMENTED', "The value 'Always' of the setting clean_deleted_rows is not supported");
  }
  const statistics = values.get('auto_statistics_types');
  if (statistics !== undefined) checkStatisticsTypes(String(statistics).split(',').map((type) => type.trim()).filter((type) => type !== ''));
  for (const name of ['default_compression_codec', 'marks_compression_codec', 'primary_key_compression_codec']) {
    const codec = values.get(name);
    if (codec !== undefined && codec !== '') compileCodecs(codecCalls(String(codec)), undefined, true);
  }
}

export function checkStatisticsTypes(types: readonly string[]): void {
  for (const type of types) {
    if (!STATISTICS_TYPES.includes(type.toLowerCase())) {
      throw new ClickHouseError('INCORRECT_QUERY', `Unknown statistics type: ${type}. Supported statistics types are ` +
        "'basic', 'countmin', 'minmax', 'tdigest', 'uniq' and 'uniq_v2'.");
    }
  }
}

/** Reads codecs such as `ZSTD(3)` or `Delta, LZ4` from the text of a setting. */
function codecCalls(text: string): readonly CodecCall[] {
  const calls = [...text.matchAll(/(\w+)\s*(?:\(([^)]*)\))?/g)];
  return calls.map(([, name, args]) => ({ name: name!,
    ...(args === undefined ? {} : { arguments: args.split(',').map((argument) => argument.trim())
      .filter((argument) => argument !== '').map((argument) => /^-?\d+$/.test(argument) ? Number(argument) : argument.replace(/^'|'$/g, '')) }) }));
}

function checkMemorySettings(values: ReadonlyMap<string, string | number | bigint | boolean>): void {
  for (const unit of ['bytes', 'rows']) {
    const minimum = values.get(`min_${unit}_to_keep`) ?? 0n;
    const maximum = values.get(`max_${unit}_to_keep`) ?? 0n;
    if (minimum > maximum) {
      throw new ClickHouseError('SETTING_CONSTRAINT_VIOLATION', `Setting \`min_${unit}_to_keep\` cannot be higher than the \`max_${unit}_to_keep\`. ` +
        `\`min_${unit}_to_keep\`: ${minimum}, \`max_${unit}_to_keep\`: ${maximum}.`);
    }
  }
  if ((values.get('max_bytes_to_keep') ?? 0n) !== 0n) {
    throw new ClickHouseError('NOT_IMPLEMENTED', 'The Memory settings min_bytes_to_keep and max_bytes_to_keep are not supported');
  }
}

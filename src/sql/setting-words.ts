import { ClickHouseError } from '../error-definitions.js';
import type { ErrorName } from '../error-codes.js';

interface SettingWords {
  readonly words: readonly string[];
  /** The value is a list of these words, separated by commas. */
  readonly list?: true;
  readonly error?: ErrorName;
}

/** The query settings that are one of a few words, by type. The words are in the order in which ClickHouse names them. */
const SETTING_WORDS: Readonly<Record<string, SettingWords>> = {
  AggregateFunctionInputFormat: { words: ['value', 'array', 'state'] },
  AlterUpdateMode: { words: ['lightweight_force', 'lightweight', 'heavy'] },
  ArrowCompression: { words: ['zstd', 'lz4_frame', 'none'] },
  ArrowFlightDescriptorType: { words: ['command', 'path'] },
  ArrowUnsupportedTypes: { words: ['binary', 'text', 'throw'] },
  CapnProtoEnumComparingMode: { words: ['by_names_case_insensitive', 'by_values', 'by_names'] },
  DateTimeInputFormat: { words: ['best_effort_us', 'best_effort', 'basic'] },
  DateTimeOutputFormat: { words: ['unix_timestamp', 'iso', 'simple'] },
  DateTimeOverflowBehavior: { words: ['saturate', 'ignore', 'throw'] },
  DecorrelationJoinKind: { words: ['right', 'left'] },
  DeduplicateInsertMode: { words: ['disable', 'enable', 'backward_compatible_choice'] },
  DeduplicateInsertSelectMode: { words: ['enable_even_for_bad_queries', 'force_enable', 'disable', 'enable_when_possible'] },
  DefaultDatabaseEngine: { words: ['Atomic', 'Ordinary'] },
  DefaultTableEngine: { words: ['SharedMergeTree', 'SharedReplacingMergeTree', 'ReplicatedMergeTree', 'MergeTree', 'StripeLog', 'Memory', 'ReplicatedReplacingMergeTree', 'Log', 'ReplacingMergeTree', 'None'] },
  Dialect: { words: ['trino', 'logsql', 'clickhouse_json', 'prql', 'polyglot', 'promql', 'kusto', 'clickhouse'] },
  DistributedCacheLogMode: { words: ['all', 'on_error', 'nothing'] },
  DistributedCachePoolBehaviourOnLimit: { words: ['allocate_bypassing_pool', 'wait'] },
  DistributedDDLOutputMode: { words: ['never_throw', 'null_status_on_timeout_only_active', 'none_only_active', 'throw_only_active', 'null_status_on_timeout', 'throw', 'none'] },
  DistributedProductMode: { error: 'UNKNOWN_DISTRIBUTED_PRODUCT_MODE', words: ['allow', 'global', 'local', 'deny'] },
  EscapingRule: { words: ['Raw', 'XML', 'JSON', 'None', 'CSV', 'Quoted', 'Escaped'] },
  ExplainQueryPlanDefault: { words: ['pretty', 'legacy'] },
  FileLikeEngineDefaultPartitionStrategy: { words: ['hive', 'wildcard'] },
  GeoJSONUnsupportedGeometryHandling: { words: ['null', 'throw'] },
  GeoToH3ArgumentOrder: { words: ['lon_lat', 'lat_lon'] },
  IcebergMetadataLogLevel: { words: ['manifest_file_entry', 'manifest_file_metadata', 'manifest_list_entry', 'manifest_list_metadata', 'metadata', 'none'] },
  IdentifierQuotingRule: { words: ['always', 'when_necessary', 'user_display'] },
  IdentifierQuotingStyle: { words: ['BackticksMySQL', 'DoubleQuotes', 'Backticks'] },
  InputFormatColumnMatchingCaseSensitivity: { words: ['ignore_case', 'match_case', 'auto'] },
  IntervalOutputFormat: { words: ['numeric', 'kusto'] },
  JemallocProfileFormat: { words: ['collapsed', 'symbolized', 'raw'] },
  JoinAlgorithm: { error: 'UNKNOWN_JOIN', list: true, words: ['full_sorting_merge', 'grace_hash', 'parallel_hash', 'direct', 'prefer_partial_merge', 'ie_join', 'hash', 'partial_merge', 'parallel_full_sorting_merge', 'auto', 'default'] },
  JoinOrderAlgorithm: { list: true, words: ['dphyp', 'dpsub', 'dpsize', 'greedy'] },
  JoinOrderConflictDetector: { words: ['c', 'a', ''] },
  JoinStrictness: { error: 'UNKNOWN_JOIN', words: ['ANY', 'ALL', ''] },
  LightweightDeleteMode: { words: ['lightweight_update_force', 'lightweight_update', 'alter_update'] },
  LightweightMutationProjectionMode: { words: ['rebuild', 'drop', 'throw'] },
  LoadBalancing: { error: 'UNKNOWN_LOAD_BALANCING', words: ['round_robin', 'first_or_random', 'in_order', 'hostname_longest_common_suffix', 'hostname_levenshtein_distance', 'nearest_hostname', 'hostname_longest_common_prefix', 'random'] },
  LocalFSReadMethod: { words: ['pread_fake_async', 'pread', 'pread_threadpool', 'io_uring', 'mmap', 'read'] },
  LogQueriesType: { words: ['EXCEPTION_WHILE_PROCESSING', 'EXCEPTION_BEFORE_START', 'QUERY_FINISH', 'QUERY_START'] },
  LogsLevel: { words: ['trace', 'debug', 'warning', 'error', 'fatal', 'test', 'information', 'none'] },
  MsgPackUUIDRepresentation: { words: ['ext', 'str', 'bin'] },
  MySQLDataTypesSupport: { error: 'UNKNOWN_MYSQL_DATATYPES_SUPPORT_LEVEL', list: true, words: ['geometry', 'date2Date32', 'datetime64', 'date2String', 'decimal'] },
  ORCCompression: { words: ['zstd', 'lz4', 'zlib', 'snappy', 'none'] },
  ObjectStorageGranularityLevel: { words: ['bucket', 'file'] },
  OverflowMode: { error: 'UNKNOWN_OVERFLOW_MODE', words: ['break', 'throw'] },
  OverflowModeGroupBy: { error: 'UNKNOWN_OVERFLOW_MODE', words: ['any', 'break', 'throw'] },
  ParallelReplicasCustomKeyFilterType: { words: ['range', 'default'] },
  ParallelReplicasMode: { words: ['sampling_key', 'read_tasks', 'custom_key_range', 'custom_key_sampling', 'auto'] },
  ParquetCompression: { words: ['brotli', 'gzip', 'none', 'zstd', 'lz4', 'snappy'] },
  ParquetVersion: { words: ['2.6', '2.latest', '2.4', '1.0'] },
  QueryResultCacheNondeterministicFunctionHandling: { words: ['ignore', 'save', 'throw'] },
  QueryResultCacheSystemTableHandling: { words: ['ignore', 'save', 'throw'] },
  S3UriStyle: { words: ['virtual_hosted', 'path', 'auto'] },
  SQLSecurityType: { words: ['NONE', 'INVOKER', 'DEFINER'] },
  SchemaInferenceMode: { words: ['union', 'default'] },
  SetOperationMode: { error: 'UNKNOWN_UNION', words: ['DISTINCT', 'ALL', ''] },
  ShortCircuitFunctionEvaluation: { words: ['disable', 'force_enable', 'enable'] },
  SkipUnavailableShardsMode: { words: ['unavailable_or_table_missing', 'unavailable_or_exception_before_processing', 'unavailable'] },
  SnappyMode: { words: ['framed', 'basic'] },
  StreamingHandleErrorMode: { words: ['dead_letter_queue', 'stream', 'default'] },
  TextIndexPostingListApplyMode: { words: ['lazy', 'materialize'] },
  TextIndexPostingsIntersectionAlgorithm: { words: ['auto', 'leapfrog', 'bruteforce'] },
  TotalsMode: { error: 'UNKNOWN_TOTALS_MODE', words: ['after_having_auto', 'after_having_exclusive', 'after_having_inclusive', 'before_having'] },
  TransactionsWaitCSNMode: { words: ['wait_unknown', 'wait', 'async'] },
  UniqueKeyProbeImplementation: { words: ['simple', 'auto'] },
  UpdateParallelMode: { words: ['auto', 'async', 'sync'] },
  VectorSearchFilterStrategy: { words: ['prefilter', 'postfilter', 'auto'] },
};

/** Fails if a setting of such a type has another value. */
export function checkSettingWords(name: string, type: string, value: unknown): void {
  const definition = Object.hasOwn(SETTING_WORDS, type) ? SETTING_WORDS[type]! : undefined;
  if (definition === undefined || typeof value !== 'string') return;
  const { words, list, error } = definition;
  const given = list === true ? value.split(',').map((word) => word.trim()).filter((word) => word !== '') : [value];
  const wrong = given.find((word) => !words.includes(word));
  if (wrong === undefined) return;
  throw new ClickHouseError(error ?? 'BAD_ARGUMENTS', `Unexpected value of ${type}: '${wrong}'. ` +
    `Must be one of [${words.map((word) => `'${word}'`).join(', ')}]: while setting '${name}' to value '${value}'`);
}

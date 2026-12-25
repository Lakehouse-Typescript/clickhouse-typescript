import { editDistance } from '../edit-distance.js';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { ClickHouseError } from '../error-definitions.js';
import type { ErrorName } from '../error-codes.js';
import { checkSettingWords } from './setting-words.js';

export type SettingValue = boolean | bigint | number | string;

interface SettingDefinition {
  readonly name: string;
  readonly type: string;
  readonly defaultValue: SettingValue;
  readonly description: string;
}

export const SETTINGS_CATALOG: readonly SettingDefinition[] = [
  {
    name: 'enable_time_series_aggregate_functions', type: 'Bool', defaultValue: false,
    description: 'Enables time-series aggregate functions in preview.',
  },
  {
    name: 'enable_time_series_table', type: 'Bool', defaultValue: false,
    description: 'Enables time-series table support in preview.',
  },
  {
    name: 'decimal_check_overflow', type: 'Bool', defaultValue: true,
    description: 'Checks for overflow in Decimal arithmetic.',
  },
  {
    name: 'allow_nonconst_timezone_arguments', type: 'Bool', defaultValue: false,
    description: 'Allows nonconstant timezone arguments where the function supports them.',
  },
  {
    name: 'allow_suspicious_low_cardinality_types', type: 'Bool', defaultValue: false,
    description: 'Allows LowCardinality columns with non-string element types.',
  },
  {
    name: 'function_date_trunc_return_type_behavior', type: 'UInt64', defaultValue: 0n,
    description: 'Controls the return types of dateTrunc for extended date values.',
  },
  {
    name: 'materialize_ttl_after_modify', type: 'Bool', defaultValue: true,
    description: 'Materializes existing data after changing a table TTL.',
  },
  {
    name: 'mutations_sync', type: 'UInt64', defaultValue: 0n,
    description: 'Controls waiting for mutations to complete.',
  },
  {
    name: 'mutations_execute_subqueries_on_initiator', type: 'Bool', defaultValue: false,
    description: 'Evaluates scalar subqueries on the initiating server when submitting a mutation.',
  },
  {
    name: 'allow_nondeterministic_mutations', type: 'Bool', defaultValue: false,
    description: 'Allows nondeterministic expressions in replicated mutations.',
  },
  {
    name: 'mutations_execute_nondeterministic_on_initiator', type: 'Bool', defaultValue: false,
    description: 'Evaluates constant nondeterministic functions on the initiating server.',
  },
  {
    name: 'kill_throw_if_noop', type: 'Bool', defaultValue: false,
    description: 'Throws when a KILL query matches no rows.',
  },
  {
    name: 'allow_distributed_ddl', type: 'Bool', defaultValue: true,
    description: 'Allows distributed DDL queries.',
  },
  {
    name: 'distributed_ddl_output_mode', type: 'DistributedDDLOutputMode', defaultValue: 'throw',
    description: 'Controls the result and error handling for distributed DDL queries.',
  },
  {
    name: 'distributed_ddl_task_timeout', type: 'Int64', defaultValue: 180n,
    description: 'Sets the time in seconds to wait for distributed DDL results.',
  },
  {
    name: 'receive_timeout', type: 'Seconds', defaultValue: 300n,
    description: 'Sets the timeout for receiving data and waiting for replica synchronization.',
  },
  {
    name: 'engine_file_truncate_on_insert', type: 'Bool', defaultValue: false,
    description: 'Truncates a file before inserting data into it.',
  },
  {
    name: 'engine_file_empty_if_not_exists', type: 'Bool', defaultValue: false,
    description: 'Treats a missing file as an empty table when reading.',
  },
  {
    name: 'engine_file_skip_empty_files', type: 'Bool', defaultValue: false,
    description: 'Skips empty files when reading a file table.',
  },
  {
    name: 'extremes', type: 'Bool', defaultValue: false,
    description: 'Returns the minimum and maximum values of each result column.',
  },
  {
    name: 'totals_mode', type: 'TotalsMode', defaultValue: 'after_having_exclusive',
    description: 'Controls how WITH TOTALS includes rows after HAVING and group limits.',
  },
  {
    name: 'totals_auto_threshold', type: 'Float', defaultValue: 0.5,
    description: 'Sets the passing-group ratio for automatic inclusion of overflow rows in totals.',
  },
  {
    name: 'max_rows_to_group_by', type: 'UInt64', defaultValue: 0n,
    description: 'Limits the number of distinct grouping keys.',
  },
  {
    name: 'group_by_overflow_mode', type: 'OverflowModeGroupBy', defaultValue: 'throw',
    description: 'Controls aggregation when the grouping key limit is exceeded.',
  },
  {
    name: 'least_greatest_legacy_null_behavior', type: 'Bool', defaultValue: false,
    description: 'Returns NULL from least and greatest when any argument is NULL.',
  },
  {
    name: 'sql_compatible_division_for_integers', type: 'Bool', defaultValue: false,
    description: 'Uses checked integer division for newly submitted divide expressions with integer arguments.',
  },
  {
    name: 'enable_materialized_cte', type: 'Bool', defaultValue: false,
    description: 'Enables materialization of CTEs declared with AS MATERIALIZED.',
  },
  {
    name: 'use_skip_indexes', type: 'Bool', defaultValue: true,
    description: 'Uses data skipping indexes when reading MergeTree tables.',
  },
  {
    name: 'splitby_max_substrings_includes_remaining_string', type: 'Bool', defaultValue: false,
    description: 'Includes the remaining input in the last substring when splitting reaches its limit.',
  },
  {
    name: 'count_matches_stop_at_empty_match', type: 'Bool', defaultValue: false,
    description: 'Stops regular expression match counting at the first empty match.',
  },
  {
    name: 'extract_key_value_pairs_max_pairs_per_row', type: 'UInt64', defaultValue: 1000n,
    description: 'Limits the number of key-value pairs extracted from each row. Zero permits any number.',
  },
  {
    name: 'explain_syntax_single_record', type: 'Bool', defaultValue: true,
    description: 'Returns EXPLAIN SYNTAX output in a single row.',
  },
  {
    name: 'optimize_arithmetic_operations_in_aggregate_functions', type: 'Bool', defaultValue: true,
    description: 'Extracts arithmetic operations from aggregate functions.',
  },
  {
    name: 'optimize_group_by_function_keys', type: 'Bool', defaultValue: true,
    description: 'Removes grouping keys calculated from other grouping keys.',
  },
  {
    name: 'optimize_syntax_fuse_functions', type: 'Bool', defaultValue: true,
    description: 'Combines compatible aggregate functions over the same argument.',
  },
  {
    name: 'enable_order_by_all', type: 'Bool', defaultValue: true,
    description: 'Expands ORDER BY ALL to the SELECT expressions.',
  },
  {
    name: 'enable_positional_arguments', type: 'Bool', defaultValue: true,
    description: 'Allows SELECT positions in GROUP BY, ORDER BY, and LIMIT BY.',
  },
  {
    name: 'enable_time_time64_type', type: 'Bool', defaultValue: true,
    description: 'Allows creation of Time and Time64 columns.',
  },
  {
    name: 'allow_experimental_time_time64_type', type: 'Bool', defaultValue: true,
    description: 'Alias for enable_time_time64_type.',
  },
  {
    name: 'allow_experimental_bfloat16_type', type: 'Bool', defaultValue: true,
    description: 'Allows the BFloat16 data type.',
  },
  {
    name: 'allow_suspicious_variant_types', type: 'Bool', defaultValue: false,
    description: 'Allows explicitly declared Variant alternatives with a common type.',
  },
  {
    name: 'any_join_distinct_right_table_keys', type: 'Bool', defaultValue: false,
    description: 'Uses the legacy behavior for ANY INNER and LEFT joins.',
  },
  {
    name: 'cast_string_to_date_time_mode', type: 'DateTimeInputFormat', defaultValue: 'best_effort',
    description: 'Selects the parser used when converting strings to DateTime or DateTime64.',
  },
  {
    name: 'date_time_input_format', type: 'DateTimeInputFormat', defaultValue: 'best_effort',
    description: 'Selects the parser for DateTime and DateTime64 values in text input formats.',
  },
  {
    name: 'date_time_overflow_behavior', type: 'DateTimeOverflowBehavior', defaultValue: 'ignore',
    description: 'Controls how date and time arithmetic handles values outside the result type range.',
  },
  {
    name: 'do_not_merge_across_partitions_select_final', type: 'Bool', defaultValue: false,
    description: 'Keeps partitions separate when applying FINAL to MergeTree tables.',
  },
  {
    name: 'distributed_product_mode', type: 'DistributedProductMode', defaultValue: 'deny',
    description: 'Controls how distributed IN and JOIN subqueries are evaluated.',
  },
  {
    name: 'function_range_max_elements_in_block', type: 'UInt64', defaultValue: 500_000_000n,
    description: 'Limits the total number of elements generated by range in a block.',
  },
  {
    name: 'function_json_value_return_type_allow_complex', type: 'Bool', defaultValue: false,
    description: 'Allows JSON_VALUE to return arrays and objects.',
  },
  {
    name: 'function_json_value_return_type_allow_nullable', type: 'Bool', defaultValue: false,
    description: 'Returns NULL for missing JSON_VALUE matches.',
  },
  {
    name: 'group_by_use_nulls', type: 'Bool', defaultValue: false,
    description: 'Uses nullable grouping keys for ROLLUP, CUBE, and GROUPING SETS.',
  },
  {
    name: 'input_format_json_try_infer_numbers_from_strings', type: 'Bool', defaultValue: false,
    description: 'Infers numeric types from quoted JSON values.',
  },
  {
    name: 'input_format_try_infer_dates', type: 'Bool', defaultValue: true,
    description: 'Infers Date values from text input.',
  },
  {
    name: 'input_format_try_infer_datetimes', type: 'Bool', defaultValue: true,
    description: 'Infers DateTime values from text input.',
  },
  {
    name: 'input_format_try_infer_datetimes_only_datetime64', type: 'Bool', defaultValue: false,
    description: 'Uses DateTime64 for inferred date and time values.',
  },
  {
    name: 'input_format_values_interpret_expressions', type: 'Bool', defaultValue: true,
    description: 'Allows SQL expressions in the Values input format.',
  },
  {
    name: 'input_format_with_names_use_header', type: 'Bool', defaultValue: true,
    description: 'Maps input columns using the names in a format header.',
  },
  {
    name: 'input_format_with_types_use_header', type: 'Bool', defaultValue: true,
    description: 'Checks column types supplied by a format header.',
  },
  {
    name: 'input_format_defaults_for_omitted_fields', type: 'Bool', defaultValue: true,
    description: 'Evaluates column defaults for omitted input fields.',
  },
  {
    name: 'input_format_csv_empty_as_default', type: 'Bool', defaultValue: true,
    description: 'Uses column defaults for empty unquoted CSV fields.',
  },
  {
    name: 'input_format_tsv_empty_as_default', type: 'Bool', defaultValue: false,
    description: 'Uses column defaults for empty TabSeparated fields.',
  },
  {
    name: 'input_format_skip_unknown_fields', type: 'Bool', defaultValue: true,
    description: 'Skips fields in an input header that are absent from the target schema.',
  },
  {
    name: 'input_format_null_as_default', type: 'Bool', defaultValue: true,
    description: 'Uses the default value for non-nullable input fields containing NULL.',
  },
  {
    name: 'input_format_json_read_numbers_as_strings', type: 'Bool', defaultValue: true,
    description: 'Allows JSON numbers to be read into string columns.',
  },
  {
    name: 'input_format_json_read_bools_as_strings', type: 'Bool', defaultValue: true,
    description: 'Allows JSON booleans to be read into string columns.',
  },
  {
    name: 'input_format_json_read_arrays_as_strings', type: 'Bool', defaultValue: true,
    description: 'Allows JSON arrays to be read into string columns.',
  },
  {
    name: 'input_format_json_read_objects_as_strings', type: 'Bool', defaultValue: true,
    description: 'Allows JSON objects to be read into string columns.',
  },
  {
    name: 'optimize_trivial_count_query', type: 'Bool', defaultValue: true,
    description: 'Counts visible table rows using stored metadata for simple count queries.',
  },
  {
    name: 'insert_deduplication_token', type: 'String', defaultValue: '',
    description: 'Provides a token for identifying repeated inserts.',
  },
  {
    name: 'format_json_object_each_row_column_for_object_name', type: 'String', defaultValue: '',
    description: 'Selects the string column used for keys in JSONObjectEachRow.',
  },
  {
    name: 'join_any_take_last_row', type: 'Bool', defaultValue: false,
    description: 'Selects the last matching right row for hash-based ANY joins.',
  },
  {
    name: 'join_default_strictness', type: 'JoinStrictness', defaultValue: 'ALL',
    description: 'Sets the strictness of joins without an explicit strictness.',
  },
  {
    name: 'join_use_nulls', type: 'Bool', defaultValue: false,
    description: 'Fills unmatched outer join columns with NULL when enabled.',
  },
  {
    name: 'json_type_escape_dots_in_keys', type: 'Bool', defaultValue: false,
    description: 'Escapes dots in JSON object keys as literal key characters.',
  },
  {
    name: 'max_block_size', type: 'NonZeroUInt64', defaultValue: 65_409n,
    description: 'Sets the recommended maximum number of rows in a data block.',
  },
  {
    name: 'preferred_block_size_bytes', type: 'UInt64', defaultValue: 1_000_000n,
    description: 'Sets the preferred size in bytes for generated data blocks. Zero disables the preference.',
  },
  {
    name: 'max_reverse_dictionary_lookup_cache_size_bytes', type: 'UInt64', defaultValue: 104_857_600n,
    description: 'Limits the per-query cache used by dictGetKeys. Zero disables caching.',
  },
  {
    name: 'max_recursive_cte_evaluation_depth', type: 'UInt64', defaultValue: 1000n,
    description: 'Limits the number of recursive CTE evaluation steps.',
  },
  {
    name: 'recursive_cte_max_steps_in_type_inference', type: 'UInt64', defaultValue: 10n,
    description: 'Limits the number of type inference steps for recursive CTEs.',
  },
  {
    name: 'optimize_injective_functions_inside_uniq', type: 'Bool', defaultValue: true,
    description: 'Removes injective functions from arguments to uniq aggregates.',
  },
  {
    name: 'optimize_on_insert', type: 'Bool', defaultValue: true,
    description: 'Applies the table engine merge transformation to each inserted block.',
  },
  {
    name: 'type_json_allow_duplicated_key_with_literal_and_nested_object', type: 'Bool', defaultValue: true,
    description: 'Allows a JSON key to contain both a literal value and a nested object.',
  },
  {
    name: 'type_json_skip_duplicated_paths', type: 'Bool', defaultValue: false,
    description: 'Keeps the first value when a JSON object repeats a path.',
  },
  {
    name: 'type_json_skip_invalid_typed_paths', type: 'Bool', defaultValue: false,
    description: 'Uses default values for JSON typed paths whose values cannot be converted.',
  },
  {
    name: 'type_json_skip_null_typed_paths', type: 'Bool', defaultValue: false,
    description: 'Omits null typed paths from JSON output and path inspection.',
  },
  {
    name: 'output_format_json_escape_forward_slashes', type: 'Bool', defaultValue: true,
    description: 'Escapes forward slashes in JSON strings.',
  },
  {
    name: 'output_format_json_map_as_array_of_tuples', type: 'Bool', defaultValue: false,
    description: 'Writes maps as arrays of key and value tuples in JSON.',
  },
  {
    name: 'output_format_json_named_tuples_as_objects', type: 'Bool', defaultValue: true,
    description: 'Writes named tuples as JSON objects.',
  },
  {
    name: 'output_format_json_quote_64bit_floats', type: 'Bool', defaultValue: false,
    description: 'Writes Float64 values as JSON strings.',
  },
  {
    name: 'output_format_json_quote_64bit_integers', type: 'Bool', defaultValue: false,
    description: 'Writes integers of at least 64 bits as JSON strings.',
  },
  {
    name: 'output_format_json_quote_decimals', type: 'Bool', defaultValue: false,
    description: 'Writes decimal values as JSON strings.',
  },
  {
    name: 'output_format_json_quote_denormals', type: 'Bool', defaultValue: false,
    description: 'Writes nonfinite floating-point values as JSON strings.',
  },
  {
    name: 'output_format_json_skip_null_value_in_named_tuples', type: 'Bool', defaultValue: false,
    description: 'Omits null fields from named tuples written as JSON objects.',
  },
  {
    name: 'output_format_json_validate_utf8', type: 'Bool', defaultValue: false,
    description: 'Validates UTF-8 when writing JSON strings.',
  },
  {
    name: 'output_format_native_write_json_as_string', type: 'Bool', defaultValue: false,
    description: 'Writes JSON columns as strings in Native format.',
  },
  {
    name: 'output_format_native_use_flattened_dynamic_and_json_serialization', type: 'Bool', defaultValue: false,
    description: 'Writes flattened Dynamic and JSON columns in Native format.',
  },
  {
    name: 'output_format_parquet_compression_method', type: 'ParquetCompression', defaultValue: 'zstd',
    description: 'Selects the compression codec for Parquet output.',
  },
  {
    name: 'output_format_parquet_row_group_size', type: 'UInt64', defaultValue: 1000000n,
    description: 'Sets the maximum number of rows in a Parquet row group.',
  },
  {
    name: 'output_format_parquet_data_page_size', type: 'UInt64', defaultValue: 1048576n,
    description: 'Sets the target size of Parquet data pages.',
  },
  {
    name: 'output_format_parquet_string_as_string', type: 'Bool', defaultValue: true,
    description: 'Writes String columns as Parquet strings.',
  },
  {
    name: 'output_format_parquet_fixed_string_as_fixed_byte_array', type: 'Bool', defaultValue: true,
    description: 'Writes FixedString columns as fixed-width Parquet byte arrays.',
  },
  {
    name: 'output_format_parquet_date_as_uint16', type: 'Bool', defaultValue: false,
    description: 'Writes Date columns as UInt16 values.',
  },
  {
    name: 'output_format_parquet_datetime_as_uint32', type: 'Bool', defaultValue: false,
    description: 'Writes DateTime columns as UInt32 values.',
  },
  {
    name: 'output_format_parquet_enum_as_byte_array', type: 'Bool', defaultValue: true,
    description: 'Writes Enum labels as Parquet byte arrays.',
  },
  {
    name: 'input_format_parquet_allow_missing_columns', type: 'Bool', defaultValue: true,
    description: 'Fills columns absent from the Parquet schema with their defaults.',
  },
  {
    name: 'input_format_parquet_case_insensitive_column_matching', type: 'Bool', defaultValue: false,
    description: 'Matches Parquet column names without regard to case.',
  },
  {
    name: 'input_format_arrow_allow_missing_columns', type: 'Bool', defaultValue: true,
    description: 'Fills columns absent from the Arrow schema with their defaults.',
  },
  {
    name: 'input_format_arrow_case_insensitive_column_matching', type: 'Bool', defaultValue: false,
    description: 'Matches Arrow column names without regard to case.',
  },
  {
    name: 'output_format_arrow_compression_method', type: 'ArrowCompression', defaultValue: 'lz4_frame',
    description: 'Selects the compression codec for Arrow output.',
  },
  {
    name: 'output_format_arrow_record_batch_size', type: 'UInt64', defaultValue: 0n,
    description: 'Sets the maximum number of rows in an Arrow record batch.',
  },
  {
    name: 'output_format_arrow_record_batch_size_bytes', type: 'UInt64', defaultValue: 0n,
    description: 'Sets the target size of Arrow record batches in bytes.',
  },
  {
    name: 'output_format_arrow_string_as_string', type: 'Bool', defaultValue: true,
    description: 'Writes String columns as Arrow UTF-8 strings.',
  },
  {
    name: 'output_format_arrow_fixed_string_as_fixed_byte_array', type: 'Bool', defaultValue: true,
    description: 'Writes FixedString columns as fixed-width Arrow byte arrays.',
  },
  {
    name: 'output_format_arrow_date_as_uint16', type: 'Bool', defaultValue: false,
    description: 'Writes Date columns as UInt16 values.',
  },
  {
    name: 'output_format_arrow_low_cardinality_as_dictionary', type: 'Bool', defaultValue: false,
    description: 'Writes LowCardinality columns as Arrow dictionaries.',
  },
  {
    name: 'output_format_arrow_use_64_bit_indexes_for_dictionary', type: 'Bool', defaultValue: false,
    description: 'Uses 64-bit Arrow dictionary indexes.',
  },
  {
    name: 'output_format_arrow_use_signed_indexes_for_dictionary', type: 'Bool', defaultValue: true,
    description: 'Uses signed Arrow dictionary indexes.',
  },
  {
    name: 'output_format_arrow_unsupported_types', type: 'ArrowUnsupportedTypes', defaultValue: 'binary',
    description: 'Selects how Arrow writes types represented by ClickHouse binary values.',
  },
  {
    name: 'output_format_arrow_unsupported_types_as_binary', type: 'Bool', defaultValue: true,
    description: 'Writes unsupported Arrow types as binary values.',
  },
  {
    name: 'output_format_csv_serialize_tuple_into_separate_columns', type: 'Bool', defaultValue: true,
    description: 'Writes tuple elements as separate CSV columns.',
  },
  {
    name: 'output_format_decimal_trailing_zeros', type: 'Bool', defaultValue: false,
    description: 'Keeps decimal scale when writing values in text formats.',
  },
  {
    name: 'output_format_values_escape_quote_with_quote', type: 'Bool', defaultValue: false,
    description: 'Escapes quotes in Values strings by doubling them.',
  },
  {
    name: 'session_timezone', type: 'Timezone', defaultValue: '',
    description: 'Sets the default time zone for date and time functions in the session.',
  },
  {
    name: 'transform_null_in', type: 'Bool', defaultValue: false,
    description: 'Allows NULL values to match in IN expressions.',
  },
  {
    name: 'truncate_removes_parts_immediately', type: 'Bool', defaultValue: false,
    description: 'Removes inactive part files immediately when truncating a table.',
  },
  {
    name: 'union_default_mode', type: 'SetOperationMode', defaultValue: '',
    description: 'Sets the mode for UNION without an explicit ALL or DISTINCT.',
  },
  {
    name: 'use_variant_as_common_type', type: 'Bool', defaultValue: true,
    description: 'Uses Variant when values have no lossless common type.',
  },
  {
    name: 'variant_throw_on_type_mismatch', type: 'Bool', defaultValue: true,
    description: 'Throws when a Variant alternative cannot be used by a function.',
  },
];

interface CatalogEntry {
  readonly name: string;
  readonly type: string;
  readonly default: string;
  readonly description: string;
  readonly min: string | null;
  readonly max: string | null;
  readonly disallowed_values: readonly string[];
  readonly alias_for: string;
  readonly readonly: number;
  readonly is_obsolete: number;
  readonly tier: string;
  readonly changeable_without_restart: string;
}

interface SettingsCatalogFile {
  readonly query: readonly CatalogEntry[];
  readonly server: readonly CatalogEntry[];
  readonly mergeTree: readonly CatalogEntry[];
}

let catalogFile: SettingsCatalogFile | undefined;
const catalogMaps = new Map<keyof SettingsCatalogFile, ReadonlyMap<string, CatalogEntry>>();
const settingsByName = new Map(SETTINGS_CATALOG.map((setting) => [setting.name, setting]));

/** Every setting of the ClickHouse version that this server follows, with its documented default. */
export function settingsCatalog(kind: keyof SettingsCatalogFile): readonly CatalogEntry[] {
  catalogFile ??= JSON.parse(readFileSync(new URL('./settings-catalog.json', import.meta.url), 'utf8')) as SettingsCatalogFile;
  return catalogFile[kind];
}

export function catalogSetting(kind: keyof SettingsCatalogFile, name: string): CatalogEntry | undefined {
  let entries = catalogMaps.get(kind);
  if (entries === undefined) {
    entries = new Map(settingsCatalog(kind).map((entry) => [entry.name, entry]));
    catalogMaps.set(kind, entries);
  }
  return entries.get(name);
}

export function settingDefinition(name: string): SettingDefinition | undefined {
  const known = settingsByName.get(name);
  if (known !== undefined) return known;
  const entry = catalogSetting('query', name);
  if (entry === undefined) return undefined;
  const definition = {
    name, type: entry.type, defaultValue: catalogValue(entry.type, entry.default), description: entry.description,
  };
  settingsByName.set(name, definition);
  return definition;
}

const spellings = new Map<string, readonly string[]>();

/** The other names of a query setting. */
export function settingSpellings(name: string): readonly string[] {
  if (spellings.size === 0) {
    const groups = new Map<string, string[]>();
    for (const entry of settingsCatalog('query')) {
      if (entry.alias_for === '') continue;
      const group = groups.get(entry.alias_for) ?? [entry.alias_for];
      group.push(entry.name);
      groups.set(entry.alias_for, group);
    }
    for (const group of groups.values()) {
      for (const member of group) spellings.set(member, group.filter((other) => other !== member));
    }
  }
  return spellings.get(name) ?? [];
}

/** Reads a documented default. Defaults such as `auto` stay text. */
export function catalogValue(type: string, text: string): SettingValue {
  if (type === 'Bool') return text === '1' || text === 'true';
  if (/^(?:NonZero)?U?Int(?:32|64)$|^(?:Milliseconds|Seconds)$/.test(type) && /^-?\d+$/.test(text)) return BigInt(text);
  if (/^(?:Float|Double)$/.test(type)) return Number(text);
  if (type === 'MaxThreads') return text === 'auto' ? BigInt(availableParallelism()) : BigInt(text);
  return text;
}

/** Checks a value for a setting that has no special handling in the engine. */
export function parseCatalogSetting(name: string, value: SettingValue | null): SettingValue {
  const definition = settingDefinition(name);
  if (definition === undefined) throw unknownSetting(name);
  return parseTypedSetting(name, definition.type, value);
}

/** Fails if a query setting that takes one of a few words has another value. */
export function checkCatalogSetting(name: string, value: unknown): void {
  const type = settingDefinition(name)?.type;
  if (type !== undefined) checkSettingWords(name, type, value);
}

/** Checks a value for a setting of a type of the catalog. */
export function parseTypedSetting(name: string, type: string, value: SettingValue | null): SettingValue {
  // `auto` and `force` are the only words of these types.
  const flexible = /^(Bool|UInt64|Float|Double)(Auto|Force)$/.exec(type);
  if (flexible !== null) {
    if (value !== flexible[2]!.toLowerCase()) parseTypedSetting(name, flexible[1]!, value);
    return typeof value === 'string' ? value : settingValueText(value!);
  }
  checkSettingWords(name, type, value);
  const shown = typeof value === 'string' ? `'${value}'` : typeof value === 'boolean' ? String(value) : value === null ? 'NULL' : String(value);
  const fail = (code: ErrorName, message: string) =>
    new ClickHouseError(code, `${message}: while setting '${name}' to value ${shown}`);
  if (value === null) {
    throw fail('CANNOT_CONVERT_TYPE', 'Invalid value NULL of the setting' + (type === 'Bool' ? ', which needs bool' : type === 'UInt64' ? ', which needs unsigned long' : ''));
  }
  if (type === 'Bool') {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const text = value.toLowerCase();
      if (text === '1' || text === 'true') return true;
      if (text === '0' || text === 'false') return false;
      throw fail('CANNOT_PARSE_BOOL', `Cannot parse bool from string '${value}'`);
    }
    const number = Number(value);
    if (number !== 0 && number !== 1) throw fail('CANNOT_CONVERT_TYPE', `Field value ${shown} is out of range of bool type`);
    return number === 1;
  }
  if (/^(?:NonZero)?U?Int(?:32|64)$|^MaxThreads$/.test(type)) {
    if (type === 'MaxThreads' && typeof value === 'string' && /^(?:auto(?:\(\d+\))?|)$/.test(value)) return BigInt(availableParallelism());
    const signed = type.startsWith('Int');
    let number: bigint;
    if (typeof value === 'string') number = parseSizedInteger(value, fail);
    else number = typeof value === 'number' ? BigInt(Math.trunc(value)) : BigInt(value);
    if (!signed && number < 0n) throw fail('CANNOT_CONVERT_TYPE', `Field value ${shown} is out of range of unsigned long type`);
    if (type === 'UInt32' && number >= 1n << 32n) throw fail('CANNOT_CONVERT_TYPE', `Field value ${shown} is out of range of unsigned int type`);
    if (number >= 1n << 64n) throw fail('CANNOT_CONVERT_TYPE', `Field value ${shown} is out of range of ${signed ? 'long' : 'unsigned long'} type`);
    if (type === 'NonZeroUInt64' && number === 0n) throw fail('BAD_ARGUMENTS', "A setting's value has to be greater than 0");
    return type === 'MaxThreads' && number === 0n ? BigInt(availableParallelism()) : number;
  }
  if (/^(?:Float|Double|Milliseconds|Seconds)$/.test(type)) {
    const number = typeof value === 'string' ? value.trim() === '' ? Number.NaN : Number(value) : Number(value);
    if (Number.isNaN(number) && !(typeof value === 'string' && /^nan$/i.test(value))) {
      throw fail('CANNOT_PARSE_NUMBER', `Cannot read floating point value here: ${String(value)}`);
    }
    return /^(?:Milliseconds|Seconds)$/.test(type) && Number.isInteger(number) ? BigInt(number) : number;
  }
  if (type === 'String' && typeof value !== 'string') {
    throw fail('BAD_GET', `Bad get: has ${typeof value === 'bigint' ? value < 0n ? 'Int64' : 'UInt64' : typeof value === 'boolean' ? 'Bool' : 'Float64'}, requested String`);
  }
  return typeof value === 'string' ? value : settingValueText(value);
}

const SIZE_UNITS: Readonly<Record<string, bigint>> = {
  '': 1n, k: 1000n, m: 1_000_000n, g: 1_000_000_000n, t: 1_000_000_000_000n,
  ki: 1n << 10n, mi: 1n << 20n, gi: 1n << 30n, ti: 1n << 40n,
};

function parseSizedInteger(text: string, fail: (code: ErrorName, message: string) => Error): bigint {
  const match = /^([+-]?\d+)([kmgt]i?)?$/i.exec(text);
  if (match === null) throw fail('CANNOT_PARSE_INPUT_ASSERTION_FAILED', `Cannot parse input: expected 'eof' before: '${text}'`);
  return BigInt(match[1]!) * SIZE_UNITS[(match[2] ?? '').toLowerCase()]!;
}

export function unknownSetting(name: string): ClickHouseError {
  const hints = settingsCatalog('query').map((entry) => entry.name)
    .filter((candidate) => Math.abs(candidate.length - name.length) <= 2 && editDistance(candidate, name) <= Math.min(2, name.length >> 2))
    .slice(0, 2);
  return new ClickHouseError('UNKNOWN_SETTING', `Unknown setting '${name}'` +
    (hints.length === 0 ? '' : `: Maybe you meant [${hints.map((hint) => `'${hint}'`).join(',')}]`));
}

export function settingValueText(value: SettingValue): string {
  return typeof value === 'boolean' ? value ? '1' : '0' : String(value);
}

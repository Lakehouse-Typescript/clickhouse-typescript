import type { SettingValue } from '../settings-catalog.js';

export type QuerySettingValue = SettingValue;
export type QuerySettings = ReadonlyMap<string, QuerySettingValue>;

export const RANGE_LIMIT_SETTING = 'function_range_max_elements_in_block';
export const BLOCK_SIZE_SETTING = 'max_block_size';
export const REVERSE_DICTIONARY_CACHE_SETTING = 'max_reverse_dictionary_lookup_cache_size_bytes';
export const RECURSIVE_DEPTH_SETTING = 'max_recursive_cte_evaluation_depth';
export const RECURSIVE_TYPE_STEPS_SETTING = 'recursive_cte_max_steps_in_type_inference';
export const MATERIALIZED_CTE_SETTING = 'enable_materialized_cte';
export const TOTALS_MODE_SETTING = 'totals_mode';
export const TOTALS_THRESHOLD_SETTING = 'totals_auto_threshold';
export const GROUP_LIMIT_SETTING = 'max_rows_to_group_by';
export const GROUP_OVERFLOW_SETTING = 'group_by_overflow_mode';
export const DATE_TIME_OVERFLOW_SETTING = 'date_time_overflow_behavior';
export const DEFAULT_RANGE_LIMIT = 500_000_000n;
export const DEFAULT_BLOCK_SIZE = 65_409n;
export const booleanSettingNames = new Set([
  'enable_time_series_aggregate_functions', 'enable_time_series_table',
  'materialize_ttl_after_modify',
  'mutations_execute_subqueries_on_initiator',
  'allow_nondeterministic_mutations',
  'mutations_execute_nondeterministic_on_initiator',
  'kill_throw_if_noop',
  'allow_distributed_ddl',
  'extremes',
  'engine_file_truncate_on_insert', 'engine_file_empty_if_not_exists', 'engine_file_skip_empty_files',
  'function_json_value_return_type_allow_nullable', 'function_json_value_return_type_allow_complex',
  'any_join_distinct_right_table_keys', 'join_any_take_last_row', 'join_use_nulls', 'group_by_use_nulls', 'transform_null_in',
  'input_format_values_interpret_expressions', 'truncate_removes_parts_immediately',
  'input_format_defaults_for_omitted_fields', 'input_format_csv_empty_as_default', 'input_format_tsv_empty_as_default',
  'input_format_with_names_use_header', 'input_format_with_types_use_header',
  'input_format_skip_unknown_fields', 'input_format_null_as_default',
  'input_format_json_read_numbers_as_strings', 'input_format_json_read_bools_as_strings',
  'input_format_json_read_arrays_as_strings', 'input_format_json_read_objects_as_strings',
  'optimize_trivial_count_query',
  'least_greatest_legacy_null_behavior',
  'decimal_check_overflow',
  'sql_compatible_division_for_integers',
  'count_matches_stop_at_empty_match',
  'explain_syntax_single_record', 'splitby_max_substrings_includes_remaining_string', 'use_skip_indexes',
  'enable_order_by_all', 'enable_positional_arguments', MATERIALIZED_CTE_SETTING,
  'optimize_group_by_function_keys', 'optimize_syntax_fuse_functions', 'optimize_arithmetic_operations_in_aggregate_functions',
  'optimize_injective_functions_inside_uniq', 'optimize_on_insert', 'do_not_merge_across_partitions_select_final',
  'output_format_csv_serialize_tuple_into_separate_columns', 'output_format_decimal_trailing_zeros',
  'output_format_values_escape_quote_with_quote',
  'use_variant_as_common_type', 'allow_suspicious_variant_types', 'allow_suspicious_low_cardinality_types',
  'allow_nonconst_timezone_arguments',
  'variant_throw_on_type_mismatch',
  'enable_time_time64_type', 'allow_experimental_time_time64_type', 'allow_experimental_bfloat16_type',
  'input_format_try_infer_dates', 'input_format_try_infer_datetimes',
  'input_format_try_infer_datetimes_only_datetime64', 'input_format_json_try_infer_numbers_from_strings',
  'json_type_escape_dots_in_keys', 'type_json_skip_duplicated_paths', 'type_json_skip_null_typed_paths',
  'type_json_skip_invalid_typed_paths',
  'type_json_allow_duplicated_key_with_literal_and_nested_object',
  'output_format_json_quote_64bit_integers', 'output_format_json_quote_64bit_floats',
  'output_format_json_quote_decimals', 'output_format_json_quote_denormals', 'output_format_json_escape_forward_slashes',
  'output_format_json_validate_utf8', 'output_format_json_named_tuples_as_objects',
  'output_format_json_skip_null_value_in_named_tuples', 'output_format_json_map_as_array_of_tuples',
  'output_format_native_write_json_as_string', 'output_format_native_use_flattened_dynamic_and_json_serialization',
  'output_format_parquet_string_as_string', 'output_format_parquet_fixed_string_as_fixed_byte_array',
  'output_format_parquet_date_as_uint16', 'output_format_parquet_datetime_as_uint32',
  'output_format_parquet_enum_as_byte_array',
  'input_format_parquet_allow_missing_columns', 'input_format_parquet_case_insensitive_column_matching',
  'input_format_arrow_allow_missing_columns', 'input_format_arrow_case_insensitive_column_matching',
  'output_format_arrow_date_as_uint16', 'output_format_arrow_fixed_string_as_fixed_byte_array',
  'output_format_arrow_string_as_string', 'output_format_arrow_low_cardinality_as_dictionary',
  'output_format_arrow_use_64_bit_indexes_for_dictionary', 'output_format_arrow_use_signed_indexes_for_dictionary',
  'output_format_arrow_unsupported_types_as_binary',
]);
export const numericSettingNames = new Set([
  'function_date_trunc_return_type_behavior',
  'mutations_sync',
  'receive_timeout',
  RANGE_LIMIT_SETTING, BLOCK_SIZE_SETTING, REVERSE_DICTIONARY_CACHE_SETTING,
  'preferred_block_size_bytes',
  RECURSIVE_DEPTH_SETTING, RECURSIVE_TYPE_STEPS_SETTING, GROUP_LIMIT_SETTING,
  'output_format_parquet_row_group_size', 'output_format_parquet_data_page_size',
  'output_format_arrow_record_batch_size', 'output_format_arrow_record_batch_size_bytes',
  'extract_key_value_pairs_max_pairs_per_row',
]);
export const PARQUET_COMPRESSION_SETTING = 'output_format_parquet_compression_method';
export const ARROW_COMPRESSION_SETTING = 'output_format_arrow_compression_method';
export const ARROW_UNSUPPORTED_SETTING = 'output_format_arrow_unsupported_types';
export const JSON_OBJECT_NAME_SETTING = 'format_json_object_each_row_column_for_object_name';

export function parseParquetCompression(value: unknown): string {
  if (typeof value === 'string' && ['none', 'snappy', 'gzip', 'brotli', 'lz4', 'zstd'].includes(value)) return value;
  throw new Error(`Invalid value ${String(value)} for setting ${PARQUET_COMPRESSION_SETTING}`);
}

export function parseArrowSetting(value: unknown, name: string): string {
  const allowed = name === ARROW_COMPRESSION_SETTING ? ['none', 'lz4_frame', 'zstd'] : ['binary', 'throw'];
  if (typeof value === 'string' && allowed.includes(value)) return value;
  throw new Error(`Invalid value ${String(value)} for setting ${name}`);
}
export const CAST_DATE_TIME_MODE = 'cast_string_to_date_time_mode';
export const INPUT_DATE_TIME_MODE = 'date_time_input_format';
export const JOIN_DEFAULT_STRICTNESS = 'join_default_strictness';
export const UNION_DEFAULT_MODE = 'union_default_mode';
export const DISTRIBUTED_PRODUCT_MODE = 'distributed_product_mode';
export const DISTRIBUTED_DDL_OUTPUT_MODE = 'distributed_ddl_output_mode';
export const DISTRIBUTED_DDL_TASK_TIMEOUT = 'distributed_ddl_task_timeout';
export const NAMED_MEMBERSHIP_FUNCTIONS: Readonly<Record<string, string>> = {
  in: 'in', notin: 'notIn', nullin: 'nullIn', notnullin: 'notNullIn',
  globalin: 'globalIn', globalnotin: 'globalNotIn',
  globalnullin: 'globalNullIn', globalnotnullin: 'globalNotNullIn',
};

export function isDateTimeModeSetting(name: string): boolean {
  return name === CAST_DATE_TIME_MODE || name === INPUT_DATE_TIME_MODE;
}

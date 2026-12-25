import type { FormatSettings } from './settings.js';

export interface TextOutputSettings {
  readonly source: FormatSettings;
  readonly quoteIntegers: boolean;
  readonly quoteFloats: boolean;
  readonly quoteDecimals: boolean;
  readonly quoteDenormals: boolean;
  readonly escapeSlashes: boolean;
  readonly validateUtf8: boolean;
  readonly namedTuples: boolean;
  readonly skipNullFields: boolean;
  readonly mapAsTuples: boolean;
  readonly escapeDots: boolean;
  readonly skipNullTypedPaths: boolean;
  readonly jsonIndent: string;
  readonly decimalTrailingZeros: boolean;
  readonly alwaysDecimalPoint: boolean;
  readonly floatPrecision: number;
  readonly trimFixedString: boolean;
  readonly quoteWithQuote: boolean;
  readonly dateTimeFormat: 'simple' | 'iso' | 'unix_timestamp';
  readonly cutDateTime64: boolean;
  readonly trueText: string;
  readonly falseText: string;
  readonly tsvNull: string;
  readonly csvNull: string;
  readonly csvDelimiter: string;
  readonly csvSeparateTuples: boolean;
  readonly kustoIntervals: boolean;
  readonly markdownEscape: boolean;
  readonly unicodeNull: boolean;
  readonly cellTuplesAsJson: boolean;
  readonly hiveFields: number;
  readonly hiveItems: number;
  readonly hiveKeys: number;
}

export function textOutputSettings(source: FormatSettings, overrides: Partial<TextOutputSettings> = {}): TextOutputSettings {
  const dateTimeFormat = source.text('date_time_output_format', 'simple');
  const delimiter = (name: string, fallback: number): number => {
    const text = source.text(name, '');
    return text === '' ? fallback : text.charCodeAt(0);
  };
  return {
    source,
    quoteIntegers: source.flag('output_format_json_quote_64bit_integers'),
    quoteFloats: source.flag('output_format_json_quote_64bit_floats'),
    quoteDecimals: source.flag('output_format_json_quote_decimals'),
    quoteDenormals: source.flag('output_format_json_quote_denormals'),
    escapeSlashes: source.flag('output_format_json_escape_forward_slashes', true),
    validateUtf8: source.flag('output_format_json_validate_utf8'),
    namedTuples: source.flag('output_format_json_named_tuples_as_objects', true),
    skipNullFields: source.flag('output_format_json_skip_null_value_in_named_tuples'),
    mapAsTuples: source.flag('output_format_json_map_as_array_of_tuples'),
    escapeDots: source.flag('json_type_escape_dots_in_keys'),
    skipNullTypedPaths: source.flag('type_json_skip_null_typed_paths'),
    jsonIndent: '\t',
    decimalTrailingZeros: source.flag('output_format_decimal_trailing_zeros'),
    alwaysDecimalPoint: source.flag('output_format_always_write_decimal_point_in_float_and_decimal'),
    floatPrecision: source.number('output_format_float_precision', 0),
    trimFixedString: source.flag('output_format_trim_fixed_string'),
    quoteWithQuote: source.flag('output_format_values_escape_quote_with_quote'),
    dateTimeFormat: dateTimeFormat === 'iso' || dateTimeFormat === 'unix_timestamp' ? dateTimeFormat : 'simple',
    cutDateTime64: source.flag('date_time_64_output_format_cut_trailing_zeros_align_to_groups_of_thousands'),
    trueText: source.text('bool_true_representation', 'true'),
    falseText: source.text('bool_false_representation', 'false'),
    tsvNull: source.text('format_tsv_null_representation', '\\N'),
    csvNull: source.text('format_csv_null_representation', '\\N'),
    csvDelimiter: source.text('format_csv_delimiter', ','),
    csvSeparateTuples: source.flag('output_format_csv_serialize_tuple_into_separate_columns', true),
    kustoIntervals: source.text('interval_output_format', 'numeric') === 'kusto',
    markdownEscape: source.flag('output_format_markdown_escape_special_characters'),
    cellTuplesAsJson: source.flag('output_format_pretty_named_tuples_as_json', true),
    unicodeNull: source.text('output_format_pretty_grid_charset', 'UTF-8') === 'UTF-8',
    hiveFields: delimiter('input_format_hive_text_fields_delimiter', 1),
    hiveItems: delimiter('input_format_hive_text_collection_items_delimiter', 2),
    hiveKeys: delimiter('input_format_hive_text_map_keys_delimiter', 3),
    ...overrides,
  };
}

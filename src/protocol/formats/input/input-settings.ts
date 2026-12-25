import type { DateTimeInputMode } from '../../../storage/date-time-conversion.js';
import { effectiveTimeZone } from '../../../storage/types.js';
import { FormatSettings } from '../settings.js';

/** The settings that the typed readers need, read once per input. */
export interface InputSettings {
  readonly source: FormatSettings;
  readonly timeZone: string;
  readonly dateTimeMode: DateTimeInputMode;
  readonly nullAsDefault: boolean;
  readonly trueText: Buffer;
  readonly falseText: Buffer;
  /** The byte that ends an escaped or raw field, besides the newline. */
  readonly tsvDelimiter: number;
  readonly tsvNull: Buffer;
  readonly tsvCrlf: boolean;
  readonly tsvEmptyAsDefault: boolean;
  readonly tsvEnumAsNumber: boolean;
  readonly csvDelimiter: Buffer;
  readonly csvNull: Buffer;
  readonly csvSingleQuotes: boolean;
  readonly csvDoubleQuotes: boolean;
  readonly csvEmptyAsDefault: boolean;
  readonly csvTrimWhitespaces: boolean;
  readonly csvBlankDelimiter: boolean;
  readonly csvTupleFromColumns: boolean;
  readonly csvArraysAsNestedCsv: boolean;
  readonly csvEnumAsNumber: boolean;
  readonly csvMissingAsEmptyText: boolean;
  readonly csvDefaultOnBadValues: boolean;
  readonly csvCrEndOfLine: boolean;
  readonly jsonNumbersAsStrings: boolean;
  readonly jsonBoolsAsStrings: boolean;
  readonly jsonObjectsAsStrings: boolean;
  readonly jsonArraysAsStrings: boolean;
  readonly jsonNamedTuplesAsObjects: boolean;
  readonly jsonDefaultsForMissingTupleElements: boolean;
  readonly jsonIgnoreUnknownTupleKeys: boolean;
  readonly jsonThrowOnBadEscape: boolean;
  readonly jsonEmptyAsDefault: boolean;
  readonly jsonMapAsArrayOfTuples: boolean;
  /** Integers outside of their type are errors; it is set for the members of a Variant. */
  readonly exactIntegers: boolean;
}

/** The settings that ClickHouse uses for text outside of a format, such as query parameters and constants. */
export function plainInputSettings(dateTimeMode: DateTimeInputMode = 'basic'): InputSettings {
  return { ...inputSettings(new FormatSettings()), dateTimeMode };
}

export function inputSettings(source: FormatSettings, overrides: Partial<InputSettings> = {}): InputSettings {
  const mode = source.text('date_time_input_format', 'best_effort');
  return {
    source,
    timeZone: effectiveTimeZone() ?? 'UTC',
    dateTimeMode: mode === 'basic' || mode === 'best_effort_us' ? mode : 'best_effort',
    nullAsDefault: source.flag('input_format_null_as_default', true),
    trueText: Buffer.from(source.text('bool_true_representation', 'true')),
    falseText: Buffer.from(source.text('bool_false_representation', 'false')),
    tsvDelimiter: 9,
    tsvNull: Buffer.from(source.text('format_tsv_null_representation', '\\N')),
    tsvCrlf: source.flag('input_format_tsv_crlf_end_of_line'),
    tsvEmptyAsDefault: source.flag('input_format_tsv_empty_as_default'),
    tsvEnumAsNumber: source.flag('input_format_tsv_enum_as_number'),
    csvDelimiter: Buffer.from(source.text('format_csv_delimiter', ',') || ','),
    csvNull: Buffer.from(source.text('format_csv_null_representation', '\\N')),
    csvSingleQuotes: source.flag('format_csv_allow_single_quotes'),
    csvDoubleQuotes: source.flag('format_csv_allow_double_quotes', true),
    csvEmptyAsDefault: source.flag('input_format_csv_empty_as_default', true),
    csvTrimWhitespaces: source.flag('input_format_csv_trim_whitespaces', true),
    csvBlankDelimiter: source.flag('input_format_csv_allow_whitespace_or_tab_as_delimiter'),
    csvTupleFromColumns: source.flag('input_format_csv_deserialize_separate_columns_into_tuple', true),
    csvArraysAsNestedCsv: source.flag('input_format_csv_arrays_as_nested_csv'),
    csvEnumAsNumber: source.flag('input_format_csv_enum_as_number'),
    csvMissingAsEmptyText: source.flag('input_format_csv_missing_nullable_as_empty_string'),
    csvDefaultOnBadValues: source.flag('input_format_csv_use_default_on_bad_values'),
    csvCrEndOfLine: source.flag('input_format_csv_allow_cr_end_of_line'),
    jsonNumbersAsStrings: source.flag('input_format_json_read_numbers_as_strings', true),
    jsonBoolsAsStrings: source.flag('input_format_json_read_bools_as_strings', true),
    jsonObjectsAsStrings: source.flag('input_format_json_read_objects_as_strings', true),
    jsonArraysAsStrings: source.flag('input_format_json_read_arrays_as_strings', true),
    jsonNamedTuplesAsObjects: source.flag('input_format_json_named_tuples_as_objects', true),
    jsonDefaultsForMissingTupleElements: source.flag('input_format_json_defaults_for_missing_elements_in_named_tuple', true),
    jsonIgnoreUnknownTupleKeys: source.flag('input_format_json_ignore_unknown_keys_in_named_tuple', true),
    jsonThrowOnBadEscape: source.flag('input_format_json_throw_on_bad_escape_sequence', true),
    jsonEmptyAsDefault: source.flag('input_format_json_empty_as_default'),
    jsonMapAsArrayOfTuples: source.flag('input_format_json_map_as_array_of_tuples'),
    exactIntegers: false,
    ...overrides,
  };
}

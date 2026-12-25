import { editDistance } from '../../edit-distance.js';
import { ClickHouseError } from '../../error-definitions.js';

const CONTENT = {
  none: '',
  text: 'text/plain; charset=UTF-8',
  tsv: 'text/tab-separated-values; charset=UTF-8',
  json: 'application/json; charset=UTF-8',
  lines: 'application/x-ndjson; charset=UTF-8',
  binary: 'application/octet-stream',
  csv: 'text/csv; charset=UTF-8; header=absent',
  csvHeader: 'text/csv; charset=UTF-8; header=present',
} as const;

/**
 * All formats in the order of system.formats: name, flags, content type, related format. The flags are is_input, is_output,
 * supports_parallel_parsing, supports_parallel_formatting, is_tty_friendly, supports_random_access, has_schema_inference,
 * has_external_schema, prefers_large_blocks, supports_append and supports_subsets_of_columns.
 */
const FORMATS: readonly (readonly [name: string, flags: string, contentType: string, related?: string])[] = [
  ['One', '10001001000', CONTENT.none],
  ['Puffin', '10001010001', CONTENT.none, 'PuffinMetadata'],
  ['PuffinMetadata', '10001010001', CONTENT.none, 'Puffin'],
  ['ParquetMetadata', '10101110001', CONTENT.none],
  ['MySQLDump', '10001010000', CONTENT.none],
  ['GeoJSON', '11011001000', 'application/geo+json; charset=UTF-8'],
  ['Hash', '01001000000', CONTENT.text],
  ['PNG', '01000000000', 'image/png'],
  ['CapnProto', '11000001001', CONTENT.binary],
  ['PostgreSQLWire', '01000000000', CONTENT.binary],
  ['MD', '01001000000', CONTENT.text, 'Markdown'],
  ['Null', '01001000000', CONTENT.text],
  ['TSV', '11111010000', CONTENT.tsv, 'TabSeparated'],
  ['PrettyCompactMonoBlock', '01001000000', CONTENT.text],
  ['JSONEachRowWithProgress', '01001000000', CONTENT.json],
  ['JSONCompactStrings', '01011000000', CONTENT.json],
  ['JSONStringsEachRowWithProgress', '01001000000', CONTENT.json],
  ['Vertical', '01011000000', CONTENT.text],
  ['PrettySpaceNoEscapesMonoBlock', '01001000000', CONTENT.text],
  ['PrettySpaceNoEscapes', '01001000000', CONTENT.text],
  ['PrettySpaceMonoBlock', '01001000000', CONTENT.text],
  ['PrettyCompactNoEscapesMonoBlock', '01001000000', CONTENT.text],
  ['PrettyCompactNoEscapes', '01001000000', CONTENT.text],
  ['JSONStringsEachRow', '11111010001', CONTENT.lines],
  ['PrettyCompact', '01001000000', CONTENT.text],
  ['DWARF', '10101110001', CONTENT.none],
  ['Values', '11011010000', CONTENT.text],
  ['PrettyNoEscapesMonoBlock', '01001000000', CONTENT.text],
  ['PrettyNoEscapes', '01001000000', CONTENT.text],
  ['PrettyMonoBlock', '01001000000', CONTENT.text],
  ['AvroConfluent', '11000010001', CONTENT.binary],
  ['RawBLOB', '11001001000', CONTENT.text],
  ['Parquet', '11100110001', CONTENT.binary],
  ['JSONCompactEachRowWithProgress', '01001000000', CONTENT.json],
  ['Markdown', '01011000000', CONTENT.text],
  ['ODBCDriver2', '01000000000', CONTENT.binary],
  ['Form', '10001010000', CONTENT.none],
  ['CustomSeparatedIgnoreSpacesWithNamesAndTypes', '10001010001', CONTENT.none],
  ['CustomSeparatedIgnoreSpacesWithNames', '10001010001', CONTENT.none],
  ['CustomSeparatedWithNamesAndTypes', '11011010011', CONTENT.text],
  ['PrettySpace', '01001000000', CONTENT.text],
  ['Arrow', '11000010001', CONTENT.binary],
  ['JSONAsString', '10101001000', CONTENT.none],
  ['CustomSeparatedWithNames', '11011010011', CONTENT.text],
  ['CustomSeparated', '11011010010', CONTENT.text],
  ['SQLite', '11000010001', 'application/vnd.sqlite3'],
  ['BSONEachRow', '11110010000', CONTENT.binary],
  ['Template', '11001010010', CONTENT.text],
  ['XML', '01011000000', 'application/xml; charset=UTF-8'],
  ['ProtobufList', '11000001001', CONTENT.binary],
  ['ProtobufSingle', '11000001001', CONTENT.binary],
  ['JSONColumnsWithMetadata', '11001010001', CONTENT.json],
  ['TSVRawWithNamesAndTypes', '11111010001', CONTENT.tsv, 'TabSeparatedRawWithNamesAndTypes'],
  ['Npy', '11000010001', CONTENT.binary],
  ['TemplateIgnoreSpaces', '10001010000', CONTENT.none],
  ['JSONCompactColumns', '11001010000', CONTENT.json],
  ['JSONColumns', '11001010001', CONTENT.json],
  ['ArrowStream', '11000010101', CONTENT.binary],
  ['JSONObjectEachRow', '11011010001', CONTENT.json],
  ['NDJSON', '11111010001', CONTENT.lines, 'JSONEachRow'],
  ['PrettyNDJSON', '01011000000', CONTENT.lines, 'PrettyJSONEachRow'],
  ['LineAsStringWithNamesAndTypes', '01011000000', CONTENT.tsv],
  ['PrettyJSONLines', '01011000000', CONTENT.lines, 'PrettyJSONEachRow'],
  ['CSVWithNamesAndTypes', '11111010001', CONTENT.csvHeader],
  ['ORC', '11100110101', CONTENT.binary],
  ['Protobuf', '11000001001', CONTENT.binary],
  ['PrettyJSONEachRow', '01011000000', CONTENT.lines],
  ['RowBinaryWithNamesAndTypes', '11010010000', CONTENT.binary],
  ['JSONCompact', '11011010001', CONTENT.json],
  ['JSONStrings', '01011000000', CONTENT.json],
  ['JSON', '11011010001', CONTENT.json],
  ['RawWithNames', '11111010001', CONTENT.tsv, 'TabSeparatedRawWithNames'],
  ['RowBinaryWithNamesAndTypesAndDefaults', '10001010000', CONTENT.none],
  ['MsgPack', '11010010000', CONTENT.binary],
  ['LineAsStringWithNames', '01011000000', CONTENT.tsv],
  ['JSONCompactStringsEachRowWithProgress', '01001000000', CONTENT.json],
  ['LineAsString', '11111001000', CONTENT.tsv],
  ['RowBinaryWithNames', '11010000000', CONTENT.binary],
  ['RowBinary', '11010000000', CONTENT.binary],
  ['SQLInsert', '01001000000', CONTENT.text],
  ['Native', '11000010001', CONTENT.binary],
  ['Buffers', '11000000000', CONTENT.binary],
  ['CustomSeparatedIgnoreSpaces', '10001010000', CONTENT.none],
  ['Freeform', '10001010000', CONTENT.none],
  ['JSONAsObject', '10101001000', CONTENT.none],
  ['HiveText', '11111000000', CONTENT.text],
  ['RowBinaryWithDefaults', '10001000000', CONTENT.none],
  ['JSONCompactStringsEachRowWithNamesAndTypes', '11111010001', CONTENT.text],
  ['RawWithNamesAndTypes', '11111010001', CONTENT.tsv, 'TabSeparatedRawWithNamesAndTypes'],
  ['JSONCompactStringsEachRow', '11111010000', CONTENT.text],
  ['TabSeparatedWithNamesAndTypes', '11111010001', CONTENT.tsv],
  ['JSONCompactStringsEachRowWithNames', '11111010001', CONTENT.text],
  ['JSONL', '11111010001', CONTENT.lines, 'JSONEachRow'],
  ['JSONCompactEachRowWithNamesAndTypes', '11111010001', CONTENT.text],
  ['JSONCompactEachRow', '11111010000', CONTENT.text],
  ['TSKV', '11111010001', CONTENT.tsv],
  ['Prometheus', '01001000000', 'text/plain; version=0.0.4; charset=UTF-8'],
  ['TSVRaw', '11111010000', CONTENT.tsv, 'TabSeparatedRaw'],
  ['JSONLines', '11111010001', CONTENT.lines],
  ['Avro', '11000010001', CONTENT.binary],
  ['JSONEachRow', '11111010001', CONTENT.lines],
  ['Pretty', '01001000000', CONTENT.text],
  ['TSVRawWithNames', '11111010001', CONTENT.tsv, 'TabSeparatedRawWithNames'],
  ['TabSeparatedRaw', '11111010000', CONTENT.tsv],
  ['Regexp', '10101010000', CONTENT.none],
  ['CSVWithNames', '11111010001', CONTENT.csvHeader],
  ['Raw', '11111010000', CONTENT.tsv, 'TabSeparatedRaw'],
  ['MySQLWire', '01000000000', CONTENT.binary],
  ['TabSeparatedRawWithNamesAndTypes', '11111010001', CONTENT.tsv],
  ['TabSeparatedRawWithNames', '11111010001', CONTENT.tsv],
  ['CSV', '11111010000', CONTENT.csv],
  ['JSONCompactEachRowWithNames', '11111010001', CONTENT.text],
  ['TSVWithNamesAndTypes', '11111010001', CONTENT.tsv, 'TabSeparatedWithNamesAndTypes'],
  ['TabSeparatedWithNames', '11111010001', CONTENT.tsv],
  ['TabSeparated', '11111010000', CONTENT.tsv],
  ['TSVWithNames', '11111010001', CONTENT.tsv, 'TabSeparatedWithNames'],
];

export interface FormatDescription {
  readonly name: string;
  readonly input: boolean;
  readonly output: boolean;
  readonly contentType: string;
}

const FORMATS_BY_NAME: ReadonlyMap<string, FormatDescription> = new Map(FORMATS.map(([name, flags, contentType]) =>
  [name.toLowerCase(), { name, input: flags[0] === '1', output: flags[1] === '1', contentType }]));

/** Finds a format by its name; case does not matter. */
export function findFormat(name: string): FormatDescription {
  const format = FORMATS_BY_NAME.get(name.toLowerCase());
  if (format !== undefined) return format;
  const wanted = name.toLowerCase();
  const hints = FORMATS.map(([candidate]) => ({ candidate, distance: editDistance(wanted, candidate.toLowerCase()) }))
    .filter(({ candidate, distance }) => distance <= Math.floor((name.length + 2) / 3) &&
      Math.abs(candidate.length - name.length) <= Math.floor(name.length / 3))
    .sort((left, right) => left.distance - right.distance).slice(0, 2);
  throw new ClickHouseError('UNKNOWN_FORMAT', `Unknown format ${name}.` +
    (hints.length === 0 ? '' : ` Maybe you meant: [${hints.map(({ candidate }) => `'${candidate}'`).join(',')}].`));
}

export function findOutputFormat(name: string): FormatDescription {
  const format = findFormat(name);
  if (!format.output) {
    throw new ClickHouseError('FORMAT_IS_NOT_SUITABLE_FOR_OUTPUT', `Format ${name} is not suitable for output.`);
  }
  return format;
}

export function findInputFormat(name: string): FormatDescription {
  const format = findFormat(name);
  if (!format.input) {
    throw new ClickHouseError('FORMAT_IS_NOT_SUITABLE_FOR_INPUT', `Format ${name} is not suitable for input.`);
  }
  return format;
}

const FLAG_COLUMNS = [
  'is_input', 'is_output', 'supports_parallel_parsing', 'supports_parallel_formatting', 'is_tty_friendly', 'supports_random_access',
  'has_schema_inference', 'has_external_schema', 'prefers_large_blocks', 'supports_append', 'supports_subsets_of_columns',
] as const;

export const SYSTEM_FORMATS_SCHEMA = [
  { name: 'name', type: 'String' },
  ...FLAG_COLUMNS.slice(0, 5).map((name) => ({ name, type: 'UInt8' }) as const),
  { name: 'content_type', type: 'String' },
  ...FLAG_COLUMNS.slice(5).map((name) => ({ name, type: 'UInt8' }) as const),
  { name: 'description', type: 'String' },
  { name: 'examples', type: 'String' },
  { name: 'introduced_in', type: 'String' },
  { name: 'related', type: 'Array(String)' },
] as const;

/** Rows of system.formats. The long description texts of the original are not included. */
export function systemFormatRows(): Record<string, string | number | string[]>[] {
  return FORMATS.map(([name, flags, contentType, related]) => ({
    name,
    ...Object.fromEntries(FLAG_COLUMNS.map((column, index) => [column, Number(flags[index])])),
    content_type: contentType, description: '', examples: '', introduced_in: '', related: related === undefined ? [] : [related],
  }));
}

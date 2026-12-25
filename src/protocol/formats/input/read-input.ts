import { ClickHouseError } from '../../../error-definitions.js';
import type { DataType } from '../../../storage/types.js';
import { findInputFormat } from '../catalog.js';
import { FormatSettings, type SettingsMap } from '../settings.js';
import { avroSchema, readAvro } from './avro-input.js';
import {
  bsonSchema, msgPackSchema, npySchema, readBson, readBuffers, readMsgPack, readNative, readNpy, readRowBinary, rowBinarySchema,
} from './binary-input.js';
import { ByteReader, fail } from './byte-reader.js';
import {
  type Inferred, inferenceOptions, inferEscapedField, inferJsonValue, inferLiteral, inferredTypeName, hasUnknown, mergeInferred, UNKNOWN,
} from './infer.js';
import { type InputSettings, inputSettings } from './input-settings.js';
import {
  JsonCompactEachRow, JsonEachRow, JsonRowList, openDocument, readArray, readJsonColumns, readJsonDocumentRows, readJsonHeaderRow,
  readJsonObjectRows, readObject, readWholeJsonValues,
} from './json-input.js';
import {
  readBlob, readForm, readLines, RegexpRows, regexpPattern, TemplateRows, TskvRows, ValuesRows, type ValuesExpression,
} from './plain-input.js';
import { type InputColumn, type InputRow, InputTable, PARSE_ERRORS, readAllRows, type RowReader } from './row-input.js';
import {
  CsvLayout, customOverrides, CustomLayout, type HeaderOptions, inferField, inferSeparatedSchema, type RowLayout, SeparatedRows,
  skipQuoted, TsvLayout,
} from './tabular-input.js';
import { escapingRule } from '../tabular-output.js';

export type { InputColumn, InputRow } from './row-input.js';

interface InputFormat {
  readonly name: string;
  readonly header: HeaderOptions;
}

const ALIASES: Readonly<Record<string, string>> = {
  TabSeparated: 'TSV', TabSeparatedRaw: 'TSVRaw', Raw: 'TSVRaw', NDJSON: 'JSONEachRow', JSONLines: 'JSONEachRow', JSONL: 'JSONEachRow',
};

/** The base name of a format without its header suffix. */
function inputFormat(source: string): InputFormat {
  const { name } = findInputFormat(source);
  if (name.startsWith('RowBinary')) return { name, header: { names: false, types: false } };
  const types = name.endsWith('WithNamesAndTypes');
  const names = types || name.endsWith('WithNames');
  const base = names ? name.replace(/WithNames(?:AndTypes)?$/, '') : name;
  return { name: ALIASES[base] ?? base, header: { names, types } };
}

function layoutOf(name: string, reader: ByteReader, settings: FormatSettings): RowLayout | undefined {
  switch (name) {
    case 'TSV': return new TsvLayout(reader, inputSettings(settings), false);
    case 'TSVRaw': return new TsvLayout(reader, inputSettings(settings), true);
    case 'CSV': return new CsvLayout(reader, inputSettings(settings));
    case 'HiveText': return new CsvLayout(reader, inputSettings(settings, hiveOverrides(settings)), 'hive_text');
    case 'CustomSeparated': return new CustomLayout(reader, settings, false);
    case 'CustomSeparatedIgnoreSpaces': return new CustomLayout(reader, settings, true);
    default: return undefined;
  }
}

function hiveOverrides(settings: FormatSettings): Partial<InputSettings> {
  return {
    csvDelimiter: Buffer.from(settings.text('input_format_hive_text_fields_delimiter', '\x01')), csvDoubleQuotes: false,
  };
}

function tableOverrides(name: string, settings: FormatSettings): Partial<InputSettings> {
  if (name === 'HiveText') return hiveOverrides(settings);
  return name.startsWith('CustomSeparated') ? customOverrides(settings) : {};
}

function notImplemented(name: string): never {
  return fail('NOT_IMPLEMENTED', `Input format ${name} is not supported by this server`);
}

/** Whether the format has its own decoder of columnar files, outside of this module. */
export function isColumnarFormat(format: string): boolean {
  return /^(?:Parquet|Arrow|ArrowStream)$/i.test(format);
}

function rowReader(name: string, header: HeaderOptions, reader: ByteReader, table: InputTable): RowReader | undefined {
  const layout = layoutOf(name, reader, table.settings);
  if (layout !== undefined) return new SeparatedRows(layout, table, header);
  switch (name) {
    case 'JSONEachRow': return new JsonEachRow(reader, table);
    case 'JSONStringsEachRow': return new JsonEachRow(reader, table, true);
    case 'JSONCompactEachRow': return new JsonCompactEachRow(reader, table, false, header);
    case 'JSONCompactStringsEachRow': return new JsonCompactEachRow(reader, table, true, header);
    case 'TSKV': return new TskvRows(reader, table);
    case 'Values': return new ValuesRows(reader, table);
    case 'Template': return new TemplateRows(reader, table, false);
    case 'TemplateIgnoreSpaces': return new TemplateRows(reader, table, true);
    case 'Regexp': return new RegexpRows(reader, table);
    default: return undefined;
  }
}

/** Skips the byte order mark at the start of text data. */
function textReader(data: Buffer): ByteReader {
  return new ByteReader(data, data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf ? 3 : 0);
}

/** Decodes the data of a format into rows for an INSERT. A column that has no value gets the default marker. */
export async function readFormatInput(
  data: Buffer, format: string, columns: readonly InputColumn[], values: SettingsMap = new Map(),
): Promise<readonly InputRow[]> {
  const settings = new FormatSettings(values);
  const { name, header } = inputFormat(format);
  if (isColumnarFormat(name)) {
    const schema = { columns: columns.map((column) => column.name), columnTypes: columns.map((column) => column.type as DataType) };
    return name === 'Parquet' ? (await import('../../parquet.js')).decodeParquet(data, schema) as readonly InputRow[] :
      (await import('../../arrow-ipc.js')).decodeArrow(data, name === 'Arrow' ? 'ARROW' : 'ARROWSTREAM', schema) as readonly InputRow[];
  }
  const table = new InputTable(columns, settings, tableOverrides(name, settings));
  if (name.startsWith('RowBinary')) return readRowBinary(data, table, name);
  const reader = textReader(data);
  switch (name) {
    case 'Native': return readNative(data, table);
    case 'Buffers': return readBuffers(data, table);
    case 'MsgPack': return readMsgPack(data, table);
    case 'BSONEachRow': return readBson(data, table);
    case 'Npy': return readNpy(data, table);
    case 'Avro': return readAvro(data, table);
    case 'JSON':
      return readJsonDocumentRows(reader, table, false) ?? readAllRows(new JsonEachRow(reader, table), table);
    case 'JSONCompact': return readJsonDocumentRows(reader, table, true)!;
    case 'JSONColumns': return readJsonColumns(reader, table, 'names');
    case 'JSONCompactColumns': return readJsonColumns(reader, table, 'compact');
    case 'JSONColumnsWithMetadata': return readJsonColumns(reader, table, 'metadata');
    case 'JSONObjectEachRow': return readJsonObjectRows(reader, table);
    case 'JSONAsString':
    case 'JSONAsObject': return readWholeJsonValues(reader, table, name);
    case 'LineAsString': return readLines(reader, table);
    case 'RawBLOB': return readBlob(new ByteReader(data), table);
    case 'Form': return readForm(reader, table);
    case 'One': {
      if (columns.length !== 1) fail('BAD_ARGUMENTS', 'One input format is only suitable for tables with a single column of type UInt8');
      return [{ [columns[0]!.name]: 0 }];
    }
  }
  const rows = rowReader(name, header, reader, table);
  return rows === undefined ? notImplemented(name) : readAllRows(rows, table);
}

/** Reads the rows of VALUES. `expression` gives the value of a field that is not a literal of the type of its column. */
export function readValuesRows(
  data: Buffer, columns: readonly InputColumn[], values: SettingsMap = new Map(), expression?: ValuesExpression,
): InputRow[] {
  const table = new InputTable(columns, new FormatSettings(values));
  return readAllRows(new ValuesRows(textReader(data), table, expression), table);
}

class SchemaCollector {
  readonly fields = new Map<string, Inferred>();
  private rows = 0;

  constructor(private readonly json: boolean) {}

  nextRow(): void {
    this.rows += 1;
  }

  add(name: string, value: Inferred): void {
    const known = this.fields.get(name);
    if (known === undefined) {
      this.fields.set(name, value);
      return;
    }
    const merged = mergeInferred(known, value, this.json);
    if (merged === undefined) {
      fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'The table structure cannot be extracted from the data. Automatically defined type ' +
        `${inferredTypeName(value, true)} for column '${name}' in row ${this.rows} differs from type defined by previous rows: ` +
        `${inferredTypeName(known, true)}. You can specify the type for this column using setting schema_inference_hints`);
    }
    this.fields.set(name, merged);
  }
}

function schemaColumns(fields: ReadonlyMap<string, Inferred>, settings: FormatSettings): InputColumn[] {
  if (fields.size === 0) {
    fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'The table structure cannot be extracted from the file: there is no data');
  }
  const { nullable } = inferenceOptions(settings);
  return [...fields].map(([name, value]) => ({ name, type: inferredTypeName(value, nullable) }));
}

function jsonField(reader: ByteReader): string {
  reader.skipJson();
  return reader.text();
}

function badJson(text: string): never {
  return fail('CANNOT_EXTRACT_TABLE_STRUCTURE', `The table structure cannot be extracted: cannot parse JSON value ${text}`);
}

function needRows(name: string, count: number): void {
  if (count === 0) fail('CANNOT_EXTRACT_TABLE_STRUCTURE', `Cannot determine type for column '${name}': it has no values`);
}

function jsonSchema(reader: ByteReader, name: string, header: HeaderOptions, settings: FormatSettings): InputColumn[] {
  const options = inferenceOptions(settings);
  const collector = new SchemaCollector(true);
  const limit = settings.number('input_format_max_rows_to_read_for_schema_inference', 25_000);
  const add = (field: string): void => {
    const text = jsonField(reader);
    collector.add(field, inferJsonValue(text, options) ?? badJson(text));
  };
  const object = (): void => {
    collector.nextRow();
    readObject(reader, add);
  };
  switch (name) {
    case 'JSONObjectEachRow': {
      const nameColumn = settings.text('format_json_object_each_row_column_for_object_name', '');
      if (nameColumn !== '') collector.fields.set(nameColumn, { kind: 'scalar', type: 'String' });
      reader.skipSpaces();
      readObject(reader, object);
      const columns = schemaColumns(collector.fields, settings);
      return nameColumn === '' ? columns : [{ name: nameColumn, type: 'String' }, ...columns.slice(1)];
    }
    case 'JSONColumns':
      reader.skipSpaces();
      readObject(reader, (field) => {
        collector.fields.set(field, UNKNOWN);
        needRows(field, readArray(reader, () => add(field)));
      });
      return schemaColumns(collector.fields, settings);
    case 'JSONCompactColumns':
      reader.skipSpaces();
      readArray(reader, (position) => {
        const field = `c${position + 1}`;
        collector.fields.set(field, UNKNOWN);
        needRows(field, readArray(reader, () => add(field)));
      });
      return schemaColumns(collector.fields, settings);
  }
  const compact = name.startsWith('JSONCompact');
  const list = new JsonRowList(reader, compact);
  if (compact && header.names) {
    if (list.atEnd()) schemaColumns(new Map(), settings);
    const names = readJsonHeaderRow(reader);
    if (header.types) {
      const types = list.atEnd() ? [] : readJsonHeaderRow(reader);
      if (types.length !== names.length) fail('INCORRECT_DATA', 'The numbers of names and types in the header are different');
      return names.map((field, index) => ({ name: field, type: types[index]! }));
    }
    for (const field of names) collector.fields.set(field, UNKNOWN);
    for (let count = 0; count < limit && !list.atEnd(); count += 1) {
      collector.nextRow();
      readArray(reader, (position) => add(names[position] ?? fail('INCORRECT_DATA', 'A row has more values than the header')));
    }
    return schemaColumns(collector.fields, settings);
  }
  for (let count = 0; count < limit && !list.atEnd(); count += 1) {
    if (!compact) {
      object();
      continue;
    }
    collector.nextRow();
    const width = readArray(reader, (position) => add(`c${position + 1}`));
    if (width !== collector.fields.size) fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'Rows have different amount of values');
  }
  return schemaColumns(collector.fields, settings);
}

function valuesSchema(reader: ByteReader, settings: FormatSettings): InputColumn[] {
  const options = inferenceOptions(settings);
  const collector = new SchemaCollector(false);
  for (reader.skipSpaces(); !reader.eof && reader.peek() !== 59; reader.skipSpaces()) {
    if (collector.fields.size > 0 && reader.take(44)) reader.skipSpaces();
    collector.nextRow();
    reader.expect('(');
    for (let position = 0; position === 0 || reader.take(44); position += 1) {
      reader.skipSpaces();
      skipQuoted(reader);
      const text = reader.text();
      const name = `c${position + 1}`;
      const value = inferLiteral(text, options) ??
        fail('CANNOT_EXTRACT_TABLE_STRUCTURE', `Cannot determine type for expression ${text} in Values format`);
      const known = collector.fields.get(name);
      collector.fields.set(name, known === undefined ? value : mergeInferred(known, value, false) ?? { kind: 'scalar', type: 'String' });
      reader.skipSpaces();
    }
    reader.expect(')');
  }
  for (const [name, value] of collector.fields) {
    if (hasUnknown(value)) {
      fail('CANNOT_EXTRACT_TABLE_STRUCTURE', `Cannot determine type for column '${name}': it contains only nulls or empty arrays/maps`);
    }
  }
  return schemaColumns(collector.fields, settings);
}

function tskvSchema(reader: ByteReader, settings: FormatSettings): InputColumn[] {
  const options = inferenceOptions(settings);
  const collector = new SchemaCollector(false);
  while (!reader.eof) {
    do {
      const hasValue = TskvRows.readName(reader);
      const name = reader.text();
      if (!hasValue) continue;
      reader.readEscaped();
      const value = inferEscapedField(reader.text(), options);
      const known = collector.fields.get(name);
      collector.fields.set(name, known === undefined ? value : mergeInferred(known, value, false) ?? { kind: 'scalar', type: 'String' });
    } while (reader.take(9));
    if (!reader.take(10)) {
      fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'The table structure cannot be extracted: unexpected end of stream while parsing TSKV format');
    }
  }
  return schemaColumns(collector.fields, settings);
}

function regexpSchema(data: Buffer, settings: FormatSettings): InputColumn[] {
  const pattern = regexpPattern(settings);
  const rule = escapingRule(settings.text('format_regexp_escaping_rule', 'Raw'));
  const collector = new SchemaCollector(false);
  for (const line of data.toString('latin1').split('\n')) {
    const match = line === '' ? null : pattern.exec(line.replace(/\r$/, ''));
    match?.slice(1).forEach((text, index) => {
      const field = Buffer.from(text ?? '', 'latin1').toString('utf8');
      const quoted = (rule === 'CSV' || rule === 'JSON') && field.length > 1 && field.startsWith('"');
      const value = inferField({ text: quoted ? field.slice(1, -1) : field, quoted }, rule, settings);
      const known = collector.fields.get(`c${index + 1}`);
      collector.fields.set(`c${index + 1}`, known === undefined ? value :
        mergeInferred(known, value, false) ?? { kind: 'scalar', type: 'String' });
    });
  }
  return schemaColumns(collector.fields, settings);
}

/** Finds the column names and types of data without a declared structure. */
export async function inferFormatSchema(data: Buffer, format: string, values: SettingsMap = new Map()): Promise<InputColumn[]> {
  try {
    return await formatSchema(data, format, values);
  } catch (error) {
    if (!(error instanceof ClickHouseError) || !PARSE_ERRORS.has(error.errorName)) throw error;
    throw new ClickHouseError('CANNOT_EXTRACT_TABLE_STRUCTURE', `The table structure cannot be extracted from a ${format} format file. ` +
      `Error:\nCode: ${error.code}. DB::Exception: ${error.message}. (${error.errorName}).\nYou can specify the structure manually`,
    { cause: error });
  }
}

async function formatSchema(data: Buffer, format: string, values: SettingsMap): Promise<InputColumn[]> {
  const settings = new FormatSettings(values);
  const { name, header } = inputFormat(format);
  const reader = textReader(data);
  switch (name) {
    case 'LineAsString': return [{ name: 'line', type: 'String' }];
    case 'RawBLOB': return [{ name: 'raw_blob', type: 'String' }];
    case 'JSONAsString': return [{ name: 'json', type: 'String' }];
    case 'JSONAsObject': return [{ name: 'json', type: 'JSON' }];
    case 'One': return [{ name: 'dummy', type: 'UInt8' }];
    case 'RowBinaryWithNamesAndTypes':
    case 'RowBinaryWithNamesAndTypesAndDefaults': return rowBinarySchema(data);
    case 'MsgPack': return msgPackSchema(data, settings);
    case 'BSONEachRow': return bsonSchema(data);
    case 'Npy': return npySchema(data);
    case 'Avro': return avroSchema(data);
    case 'Values': return valuesSchema(reader, settings);
    case 'TSKV': return tskvSchema(reader, settings);
    case 'Regexp': return regexpSchema(data, settings);
    case 'Parquet':
    case 'Arrow':
    case 'ArrowStream':
      return [...(await import('../../columnar-schema.js')).columnarFileSchema(data, name.toUpperCase())];
    case 'Native': {
      const block = (await (await import('../../native.js')).decodeNativeBlocks(data, 0))[0];
      if (block === undefined) fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'Cannot infer the schema of an empty Native file');
      return block.columns.map((column, index) => ({ name: column, type: block.columnTypes[index]! }));
    }
    case 'JSON':
    case 'JSONCompact':
    case 'JSONColumnsWithMetadata': {
      const meta = openDocument(reader);
      if (meta !== undefined) return meta;
      if (name !== 'JSON') fail('CANNOT_EXTRACT_TABLE_STRUCTURE', `${name} data has no metadata`);
      return jsonSchema(reader, 'JSONEachRow', header, settings);
    }
  }
  if (name.startsWith('JSON')) return jsonSchema(reader, name, header, settings);
  const layout = layoutOf(name, reader, settings);
  if (layout === undefined) {
    if (findInputFormat(format).name.startsWith('Template') || name.startsWith('RowBinary') || name === 'Form' || name === 'Buffers') {
      fail('BAD_ARGUMENTS', `${name} file format doesn't support schema inference. You must specify the structure manually`);
    }
    return notImplemented(name);
  }
  const { names, types } = inferSeparatedSchema(layout, settings, header);
  const { nullable } = inferenceOptions(settings);
  return names.map((column, index) => {
    const type = types[index]!;
    return { name: column, type: typeof type === 'string' ? type : inferredTypeName(type, nullable) };
  });
}

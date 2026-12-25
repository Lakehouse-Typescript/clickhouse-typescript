import { DEFAULT_INSERT_VALUE } from '../../../sql/ast.js';
import { type ByteReader, fail } from './byte-reader.js';
import type { InputRow, InputTable, RowReader } from './row-input.js';
import { headerMapping, type HeaderOptions } from './tabular-input.js';
import { readFieldByRule } from './type-input.js';

const COMMA = 44;
const SEMICOLON = 59;
const OPEN_ARRAY = 91;
const CLOSE_ARRAY = 93;
const OPEN_OBJECT = 123;
const CLOSE_OBJECT = 125;

/** The list around rows: nothing, `[ … ]`, with commas, semicolons or white space between rows. */
export class JsonRowList {
  private brackets = false;
  private first = true;

  /** A compact row starts with a bracket itself, so its list has none; there a semicolon also separates rows. */
  constructor(readonly reader: ByteReader, private readonly compactRows = false) {
    reader.skipSpaces();
    if (!compactRows && reader.take(OPEN_ARRAY)) this.brackets = true;
  }

  atEnd(): boolean {
    const { reader } = this;
    reader.skipSpaces();
    if (reader.peek() === COMMA && !this.first) reader.position += 1;
    else if (reader.peek() === SEMICOLON) {
      reader.position += 1;
      reader.skipSpaces();
      if (!this.compactRows && !reader.eof) reader.unexpected('eof');
    }
    this.first = false;
    reader.skipSpaces();
    if (this.brackets && reader.take(CLOSE_ARRAY)) {
      reader.skipSpaces();
      reader.take(SEMICOLON);
      reader.skipSpaces();
      if (!reader.eof) reader.unexpected('end of data');
    } else if (this.brackets && reader.eof) reader.unexpected(']');
    return reader.eof;
  }
}

/** Calls the action for each key of the object; the reader is at the value then. */
export function readObject(reader: ByteReader, onField: (name: string) => void, row = false): void {
  reader.expect('{');
  reader.skipSpaces();
  if (reader.take(CLOSE_OBJECT)) return;
  while (true) {
    reader.readJsonString();
    const name = reader.text();
    reader.skipSpaces();
    reader.expect(':');
    reader.skipSpaces();
    onField(name);
    reader.skipSpaces();
    if (reader.take(CLOSE_OBJECT)) return;
    if (row && reader.eof) fail('CANNOT_READ_ALL_DATA', 'Unexpected end of stream while parsing JSONEachRow format');
    reader.expect(',');
    reader.skipSpaces();
  }
}

/** Calls the action for each element of the array with its position. */
export function readArray(reader: ByteReader, onItem: (position: number) => void): number {
  reader.expect('[');
  reader.skipSpaces();
  if (reader.take(CLOSE_ARRAY)) return 0;
  for (let position = 0; ; position += 1) {
    onItem(position);
    reader.skipSpaces();
    if (reader.take(CLOSE_ARRAY)) return position + 1;
    reader.expect(',');
    reader.skipSpaces();
  }
}

/** Reads fields of JSON rows into the table; with `strings` every value is text in a JSON string. */
export class JsonFields {
  private readonly nestedPrefixes: ReadonlySet<string>;

  constructor(readonly reader: ByteReader, readonly table: InputTable, private readonly strings: boolean) {
    const nested = table.settings.flag('input_format_import_nested_json');
    this.nestedPrefixes = new Set(nested ? table.columns.filter(({ name }) => name.includes('.'))
      .map(({ name }) => name.slice(0, name.indexOf('.'))) : []);
  }

  value(row: InputRow, index: number): void {
    const { reader, table } = this;
    const type = table.readers[index]!;
    if (!this.strings) {
      table.set(row, index, readFieldByRule(reader, type, 'JSON', table.input));
      return;
    }
    if (table.input.jsonEmptyAsDefault && reader.takeText('""')) {
      table.set(row, index, DEFAULT_INSERT_VALUE);
      return;
    }
    reader.readJsonString(table.input.jsonThrowOnBadEscape);
    if (table.input.nullAsDefault && !type.holdsNull && isNullText(reader)) {
      table.set(row, index, DEFAULT_INSERT_VALUE);
      return;
    }
    const field = reader.fieldReader();
    const value = type.whole(field);
    if (!field.eof) {
      fail('UNEXPECTED_DATA_AFTER_PARSED_VALUE', `Unexpected data '${field.data.toString('utf8', field.position, field.end)}' ` +
        `after parsed ${type.type} value`);
    }
    table.set(row, index, value);
  }

  object(row: InputRow, prefix = ''): void {
    const { reader, table } = this;
    readObject(reader, (name) => {
      const full = prefix + name;
      const index = table.position(full);
      if (index !== undefined) {
        if (row[table.columns[index]!.name] !== undefined) {
          fail('INCORRECT_DATA', `Duplicate field found while parsing JSONEachRow format: ${full}`);
        }
        this.value(row, index);
      } else if (prefix === '' && this.nestedPrefixes.has(name) && reader.peek() === OPEN_OBJECT) this.object(row, `${name}.`);
      else if (table.skipUnknown) reader.skipJson();
      else fail('INCORRECT_DATA', `Unknown field found while parsing JSONEachRow format: ${full}`);
    }, true);
  }

  compact(row: InputRow, mapping: readonly (number | undefined)[], variable: boolean): void {
    const { reader } = this;
    if (variable) {
      readArray(reader, (position) => {
        const index = mapping[position];
        if (index === undefined) reader.skipJson();
        else this.value(row, index);
      });
      return;
    }
    reader.expect('[');
    mapping.forEach((index, position) => {
      reader.skipSpaces();
      if (position > 0) {
        reader.expect(',');
        reader.skipSpaces();
      }
      if (index === undefined) reader.skipJson();
      else this.value(row, index);
    });
    reader.skipSpaces();
    reader.expect(']');
  }
}

function isNullText(reader: ByteReader): boolean {
  const length = reader.stop - reader.start;
  if (length !== 4 && length !== 12) return false;
  const text = reader.text();
  return text.toUpperCase() === 'NULL' || text === 'ᴺᵁᴸᴸ';
}

/** JSONEachRow and its aliases. */
export class JsonEachRow implements RowReader {
  private readonly list: JsonRowList;
  private readonly fields: JsonFields;

  constructor(private readonly reader: ByteReader, table: InputTable, strings = false) {
    this.list = new JsonRowList(reader);
    this.fields = new JsonFields(reader, table, strings);
  }

  readRow(row: InputRow): boolean {
    if (this.list.atEnd()) return false;
    this.fields.object(row);
    return true;
  }

  sync(): void {
    this.reader.skipLine();
  }
}

export function readJsonHeaderRow(reader: ByteReader): string[] {
  const names: string[] = [];
  readArray(reader, () => {
    reader.readJsonString();
    names.push(reader.text());
  });
  return names;
}

/** JSONCompactEachRow, JSONCompactStringsEachRow and the variants with a header. */
export class JsonCompactEachRow implements RowReader {
  private readonly list: JsonRowList;
  private readonly fields: JsonFields;
  private mapping: readonly (number | undefined)[];
  private readonly variable: boolean;

  constructor(private readonly reader: ByteReader, table: InputTable, strings: boolean, header: HeaderOptions) {
    this.list = new JsonRowList(reader, true);
    this.fields = new JsonFields(reader, table, strings);
    this.mapping = table.columns.map((_column, index) => index);
    this.variable = table.settings.flag('input_format_json_compact_allow_variable_number_of_columns');
    if (!header.names || this.list.atEnd()) return;
    const names = readJsonHeaderRow(reader);
    const types = header.types && !this.list.atEnd() ? readJsonHeaderRow(reader) : undefined;
    if (table.settings.flag('input_format_with_names_use_header', true)) this.mapping = headerMapping(table, names, types);
  }

  readRow(row: InputRow): boolean {
    if (this.list.atEnd()) return false;
    this.fields.compact(row, this.mapping, this.variable);
    return true;
  }

  sync(): void {
    this.reader.skipLine();
  }
}

export interface MetaColumn {
  readonly name: string;
  readonly type: string;
}

export function readMetadata(reader: ByteReader): MetaColumn[] {
  const columns: MetaColumn[] = [];
  readArray(reader, () => {
    let name: string | undefined;
    let type: string | undefined;
    readObject(reader, (key) => {
      reader.readJsonString();
      if (key === 'name') name = reader.text();
      else if (key === 'type') type = reader.text();
    });
    if (name === undefined || type === undefined) fail('INCORRECT_DATA', 'Column in metadata needs a name and a type');
    columns.push({ name, type });
  });
  return columns;
}

function validateMetadata(table: InputTable, meta: readonly MetaColumn[]): void {
  if (!table.settings.flag('input_format_json_validate_types_from_metadata', true)) return;
  for (const { name, type } of meta) {
    const index = table.position(name);
    if (index === undefined) continue;
    const expected = table.columns[index]!.type;
    if (expected.replace(/\s/g, '') !== type.replace(/\s/g, '')) {
      fail('INCORRECT_DATA', `Type ${type} of column '${name}' from metadata is not the same as type in header ${expected}`);
    }
  }
}

/** Moves to the value of `data` in a JSON document that starts with `meta`; returns the metadata. */
export function openDocument(reader: ByteReader): MetaColumn[] | undefined {
  const from = reader.position;
  reader.skipSpaces();
  const rollback = (): undefined => {
    reader.position = from;
    return undefined;
  };
  if (!reader.take(OPEN_OBJECT)) return rollback();
  reader.skipSpaces();
  if (reader.peek() !== 34) return rollback();
  reader.readJsonString();
  if (reader.text() !== 'meta') return rollback();
  reader.skipSpaces();
  reader.expect(':');
  reader.skipSpaces();
  const meta = readMetadata(reader);
  while (true) {
    reader.skipSpaces();
    if (reader.peek() === CLOSE_OBJECT || reader.eof) fail('INCORRECT_DATA', 'Expected field "data" with table content');
    reader.expect(',');
    reader.skipSpaces();
    reader.readJsonString();
    const key = reader.text();
    reader.skipSpaces();
    reader.expect(':');
    reader.skipSpaces();
    if (key === 'data') return meta;
    reader.skipJson();
  }
}

/** JSON and JSONCompact: a document with metadata; JSON without metadata is read as JSONEachRow. */
export function readJsonDocumentRows(reader: ByteReader, table: InputTable, compact: boolean): InputRow[] | undefined {
  const meta = openDocument(reader);
  if (meta === undefined) {
    if (reader.peek() !== OPEN_OBJECT && compact) reader.unexpected('{');
    if (compact) fail('INCORRECT_DATA', 'Expected field "meta" with columns names and types');
    return undefined;
  }
  validateMetadata(table, meta);
  const fields = new JsonFields(reader, table, false);
  const mapping = meta.map((column) => table.position(column.name));
  const rows: InputRow[] = [];
  readArray(reader, () => {
    const row: InputRow = {};
    if (compact) fields.compact(row, mapping, false);
    else fields.object(row);
    table.finish(row);
    rows.push(row);
  });
  return rows;
}

/** JSONColumns, JSONCompactColumns and JSONColumnsWithMetadata. */
export function readJsonColumns(reader: ByteReader, table: InputTable, layout: 'names' | 'compact' | 'metadata'): InputRow[] {
  const result: InputRow[] = [];
  while (true) {
    reader.skipSpaces();
    if (reader.eof) return result;
    for (const row of readColumnBlock(reader, table, layout)) result.push(row);
    if (layout === 'metadata') return result;
  }
}

function readColumnBlock(reader: ByteReader, table: InputTable, layout: 'names' | 'compact' | 'metadata'): InputRow[] {
  const rows: InputRow[] = [];
  const fields = new JsonFields(reader, table, false);
  let height: number | undefined;
  const seen = new Set<number>();
  const column = (index: number | undefined): void => {
    if (index === undefined) {
      reader.skipJson();
      return;
    }
    if (seen.has(index)) fail('INCORRECT_DATA', `Repeated field (\`${table.columns[index]!.name}\`) when processing data`);
    seen.add(index);
    const count = readArray(reader, (position) => {
      fields.value(rows[position] ??= {}, index);
    });
    height ??= count;
    if (height !== count) fail('INCORRECT_DATA', `Number of rows differs in different columns: ${height} != ${count}`);
  };
  if (layout === 'metadata') {
    const meta = openDocument(reader);
    if (meta === undefined) fail('INCORRECT_DATA', 'Expected field "meta" with columns names and types');
    validateMetadata(table, meta);
  }
  if (layout === 'compact') {
    readArray(reader, (position) => {
      if (position >= table.columns.length) {
        fail('INCORRECT_DATA', `Input data has too many columns, expected ${table.columns.length} columns`);
      }
      column(position);
    });
  } else {
    readObject(reader, (name) => {
      const index = table.position(name);
      if (index === undefined && !table.skipUnknown) {
        fail('INCORRECT_DATA', `Unknown column found in input data: ${name}`);
      }
      column(index);
    });
  }
  rows.length = height ?? 0;
  for (let index = 0; index < rows.length; index += 1) table.finish(rows[index] ??= {});
  return rows;
}

/** JSONObjectEachRow: one object with a row per key. */
export function readJsonObjectRows(reader: ByteReader, table: InputTable): InputRow[] {
  const rows: InputRow[] = [];
  const fields = new JsonFields(reader, table, false);
  const nameColumn = table.settings.text('format_json_object_each_row_column_for_object_name', '');
  const nameIndex = nameColumn === '' ? undefined : table.position(nameColumn);
  reader.skipSpaces();
  readObject(reader, (name) => {
    const row: InputRow = {};
    if (nameIndex !== undefined) table.set(row, nameIndex, name);
    fields.object(row);
    table.finish(row);
    rows.push(row);
  });
  return rows;
}

/** JSONAsString and JSONAsObject: every top-level value goes to the only column. */
export function readWholeJsonValues(reader: ByteReader, table: InputTable, format: string): InputRow[] {
  const column = table.columns[0];
  const wanted = format === 'JSONAsString' ? 'String' : 'JSON';
  if (table.columns.length !== 1 || column === undefined) {
    fail('BAD_ARGUMENTS', `This input format is only suitable for tables with a single column of type ${wanted} ` +
      `but the number of columns is ${table.columns.length}`);
  }
  const base = column.type.replace(/^(?:Nullable|LowCardinality)\(/g, '').replace(/^Nullable\(/, '');
  if (!base.startsWith(wanted)) {
    fail('BAD_ARGUMENTS', `This input format is only suitable for tables with a single column of type ${wanted} ` +
      `but the column type is ${column.type}`);
  }
  const rows: InputRow[] = [];
  const list = new JsonRowList(reader);
  while (!list.atEnd()) {
    if (reader.peek() !== OPEN_OBJECT) fail('INCORRECT_DATA', 'JSON object must begin with \'{\'.');
    reader.skipJson();
    rows.push({ [column.name]: reader.stringValue() });
  }
  return rows;
}

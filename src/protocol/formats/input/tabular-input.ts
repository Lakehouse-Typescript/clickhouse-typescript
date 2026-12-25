import { DEFAULT_INSERT_VALUE } from '../../../sql/ast.js';
import { isDataType } from '../../../storage/types.js';
import type { FormatSettings } from '../settings.js';
import type { EscapingRule } from '../tabular-output.js';
import { type ByteReader, fail } from './byte-reader.js';
import { atCsvDelimiter, readCsvField } from './csv-field.js';
import {
  hasUnknown, type Inferred, inferCsvField, inferenceOptions, inferEscapedField, inferJsonValue, inferLiteral, inferRawField,
  givenColumnNames, mergeOrVariant, UNKNOWN,
} from './infer.js';
import { type InputSettings, inputSettings } from './input-settings.js';
import type { InputRow, InputTable, RowReader } from './row-input.js';
import { readFieldByRule } from './type-input.js';

const TAB = 9;
const NEWLINE = 10;
const RETURN = 13;

export interface FieldText {
  readonly text: string;
  readonly quoted: boolean;
  /** The field with its escapes, for the Escaped rule. */
  readonly raw?: string;
}

/** Delimiters and escaping of one family of row formats. */
export abstract class RowLayout {
  abstract readonly rule: EscapingRule;
  /** The names of the settings of the family, such as `csv` in `input_format_csv_detect_header`. */
  abstract readonly family: string;

  constructor(readonly reader: ByteReader, readonly input: InputSettings) {}

  prefix(): void {}

  /** Whether there is no further row. */
  atEnd(): boolean {
    return this.reader.eof;
  }

  rowStart(): void {}

  beforeField(): void {}

  abstract atFieldDelimiter(): boolean;
  abstract fieldDelimiter(): void;
  abstract atRowEnd(): boolean;
  abstract rowEnd(first: boolean): void;
  abstract emptyAsDefault(): boolean;

  rowBetween(): void {}

  fieldText(): FieldText {
    return readFieldText(this.reader, this.rule, this.input);
  }

  sync(): void {
    this.reader.skipLine();
  }
}

/** Reads the text of a field without a type, for headers, skipped columns and schema inference. */
export function readFieldText(reader: ByteReader, rule: EscapingRule, input: InputSettings): FieldText {
  const first = reader.peek();
  switch (rule) {
    case 'Raw':
      reader.readRaw(input.tsvDelimiter, input.tsvCrlf);
      return { text: reader.text(), quoted: false };
    case 'CSV':
      readCsvField(reader, input);
      return { text: reader.text(), quoted: first === 34 && input.csvDoubleQuotes };
    case 'JSON':
      if (first === 34) {
        const from = reader.position;
        reader.readJsonString();
        const text = reader.text();
        reader.setField(from, reader.position);
        return { text, quoted: true };
      }
      reader.skipJson();
      return { text: reader.text(), quoted: false };
    case 'Quoted':
      if (first === 39) {
        reader.readQuoted();
        return { text: reader.text(), quoted: true };
      }
      skipQuoted(reader);
      return { text: reader.text(), quoted: false };
    default: {
      const from = reader.position;
      reader.readEscaped(input.tsvDelimiter, input.tsvCrlf);
      return { text: reader.text(), quoted: false, raw: reader.data.toString('utf8', from, reader.position) };
    }
  }
}

/** Moves over an unquoted SQL-like literal; brackets are balanced. */
export function skipQuoted(reader: ByteReader): void {
  const from = reader.position;
  let depth = 0;
  while (!reader.eof) {
    const byte = reader.peek();
    if (byte === 39) {
      reader.readQuoted();
      continue;
    }
    if (byte === 91 || byte === 40 || byte === 123) depth += 1;
    else if (byte === 93 || byte === 41 || byte === 125) {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0 && !((byte >= 48 && byte <= 57) || ((byte | 32) >= 97 && (byte | 32) <= 122) ||
      byte === 43 || byte === 45 || byte === 46 || byte === 95)) break;
    reader.position += 1;
  }
  reader.setField(from, reader.position);
}

export class TsvLayout extends RowLayout {
  readonly rule: EscapingRule;
  readonly family = 'tsv';

  constructor(reader: ByteReader, input: InputSettings, raw: boolean) {
    super(reader, input);
    this.rule = raw ? 'Raw' : 'Escaped';
  }

  atFieldDelimiter(): boolean {
    return this.reader.peek() === TAB;
  }

  fieldDelimiter(): void {
    this.reader.expect('\t');
  }

  atRowEnd(): boolean {
    const byte = this.reader.peek();
    return byte === -1 || byte === NEWLINE || (byte === RETURN && this.input.tsvCrlf);
  }

  rowEnd(first: boolean): void {
    const { reader } = this;
    if (reader.eof) return;
    if (this.input.tsvCrlf && reader.peek() === RETURN) reader.position += 1;
    else if (first && (reader.peek() === RETURN || (reader.peek() === NEWLINE && reader.data[reader.position - 1] === RETURN))) {
      this.carriageReturn();
    }
    reader.expect('\n');
  }

  private carriageReturn(): never {
    return fail('INCORRECT_DATA', '\nYou have carriage return (\\r, 0x0D, ASCII 13) at end of first row.' +
      '\nIt\'s like your input data has DOS/Windows style line separators, that are illegal in TabSeparated format.' +
      ' You must transform your file to Unix format.' +
      '\nBut if you really need carriage return at end of string value of last column, you need to escape it as \\r' +
      '\nor else enable setting \'input_format_tsv_crlf_end_of_line\'');
  }

  emptyAsDefault(): boolean {
    return this.input.tsvEmptyAsDefault;
  }

  override sync(): void {
    const { reader } = this;
    while (!reader.eof && reader.peek() !== NEWLINE) reader.position += reader.peek() === 92 && this.rule === 'Escaped' ? 2 : 1;
    reader.position = Math.min(reader.end, reader.position + 1);
  }
}

const NULLABLE_TEXT = /^(?:LowCardinality\()?Nullable\(String\)/;

export class CsvLayout extends RowLayout {
  readonly rule = 'CSV';

  constructor(reader: ByteReader, input: InputSettings, readonly family: 'csv' | 'hive_text' = 'csv') {
    super(reader, input);
  }

  override beforeField(): void {
    if (this.input.csvTrimWhitespaces && !this.input.csvBlankDelimiter) this.blanks();
  }

  private blanks(): void {
    const { reader } = this;
    while ((reader.peek() === 32 || reader.peek() === TAB) && !atCsvDelimiter(reader, this.input)) reader.position += 1;
  }

  atFieldDelimiter(): boolean {
    return atCsvDelimiter(this.reader, this.input);
  }

  fieldDelimiter(): void {
    this.blanks();
    this.reader.expectBytes(this.input.csvDelimiter);
  }

  atRowEnd(): boolean {
    const byte = this.reader.peek();
    return byte === -1 || byte === NEWLINE || byte === RETURN;
  }

  rowEnd(): void {
    const { reader } = this;
    this.blanks();
    if (reader.eof) return;
    if (atCsvDelimiter(reader, this.input)) {
      reader.position += this.input.csvDelimiter.length;
      this.blanks();
      if (reader.eof) return;
    }
    if (reader.take(NEWLINE)) reader.take(RETURN);
    else if (reader.take(RETURN)) {
      if (!reader.take(NEWLINE) && !this.input.csvCrEndOfLine) {
        fail('INCORRECT_DATA', 'Cannot parse CSV format: found \\r (CR) not followed by \\n (LF). Line must end by \\n (LF) or ' +
          '\\r\\n (CR LF) or \\n\\r.');
      }
    } else fail('INCORRECT_DATA', 'Expected end of line');
  }

  emptyAsDefault(): boolean {
    return this.input.csvEmptyAsDefault;
  }
}

export class CustomLayout extends RowLayout {
  readonly rule: EscapingRule;
  readonly family = 'custom';
  private readonly resultBefore: Buffer;
  private readonly resultAfter: Buffer;
  private readonly before: Buffer;
  private readonly between: Buffer;
  private readonly after: Buffer;
  private readonly rows: Buffer;
  private finished = false;

  constructor(reader: ByteReader, settings: FormatSettings, private readonly ignoreSpaces: boolean, overrides: Partial<InputSettings> = {}) {
    const bytes = (name: string, fallback: string): Buffer => Buffer.from(settings.text(`format_custom_${name}`, fallback));
    const rule = settings.text('format_custom_escaping_rule', 'Escaped') as EscapingRule;
    const between = bytes('field_delimiter', '\t');
    const after = bytes('row_after_delimiter', '\n');
    if (rule === 'Escaped' && between[0] !== TAB && between[0] !== NEWLINE) {
      fail('BAD_ARGUMENTS', '\'Escaped\' serialization requires delimiter after String field to start with \'\\t\' or \'\\n\'');
    }
    super(reader, inputSettings(settings, {
      ...customOverrides(settings), ...overrides,
    }));
    this.rule = rule;
    this.resultBefore = bytes('result_before_delimiter', '');
    this.resultAfter = bytes('result_after_delimiter', '');
    this.before = bytes('row_before_delimiter', '');
    this.between = between;
    this.after = after;
    this.rows = bytes('row_between_delimiter', '');
  }

  private spaces(): void {
    if (this.ignoreSpaces) this.reader.skipBlanks();
  }

  override prefix(): void {
    this.spaces();
    this.reader.expectBytes(this.resultBefore);
  }

  override atEnd(): boolean {
    if (this.finished) return true;
    this.spaces();
    if (this.reader.eof) {
      if (this.resultAfter.length > 0) fail('ATTEMPT_TO_READ_AFTER_EOF', 'Attempt to read after eof');
      return true;
    }
    if (this.resultAfter.length === 0) return false;
    const { reader } = this;
    const from = reader.position;
    const suffix = reader.takeBytes(this.resultAfter);
    this.spaces();
    this.finished = suffix && reader.eof;
    if (this.finished) return true;
    reader.position = from;
    return false;
  }

  override rowStart(): void {
    this.spaces();
    this.reader.expectBytes(this.before);
  }

  override beforeField(): void {
    this.spaces();
  }

  private at(delimiter: Buffer): boolean {
    const from = this.reader.position;
    const found = this.reader.takeBytes(delimiter);
    this.reader.position = from;
    return found;
  }

  atFieldDelimiter(): boolean {
    return this.at(this.between);
  }

  fieldDelimiter(): void {
    this.spaces();
    this.reader.expectBytes(this.between);
  }

  atRowEnd(): boolean {
    this.spaces();
    return this.reader.eof || (this.after.length > 0 ? this.at(this.after) : this.at(this.rows));
  }

  rowEnd(): void {
    this.spaces();
    this.reader.expectBytes(this.after);
  }

  override rowBetween(): void {
    this.spaces();
    this.reader.expectBytes(this.rows);
  }

  emptyAsDefault(): boolean {
    return this.rule === 'CSV' ? this.input.csvEmptyAsDefault : this.rule === 'Escaped' && this.input.tsvEmptyAsDefault;
  }

  override sync(): void {
    const { reader } = this;
    const mark = this.after.length > 0 ? this.after : this.rows;
    const found = mark.length === 0 ? -1 : reader.data.indexOf(mark, reader.position);
    reader.position = found < 0 ? reader.end : found + mark.length;
  }
}

/** With the CSV rule the custom field delimiter is the CSV delimiter; with the Raw rule its first byte ends a field. */
export function customOverrides(settings: FormatSettings): Partial<InputSettings> {
  const rule = settings.text('format_custom_escaping_rule', 'Escaped');
  const delimiter = Buffer.from(settings.text('format_custom_field_delimiter', '\t'));
  const after = Buffer.from(settings.text('format_custom_row_after_delimiter', '\n'));
  if (rule === 'CSV') {
    return { csvDelimiter: delimiter.length > 0 ? delimiter : after.length > 0 ? after : Buffer.from(',') };
  }
  return rule === 'Raw' && delimiter.length > 0 ? { tsvDelimiter: delimiter[0]! } : {};
}

export interface HeaderOptions {
  readonly names: boolean;
  readonly types: boolean;
}

/** Reads the fields of one row as text. */
export function readTextRow(layout: RowLayout, first = false): FieldText[] {
  const fields: FieldText[] = [];
  layout.rowStart();
  do {
    if (fields.length > 0) layout.fieldDelimiter();
    layout.beforeField();
    fields.push(layout.fieldText());
    if (layout.rule === 'CSV') layout.beforeField();
  } while (!layout.atRowEnd() && layout.atFieldDelimiter());
  layout.rowEnd(first);
  return fields;
}

export function isTypeName(text: string): boolean {
  return isDataType(text);
}

const isSubset = (left: readonly string[], right: readonly string[]): boolean => {
  const set = new Set(right);
  return left.every((item) => set.has(item));
};

/** The file column → table column mapping from a header; undefined entries are skipped. */
export function headerMapping(table: InputTable, names: readonly string[], types?: readonly string[]): (number | undefined)[] {
  const seen = new Set<number>();
  const mapping = names.map((name, position) => {
    const index = table.position(name);
    if (index === undefined) {
      if (!table.skipUnknown) {
        fail('INCORRECT_DATA', `Unknown field found in format header: '${name}' at position ${position}\n` +
          'Set the \'input_format_skip_unknown_fields\' parameter explicitly to ignore and proceed: (while reading header)');
      }
      return undefined;
    }
    if (seen.has(index)) fail('INCORRECT_DATA', `Duplicate field found while parsing format header: ${name}: (while reading header)`);
    seen.add(index);
    return index;
  });
  if (types !== undefined && table.settings.flag('input_format_with_types_use_header', true)) {
    if (types.length !== names.length) {
      fail('INCORRECT_DATA', 'The number of data types differs from the number of column names in input data: (while reading header)');
    }
    types.forEach((type, position) => {
      const index = mapping[position];
      const expected = index === undefined ? type : table.columns[index]!.type;
      if (type.replace(/\s/g, '') !== expected.replace(/\s/g, '')) {
        fail('INCORRECT_DATA', `Type of '${names[position]}' must be ${expected}, not ${type}: (while reading header)`);
      }
    });
  }
  return mapping;
}

/** TSV, CSV and CustomSeparated rows, with an optional header. */
export class SeparatedRows implements RowReader {
  private mapping: readonly (number | undefined)[];
  private rowCount = 0;
  private readonly variableColumns: boolean;
  private readonly skipEmptyRows: boolean;

  constructor(private readonly layout: RowLayout, private readonly table: InputTable, header: HeaderOptions) {
    const { settings } = table;
    this.variableColumns = settings.flag(`input_format_${layout.family}_allow_variable_number_of_columns`, layout.family === 'hive_text');
    this.skipEmptyRows = settings.flag(`input_format_${layout.family}_skip_trailing_empty_lines`);
    this.mapping = table.columns.map((_column, index) => index);
    layout.prefix();
    for (let skip = settings.number(`input_format_${layout.family}_skip_first_lines`, 0); skip > 0; skip -= 1) layout.reader.skipLine();
    this.readHeader(header);
  }

  private readHeader(header: HeaderOptions): void {
    const { layout, table } = this;
    const { settings } = table;
    if (layout.atEnd()) return;
    if (header.names) {
      const names = readTextRow(layout, true).map((field) => field.text);
      this.afterRow();
      const types = header.types && !layout.atEnd() ? readTextRow(layout).map((field) => field.text) : undefined;
      if (types !== undefined) this.afterRow();
      if (settings.flag('input_format_with_names_use_header', true)) this.mapping = headerMapping(table, names, types);
      return;
    }
    if (!settings.flag(`input_format_${layout.family}_detect_header`, true)) return;
    const from = layout.reader.position;
    const names = this.tryTextRow();
    const columns = table.columns.map((column) => column.name);
    if (names === undefined || !(isSubset(names, columns) || isSubset(columns, names))) {
      layout.reader.position = from;
      return;
    }
    this.afterRow();
    const second = layout.reader.position;
    const types = layout.atEnd() ? undefined : this.tryTextRow();
    if (types === undefined || !types.every(isTypeName)) {
      layout.reader.position = second;
      this.mapping = headerMapping(table, names);
      return;
    }
    this.afterRow();
    this.mapping = headerMapping(table, names, types);
  }

  private tryTextRow(): string[] | undefined {
    try {
      return readTextRow(this.layout).map((field) => field.text);
    } catch {
      return undefined;
    }
  }

  private afterRow(): void {
    this.rowCount += 1;
    if (!this.layout.atEnd()) this.layout.rowBetween();
  }

  sync(): void {
    this.layout.sync();
  }

  readRow(row: InputRow): boolean {
    const { layout, mapping, table } = this;
    const { reader, input, rule } = layout;
    if (layout.atEnd()) return false;
    if (this.skipEmptyRows && layout.atRowEnd()) {
      const from = reader.position;
      while (!layout.atEnd() && layout.atRowEnd()) layout.rowEnd(false);
      if (layout.atEnd()) return false;
      reader.position = from;
    }
    layout.rowStart();
    const last = mapping.length - 1;
    for (let position = 0; position <= last; position += 1) {
      if (position > 0) {
        if (this.variableColumns && layout.atRowEnd()) break;
        layout.fieldDelimiter();
      }
      layout.beforeField();
      const index = mapping[position];
      if (index === undefined) {
        layout.fieldText();
        continue;
      }
      if (layout.emptyAsDefault() && (position === last ? layout.atRowEnd() : layout.atFieldDelimiter())) {
        const isText = input.csvMissingAsEmptyText && rule === 'CSV' && NULLABLE_TEXT.test(table.columns[index]!.type);
        table.set(row, index, isText ? '' : DEFAULT_INSERT_VALUE);
        continue;
      }
      table.set(row, index, this.field(index, reader, rule, input));
    }
    while (this.variableColumns && !layout.atRowEnd() && layout.atFieldDelimiter()) {
      layout.fieldDelimiter();
      layout.beforeField();
      layout.fieldText();
    }
    layout.rowEnd(this.rowCount === 0);
    this.afterRow();
    return true;
  }

  private field(index: number, reader: ByteReader, rule: EscapingRule, input: InputSettings): unknown {
    const type = this.table.readers[index]!;
    if (!input.csvDefaultOnBadValues || rule !== 'CSV') return readFieldByRule(reader, type, rule, input);
    const from = reader.position;
    try {
      const value = readFieldByRule(reader, type, rule, input);
      if (this.layout.atRowEnd() || this.layout.atFieldDelimiter()) return value;
    } catch {
      // The default is used for a bad value.
    }
    reader.position = from;
    readCsvField(reader, input);
    return DEFAULT_INSERT_VALUE;
  }
}

export function inferField(field: FieldText, rule: EscapingRule, settings: FormatSettings): Inferred {
  const options = inferenceOptions(settings);
  const string: Inferred = { kind: 'scalar', type: 'String' };
  if (rule === 'CSV') return inferCsvField(field.text, field.quoted, options);
  if (rule === 'JSON') return inferJsonValue(field.quoted ? JSON.stringify(field.text) : field.text, options) ?? string;
  if (rule === 'Quoted') {
    if (!field.quoted) return inferLiteral(field.text, options) ?? string;
    const inner = inferEscapedField(field.text, options);
    return inner.kind === 'scalar' && inner.type.startsWith('Date') ? inner : string;
  }
  return field.raw === undefined ? inferEscapedField(field.text, options) : inferRawField(field.raw, field.text, options);
}

/** Column names and types of data without a schema. */
export function inferSeparatedSchema(
  layout: RowLayout, settings: FormatSettings, header: HeaderOptions,
): { readonly names: readonly string[]; readonly types: readonly Inferred[] | readonly string[] } {
  layout.prefix();
  for (let skip = settings.number(`input_format_${layout.family}_skip_first_lines`, 0); skip > 0; skip -= 1) layout.reader.skipLine();
  const options = inferenceOptions(settings);
  const byteLimit = layout.reader.position + settings.number('input_format_max_bytes_to_read_for_schema_inference', 32 * 1024 * 1024);
  let rowsLeft = settings.number('input_format_max_rows_to_read_for_schema_inference', 25_000);
  if (rowsLeft > 0) rowsLeft += Number(header.names) + Number(header.types);
  const next = (): FieldText[] | undefined => {
    if (rowsLeft <= 0 || layout.reader.position >= byteLimit || layout.atEnd()) return undefined;
    rowsLeft -= 1;
    const row = readTextRow(layout);
    if (!layout.atEnd()) layout.rowBetween();
    return row;
  };
  const noData = (): never => fail('CANNOT_EXTRACT_TABLE_STRUCTURE',
    'The table structure cannot be extracted from the file: there is no data');
  const first = next() ?? noData();
  const infer = (row: readonly FieldText[]): Inferred[] => row.map((field) => inferField(field, layout.rule, settings));
  let names: readonly string[] | undefined = header.names ? first.map((field) => field.text) : undefined;
  if (header.types) return { names: names!, types: (next() ?? noData()).map((field) => field.text) };
  let types = header.names ? undefined : infer(first);
  let row = next();
  if (types !== undefined && row !== undefined && settings.flag(`input_format_${layout.family}_detect_header`, true) &&
      types.every((type) => type.kind === 'scalar' && type.type === 'String')) {
    if (row.length === first.length && row.every((field) => isTypeName(field.text))) {
      return { names: first.map((field) => field.text), types: row.map((field) => field.text) };
    }
    const second = infer(row);
    if (row.length === first.length && second.some((type) => type.kind !== 'null' && !(type.kind === 'scalar' && type.type === 'String'))) {
      names = first.map((field) => field.text);
      types = undefined;
    }
  }
  while (row !== undefined) {
    const current = infer(row);
    if ((types ?? names ?? current).length !== current.length) {
      fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'Rows have different amount of values');
    }
    types = types === undefined ? current : types.map((type, index) => mergeOrVariant(type, current[index]!, 'text', options) ?? { kind: 'scalar', type: 'String' });
    row = next();
  }
  types ??= names!.map(() => UNKNOWN);
  return {
    names: names ?? givenColumnNames(settings, types.length) ?? types.map((_type, index) => `c${index + 1}`),
    types: types.map((type): Inferred => hasUnknown(type) ? { kind: 'scalar', type: 'String' } : type),
  };
}

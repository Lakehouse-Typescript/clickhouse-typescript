import { DEFAULT_INSERT_VALUE } from '../../../sql/ast.js';
import { formatFloatText } from '../../../storage/float-text.js';
import type { FormatSettings } from '../settings.js';
import type { EscapingRule } from '../tabular-output.js';
import { escapingRule } from '../tabular-output.js';
import { templateColumnIndex, TemplateString } from '../template-string.js';
import { ByteReader, fail } from './byte-reader.js';
import type { InputSettings } from './input-settings.js';
import type { InputRow, InputTable, RowReader } from './row-input.js';
import { readFieldText, skipQuoted } from './tabular-input.js';
import { readFieldByRule } from './type-input.js';

const NEWLINE = 10;

/** `name=value` pairs of a TSKV row. */
export class TskvRows implements RowReader {
  constructor(private readonly reader: ByteReader, private readonly table: InputTable) {}

  /** Reads a name; false when the field has no `=`. */
  static readName(reader: ByteReader): boolean {
    const { data, end, position: from } = reader;
    let index = from;
    while (index < end && data[index] !== 9 && data[index] !== NEWLINE && data[index] !== 61) index += data[index] === 92 ? 2 : 1;
    index = Math.min(index, end);
    const name = new ByteReader(data, from, index);
    name.readEscaped();
    reader.field = name.field;
    reader.start = name.start;
    reader.stop = name.stop;
    reader.position = index;
    return reader.take(61);
  }

  readRow(row: InputRow): boolean {
    const { reader, table } = this;
    if (reader.eof) return false;
    if (reader.take(NEWLINE)) return true;
    while (true) {
      const hasValue = TskvRows.readName(reader);
      const name = reader.text();
      if (hasValue) {
        const index = table.position(name);
        if (index === undefined) {
          if (!table.skipUnknown) fail('INCORRECT_DATA', `Unknown field found while parsing TSKV format: ${name}`);
          reader.readEscaped();
        } else {
          if (row[table.columns[index]!.name] !== undefined) {
            fail('INCORRECT_DATA', `Duplicate field found while parsing TSKV format: ${name}`);
          }
          table.set(row, index, readFieldByRule(reader, table.readers[index]!, 'Escaped', table.input));
        }
      } else if (name !== 'tskv') fail('INCORRECT_DATA', `Found field without value while parsing TSKV format: ${name}`);
      if (reader.eof) fail('CANNOT_READ_ALL_DATA', 'Unexpected end of stream while parsing TSKV format');
      if (reader.take(9)) continue;
      if (reader.take(NEWLINE)) return true;
      fail('INCORRECT_DATA', `Found garbage after field in TSKV format: ${name}`);
    }
  }

  sync(): void {
    this.reader.skipLine();
  }
}

/** Gives the value for a field of VALUES that is not a literal of its column type; `column` is the position of the column. */
export type ValuesExpression = (text: string, column: number) => unknown;

/** Rows of values in parentheses. A field that the type of its column cannot read goes to `expression`. */
export class ValuesRows implements RowReader {
  private first = true;

  constructor(
    private readonly reader: ByteReader, private readonly table: InputTable, private readonly expression?: ValuesExpression,
  ) {}

  readRow(row: InputRow): boolean {
    const { reader, table } = this;
    reader.skipSpaces();
    if (!this.first) reader.take(44);
    this.first = false;
    reader.skipComments();
    if (reader.eof || reader.peek() === 59) {
      reader.take(59);
      reader.skipSpaces();
      if (!reader.eof) fail('INCORRECT_DATA', 'Cannot read data after semicolon');
      return false;
    }
    reader.expect('(');
    const last = table.columns.length - 1;
    for (let index = 0; index <= last; index += 1) {
      reader.skipSpaces();
      const from = reader.position;
      if (reader.startsWith('default', true)) {
        reader.position += 7;
        table.set(row, index, DEFAULT_INSERT_VALUE);
      } else table.set(row, index, this.field(index));
      reader.skipSpaces();
      if (index < last) {
        if (!reader.take(44)) this.missing(',', index, from);
        continue;
      }
      if (reader.take(44)) reader.skipSpaces();
      if (!reader.take(41)) this.missing(')', index, from);
    }
    return true;
  }

  private missing(mark: string, index: number, from: number): never {
    const { name, type } = this.table.columns[index]!;
    const text = this.reader.data.toString('utf8', from, Math.min(this.reader.end, from + 100));
    return fail('SYNTAX_ERROR', `Expected '${mark}' after the value of column \`${name}\` of type ${type} here: ${text}`);
  }

  private field(index: number): unknown {
    const { reader, table } = this;
    const type = table.readers[index]!;
    const from = reader.position;
    const atEnd = (): boolean => {
      reader.skipSpaces();
      return reader.peek() === 44 || reader.peek() === 41;
    };
    let failure: unknown;
    if (!table.input.nullAsDefault && !type.holdsNull && reader.takeText('null', true)) {
      if (atEnd()) fail('TYPE_MISMATCH', `Cannot insert NULL value into a column of type '${type.type}'`);
      reader.position = from;
    }
    try {
      const value = readFieldByRule(reader, type, 'Quoted', table.input);
      if (atEnd()) return value;
    } catch (error) {
      failure = error;
    }
    const stop = reader.position;
    reader.position = from;
    if (this.expression !== undefined) {
      skipExpression(reader);
      return this.expression(reader.data.toString('utf8', from, reader.position), index);
    }
    skipQuoted(reader);
    const value = convertNumber(type.type, reader.text());
    if (value !== undefined && atEnd()) return value;
    if (failure !== undefined) throw failure;
    reader.position = stop;
    return reader.unexpected(',');
  }
}

/** Moves to the comma or parenthesis that ends an SQL expression. */
function skipExpression(reader: ByteReader): void {
  let depth = 0;
  for (; !reader.eof; reader.position += 1) {
    const byte = reader.peek();
    if (byte === 39 || byte === 34 || byte === 96) {
      for (reader.position += 1; !reader.eof && reader.peek() !== byte; reader.position += 1) {
        if (reader.peek() === 92) reader.position += 1;
      }
    } else if (byte === 40 || byte === 91 || byte === 123) depth += 1;
    else if (byte === 41 || byte === 93 || byte === 125) {
      if (depth === 0) return;
      depth -= 1;
    } else if (byte === 44 && depth === 0) return;
  }
}

/** A number literal as the value of a String or integer column; undefined when there is no such conversion. */
function convertNumber(type: string, text: string): string | number | bigint | undefined {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined;
  const base = type.replace(/^(?:LowCardinality\(|Nullable\()+/, '');
  const whole = /^[+-]?\d+$/.test(text) ? BigInt(text.replace(/^\+/, '')) : undefined;
  if (base.startsWith('String')) return whole === undefined ? formatFloatText(Number(text)) : String(whole);
  const integer = /^(U?)Int(8|16|32|64)\b/.exec(base);
  if (integer === null) return undefined;
  const value = whole ?? BigInt(Math.trunc(Number(text)));
  const bits = Number(integer[2]);
  const wrapped = integer[1] === 'U' ? BigInt.asUintN(bits, value) : BigInt.asIntN(bits, value);
  return bits === 64 ? wrapped : Number(wrapped);
}

function readTemplateField(reader: ByteReader, rule: EscapingRule, delimiter: Buffer, input: InputSettings): void {
  if (rule !== 'Escaped' && rule !== 'Raw' && rule !== 'None') {
    readFieldText(reader, rule, input);
    return;
  }
  const found = delimiter.length === 0 ? -1 : reader.data.indexOf(delimiter, reader.position);
  const stop = found < 0 ? reader.end : found;
  reader.setField(reader.position, stop);
  reader.position = stop;
}

/** Template rows, with delimiters and escaping rules from the settings. */
export class TemplateRows implements RowReader {
  private readonly row: TemplateString;
  private readonly rowDelimiters: readonly Buffer[];
  private readonly between: Buffer;
  private readonly suffix: readonly { readonly text: Buffer; readonly rule: EscapingRule | undefined }[];
  private count = 0;

  constructor(private readonly reader: ByteReader, private readonly table: InputTable, private readonly ignoreSpaces: boolean) {
    const { settings } = table;
    if (settings.text('format_template_row', '') !== '' || settings.text('format_template_resultset', '') !== '') {
      fail('NOT_IMPLEMENTED', 'Template files in format_template_row and format_template_resultset are not supported by this server, ' +
        'use format_template_row_format and format_template_resultset_format');
    }
    const names = table.columns.map((column) => column.name);
    this.row = new TemplateString(settings.text('format_template_row_format', ''), (name) => templateColumnIndex(names, name));
    this.rowDelimiters = this.row.delimiters.map((text) => this.delimiter(text));
    for (const column of this.row.columns) {
      if (column.rule === 'XML') fail('INVALID_TEMPLATE_FORMAT', 'XML deserialization is not supported');
      if (column.rule === 'None' && column.index !== undefined) {
        fail('INVALID_TEMPLATE_FORMAT', 'None escaping rule is not suitable for input');
      }
    }
    this.between = this.delimiter(settings.text('format_template_rows_between_delimiter', '\n'));
    const source = settings.text('format_template_resultset_format', '');
    const result = new TemplateString(source === '' ? '${data}' : source, (name) => name === 'data' ? 0 : undefined);
    const data = result.columns.findIndex((column) => column.name === 'data');
    if (data < 0) fail('INVALID_TEMPLATE_FORMAT', 'format_template_resultset must contain "data" placeholder');
    const parts = result.delimiters.map((text, index) => ({
      text: this.delimiter(text), rule: index === 0 ? undefined : result.columns[index - 1]!.rule,
    }));
    parts.slice(0, data + 1).forEach(({ text, rule }) => {
      if (rule !== undefined) readTemplateField(reader, rule, text, table.input);
      this.expect(text);
    });
    this.suffix = parts.slice(data + 1);
  }

  private delimiter(text: string): Buffer {
    return Buffer.from(this.ignoreSpaces ? text.trim() : text);
  }

  private spaces(): void {
    if (this.ignoreSpaces) this.reader.skipSpaces();
  }

  private expect(delimiter: Buffer): void {
    this.spaces();
    this.reader.expectBytes(delimiter);
    this.spaces();
  }

  private atSuffix(): boolean {
    const { reader, table } = this;
    this.spaces();
    if (reader.eof) return true;
    const from = reader.position;
    try {
      this.suffix.forEach(({ text, rule }, index) => {
        if (index > 0 && rule !== undefined) readTemplateField(reader, rule, text, table.input);
        this.expect(text);
      });
      reader.skipSpaces();
      if (reader.eof && this.suffix.some(({ text }) => text.length > 0)) return true;
    } catch {
      // The text belongs to a further row.
    }
    reader.position = from;
    return false;
  }

  readRow(row: InputRow): boolean {
    const { reader, table } = this;
    if (this.atSuffix()) return false;
    if (this.count > 0) this.expect(this.between);
    this.count += 1;
    this.expect(this.rowDelimiters[0]!);
    this.row.columns.forEach((column, position) => {
      const next = this.rowDelimiters[position + 1]!;
      if (column.index === undefined || column.index >= table.columns.length) readTemplateField(reader, column.rule, next, table.input);
      else if ((column.rule === 'Escaped' || column.rule === 'Raw') && next.length > 0 && next[0] !== 9 && next[0] !== NEWLINE) {
        readTemplateField(reader, column.rule, next, table.input);
        const field = reader.fieldReader();
        table.set(row, column.index, readFieldByRule(field, table.readers[column.index]!, column.rule, table.input));
      } else table.set(row, column.index, readFieldByRule(reader, table.readers[column.index]!, column.rule, table.input));
      this.expect(next);
    });
    return true;
  }

  sync(): void {
    const found = this.between.length === 0 ? -1 : this.reader.data.indexOf(this.between, this.reader.position);
    this.reader.position = found < 0 ? this.reader.end : found;
  }
}

/** One regular expression per line; its groups are the columns. */
export class RegexpRows implements RowReader {
  private readonly pattern: RegExp;
  private readonly rule: EscapingRule;
  private readonly skipUnmatched: boolean;

  constructor(private readonly reader: ByteReader, private readonly table: InputTable) {
    const { settings } = table;
    this.pattern = regexpPattern(settings);
    this.rule = escapingRule(settings.text('format_regexp_escaping_rule', 'Raw'));
    this.skipUnmatched = settings.flag('format_regexp_skip_unmatched');
  }

  readRow(row: InputRow): boolean {
    const { reader, table } = this;
    while (true) {
      if (reader.eof) return false;
      const line = nextLine(reader);
      const match = this.pattern.exec(line.toString('latin1'));
      if (match === null) {
        if (this.skipUnmatched) continue;
        fail('INCORRECT_DATA', `Line "${line.toString('utf8')}" doesn't match the regexp.`);
      }
      if (match.length - 1 !== table.columns.length) {
        fail('INCORRECT_DATA', 'The number of groups in regexp is not equal to the number of columns.');
      }
      table.columns.forEach((_column, index) => {
        const field = new ByteReader(Buffer.from(match[index + 1] ?? '', 'latin1'));
        const input = { ...table.input, tsvDelimiter: 256 };
        table.set(row, index, readFieldByRule(field, table.readers[index]!, this.rule, input));
      });
      return true;
    }
  }
}

function nextLine(reader: ByteReader): Buffer {
  const from = reader.position;
  const found = reader.data.indexOf(NEWLINE, from);
  const stop = found < 0 || found >= reader.end ? reader.end : found;
  reader.position = Math.min(reader.end, stop + 1);
  return reader.data.subarray(from, stop > from && reader.data[stop - 1] === 13 ? stop - 1 : stop);
}

export function regexpPattern(settings: FormatSettings): RegExp {
  const source = settings.text('format_regexp', '');
  if (source === '') {
    fail('BAD_ARGUMENTS', 'The regular expression is not set for the `Regexp` format. ' +
      'It requires setting the value of the `format_regexp` setting');
  }
  try {
    return new RegExp(`^(?:${Buffer.from(source).toString('latin1')})$`, 's');
  } catch (error) {
    return fail('CANNOT_COMPILE_REGEXP', `Cannot parse regular expression ${source}: ${(error as Error).message}`);
  }
}

function singleStringColumn(table: InputTable, format: string): string {
  const column = table.columns[0];
  if (table.columns.length !== 1 || column === undefined || !/^(?:LowCardinality\(|Nullable\()*String/.test(column.type)) {
    fail('INCORRECT_QUERY', `This input format is only suitable for tables with a single column of type String: ${format}`);
  }
  return column.name;
}

export function readLines(reader: ByteReader, table: InputTable): InputRow[] {
  const name = singleStringColumn(table, 'LineAsString');
  const rows: InputRow[] = [];
  while (!reader.eof) {
    const found = reader.data.indexOf(NEWLINE, reader.position);
    const stop = found < 0 || found >= reader.end ? reader.end : found;
    reader.setField(reader.position, stop);
    reader.position = Math.min(reader.end, stop + 1);
    rows.push({ [name]: reader.stringValue() });
  }
  return rows;
}

export function readBlob(reader: ByteReader, table: InputTable): InputRow[] {
  const name = singleStringColumn(table, 'RawBLOB');
  if (reader.eof) return [];
  reader.setField(reader.position, reader.end);
  return [{ [name]: reader.stringValue() }];
}

function decodeUrl(text: string): Buffer {
  return Buffer.from(text.replace(/%([0-9a-f]{2})/gi,
    (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16))), 'latin1');
}

/** One URL-encoded row: `a=1&b=text`. */
export function readForm(reader: ByteReader, table: InputTable): InputRow[] {
  if (reader.eof) return [];
  const row: InputRow = {};
  for (const part of reader.data.toString('latin1', reader.position, reader.end).split('&')) {
    const split = part.indexOf('=');
    const name = decodeUrl(split < 0 ? part : part.slice(0, split)).toString('utf8');
    const index = table.position(name);
    if (index === undefined) {
      if (!table.skipUnknown) fail('INCORRECT_DATA', `Unknown field found while parsing Form format: ${name}`);
      continue;
    }
    if (row[table.columns[index]!.name] !== undefined)
      fail('INCORRECT_DATA', `Duplicate field found while parsing Form format: ${name}`);
    const field = new ByteReader(decodeUrl(split < 0 ? '' : part.slice(split + 1)));
    const type = table.readers[index]!;
    const value = table.input.nullAsDefault && !type.holdsNull && field.data.equals(table.input.tsvNull) ? DEFAULT_INSERT_VALUE :
      type.whole(field);
    if (value === DEFAULT_INSERT_VALUE) field.position = field.end;
    if (!field.eof) field.unexpected('end of field');
    table.set(row, index, value);
  }
  table.finish(row);
  return [row];
}

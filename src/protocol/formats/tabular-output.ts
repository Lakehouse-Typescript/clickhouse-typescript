import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { isTupleDataType, mapKeyValueDataTypes, simpleAggregateFunctionInfo, tupleFields, type DataType } from '../../storage/types.js';
import { encodeRowBinaryValue } from '../row-binary.js';
import type { FormatSettings } from './settings.js';
import { ByteSink, TSKV_NAME_ESCAPES, TSV_ESCAPES } from './sink.js';
import { hasRow, type FormatSteps, type FormatTable } from './table.js';
import { xmlText } from './scalar-text.js';
import { typeText } from './text-output.js';
import { textOutputSettings, type TextOutputSettings } from './text-settings.js';

export type EscapingRule = 'None' | 'Escaped' | 'Quoted' | 'CSV' | 'JSON' | 'XML' | 'Raw';

export type HeaderKind = 'none' | 'names' | 'types';

type FieldWriter = (sink: ByteSink, value: unknown) => void;

export function fieldWriter(type: string, rule: EscapingRule, settings: TextOutputSettings): FieldWriter {
  const text = typeText(type, settings);
  switch (rule) {
    case 'Escaped': return (sink, value) => text.escaped(sink, value);
    case 'Quoted': return (sink, value) => text.quoted(sink, value);
    case 'CSV': return (sink, value) => text.csv(sink, value);
    case 'JSON': return (sink, value) => text.json(sink, value);
    case 'XML': return (sink, value) => text.xml(sink, value);
    case 'Raw': return (sink, value) => text.raw(sink, value);
    case 'None': throw new ClickHouseError('BAD_ARGUMENTS', 'Cannot serialize field with None escaping rule');
  }
}

export function writeStringByRule(sink: ByteSink, text: string, rule: EscapingRule, settings: TextOutputSettings): void {
  switch (rule) {
    case 'Escaped': sink.escaped(text, TSV_ESCAPES); return;
    case 'Quoted': sink.quoted(text, settings.quoteWithQuote); return;
    case 'CSV': sink.doubled(text); return;
    case 'JSON': sink.jsonString(text, settings.escapeSlashes); return;
    case 'XML': xmlText(sink, text); return;
    case 'Raw': sink.utf8(text); return;
    case 'None': throw new ClickHouseError('BAD_ARGUMENTS', 'Cannot serialize field with None escaping rule');
  }
}

export function escapingRule(value: string): EscapingRule {
  const rules: readonly EscapingRule[] = ['None', 'Escaped', 'Quoted', 'CSV', 'JSON', 'XML', 'Raw'];
  const rule = rules.find((candidate) => candidate === value);
  if (rule === undefined) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `Unexpected value of EscapingRule: '${value}'. Must be one of ['None', 'Escaped', 'Quoted', 'CSV', 'JSON', 'XML', 'Raw']`);
  }
  return rule;
}

/** Writes the main rows, then totals and extremes separated by empty lines (TabSeparated and CSV). */
function* writeRowsWithSuffix(
  sink: ByteSink, table: FormatTable, endOfLine: string, writeRow: (value: (column: number) => unknown) => void,
): FormatSteps {
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    writeRow((column) => table.value(row, column));
    sink.ascii(endOfLine);
    sink.boundary();
  }
  const { totals, extremes } = table;
  if (totals !== undefined) {
    sink.byte(10);
    writeRow((column) => totals[column]);
    sink.ascii(endOfLine);
  }
  if (extremes !== undefined) {
    sink.byte(10);
    for (const side of [extremes.min, extremes.max]) {
      writeRow((column) => side[column]);
      sink.ascii(endOfLine);
    }
  }
}

export function* writeTabSeparated(
  sink: ByteSink, table: FormatTable, source: FormatSettings, raw: boolean, header: HeaderKind,
): FormatSteps {
  const settings = textOutputSettings(source);
  const endOfLine = source.flag('output_format_tsv_crlf_end_of_line') ? '\r\n' : '\n';
  const line = (names: readonly string[]): void => {
    names.forEach((name, index) => {
      if (index !== 0) sink.byte(9);
      if (raw) sink.utf8(name);
      else sink.escaped(name, TSV_ESCAPES);
    });
    sink.ascii(endOfLine);
  };
  if (header !== 'none') line(table.columns);
  if (header === 'types') line(table.types);
  const writers = table.types.map((type) => typeText(type, settings));
  const count = writers.length;
  yield* writeRowsWithSuffix(sink, table, endOfLine, (value) => {
    for (let column = 0; column < count; column += 1) {
      if (column !== 0) sink.byte(9);
      if (raw) writers[column]!.raw(sink, value(column));
      else writers[column]!.escaped(sink, value(column));
    }
  });
}

interface CsvHeaderColumn {
  readonly name: string;
  readonly type: string;
}

/** Tuples that are written as several CSV columns also get several header columns. */
function csvHeaderColumns(table: FormatTable, settings: TextOutputSettings): readonly CsvHeaderColumn[] {
  const flatten = settings.csvSeparateTuples &&
    settings.source.flag('output_format_csv_header_serialize_tuple_into_separate_columns', true);
  const expand = (name: string, type: string): readonly CsvHeaderColumn[] => flatten && isTupleDataType(type)
    ? tupleFields(type).flatMap((field, index) => expand(`${name}.${field.name ?? index + 1}`, field.type))
    : [{ name, type }];
  return table.columns.flatMap((name, index) => expand(name, table.types[index]!));
}

export function* writeCsv(sink: ByteSink, table: FormatTable, source: FormatSettings, header: HeaderKind): FormatSteps {
  const settings = textOutputSettings(source);
  const endOfLine = source.flag('output_format_csv_crlf_end_of_line') ? '\r\n' : '\n';
  const { csvDelimiter } = settings;
  if (header !== 'none') {
    const columns = csvHeaderColumns(table, settings);
    const line = (values: readonly string[]): void => {
      values.forEach((value, index) => {
        if (index !== 0) sink.utf8(csvDelimiter);
        sink.doubled(value);
      });
      sink.ascii(endOfLine);
    };
    line(columns.map((column) => column.name));
    if (header === 'types') line(columns.map((column) => column.type));
  }
  const writers = table.types.map((type) => typeText(type, settings));
  const count = writers.length;
  yield* writeRowsWithSuffix(sink, table, endOfLine, (value) => {
    for (let column = 0; column < count; column += 1) {
      if (column !== 0) sink.utf8(csvDelimiter);
      writers[column]!.csv(sink, value(column));
    }
  });
}

export function* writeCustomSeparated(sink: ByteSink, table: FormatTable, source: FormatSettings, header: HeaderKind): FormatSteps {
  const rule = escapingRule(source.text('format_custom_escaping_rule', 'Escaped'));
  const fieldDelimiter = source.text('format_custom_field_delimiter', '\t');
  const rowBefore = source.text('format_custom_row_before_delimiter', '');
  const rowAfter = source.text('format_custom_row_after_delimiter', '\n');
  const rowBetween = source.text('format_custom_row_between_delimiter', '');
  const settings = textOutputSettings(source, { csvDelimiter: fieldDelimiter });
  sink.utf8(source.text('format_custom_result_before_delimiter', ''));
  const line = (count: number, write: (column: number) => void): void => {
    sink.utf8(rowBefore);
    for (let column = 0; column < count; column += 1) {
      if (column !== 0) sink.utf8(fieldDelimiter);
      write(column);
    }
    sink.utf8(rowAfter);
  };
  const headers = header === 'none' ? [] : header === 'names' ? [table.columns] : [table.columns, table.types];
  for (const names of headers) {
    line(names.length, (column) => writeStringByRule(sink, names[column]!, rule, settings));
    sink.utf8(rowBetween);
  }
  const writers = table.types.map((type) => fieldWriter(type, rule, settings));
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    if (row !== 0) sink.utf8(rowBetween);
    line(writers.length, (column) => writers[column]!(sink, table.value(row, column)));
    sink.boundary();
  }
  sink.utf8(source.text('format_custom_result_after_delimiter', ''));
}

export function* writeTskv(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source);
  const writers = table.types.map((type) => typeText(type, settings));
  const names = table.columns.map((name) => {
    const target = new ByteSink();
    target.escaped(name, TSKV_NAME_ESCAPES);
    target.byte(61);
    return Buffer.from(target.finish());
  });
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    for (let column = 0; column < writers.length; column += 1) {
      if (column !== 0) sink.byte(9);
      sink.bytes(names[column]!);
      writers[column]!.escaped(sink, table.value(row, column));
    }
    sink.byte(10);
    sink.boundary();
  }
}

export function* writeValues(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source);
  const writers = table.types.map((type) => typeText(type, settings));
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    if (row !== 0) sink.byte(44);
    sink.byte(40);
    for (let column = 0; column < writers.length; column += 1) {
      if (column !== 0) sink.byte(44);
      writers[column]!.quoted(sink, table.value(row, column));
    }
    sink.byte(41);
    sink.boundary();
  }
}

export function* writeSqlInsert(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source);
  const batch = Math.max(1, source.number('output_format_sql_insert_max_batch_size', 65_409));
  const quoteNames = source.flag('output_format_sql_insert_quote_names', true);
  const writers = table.types.map((type) => typeText(type, settings));
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    const inBatch = row % batch;
    if (inBatch === 0) {
      if (row !== 0) sink.ascii(';\n');
      sink.ascii(source.flag('output_format_sql_insert_use_replace') ? 'REPLACE INTO ' : 'INSERT INTO ');
      sink.utf8(source.text('output_format_sql_insert_table_name', 'table'));
      if (source.flag('output_format_sql_insert_include_column_names', true)) {
        sink.ascii(' (');
        table.columns.forEach((name, index) => {
          if (index !== 0) sink.ascii(', ');
          if (quoteNames) sink.backticked(name);
          else sink.utf8(name);
        });
        sink.byte(41);
      }
      sink.ascii(' VALUES ');
    } else sink.ascii(', ');
    sink.byte(40);
    for (let column = 0; column < writers.length; column += 1) {
      if (column !== 0) sink.ascii(', ');
      writers[column]!.quoted(sink, table.value(row, column));
    }
    sink.byte(41);
    sink.boundary();
  }
  sink.ascii(';\n');
}

/** Types whose values are aligned to the right in the Pretty and Markdown tables. */
export function alignsRight(type: string): boolean {
  let inner = type;
  for (;;) {
    const match = /^(?:Nullable|LowCardinality)\((.*)\)$/s.exec(inner) ??
      /^SimpleAggregateFunction\([^,]*(?:\([^)]*\))?, (.*)\)$/s.exec(inner);
    if (match === null) break;
    inner = match[1]!;
  }
  return /^(?:U?Int\d+|Float\d+|BFloat16|Decimal|Date|Time|Interval)/.test(inner);
}

export function* writeMarkdown(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source);
  sink.byte(124);
  for (const name of table.columns) {
    sink.byte(32);
    sink.escaped(name, TSV_ESCAPES);
    sink.ascii(' |');
  }
  sink.ascii('\n|');
  for (const type of table.types) sink.ascii(alignsRight(type) ? '-:|' : ':-|');
  sink.byte(10);
  const writers = table.types.map((type) => typeText(type, settings));
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    sink.ascii('| ');
    for (let column = 0; column < writers.length; column += 1) {
      if (column !== 0) sink.ascii(' | ');
      writers[column]!.markdown(sink, table.value(row, column));
    }
    sink.ascii(' |\n');
    sink.boundary();
  }
}

export function* writeXml(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source);
  const writers = table.types.map((type) => typeText(type, settings));
  const tags = table.columns.map((name) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name) ? name : 'field');
  const element = (indent: string, tag: string, text: string): void => {
    sink.ascii(`${indent}<${tag}>`);
    xmlText(sink, text);
    sink.ascii(`</${tag}>\n`);
  };
  const fields = (indent: string, value: (column: number) => unknown): void => {
    for (let column = 0; column < writers.length; column += 1) {
      sink.ascii(`${indent}<${tags[column]!}>`);
      writers[column]!.xml(sink, value(column));
      sink.ascii(`</${tags[column]!}>\n`);
    }
  };
  sink.ascii("<?xml version='1.0' encoding='UTF-8' ?>\n<result>\n\t<meta>\n\t\t<columns>\n");
  table.columns.forEach((name, index) => {
    sink.ascii('\t\t\t<column>\n');
    element('\t\t\t\t', 'name', name);
    element('\t\t\t\t', 'type', table.types[index]!);
    sink.ascii('\t\t\t</column>\n');
  });
  sink.ascii('\t\t</columns>\n\t</meta>\n\t<data>\n');
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    sink.ascii('\t\t<row>\n');
    fields('\t\t\t', (column) => table.value(row, column));
    sink.ascii('\t\t</row>\n');
    sink.boundary();
  }
  sink.ascii('\t</data>\n');
  const { totals, extremes } = table;
  if (totals !== undefined) {
    sink.ascii('\t<totals>\n');
    fields('\t\t', (column) => totals[column]);
    sink.ascii('\t</totals>\n');
  }
  if (extremes !== undefined) {
    sink.ascii('\t<extremes>\n');
    for (const side of ['min', 'max'] as const) {
      sink.ascii(`\t\t<${side}>\n`);
      fields('\t\t\t', (column) => extremes[side][column]);
      sink.ascii(`\t\t</${side}>\n`);
    }
    sink.ascii('\t</extremes>\n');
  }
  element('\t', 'rows', String(table.rowCount));
  if (table.rowsBeforeLimit !== undefined) element('\t', 'rows_before_limit_at_least', String(table.rowsBeforeLimit));
  if (table.rowsBeforeAggregation !== undefined) element('\t', 'rows_before_aggregation', String(table.rowsBeforeAggregation));
  if (source.flag('output_format_write_statistics', true)) {
    sink.ascii('\t<statistics>\n');
    element('\t\t', 'elapsed', elapsedText(table.elapsedSeconds));
    element('\t\t', 'rows_read', String(table.rowsRead));
    element('\t\t', 'bytes_read', String(table.bytesRead));
    sink.ascii('\t</statistics>\n');
  }
  sink.ascii('</result>\n');
}

export function elapsedText(seconds: number): string {
  return String(Number(seconds.toFixed(9))).replace('e+', 'e');
}

export function* writeHiveText(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source, { dateTimeFormat: 'simple', trueText: 'true', falseText: 'false',
    alwaysDecimalPoint: false });
  table.types.forEach(checkHiveType);
  const writers = table.types.map((type) => typeText(type, settings));
  const rowDelimiter = source.text('format_hive_text_rows_delimiter', '\n');
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    for (let column = 0; column < writers.length; column += 1) {
      if (column !== 0) sink.byte(settings.hiveFields);
      writers[column]!.hive(sink, table.value(row, column), 1);
    }
    sink.utf8(rowDelimiter);
    sink.boundary();
  }
}

export function* writeRawBlob(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source, { trimFixedString: false });
  const writers = table.types.map((type) => blobWriter(type, settings));
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    for (let column = 0; column < writers.length; column += 1) writers[column]!(sink, table.value(row, column));
    sink.boundary();
  }
}

/** RawBLOB writes the bytes that a column holds in memory: fixed-width values, strings, and arrays of fixed-width values. */
function blobWriter(type: string, settings: TextOutputSettings): FieldWriter {
  const plain = /^(?:Nullable|LowCardinality)\((.*)\)$/s.exec(type)?.[1];
  if (plain !== undefined) {
    const inner = blobWriter(plain, settings);
    return (sink, value) => {
      if (value !== null && value !== undefined) inner(sink, value);
    };
  }
  if (type === 'Nothing') return () => undefined;
  if (/^(?:String|FixedString|AggregateFunction)/.test(type)) {
    const text = typeText(type, settings);
    return (sink, value) => text.text(sink, value);
  }
  if (type.startsWith('Array(')) {
    const element = type.slice(6, -1);
    if (!isBlobElement(element)) throw unsupportedBlob(type);
    return (sink, value) => {
      for (const item of value as readonly unknown[]) sink.bytes(encodeRowBinaryValue(element as DataType, item));
    };
  }
  if (!isBlobElement(type)) throw unsupportedBlob(type);
  return (sink, value) => sink.bytes(encodeRowBinaryValue(type as DataType, value));
}

function isBlobElement(type: string): boolean {
  return !/^(?:String|Nullable|LowCardinality|Array|Tuple|Map|JSON|Object|Dynamic|Variant|AggregateFunction|Nothing)/.test(type);
}

function unsupportedBlob(type: string): ClickHouseError {
  return new ClickHouseError('NOT_IMPLEMENTED', `Method getDataAt is not supported for ${type}`);
}

/** Hive's text format has no counterpart for many ClickHouse types. */
function checkHiveType(type: string): void {
  const fail = (name: string): never => {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Type ${name} is not supported by the HiveText output format.`);
  };
  const simple = simpleAggregateFunctionInfo(type);
  if (simple !== undefined) checkHiveType(simple.argumentType);
  else if (type.startsWith('Nullable(') || type.startsWith('Array(')) checkHiveType(type.slice(type.indexOf('(') + 1, -1));
  else if (isTupleDataType(type)) tupleFields(type).forEach((field) => checkHiveType(field.type));
  else if (type.startsWith('Map(')) mapKeyValueDataTypes(type).forEach(checkHiveType);
  else if (/^(?:Enum|Interval)/.test(type)) fail(/^Enum/.test(type) ? 'Enum' : 'Interval');
  else if (type.startsWith('Decimal')) {
    const precision = decimalTypeInfo(type)?.precision ?? 0;
    if (precision > 38) {
      throw new ClickHouseError('NOT_IMPLEMENTED', `Decimal precision ${precision} is not supported by the HiveText output ` +
        'format: the maximum precision of Hive DECIMAL is 38.');
    }
  } else if (!/^(?:String$|Bool$|Nothing$|U?Int(?:8|16|32|64)$|Float|BFloat|Date)/.test(type)) fail(type);
}

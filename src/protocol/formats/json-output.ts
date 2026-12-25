import { ClickHouseError } from '../../error-definitions.js';
import type { FormatSettings } from './settings.js';
import { type ByteSink, sanitizeUtf8 } from './sink.js';
import { elapsedText, type HeaderKind } from './tabular-output.js';
import { hasRow, type FormatSteps, type FormatTable } from './table.js';
import { typeText } from './text-output.js';
import { textOutputSettings, type TextOutputSettings } from './text-settings.js';

type ValueWriter = (sink: ByteSink, value: unknown) => void;

/** Values as JSON, or as JSON strings that hold the plain text. */
function valueWriter(type: string, settings: TextOutputSettings, strings: boolean): ValueWriter {
  const text = typeText(type, settings);
  if (!strings) return (sink, value) => text.json(sink, value);
  return (sink, value) => {
    const bytes = sink.capture(() => text.text(sink, value));
    sink.jsonString(settings.validateUtf8 ? sanitizeUtf8(bytes) : bytes, settings.escapeSlashes);
  };
}

function jsonBytes(sink: ByteSink, text: string, settings: TextOutputSettings): Buffer {
  return sink.capture(() => sink.jsonString(text, settings.escapeSlashes));
}

/** `{"a":1,"b":2}` rows of JSONEachRow and its relatives. */
function objectRowWriter(
  sink: ByteSink, table: FormatTable, settings: TextOutputSettings, strings: boolean, skippedColumn = -1,
): (value: (column: number) => unknown) => void {
  const columns = table.columns.flatMap((name, index) => index === skippedColumn ? [] : [{
    index, key: Buffer.concat([jsonBytes(sink, name, settings), Buffer.from(':')]),
    write: valueWriter(table.types[index]!, settings, strings),
  }]);
  return (value) => {
    sink.byte(123);
    for (let position = 0; position < columns.length; position += 1) {
      const column = columns[position]!;
      if (position !== 0) sink.byte(44);
      sink.bytes(column.key);
      column.write(sink, value(column.index));
    }
    sink.byte(125);
  };
}

function arrayRowWriter(
  sink: ByteSink, table: FormatTable, settings: TextOutputSettings, strings: boolean,
): (value: (column: number) => unknown) => void {
  const writers = table.types.map((type) => valueWriter(type, settings, strings));
  return (value) => {
    sink.byte(91);
    for (let column = 0; column < writers.length; column += 1) {
      if (column !== 0) sink.ascii(', ');
      writers[column]!(sink, value(column));
    }
    sink.byte(93);
  };
}

export function* writeJsonEachRow(sink: ByteSink, table: FormatTable, source: FormatSettings, strings: boolean): FormatSteps {
  const settings = textOutputSettings(source);
  const asArray = source.flag('output_format_json_array_of_rows');
  const writeRow = objectRowWriter(sink, table, settings, strings);
  if (asArray) sink.ascii('[\n');
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    if (asArray && row !== 0) sink.ascii(',\n');
    writeRow((column) => table.value(row, column));
    if (!asArray) sink.byte(10);
    sink.boundary();
  }
  if (asArray) sink.ascii('\n]\n');
}

export function* writePrettyJsonEachRow(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source, { jsonIndent: '    ' });
  const asArray = source.flag('output_format_json_array_of_rows');
  const keys = table.columns.map((name) => jsonBytes(sink, name, settings));
  const writers = table.types.map((type) => typeText(type, settings));
  if (asArray) sink.ascii('[\n');
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    if (asArray && row !== 0) sink.ascii(',\n');
    sink.byte(123);
    for (let column = 0; column < writers.length; column += 1) {
      sink.ascii(column === 0 ? '\n    ' : ',\n    ');
      sink.bytes(keys[column]!);
      sink.ascii(': ');
      writers[column]!.jsonPretty(sink, table.value(row, column), 1);
    }
    sink.ascii('\n}');
    if (!asArray) sink.byte(10);
    sink.boundary();
  }
  if (asArray) sink.ascii('\n]\n');
}

export function* writeJsonCompactEachRow(
  sink: ByteSink, table: FormatTable, source: FormatSettings, strings: boolean, header: HeaderKind,
): FormatSteps {
  const settings = textOutputSettings(source);
  const line = (values: readonly string[]): void => {
    sink.byte(91);
    values.forEach((value, index) => {
      if (index !== 0) sink.ascii(', ');
      sink.jsonString(value, settings.escapeSlashes);
    });
    sink.ascii(']\n');
  };
  if (header !== 'none') line(table.columns);
  if (header === 'types') line(table.types);
  const writeRow = arrayRowWriter(sink, table, settings, strings);
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    writeRow((column) => table.value(row, column));
    sink.byte(10);
    sink.boundary();
  }
}

export function* writeJsonEachRowWithProgress(
  sink: ByteSink, table: FormatTable, source: FormatSettings, strings: boolean, compact: boolean,
): FormatSteps {
  const settings = textOutputSettings(source);
  const elapsed = Math.round(table.elapsedSeconds * 1e9);
  if (table.rowCount > 0 || table.rowsRead > 0) {
    sink.ascii(`{"progress":{"read_rows":"${table.rowsRead}","read_bytes":"${table.bytesRead}",` +
      `"total_rows_to_read":"${table.rowsRead}","elapsed_ns":"${elapsed}"}}\n`);
  }
  sink.ascii('{"meta":[');
  table.columns.forEach((name, index) => {
    sink.ascii(index === 0 ? '{"name":' : ',{"name":');
    sink.jsonString(name, settings.escapeSlashes);
    sink.ascii(',"type":');
    sink.jsonString(table.types[index]!, settings.escapeSlashes);
    sink.byte(125);
  });
  sink.ascii(']}\n');
  const writeRow = compact ? arrayRowWriter(sink, table, settings, strings) : objectRowWriter(sink, table, settings, strings);
  const line = (name: string, value: (column: number) => unknown): void => {
    sink.ascii(`{"${name}":`);
    writeRow(value);
    sink.ascii('}\n');
  };
  const separate = !compact && source.flag('output_format_json_array_of_rows');
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    if (separate && row > 0) sink.ascii(',\n');
    line('row', (column) => table.value(row, column));
    sink.boundary();
  }
  const { totals, extremes } = table;
  if (totals !== undefined) line('totals', (column) => totals[column]);
  if (extremes !== undefined) {
    line('min', (column) => extremes.min[column]);
    line('max', (column) => extremes.max[column]);
  }
  if (table.rowsBeforeLimit !== undefined) sink.ascii(`{"rows_before_limit_at_least":${table.rowsBeforeLimit}}\n`);
  if (table.rowsBeforeAggregation !== undefined) sink.ascii(`{"rows_before_aggregation":${table.rowsBeforeAggregation}}\n`);
}

/** The column that names the objects of JSONObjectEachRow, or -1. */
export function objectNameColumn(table: Pick<FormatTable, 'columns' | 'types'>, name: string): number {
  if (name === '') return -1;
  const index = table.columns.indexOf(name);
  if (index < 0) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `Column name '${name}' from setting format_json_object_each_row_column_for_object_name doesn't exists in header`);
  }
  if (!/^(?:String|FixedString\(\d+\))$/.test(table.types[index]!)) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `Column ${name} from setting json_object_each_row_column_for_object_name must have String type`);
  }
  return index;
}

export function* writeJsonObjectEachRow(sink: ByteSink, table: FormatTable, source: FormatSettings): FormatSteps {
  const settings = textOutputSettings(source);
  const nameColumn = objectNameColumn(table, source.text('format_json_object_each_row_column_for_object_name', ''));
  const writeRow = objectRowWriter(sink, table, settings, false, nameColumn);
  sink.ascii('{\n');
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    if (row !== 0) sink.ascii(',\n');
    sink.byte(9);
    if (nameColumn < 0) sink.ascii(`"row_${row + 1}"`);
    else {
      const name = table.value(row, nameColumn);
      const bytes = typeof name === 'string' ? Buffer.from(name) : name as Uint8Array;
      const end = bytes.indexOf(0);
      sink.jsonString(end < 0 ? bytes : bytes.subarray(0, end), settings.escapeSlashes);
    }
    sink.ascii(': ');
    writeRow((column) => table.value(row, column));
    sink.boundary();
  }
  sink.ascii('\n}\n');
}

export function writeJsonColumns(sink: ByteSink, table: FormatTable, source: FormatSettings, compact: boolean): void {
  const settings = textOutputSettings(source);
  if (compact) {
    sink.ascii('[\n');
    if (table.rowCount > 0) {
      table.columns.forEach((_name, column) => {
        sink.ascii(column === 0 ? '\t' : ',\n\t');
        columnValues(sink, table, settings, column);
      });
    }
    sink.ascii('\n]\n');
    return;
  }
  sink.ascii('{\n');
  namedColumns(sink, table, settings, '\t');
  sink.ascii('\n}\n');
}

function columnValues(sink: ByteSink, table: FormatTable, settings: TextOutputSettings, column: number): void {
  const text = typeText(table.types[column]!, settings);
  sink.byte(91);
  for (let row = 0; row < table.rowCount; row += 1) {
    if (row !== 0) sink.ascii(', ');
    text.json(sink, table.value(row, column));
    sink.boundary();
  }
  sink.byte(93);
}

function namedColumns(sink: ByteSink, table: FormatTable, settings: TextOutputSettings, indent: string): void {
  table.columns.forEach((name, column) => {
    sink.ascii(column === 0 ? indent : ',\n' + indent);
    sink.jsonString(name, settings.escapeSlashes);
    sink.ascii(': ');
    columnValues(sink, table, settings, column);
  });
}

export type JsonDocumentKind = 'objects' | 'arrays' | 'columns';

/** JSON, JSONStrings, JSONCompact, JSONCompactStrings and JSONColumnsWithMetadata. */
export function* writeJsonDocument(
  sink: ByteSink, table: FormatTable, source: FormatSettings, kind: JsonDocumentKind, strings: boolean,
): FormatSteps {
  const settings = textOutputSettings(source, { validateUtf8: true });
  const prettyRows = kind === 'objects' && !strings && source.flag('output_format_json_pretty_print', true);
  const keys = table.columns.map((name) => jsonBytes(sink, name, settings));
  const writers = table.types.map((type) => valueWriter(type, settings, strings));
  const texts = table.types.map((type) => typeText(type, settings));
  const object = (depth: number, value: (column: number) => unknown, pretty = false): void => {
    const indent = '\t'.repeat(depth);
    sink.ascii(indent + '{\n');
    for (let column = 0; column < writers.length; column += 1) {
      if (column !== 0) sink.ascii(',\n');
      sink.ascii(indent + '\t');
      sink.bytes(keys[column]!);
      sink.ascii(': ');
      if (pretty) texts[column]!.jsonPretty(sink, value(column), depth + 1);
      else writers[column]!(sink, value(column));
    }
    sink.ascii('\n' + indent + '}');
  };
  const compactRow = arrayRowWriter(sink, table, settings, strings);

  sink.ascii('{\n\t"meta":\n\t[\n');
  table.columns.forEach((_name, index) => {
    sink.ascii(index === 0 ? '\t\t{\n\t\t\t"name": ' : ',\n\t\t{\n\t\t\t"name": ');
    sink.bytes(keys[index]!);
    sink.ascii(',\n\t\t\t"type": ');
    sink.jsonString(table.types[index]!, settings.escapeSlashes);
    sink.ascii('\n\t\t}');
  });
  sink.ascii('\n\t],\n\n\t"data":\n');
  if (kind === 'columns') {
    sink.ascii('\t{\n');
    if (table.rowCount > 0) namedColumns(sink, table, settings, '\t\t');
    sink.ascii('\n\t}');
  } else {
    sink.ascii('\t[\n');
    for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
      if (row !== 0) sink.ascii(',\n');
      if (kind === 'objects') object(2, (column) => table.value(row, column), prettyRows);
      else {
        sink.ascii('\t\t');
        compactRow((column) => table.value(row, column));
      }
      sink.boundary();
    }
    sink.ascii('\n\t]');
  }
  const { totals, extremes } = table;
  if (totals !== undefined) {
    if (kind === 'arrays') {
      sink.ascii(',\n\n\t"totals": ');
      compactRow((column) => totals[column]);
    } else {
      sink.ascii(',\n\n\t"totals":\n');
      object(1, (column) => totals[column]);
    }
  }
  if (extremes !== undefined) {
    sink.ascii(',\n\n\t"extremes":\n\t{\n');
    for (const side of ['min', 'max'] as const) {
      const value = (column: number): unknown => extremes[side][column];
      if (kind === 'arrays') {
        sink.ascii(`\t\t"${side}": `);
        compactRow(value);
      } else {
        sink.ascii(`\t\t"${side}":\n`);
        object(2, value);
      }
      sink.ascii(side === 'min' ? ',\n' : '\n\t}');
    }
  }
  sink.ascii(`,\n\n\t"rows": ${table.rowCount}`);
  if (table.rowsBeforeLimit !== undefined) sink.ascii(`,\n\n\t"rows_before_limit_at_least": ${table.rowsBeforeLimit}`);
  if (table.rowsBeforeAggregation !== undefined) sink.ascii(`,\n\n\t"rows_before_aggregation": ${table.rowsBeforeAggregation}`);
  if (source.flag('output_format_write_statistics', true)) {
    sink.ascii(`,\n\n\t"statistics":\n\t{\n\t\t"elapsed": ${elapsedText(table.elapsedSeconds)},\n` +
      `\t\t"rows_read": ${table.rowsRead},\n\t\t"bytes_read": ${table.bytesRead}\n\t}`);
  }
  sink.ascii('\n}\n');
}

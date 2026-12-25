import { ClickHouseError } from '../../error-definitions.js';
import type { FormatSettings } from './settings.js';
import type { ByteSink } from './sink.js';
import type { FormatTable } from './table.js';
import { fieldWriter } from './tabular-output.js';
import { TemplateString, templateColumnIndex } from './template-string.js';
import { textOutputSettings } from './text-settings.js';

const RESULT_PARTS = ['data', 'totals', 'min', 'max', 'rows', 'rows_before_limit', 'time', 'rows_read', 'bytes_read'];

export function writeTemplate(sink: ByteSink, table: FormatTable, source: FormatSettings): void {
  if (source.text('format_template_row', '') !== '' || source.text('format_template_resultset', '') !== '') {
    throw new ClickHouseError('NOT_IMPLEMENTED',
      'Template format files are not supported, use format_template_row_format and format_template_resultset_format');
  }
  const settings = textOutputSettings(source);
  const result: TemplateString = new TemplateString(source.text('format_template_resultset_format', '') || '${data}', (name) => {
    const part = RESULT_PARTS.indexOf(name);
    if (part < 0) throw new ClickHouseError('SYNTAX_ERROR', `Unknown output part ${name}`);
    return part;
  });
  const dataPosition = result.columns.findIndex((column) => column.name === 'data');
  if (dataPosition !== 0) result.fail('${data} must be the first output part', 0);
  result.columns.forEach((column, position) => {
    const isTable = column.index! < 4;
    if (isTable && column.rule !== 'None') {
      result.fail('Serialization type for data, totals, min and max must be empty or None', position);
    }
    if (!isTable && column.rule === 'None') {
      result.fail('Serialization type for output part rows, rows, time, rows_read or bytes_read is not specified', position);
    }
  });
  const row: TemplateString = new TemplateString(source.text('format_template_row_format', ''),
    (name) => templateColumnIndex(table.columns, name));
  row.columns.forEach((column, position) => {
    if (column.index === undefined) row.fail("Cannot skip format field for output, it's a bug.", position);
    if (column.index >= table.columns.length) {
      row.fail(`Column index ${column.index} must be less then number of columns (${table.columns.length})`, position);
    }
    if (column.rule === 'None') row.fail('Serialization type for file column is not specified', position);
  });
  if (row.columns.length === 0) row.fail('No columns specified', 0);
  const writers = row.columns.map((column) => fieldWriter(table.types[column.index!]!, column.rule, settings));
  const writeRow = (value: (column: number) => unknown): void => {
    writers.forEach((write, position) => {
      sink.utf8(row.delimiters[position]!);
      write(sink, value(row.columns[position]!.index!));
    });
    sink.utf8(row.delimiters.at(-1)!);
  };
  const between = source.text('format_template_rows_between_delimiter', '\n');
  result.columns.forEach((column, position) => {
    sink.utf8(result.delimiters[position]!);
    const record = (values: readonly unknown[] | undefined): void => {
      if (values === undefined) result.fail(`Cannot print ${column.name} for this request`, position);
      writeRow((index) => values[index]);
    };
    const scalar = (type: string, value: unknown): void => fieldWriter(type, column.rule, settings)(sink, value);
    switch (column.name) {
      case 'data':
        for (let index = 0; index < table.rowCount; index += 1) {
          if (index > 0) sink.utf8(between);
          writeRow((cell) => table.value(index, cell));
          sink.boundary();
        }
        break;
      case 'totals': record(table.totals); break;
      case 'min': record(table.extremes?.min); break;
      case 'max': record(table.extremes?.max); break;
      case 'rows': scalar('UInt64', BigInt(table.rowCount)); break;
      case 'rows_before_limit':
        if (table.rowsBeforeLimit === undefined) result.fail('Cannot print rows_before_limit for this request', position);
        scalar('UInt64', BigInt(table.rowsBeforeLimit));
        break;
      case 'time': scalar('Float64', table.elapsedSeconds); break;
      case 'rows_read': scalar('UInt64', BigInt(table.rowsRead)); break;
      case 'bytes_read': scalar('UInt64', BigInt(table.bytesRead)); break;
    }
  });
  sink.utf8(result.delimiters.at(-1)!);
}

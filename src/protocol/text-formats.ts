import { encodeNativeBlock } from './native.js';
import { encodeRowBinary, isRowBinaryFormat } from './row-binary.js';
import { formatSqlValueText, formatTypedValue, jsonObjectNameColumnIndex, type QueryResult } from '../sql/engine.js';
import { queryResultColumnValue } from '../sql/result-columns.js';
import { jsonOptions, serializeSqlJson, type JsonOptions } from '../sql/json-serialization.js';
import {
  isAggregateFunctionDataType, isDynamicValue, isDataType, isJsonDataType, isLowCardinalityDataType,
  lowCardinalityElementDataType, normalizeDynamicValue, arrayElementDataType, isArrayDataType,
  isMapDataType, isTupleDataType, mapKeyValueDataTypes, tupleFields,
} from '../storage/types.js';
import { decimalTypeInfo, formatDecimalText } from '../storage/decimal.js';
import { formatFloatText } from '../storage/float-text.js';
import { quoteClickHouseString } from '../storage/text-escaping.js';

function jsonOutputValue(value: unknown, type: string | undefined, options: JsonOptions, strings: boolean): Buffer {
  if (strings) {
    const unwrapped = unwrapOutputValue(value, type);
    if (unwrapped.type !== undefined && isDataType(unwrapped.type) && isJsonDataType(unwrapped.type) &&
        unwrapped.value !== null) {
      const text = serializeSqlJson(unwrapped.value, unwrapped.type, options, formatTypedValue);
      return Buffer.from(serializeSqlJson(text, 'String', options, formatTypedValue));
    }
    const text = jsonStringValue(value, type, options.decimalTrailingZeros) ?? 'ᴺᵁᴸᴸ';
    return Buffer.from(serializeSqlJson(text, 'String', options, formatTypedValue));
  }
  if (type !== undefined && isDataType(type)) {
    return Buffer.from(serializeSqlJson(value, type, options, formatTypedValue));
  }
  return Buffer.from(stringifyJsonValue(value, type, options.decimalTrailingZeros));
}

function joinJsonParts(parts: readonly Buffer[], opening: string, closing: string, separator = ','): Buffer {
  const result: Buffer[] = [Buffer.from(opening)];
  parts.forEach((part, index) => {
    if (index !== 0) result.push(Buffer.from(separator));
    result.push(part);
  });
  result.push(Buffer.from(closing));
  return Buffer.concat(result);
}

function jsonOutputRow(
  row: Readonly<Record<string, unknown>>, columns: readonly string[],
  types: readonly (string | undefined)[] | undefined, options: JsonOptions, compact: boolean, strings: boolean,
  values?: readonly unknown[],
): Buffer {
  const parts = columns.map((name, index) => {
    const value = jsonOutputValue(values === undefined ? row[name] : values[index], types?.[index], options, strings);
    if (compact) return value;
    const key = Buffer.from(serializeSqlJson(name, 'String', options, formatTypedValue));
    return Buffer.concat([key, Buffer.from(':'), value]);
  });
  return joinJsonParts(parts, compact ? '[' : '{', compact ? ']' : '}', compact ? ', ' : ',');
}

export function formatResult(
  result: QueryResult,
  requestedFormat: string,
  elapsedSeconds: number,
): { readonly body: string | Buffer; readonly contentType: string } {
  if (result.kind === 'command') return { body: '', contentType: 'text/plain; charset=UTF-8' };
  const format = requestedFormat.toUpperCase();
  const decimalTrailingZeros = result.outputSettings?.decimalTrailingZeros ?? false;
  const json = result.outputSettings?.json ?? { ...jsonOptions(undefined, true), decimalTrailingZeros };
  if (format === 'NATIVE') {
    return { body: encodeNativeBlock(result), contentType: 'application/octet-stream' };
  }
  if (isRowBinaryFormat(format)) {
    return { body: encodeRowBinary(result, format), contentType: 'application/octet-stream' };
  }
  if (format === 'CSV' || format === 'CSVWITHNAMES' || format === 'CSVWITHNAMESANDTYPES') {
    return formatCsvResult(result, format);
  }
  if (format === 'VALUES') {
    const rows = result.rows.map((_row, rowIndex) => joinJsonParts(result.columns.map((_name, columnIndex) => {
      const type = result.columnTypes?.[columnIndex];
      return formatSqlValueText(queryResultColumnValue(result, rowIndex, columnIndex),
        type !== undefined && isDataType(type) ? type : undefined, true, decimalTrailingZeros,
        result.outputSettings?.valuesEscapeQuoteWithQuote ?? false);
    }), '(', ')'));
    return { body: joinJsonParts(rows, '', ''), contentType: 'text/plain; charset=UTF-8' };
  }
  if (format === 'JSONCOLUMNS' || format === 'JSONCOMPACTCOLUMNS' || format === 'JSONCOLUMNSWITHMETADATA') {
    return formatJsonColumns(result, format, json, elapsedSeconds);
  }
  if (format === 'JSONOBJECTEACHROW') {
    const keyIndex = jsonObjectNameColumnIndex(result.columns, result.columnTypes ?? [],
      result.outputSettings?.jsonObjectNameColumn ?? '');
    const indexes = result.columns.flatMap((_name, index) => index === keyIndex ? [] : [index]);
    const columns = indexes.map((index) => result.columns[index]!);
    const types = indexes.map((index) => result.columnTypes?.[index]);
    const rows = result.rows.map((row, rowIndex) => {
      let name: string | Buffer = 'row_' + (rowIndex + 1);
      if (keyIndex !== undefined) {
        const value = queryResultColumnValue(result, rowIndex, keyIndex);
        if (typeof value !== 'string' && !(value instanceof Uint8Array)) throw new Error('Expected a string column for JSON object keys');
        const bytes = Buffer.from(value);
        const end = bytes.indexOf(0);
        name = end < 0 ? bytes : bytes.subarray(0, end);
      }
      const values = indexes.map((index) => queryResultColumnValue(result, rowIndex, index));
      return Buffer.concat([Buffer.from('\t'), jsonOutputValue(name, 'String', json, false), Buffer.from(': '),
        jsonOutputRow(row, columns, types, json, false, false, values)]);
    });
    return { body: joinJsonParts(rows, '{\n', '\n}\n', ',\n'), contentType: 'application/json; charset=UTF-8' };
  }
  if (format === 'TSKV') {
    const rows = result.rows.map((_row, rowIndex) => joinTextBuffers(result.columns.map((name, index) => Buffer.concat([
      Buffer.from(escapeTsv(name).replaceAll('=', '\\=') + '='),
      formatTsvField(queryResultColumnValue(result, rowIndex, index), result.columnTypes?.[index], decimalTrailingZeros, false),
    ])), '\t'));
    return {
      body: rows.length === 0 ? '' : Buffer.concat([joinTextBuffers(rows, '\n'), Buffer.from('\n')]),
      contentType: 'text/plain; charset=UTF-8',
    };
  }
  if (format === 'JSONEACHROW' || format === 'JSONSTRINGSEACHROW') {
    const rows = result.rows.map((row, index) =>
      jsonOutputRow(row, result.columns, result.columnTypes, json, false, format === 'JSONSTRINGSEACHROW',
        result.columnValues?.[index]));
    return {
      body: rows.length === 0 ? '' : joinJsonParts(rows, '', '\n', '\n'),
      contentType: 'application/x-ndjson; charset=UTF-8',
    };
  }
  if (
    format === 'JSON' || format === 'JSONCOMPACT' ||
    format === 'JSONSTRINGS' || format === 'JSONCOMPACTSTRINGS'
  ) {
    const compact = format === 'JSONCOMPACT' || format === 'JSONCOMPACTSTRINGS';
    const strings = format === 'JSONSTRINGS' || format === 'JSONCOMPACTSTRINGS';
    const meta = result.columns.map((name, index) => ({
      name,
      type: result.columnTypes?.[index] ?? inferJsonType(result.rows, name),
    }));
    const data = result.rows.map((row, index) =>
      jsonOutputRow(row, result.columns, result.columnTypes, json, compact, strings, result.columnValues?.[index]));
    const totals = result.totals === undefined ? Buffer.alloc(0) : Buffer.concat([
      Buffer.from(',"totals":'), jsonOutputRow(result.totals, result.columns, result.columnTypes, json, compact, strings,
        result.totalValues),
    ]);
    const extremes = result.extremes === undefined ? Buffer.alloc(0) : Buffer.concat([
      Buffer.from(',"extremes":{"min":'), jsonOutputRow(result.extremes.min, result.columns, result.columnTypes,
        json, compact, strings, result.extremeValues?.min),
      Buffer.from(',"max":'), jsonOutputRow(result.extremes.max, result.columns, result.columnTypes,
        json, compact, strings, result.extremeValues?.max), Buffer.from('}'),
    ]);
    const statistics = result.statistics ?? { rowsRead: 0, bytesRead: 0 };
    const queryStatistics = {
      elapsed: Number(elapsedSeconds.toFixed(6)),
      rows_read: statistics.rowsRead,
      bytes_read: statistics.bytesRead,
    };
    const body = Buffer.concat([
      Buffer.from('{"meta":' + stringifyJson(meta) + ',"data":'), joinJsonParts(data, '[', ']'), totals, extremes,
      Buffer.from(',"rows":' + result.rows.length + ',"statistics":' + stringifyJson(queryStatistics) + '}\n'),
    ]);
    return { body, contentType: 'application/json; charset=UTF-8' };
  }
  const compactRowFormat = /^JSONCOMPACT(STRINGS)?EACHROW(?:WITHNAMES(ANDTYPES)?)?$/.exec(format);
  if (compactRowFormat !== null) {
    const strings = compactRowFormat[1] !== undefined;
    const withNames = format.includes('WITHNAMES');
    const withTypes = compactRowFormat[2] !== undefined;
    const rows = result.rows.map((row, index) => jsonOutputRow(
      row, result.columns, result.columnTypes, json, true, strings,
      result.columnValues?.[index],
    ));
    const header = (values: readonly string[]): Buffer => joinJsonParts(
      values.map((value) => jsonOutputValue(value, 'String', json, false)), '[', ']', ', ',
    );
    if (withNames) rows.unshift(header(result.columns));
    if (withTypes) {
      rows.splice(1, 0, header(result.columns.map((name, index) =>
        result.columnTypes?.[index] ?? inferJsonType(result.rows, name))));
    }
    return {
      body: rows.length === 0 ? '' : joinJsonParts(rows, '', '\n', '\n'),
      contentType: 'application/x-ndjson; charset=UTF-8',
    };
  }
  const tsvFormat = format.replace(/^TABSEPARATED/, 'TSV');
  if (['TSV', 'TSVWITHNAMES', 'TSVWITHNAMESANDTYPES', 'TSVRAW', 'TSVRAWWITHNAMES', 'TSVRAWWITHNAMESANDTYPES'].includes(tsvFormat)) {
    const withNames = tsvFormat.includes('WITHNAMES');
    const raw = tsvFormat.startsWith('TSVRAW');
    const field = (value: unknown, type: string | undefined): Buffer => formatTsvField(value, type, decimalTrailingZeros, raw);
    const headerField = raw ? (value: string): string => value : escapeTsv;
    const lines: Buffer[] = withNames ? [Buffer.from(result.columns.map(headerField).join('\t'))] : [];
    if (tsvFormat.endsWith('ANDTYPES')) {
      lines.push(Buffer.from(result.columns.map((_name, index) => headerField(
        result.columnTypes?.[index] ?? inferJsonType(result.rows, result.columns[index]!),
      )).join('\t')));
    }
    for (let rowIndex = 0; rowIndex < result.rows.length; rowIndex += 1) {
      lines.push(joinTextBuffers(result.columns.map((_name, index) => {
        const value = queryResultColumnValue(result, rowIndex, index);
        return field(value, result.columnTypes?.[index]);
      }), '\t'));
    }
    if (result.totals !== undefined) {
      lines.push(Buffer.alloc(0));
      lines.push(joinTextBuffers(result.columns.map((name, index) => {
        const value = result.totalValues === undefined ? result.totals![name] : result.totalValues[index];
        return field(value, result.columnTypes?.[index]);
      }), '\t'));
    }
    if (result.extremes !== undefined) {
      lines.push(Buffer.alloc(0));
      for (const side of ['min', 'max'] as const) {
        lines.push(joinTextBuffers(result.columns.map((name, index) =>
          field(result.extremeValues === undefined ? result.extremes![side][name] : result.extremeValues[side][index],
            result.columnTypes?.[index]),
        ), '\t'));
      }
    }
    return {
      body: lines.length === 0 ? '' : Buffer.concat([joinTextBuffers(lines, '\n'), Buffer.from('\n')]),
      contentType: 'text/tab-separated-values; charset=UTF-8',
    };
  }
  throw new Error(`Unsupported output format ${requestedFormat}`);
}

function formatJsonColumns(
  result: QueryResult, format: 'JSONCOLUMNS' | 'JSONCOMPACTCOLUMNS' | 'JSONCOLUMNSWITHMETADATA',
  options: JsonOptions, elapsedSeconds: number,
): { readonly body: Buffer; readonly contentType: string } {
  const key = (name: string): Buffer => jsonOutputValue(name, 'String', options, false);
  const column = (index: number): Buffer => joinJsonParts(result.rows.map((_row, rowIndex) =>
    jsonOutputValue(queryResultColumnValue(result, rowIndex, index), result.columnTypes?.[index], options, false)),
  '[', ']', ', ');
  const fields = (parts: readonly Buffer[], depth: number): Buffer =>
    joinJsonParts(parts, '{\n', '\n' + '\t'.repeat(depth - 1) + '}', ',\n');
  const named = (name: string, value: Buffer, depth: number): Buffer =>
    Buffer.concat([Buffer.from('\t'.repeat(depth)), key(name), Buffer.from(': '), value]);
  const namedColumns = (depth: number): Buffer => fields(result.columns.map((name, index) =>
    named(name, column(index), depth)), depth);
  let body: Buffer;
  if (format === 'JSONCOLUMNS') {
    body = Buffer.concat([namedColumns(1), Buffer.from('\n')]);
  } else if (format === 'JSONCOMPACTCOLUMNS') {
    body = Buffer.concat([joinJsonParts(result.rows.length === 0 ? [] : result.columns.map((_name, index) =>
      Buffer.concat([Buffer.from('\t'), column(index)])), '[\n', '\n]\n', ',\n')]);
  } else {
    const meta = result.columns.map((name, index) => Buffer.concat([
      Buffer.from('\t\t'), fields([
        named('name', key(name), 3),
        named('type', key(result.columnTypes?.[index] ?? inferJsonType(result.rows, name)), 3),
      ], 3),
    ]));
    const object = (row: Readonly<Record<string, unknown>>, values: readonly unknown[] | undefined, depth: number): Buffer =>
      fields(result.columns.map((name, index) => named(name,
        jsonOutputValue(values === undefined ? row[name] : values[index], result.columnTypes?.[index], options, false), depth)), depth);
    const parts: Buffer[] = [
      Buffer.concat([Buffer.from('\t"meta":\n\t'), joinJsonParts(meta, '[\n', '\n\t]', ',\n')]),
      Buffer.concat([Buffer.from('\t"data":\n\t'), result.rows.length === 0 ? fields([], 2) : namedColumns(2)]),
    ];
    if (result.totals !== undefined) {
      parts.push(Buffer.concat([Buffer.from('\t"totals":\n\t'), object(result.totals, result.totalValues, 2)]));
    }
    if (result.extremes !== undefined) {
      parts.push(Buffer.concat([Buffer.from('\t"extremes":\n\t'), fields((['min', 'max'] as const).map((side) =>
        Buffer.concat([Buffer.from('\t\t"' + side + '":\n\t\t'),
          object(result.extremes![side], result.extremeValues?.[side], 3)])), 2)]));
    }
    const statistics = result.statistics ?? { rowsRead: 0, bytesRead: 0 };
    parts.push(named('rows', Buffer.from(String(result.rows.length)), 1));
    parts.push(Buffer.concat([Buffer.from('\t"statistics":\n\t'), fields([
      named('elapsed', Buffer.from(String(Number(elapsedSeconds.toFixed(9)))), 2),
      named('rows_read', Buffer.from(String(statistics.rowsRead)), 2),
      named('bytes_read', Buffer.from(String(statistics.bytesRead)), 2),
    ], 2)]));
    body = Buffer.concat([Buffer.from('{\n'), joinJsonParts(parts, '', '\n}\n', ',\n\n')]);
  }
  return { body, contentType: 'application/json; charset=UTF-8' };
}

function formatCsvResult(
  result: QueryResult,
  format: 'CSV' | 'CSVWITHNAMES' | 'CSVWITHNAMESANDTYPES',
): { readonly body: string | Buffer; readonly contentType: string } {
  const columns: { name: string; source: string; sourceIndex: number; path: readonly number[]; type: string | undefined }[] = [];
  const separateTuples = result.outputSettings?.csvTupleSeparateColumns ?? true;
  const decimalTrailingZeros = result.outputSettings?.decimalTrailingZeros ?? false;
  const addColumn = (name: string, source: string, sourceIndex: number, path: readonly number[], type: string | undefined): void => {
    if (separateTuples && type !== undefined && isTupleDataType(type)) {
      tupleFields(type).forEach((field, index) =>
        addColumn(name + '.' + (field.name ?? String(index + 1)), source, sourceIndex, [...path, index], field.type));
    } else {
      columns.push({ name, source, sourceIndex, path, type });
    }
  };
  result.columns.forEach((name, index) => addColumn(name, name, index, [], result.columnTypes?.[index]));
  const renderRow = (row: Readonly<Record<string, unknown>>, values?: readonly unknown[]): Buffer => joinTextBuffers(columns.map((column) => {
    let value = values === undefined ? row[column.source] : values[column.sourceIndex];
    for (const index of column.path) value = Array.isArray(value) ? value[index] : undefined;
    const bytes = binaryTextField(value, column.type, decimalTrailingZeros);
    return bytes === undefined ? Buffer.from(csvValue(value, column.type, decimalTrailingZeros)) : quoteCsvBytes(bytes);
  }), ',');
  const lines: Buffer[] = [];
  if (format === 'CSVWITHNAMES' || format === 'CSVWITHNAMESANDTYPES') {
    lines.push(Buffer.from(columns.map((column) => quoteCsv(column.name)).join(',')));
  }
  if (format === 'CSVWITHNAMESANDTYPES') {
    lines.push(Buffer.from(columns.map((column) =>
      quoteCsv(column.type ?? inferJsonType(result.rows, column.source)),
    ).join(',')));
  }
  result.rows.forEach((row, index) => lines.push(renderRow(row, result.columnValues?.[index])));
  if (result.totals !== undefined) {
    lines.push(Buffer.alloc(0));
    lines.push(renderRow(result.totals, result.totalValues));
  }
  if (result.extremes !== undefined) {
    lines.push(Buffer.alloc(0));
    for (const side of ['min', 'max'] as const) {
      lines.push(renderRow(result.extremes[side], result.extremeValues?.[side]));
    }
  }
  return {
    body: lines.length === 0 ? '' : Buffer.concat([joinTextBuffers(lines, '\n'), Buffer.from('\n')]),
    contentType: 'text/csv; charset=UTF-8',
  };
}

function csvValue(value: unknown, type?: string, decimalTrailingZeros = false): string {
  ({ value, type } = unwrapOutputValue(value, type));
  if (value === null || value === undefined) return '\\N';
  if (type !== undefined && isAggregateFunctionDataType(type)) return quoteCsv(aggregateStateText(value));
  if (type !== undefined && isJsonDataType(type) && typeof value === 'object') {
    return quoteCsv(stringifyJsonValue(value, type));
  }
  const decimal = type === undefined ? undefined : decimalTypeInfo(type);
  if (decimal !== undefined && typeof value === 'bigint') return formatDecimalText(value, decimal.scale, decimalTrailingZeros);
  if (Array.isArray(value)) return quoteCsv(formatTextValue(value, type, decimalTrailingZeros));
  if (value instanceof Uint8Array) return quoteCsv(Buffer.from(value).toString('utf8'));
  if (typeof value === 'string') return quoteCsv(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && type?.includes('Float')) return formatFloatText(value, type.includes('Float32') ? 32 : 64);
  return String(value);
}

function quoteCsv(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function joinTextBuffers(parts: readonly Buffer[], separator: string): Buffer {
  const delimiter = Buffer.from(separator);
  return Buffer.concat(parts.flatMap((part, index) => index === 0 ? [part] : [delimiter, part]));
}

function binaryTextField(value: unknown, type?: string, decimalTrailingZeros = false): Buffer | undefined {
  ({ value, type } = unwrapOutputValue(value, type));
  if (type !== undefined && isLowCardinalityDataType(type)) type = lowCardinalityElementDataType(type);
  if (type?.startsWith('Nullable(') && type.endsWith(')')) type = type.slice(9, -1);
  if (value instanceof Uint8Array && (type === 'String' || type?.startsWith('FixedString('))) return Buffer.from(value);
  const containsBytes = (item: unknown): boolean => item instanceof Uint8Array ||
    Array.isArray(item) && item.some(containsBytes) || isDynamicValue(item) && containsBytes(item.value);
  if (Array.isArray(value) && value.some(containsBytes) && type !== undefined && isDataType(type)) {
    return formatSqlValueText(value, type, false, decimalTrailingZeros);
  }
  return undefined;
}

function escapeTsvBytes(value: Buffer): Buffer {
  const escaped = new Map<number, number>([[0, 48], [8, 98], [9, 116], [10, 110], [12, 102], [13, 114], [39, 39], [92, 92]]);
  const output = Buffer.allocUnsafe(value.length * 2);
  let offset = 0;
  for (const byte of value) {
    const replacement = escaped.get(byte);
    if (replacement !== undefined) output[offset++] = 92;
    output[offset++] = replacement ?? byte;
  }
  return output.subarray(0, offset);
}

function quoteCsvBytes(value: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from('"')];
  let start = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== 34) continue;
    parts.push(value.subarray(start, index), Buffer.from('""'));
    start = index + 1;
  }
  parts.push(value.subarray(start), Buffer.from('"'));
  return Buffer.concat(parts);
}

function inferJsonType(rows: QueryResult['rows'], column: string): string {
  let nullable = false;
  let inferred: string | undefined;
  for (const row of rows) {
    const value = row[column];
    if (value === null || value === undefined) {
      nullable = true;
      continue;
    }
    if (value instanceof Uint8Array) inferred ??= `FixedString(${value.byteLength})`;
    else if (typeof value === 'bigint') inferred ??= normalizeDynamicValue(value).type;
    else if (typeof value === 'number') inferred ??= Number.isInteger(value) ? 'Int64' : 'Float64';
    else if (typeof value === 'boolean') inferred ??= 'Bool';
    else if (typeof value === 'string') inferred ??= 'String';
  }
  if (inferred === undefined) return nullable ? 'Nullable(Nothing)' : 'Nothing';
  return nullable ? `Nullable(${inferred})` : inferred;
}

function stringifyJson(value: unknown): string {
  return stringifyJsonValue(value);
}

function quoteJsonString(value: string): string {
  return JSON.stringify(value)
    .replaceAll('/', '\\/')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function stringifyJsonRow(
  row: Readonly<Record<string, unknown>>,
  columns: readonly string[],
  types: readonly (string | undefined)[] | undefined,
  decimalTrailingZeros = false,
): string {
  return `{${columns.map((name, index) =>
    `${quoteJsonString(name)}:${stringifyJsonValue(row[name], types?.[index], decimalTrailingZeros)}`,
  ).join(',')}}`;
}

function stringifyJsonRowAsStrings(
  row: Readonly<Record<string, unknown>>,
  columns: readonly string[],
  types: readonly (string | undefined)[] | undefined,
  decimalTrailingZeros = false,
): string {
  return `{${columns.map((name, index) => {
    const value = row[name];
    return `${quoteJsonString(name)}:${value === null || value === undefined
      ? 'null'
      : stringifyJson(jsonStringValue(value, types?.[index], decimalTrailingZeros))}`;
  }).join(',')}}`;
}

function jsonStringValue(value: unknown, type?: string, decimalTrailingZeros = false): string | null {
  ({ value, type } = unwrapOutputValue(value, type));
  if (value === null || value === undefined) return null;
  if (type !== undefined && isAggregateFunctionDataType(type)) return aggregateStateText(value);
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  const decimal = type === undefined ? undefined : decimalTypeInfo(type);
  if (decimal !== undefined && typeof value === 'bigint') return formatDecimalText(value, decimal.scale, decimalTrailingZeros);
  if (typeof value === 'number' && type?.includes('Float')) return formatFloatText(value, type.includes('Float32') ? 32 : 64);
  if (Array.isArray(value)) return formatTextValue(value, type, decimalTrailingZeros);
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return stringifyJsonValue(value, type, decimalTrailingZeros);
}

function stringifyJsonValue(value: unknown, type?: string, decimalTrailingZeros = false): string {
  ({ value, type } = unwrapOutputValue(value, type));
  if (value === null || value === undefined) return 'null';
  if (type !== undefined && isAggregateFunctionDataType(type)) return quoteJsonString(aggregateStateText(value));
  const decimal = type === undefined ? undefined : decimalTypeInfo(type);
  if (decimal !== undefined && typeof value === 'bigint') {
    return formatDecimalText(value, decimal.scale, decimalTrailingZeros);
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return quoteJsonString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Uint8Array) return quoteJsonString(Buffer.from(value).toString('utf8'));
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return type?.includes('Float') ? formatFloatText(value, type.includes('Float32') ? 32 : 64) : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (type !== undefined && isMapDataType(type)) {
      const [, valueType] = mapKeyValueDataTypes(type);
      return `{${value.map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 2) return '';
        return `${quoteJsonString(String(entry[0]))}:${stringifyJsonValue(entry[1], valueType, decimalTrailingZeros)}`;
      }).join(',')}}`;
    }
    if (type !== undefined && isTupleDataType(type)) {
      const fields = tupleFields(type);
      if (fields[0]?.name !== undefined) {
        return `{${value.map((item, index) =>
          `${quoteJsonString(fields[index]!.name!)}:${stringifyJsonValue(item, fields[index]?.type, decimalTrailingZeros)}`,
        ).join(',')}}`;
      }
      return `[${value.map((item, index) => stringifyJsonValue(item, fields[index]?.type, decimalTrailingZeros)).join(',')}]`;
    }
    const elementType = type !== undefined && isArrayDataType(type) ? arrayElementDataType(type) : undefined;
    return `[${value.map((item) => stringifyJsonValue(item, elementType, decimalTrailingZeros)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const fields = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${quoteJsonString(key)}:${stringifyJsonValue(item)}`);
    return `{${fields.join(',')}}`;
  }
  return 'null';
}

function formatTsvField(value: unknown, type: string | undefined, decimalTrailingZeros: boolean, raw: boolean): Buffer {
  const bytes = binaryTextField(value, type, decimalTrailingZeros);
  if (bytes !== undefined) {
    if (Array.isArray(value) || isDynamicValue(value) && Array.isArray(value.value)) return bytes;
    return raw ? bytes : escapeTsvBytes(bytes);
  }
  return Buffer.from((raw ? tsvValue : tsvField)(value, type, decimalTrailingZeros));
}

function tsvField(value: unknown, type?: string, decimalTrailingZeros = false): string {
  ({ value, type } = unwrapOutputValue(value, type));
  if (value === null || value === undefined) return '\\N';
  if (Array.isArray(value)) return formatTextValue(value, type, decimalTrailingZeros);
  return escapeTsv(tsvValue(value, type, decimalTrailingZeros));
}

function tsvValue(value: unknown, type?: string, decimalTrailingZeros = false): string {
  ({ value, type } = unwrapOutputValue(value, type));
  if (value === null || value === undefined) return '\\N';
  if (type !== undefined && isAggregateFunctionDataType(type)) return aggregateStateText(value);
  if (type !== undefined && isJsonDataType(type) && typeof value === 'object') {
    return stringifyJsonValue(value, type, decimalTrailingZeros);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const decimal = type === undefined ? undefined : decimalTypeInfo(type);
  if (decimal !== undefined && typeof value === 'bigint') return formatDecimalText(value, decimal.scale, decimalTrailingZeros);
  if (Array.isArray(value)) return formatTextValue(value, type, decimalTrailingZeros);
  if (typeof value === 'number' && type?.includes('Float')) return formatFloatText(value, type.includes('Float32') ? 32 : 64);
  return String(value);
}

function formatTextValue(value: unknown, type?: string, decimalTrailingZeros = false): string {
  ({ value, type } = unwrapOutputValue(value, type));
  if (value === null || value === undefined) return 'NULL';
  if (type !== undefined && isAggregateFunctionDataType(type)) return aggregateStateText(value);
  if (type !== undefined && isJsonDataType(type)) return stringifyJsonValue(value, type, decimalTrailingZeros);
  if (Array.isArray(value)) {
    if (type !== undefined && isMapDataType(type)) {
      const [keyType, valueType] = mapKeyValueDataTypes(type);
      return `{${value.map((entry) => {
        if (!Array.isArray(entry) || entry.length !== 2) return '';
        return `${formatTextValue(entry[0], keyType, decimalTrailingZeros)}:${formatTextValue(entry[1], valueType, decimalTrailingZeros)}`;
      }).join(',')}}`;
    }
    if (type !== undefined && isTupleDataType(type)) {
      const fields = tupleFields(type);
      return `(${value.map((item, index) => formatTextValue(item, fields[index]?.type, decimalTrailingZeros)).join(',')})`;
    }
    const elementType = type !== undefined && isArrayDataType(type) ? arrayElementDataType(type) : undefined;
    return `[${value.map((item) => formatTextValue(item, elementType, decimalTrailingZeros)).join(',')}]`;
  }
  if (value instanceof Uint8Array) value = Buffer.from(value).toString('utf8');
  const decimal = type === undefined ? undefined : decimalTypeInfo(type);
  if (decimal !== undefined && typeof value === 'bigint') return formatDecimalText(value, decimal.scale, decimalTrailingZeros);
  if (typeof value === 'string') {
    return quoteClickHouseString(value).toString('utf8');
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && type?.includes('Float')) return formatFloatText(value, type.includes('Float32') ? 32 : 64);
  return String(value);
}

function unwrapOutputValue(value: unknown, type?: string): { value: unknown; type: string | undefined } {
  while (isDynamicValue(value)) {
    type = value.type;
    value = value.type === 'Nothing' ? null : value.value;
  }
  if (type?.startsWith('Nullable(') && type.endsWith(')')) type = type.slice('Nullable('.length, -1);
  return { value, type };
}

function aggregateStateText(value: unknown): string {
  if (!(value instanceof Uint8Array)) throw new Error('AggregateFunction output requires opaque state bytes');
  return `0x${Buffer.from(value).toString('hex')}`;
}

function escapeTsv(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('\0', '\\0')
    .replaceAll('\b', '\\b')
    .replaceAll('\f', '\\f')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t');
}


import { isDataType } from '../../../storage/types.js';
import { encodeVarUInt } from '../../row-binary.js';
import { decodeNativeBlocks, encodeNativeString } from '../../native.js';
import { DEFAULT_INSERT_VALUE } from '../../../sql/ast.js';
import type { FormatSettings } from '../settings.js';
import { BinaryCursor } from './binary-cursor.js';
import { fail } from './byte-reader.js';
import type { InputColumn, InputRow, InputTable } from './row-input.js';
import { rowBinaryReader } from './row-binary-values.js';
import { storedValueConverter } from './stored-value.js';
import { headerMapping } from './tabular-input.js';
import { NULL_TOKEN, type Token, TokenConverter } from './token-value.js';

// RowBinary

function binaryHeader(cursor: BinaryCursor, withTypes: boolean): { names: string[]; types: string[] | undefined } {
  const count = cursor.varUInt();
  if (count > 65_536) fail('INCORRECT_DATA', `Suspiciously large number of columns in the header: ${count}`);
  const names = Array.from({ length: count }, () => cursor.string());
  const types = withTypes ? Array.from({ length: count }, () => cursor.string()) : undefined;
  for (const type of types ?? []) if (!isDataType(type)) fail('UNKNOWN_TYPE', `Unknown data type ${type} in the header`);
  return { names, types };
}

export function readRowBinary(data: Buffer, table: InputTable, format: string): InputRow[] {
  const { settings } = table;
  const cursor = new BinaryCursor(data, settings.number('format_binary_max_string_size', 2 ** 30), settings.number('format_binary_max_array_size', 2 ** 30));
  const markers = format.endsWith('Defaults');
  let mapping: readonly (number | undefined)[] = table.columns.map((_column, index) => index);
  let types: readonly string[] | undefined;
  if (format.includes('WithNames') && !cursor.eof) {
    const header = binaryHeader(cursor, format.includes('AndTypes'));
    types = header.types;
    if (table.settings.flag('input_format_with_names_use_header', true)) mapping = headerMapping(table, header.names, header.types);
    if (types === undefined && mapping.includes(undefined)) {
      fail('INCORRECT_DATA', `Unknown column in the header of ${format}: its values cannot be skipped without a type`);
    }
  }
  const readers = mapping.map((index, position) =>
    rowBinaryReader(index === undefined ? types![position]! : table.columns[index]!.type));
  const complete = new Set(mapping).size === table.columns.length && !mapping.includes(undefined);
  const rows: InputRow[] = [];
  while (!cursor.eof) {
    const from = cursor.position;
    const row: InputRow = {};
    for (let position = 0; position < readers.length; position += 1) {
      const value = markers && cursor.byte() !== 0 ? DEFAULT_INSERT_VALUE : readers[position]!(cursor);
      const index = mapping[position];
      if (index !== undefined) table.set(row, index, value);
    }
    if (cursor.position === from) fail('INCORRECT_DATA', 'RowBinary rows of this schema have no bytes');
    if (!complete) table.finish(row);
    rows.push(row);
  }
  return rows;
}

export function rowBinarySchema(data: Buffer): InputColumn[] {
  const { names, types } = binaryHeader(new BinaryCursor(data), true);
  return names.map((name, index) => ({ name, type: types![index]! }));
}

// Native and Buffers

export async function readNative(data: Buffer, table: InputTable): Promise<InputRow[]> {
  const rows: InputRow[] = [];
  for (const block of await decodeNativeBlocks(data, 0)) {
    const mapping = headerMapping(table, block.columns);
    const converters = block.columnTypes.map(storedValueConverter);
    for (const source of block.rows) {
      const row: InputRow = {};
      mapping.forEach((index, position) => {
        const value = source[block.columns[position]!];
        if (index !== undefined) table.set(row, index, converters[position]?.(value) ?? value);
      });
      table.finish(row);
      rows.push(row);
    }
  }
  return rows;
}

export async function readBuffers(data: Buffer, table: InputTable): Promise<InputRow[]> {
  const cursor = new BinaryCursor(data);
  const rows: InputRow[] = [];
  while (!cursor.eof) {
    const columnCount = Number(data.readBigUInt64LE(cursor.advance(8)));
    const rowCount = Number(data.readBigUInt64LE(cursor.advance(8)));
    if (columnCount !== table.columns.length) {
      fail('INCORRECT_NUMBER_OF_COLUMNS', `Number of columns in Buffers input is ${columnCount}, expected ${table.columns.length}`);
    }
    const parts: Buffer[] = [encodeVarUInt(columnCount), encodeVarUInt(rowCount)];
    table.columns.forEach((_column, index) => {
      const size = Number(data.readBigUInt64LE(cursor.advance(8)));
      parts.push(encodeNativeString(`c${index}`), encodeNativeString(table.columns[index]!.type), cursor.take(size));
    });
    for (const block of await decodeNativeBlocks(Buffer.concat(parts), 0)) {
      const converters = block.columnTypes.map(storedValueConverter);
      for (const source of block.rows) {
        const row: InputRow = {};
        table.columns.forEach((_column, index) => {
          const value = source[`c${index}`];
          table.set(row, index, converters[index]?.(value) ?? value);
        });
        rows.push(row);
      }
    }
  }
  return rows;
}

// MsgPack

function readMsgPackToken(cursor: BinaryCursor, depth = 0): Token {
  if (depth > 1000) fail('TOO_DEEP_RECURSION', 'MsgPack data is nested too deep');
  const { data } = cursor;
  const code = cursor.byte();
  const integer = (value: number | bigint): Token => ({ kind: 'integer', value: BigInt(value) });
  const text = (length: number, kind: 'text' | 'bytes'): Token => ({ kind, value: cursor.take(length) });
  const items = (count: number): Token =>
    ({ kind: 'array', items: Array.from({ length: count }, () => readMsgPackToken(cursor, depth + 1)) });
  const map = (count: number): Token => ({ kind: 'map', entries: Array.from({ length: count }, () =>
    [readMsgPackToken(cursor, depth + 1), readMsgPackToken(cursor, depth + 1)] as const) });
  const extension = (length: number): Token => {
    const kind = cursor.byte();
    const value = cursor.take(length);
    if (kind !== 2 || length !== 16) fail('ILLEGAL_COLUMN', `Unsupported MsgPack extension type: ${kind}`);
    return { kind: 'uuid', value: Buffer.concat([value.subarray(0, 8), value.subarray(8)].map((part) => Buffer.from(part).reverse())) };
  };
  const u16 = (): number => data.readUInt16BE(cursor.advance(2));
  const u32 = (): number => data.readUInt32BE(cursor.advance(4));
  if (code < 0x80) return integer(code);
  if (code < 0x90) return map(code & 15);
  if (code < 0xa0) return items(code & 15);
  if (code < 0xc0) return text(code & 31, 'text');
  if (code >= 0xe0) return integer(code - 256);
  switch (code) {
    case 0xc0: return NULL_TOKEN;
    case 0xc2: return { kind: 'bool', value: false };
    case 0xc3: return { kind: 'bool', value: true };
    case 0xc4: return text(cursor.byte(), 'bytes');
    case 0xc5: return text(u16(), 'bytes');
    case 0xc6: return text(u32(), 'bytes');
    case 0xc7: return extension(cursor.byte());
    case 0xc8: return extension(u16());
    case 0xc9: return extension(u32());
    case 0xca: return { kind: 'float', value: data.readFloatBE(cursor.advance(4)), bits: 32 };
    case 0xcb: return { kind: 'float', value: data.readDoubleBE(cursor.advance(8)) };
    case 0xcc: return integer(cursor.byte());
    case 0xcd: return integer(u16());
    case 0xce: return integer(u32());
    case 0xcf: return integer(data.readBigUInt64BE(cursor.advance(8)));
    case 0xd0: return integer(data.readInt8(cursor.advance(1)));
    case 0xd1: return integer(data.readInt16BE(cursor.advance(2)));
    case 0xd2: return integer(data.readInt32BE(cursor.advance(4)));
    case 0xd3: return integer(data.readBigInt64BE(cursor.advance(8)));
    case 0xd4: case 0xd5: case 0xd6: case 0xd7: case 0xd8: return extension(1 << (code - 0xd4));
    case 0xd9: return text(cursor.byte(), 'text');
    case 0xda: return text(u16(), 'text');
    case 0xdb: return text(u32(), 'text');
    case 0xdc: return items(u16());
    case 0xdd: return items(u32());
    case 0xde: return map(u16());
    case 0xdf: return map(u32());
    default: return fail('INCORRECT_DATA', 'Error occurred while parsing msgpack data.');
  }
}

export function readMsgPack(data: Buffer, table: InputTable): InputRow[] {
  const cursor = new BinaryCursor(data);
  const converter = new TokenConverter(table, 'MessagePack');
  const rows: InputRow[] = [];
  while (!cursor.eof) {
    const row: InputRow = {};
    for (let index = 0; index < table.columns.length; index += 1) {
      table.set(row, index, converter.column(index, readMsgPackToken(cursor)));
    }
    rows.push(row);
  }
  return rows;
}

/** The type of a token for schema inference; undefined when the token does not tell it. */
export function inferTokenType(token: Token): string | undefined {
  switch (token.kind) {
    case 'null': return undefined;
    case 'array': {
      const types = token.items.map(inferTokenType);
      if (types.length === 0 || types.includes(undefined)) return undefined;
      return new Set(types).size === 1 ? `Array(${types[0]})` : `Nullable(Tuple(${types.join(', ')}))`;
    }
    case 'map': {
      const key = token.entries.length === 0 ? undefined : inferTokenType(token.entries[0]![0]);
      const value = token.entries.map(([, item]) => inferTokenType(item)).find((type) => type !== undefined);
      return key === undefined || value === undefined ? undefined : `Map(${key.replace(/^Nullable\((.*)\)$/, '$1')}, ${value})`;
    }
    case 'record': {
      const types = token.fields.map(([, item]) => inferTokenType(item));
      if (types.length === 0 || types.includes(undefined)) return undefined;
      return new Set(types).size === 1 ? `Map(String, ${types[0]})` :
        `Nullable(Tuple(${token.fields.map(([name], index) => `\`${name}\` ${types[index]}`).join(', ')}))`;
    }
    case 'bool': return 'Nullable(Bool)';
    case 'integer': return `Nullable(Int${token.bits ?? 64})`;
    case 'float': return `Nullable(Float${token.bits ?? 64})`;
    case 'bytes':
    case 'text': return 'Nullable(String)';
    case 'uuid': return 'Nullable(UUID)';
    case 'ticks': return `Nullable(DateTime64(${token.precision}, 'UTC'))`;
    case 'decimal': return undefined;
  }
}

function completeTypes(names: readonly string[], types: readonly (string | undefined)[]): InputColumn[] {
  return names.map((name, index) => {
    const type = types[index];
    if (type === undefined) {
      fail('CANNOT_EXTRACT_TABLE_STRUCTURE', `Cannot determine type for column '${name}': it contains only nulls or empty values`);
    }
    return { name, type };
  });
}

export function msgPackSchema(data: Buffer, settings: FormatSettings): InputColumn[] {
  const count = settings.number('input_format_msgpack_number_of_columns', 0);
  if (count === 0) {
    fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'The table structure cannot be extracted from a MsgPack format file. Error:\n' +
      'Code: 36. DB::Exception: You must specify setting input_format_msgpack_number_of_columns to extract table schema ' +
      'from MsgPack data. (BAD_ARGUMENTS)');
  }
  const cursor = new BinaryCursor(data);
  const types: (string | undefined)[] = Array.from({ length: count }, () => undefined);
  while (!cursor.eof && types.includes(undefined)) {
    for (let index = 0; index < count; index += 1) {
      const type = inferTokenType(readMsgPackToken(cursor));
      types[index] ??= type;
    }
  }
  return completeTypes(types.map((_type, index) => `c${index + 1}`), types);
}

// BSON

function bsonName(cursor: BinaryCursor): string {
  const end = cursor.data.indexOf(0, cursor.position);
  if (end < 0) fail('INCORRECT_DATA', 'A name in a BSON document has no end');
  const name = cursor.data.toString('utf8', cursor.position, end);
  cursor.position = end + 1;
  return name;
}

function readBsonValue(cursor: BinaryCursor, kind: number): Token {
  const { data } = cursor;
  const text = (): Buffer => {
    const length = data.readInt32LE(cursor.advance(4));
    return cursor.take(length).subarray(0, -1);
  };
  switch (kind) {
    case 0x01: return { kind: 'float', value: data.readDoubleLE(cursor.advance(8)) };
    case 0x02: case 0x0d: case 0x0e: return { kind: 'text', value: text() };
    case 0x03: return { kind: 'record', fields: readBsonDocument(cursor) };
    case 0x04: return { kind: 'array', items: readBsonDocument(cursor).map(([, item]) => item) };
    case 0x05: {
      const length = data.readInt32LE(cursor.advance(4));
      const subtype = cursor.byte();
      const value = cursor.take(length);
      return subtype === 4 && length === 16 ? { kind: 'uuid', value } : { kind: 'bytes', value };
    }
    case 0x07: return { kind: 'bytes', value: cursor.take(12) };
    case 0x08: return { kind: 'bool', value: cursor.byte() !== 0 };
    case 0x09: return { kind: 'ticks', value: data.readBigInt64LE(cursor.advance(8)), precision: -1 };
    case 0x0a: return NULL_TOKEN;
    case 0x10: return { kind: 'integer', value: BigInt(data.readInt32LE(cursor.advance(4))), bits: 32 };
    case 0x12: return { kind: 'integer', value: data.readBigInt64LE(cursor.advance(8)) };
    default: return fail('INCORRECT_DATA', `Unsupported BSON type: 0x${kind.toString(16).padStart(2, '0')}`);
  }
}

function readBsonDocument(cursor: BinaryCursor): (readonly [string, Token])[] {
  const from = cursor.position;
  const length = cursor.data.readInt32LE(cursor.advance(4));
  const end = from + length;
  if (length < 5 || end > cursor.data.length) {
    fail('CANNOT_READ_ALL_DATA', `Cannot read a BSON document of ${length} bytes from ${cursor.data.length - from} bytes`);
  }
  const fields: (readonly [string, Token])[] = [];
  while (cursor.position < end - 1) {
    const kind = cursor.byte();
    const name = bsonName(cursor);
    fields.push([name, readBsonValue(cursor, kind)]);
  }
  if (cursor.byte() !== 0 || cursor.position !== end)
    fail('INCORRECT_DATA', 'Wrong BSON syntax: the document end is not at its length');
  return fields;
}

/** BSON dates are milliseconds; ClickHouse takes them as the ticks of the column. */
function plainTicks(token: Token): Token {
  if (token.kind === 'ticks') return { kind: 'integer', value: token.value };
  if (token.kind === 'array') return { kind: 'array', items: token.items.map(plainTicks) };
  return token.kind === 'record'
    ? { kind: 'record', fields: token.fields.map(([name, item]) => [name, plainTicks(item)] as const) } : token;
}

export function readBson(data: Buffer, table: InputTable): InputRow[] {
  const cursor = new BinaryCursor(data);
  const converter = new TokenConverter(table, 'BSON');
  const rows: InputRow[] = [];
  while (!cursor.eof) {
    const row: InputRow = {};
    for (const [name, token] of readBsonDocument(cursor)) {
      const index = table.position(name);
      if (index === undefined) {
        if (!table.skipUnknown) fail('INCORRECT_DATA', `Unknown field found while parsing BSONEachRow format: ${name}`);
        continue;
      }
      if (row[table.columns[index]!.name] !== undefined) {
        fail('INCORRECT_DATA', `Duplicate field found while parsing BSONEachRow format: ${name}`);
      }
      table.set(row, index, converter.column(index, plainTicks(token)));
    }
    table.finish(row);
    rows.push(row);
  }
  return rows;
}

export function bsonSchema(data: Buffer): InputColumn[] {
  const cursor = new BinaryCursor(data);
  const types = new Map<string, string | undefined>();
  while (!cursor.eof) {
    for (const [name, token] of readBsonDocument(cursor)) {
      const type = token.kind === 'ticks' ? 'Nullable(DateTime64(6, \'UTC\'))' : inferTokenType(token);
      if (types.get(name) === undefined) types.set(name, type);
    }
  }
  if (types.size === 0) fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'The table structure cannot be extracted from the file: there is no data');
  return completeTypes([...types.keys()], [...types.values()]);
}

// Npy

interface NpyHeader {
  readonly kind: 'i' | 'u' | 'f' | 'S' | 'U' | 'b';
  readonly width: number;
  readonly shape: readonly number[];
}

function readNpyHeader(cursor: BinaryCursor): NpyHeader {
  if (!cursor.take(6).equals(Buffer.from('\x93NUMPY', 'latin1'))) fail('BAD_ARGUMENTS', 'Invalid npy header');
  const version = cursor.byte();
  cursor.byte();
  const length = version === 1 ? cursor.data.readUInt16LE(cursor.advance(2)) : cursor.data.readUInt32LE(cursor.advance(4));
  const header = cursor.take(length).toString('latin1');
  const description = /'descr'\s*:\s*'([<>|=]?)([a-zA-Z])(\d*)'/.exec(header);
  const shape = /'shape'\s*:\s*\(([^)]*)\)/.exec(header);
  if (description === null || shape === null) fail('BAD_ARGUMENTS', 'Error parsing the header of npy data');
  if (/'fortran_order'\s*:\s*True/.test(header)) fail('BAD_ARGUMENTS', 'Fortran order is not supported in npy data');
  if (description[1] === '>') fail('BAD_ARGUMENTS', 'Npy: big endian is not supported');
  const kind = description[2]!;
  if (!'iufSUb'.includes(kind)) fail('BAD_ARGUMENTS', `Numpy type ${kind}${description[3]} is not supported`);
  return {
    kind: kind as NpyHeader['kind'], width: Number(description[3] || 1) * (kind === 'U' ? 4 : 1),
    shape: shape[1]!.split(',').map((item) => item.trim()).filter((item) => item !== '').map(Number),
  };
}

function halfFloat(bits: number): number {
  const sign = (bits & 0x8000) === 0 ? 1 : -1;
  const exponent = (bits >> 10) & 31;
  const fraction = bits & 1023;
  if (exponent === 31) return fraction === 0 ? sign * Infinity : NaN;
  return sign * (exponent === 0 ? fraction * 2 ** -24 : (1 + fraction / 1024) * 2 ** (exponent - 15));
}

function readNpyValue(cursor: BinaryCursor, header: NpyHeader): Token {
  const { data } = cursor;
  const { kind, width } = header;
  if (kind === 'S' || kind === 'U') {
    const value = cursor.take(width);
    if (kind === 'U') {
      let text = '';
      for (let offset = 0; offset < width; offset += 4) {
        const code = value.readUInt32LE(offset);
        if (code !== 0) text += String.fromCodePoint(code);
      }
      return { kind: 'text', value: Buffer.from(text) };
    }
    let end = width;
    while (end > 0 && value[end - 1] === 0) end -= 1;
    return { kind: 'bytes', value: value.subarray(0, end) };
  }
  const from = cursor.advance(width);
  if (kind === 'f') {
    return { kind: 'float', value: width === 8 ? data.readDoubleLE(from) : width === 4 ? data.readFloatLE(from) :
      halfFloat(data.readUInt16LE(from)) };
  }
  const value = width === 8 ? kind === 'i' ? data.readBigInt64LE(from) : data.readBigUInt64LE(from) :
    BigInt(kind === 'i' ? data.readIntLE(from, width) : data.readUIntLE(from, width));
  return { kind: 'integer', value };
}

export function readNpy(data: Buffer, table: InputTable): InputRow[] {
  const cursor = new BinaryCursor(data);
  if (cursor.eof) return [];
  if (table.columns.length !== 1) {
    fail('TOO_MANY_COLUMNS', `Expected single column for Npy input format, got ${table.columns.length}`);
  }
  const header = readNpyHeader(cursor);
  const converter = new TokenConverter(table, 'Npy');
  const read = (level: number): Token => level >= header.shape.length ? readNpyValue(cursor, header) :
    { kind: 'array', items: Array.from({ length: header.shape[level]! }, () => read(level + 1)) };
  return Array.from({ length: header.shape[0] ?? 0 }, () => {
    const row: InputRow = {};
    table.set(row, 0, converter.column(0, read(1)));
    return row;
  });
}

export function npySchema(data: Buffer): InputColumn[] {
  const { kind, width, shape } = readNpyHeader(new BinaryCursor(data));
  const element = kind === 'S' || kind === 'U' ? 'String' : kind === 'f' ? width === 8 ? 'Float64' : 'Float32' :
    `${kind === 'i' ? 'Int' : 'UInt'}${width * 8}`;
  return [{ name: 'array', type: shape.slice(1).reduce((type) => `Array(${type})`, element) }];
}

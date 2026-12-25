import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { enumCodeForValue } from '../../storage/enums.js';
import { sipHash128 } from '../../storage/siphash.js';
import {
  isJsonDataType, isLowCardinalityDataType, lowCardinalityElementDataType, simpleAggregateFunctionInfo, type DataType,
} from '../../storage/types.js';
import { jsonOptions } from '../../sql/json-serialization.js';
import { encodeNativeColumnData } from '../native.js';
import { encodeRowBinaryValue } from '../row-binary.js';
import { typeShape } from './format-types.js';
import type { FormatSettings } from './settings.js';
import { ByteSink } from './sink.js';
import { hasRow, type FormatSteps, type FormatTable } from './table.js';
import { typeText } from './text-output.js';
import { textOutputSettings } from './text-settings.js';

export type ValueWriter = (sink: ByteSink, value: unknown) => void;

function stringBytes(value: unknown): Buffer {
  return typeof value === 'string' ? Buffer.from(value) : Buffer.from(value as Uint8Array);
}

/** Bytes of a String or FixedString value; FixedString keeps its trailing zero bytes. */
export function textBytes(type: string, value: unknown): Buffer {
  return type.startsWith('FixedString(') ? encodeRowBinaryValue(type as DataType, value) : stringBytes(value);
}

export function writeInt32LE(sink: ByteSink, value: number): void {
  sink.reserve(4);
  sink.position = sink.buffer.writeInt32LE(value | 0, sink.position);
}

export function writeUInt64LE(sink: ByteSink, value: number | bigint): void {
  sink.reserve(8);
  sink.position = sink.buffer.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)), sink.position);
}

export function writeDoubleLE(sink: ByteSink, value: number): void {
  sink.reserve(8);
  sink.position = sink.buffer.writeDoubleLE(value, sink.position);
}

const INTEGER_TYPE = /^U?Int(8|16|32|64|128|256)$/;

// MsgPack

function writeMsgPackInteger(sink: ByteSink, input: number | bigint): void {
  sink.reserve(9);
  const { buffer } = sink;
  const value = Number(input);
  let position = sink.position;
  if (value >= 0) {
    if (value < 0x80) buffer[position++] = value;
    else if (value < 0x100) {
      buffer[position++] = 0xcc;
      buffer[position++] = value;
    } else if (value < 0x10000) {
      buffer[position++] = 0xcd;
      position = buffer.writeUInt16BE(value, position);
    } else if (value < 0x100000000) {
      buffer[position++] = 0xce;
      position = buffer.writeUInt32BE(value, position);
    } else {
      buffer[position++] = 0xcf;
      position = buffer.writeBigUInt64BE(BigInt(input), position);
    }
  } else if (value >= -0x20) buffer[position++] = value & 0xff;
  else if (value >= -0x80) {
    buffer[position++] = 0xd0;
    position = buffer.writeInt8(value, position);
  } else if (value >= -0x8000) {
    buffer[position++] = 0xd1;
    position = buffer.writeInt16BE(value, position);
  } else if (value >= -0x80000000) {
    buffer[position++] = 0xd2;
    position = buffer.writeInt32BE(value, position);
  } else {
    buffer[position++] = 0xd3;
    position = buffer.writeBigInt64BE(BigInt(input), position);
  }
  sink.position = position;
}

function writeMsgPackLength(sink: ByteSink, length: number, small: number, smallLimit: number, wide: readonly number[]): void {
  const [one, two, four] = wide;
  if (length < smallLimit) sink.byte(small | length);
  else if (one !== 0 && length < 0x100) {
    sink.byte(one!);
    sink.byte(length);
  } else if (length < 0x10000) {
    sink.byte(two!);
    sink.byte(length >> 8);
    sink.byte(length & 0xff);
  } else {
    sink.reserve(5);
    sink.buffer[sink.position] = four!;
    sink.position = sink.buffer.writeUInt32BE(length, sink.position + 1);
  }
}

function writeMsgPackBinary(sink: ByteSink, value: Uint8Array): void {
  writeMsgPackLength(sink, value.length, 0, 0, [0xc4, 0xc5, 0xc6]);
  sink.bytes(value);
}

function uuidBytes(value: unknown): Buffer {
  const data = encodeRowBinaryValue('UUID', value);
  return Buffer.concat([data.subarray(0, 8).reverse(), data.subarray(8, 16).reverse()]);
}

function msgPackWriter(source: string, settings: FormatSettings): ValueWriter {
  const shape = typeShape(source);
  const unsupported = (type: string): ValueWriter => () => {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Type ${type} is not supported for MsgPack output format.`);
  };
  switch (shape.kind) {
    case 'nullable': {
      const inner = msgPackWriter(shape.inner, settings);
      return (sink, value) => value === null ? sink.byte(0xc0) : inner(sink, value);
    }
    case 'array': {
      const element = msgPackWriter(shape.element, settings);
      return (sink, value) => {
        const items = value as readonly unknown[];
        writeMsgPackLength(sink, items.length, 0x90, 16, [0, 0xdc, 0xdd]);
        for (const item of items) element(sink, item);
      };
    }
    case 'tuple': {
      const fields = shape.fields.map((field) => msgPackWriter(field.type, settings));
      return (sink, value) => {
        writeMsgPackLength(sink, fields.length, 0x90, 16, [0, 0xdc, 0xdd]);
        fields.forEach((field, index) => field(sink, (value as readonly unknown[])[index]));
      };
    }
    case 'map': {
      const key = msgPackWriter(shape.key, settings);
      const item = msgPackWriter(shape.value, settings);
      return (sink, value) => {
        const entries = value as readonly (readonly [unknown, unknown])[];
        writeMsgPackLength(sink, entries.length, 0x80, 16, [0, 0xde, 0xdf]);
        for (const entry of entries) {
          key(sink, entry[0]);
          item(sink, entry[1]);
        }
      };
    }
    case 'variant': return unsupported(source);
    case 'scalar': break;
  }
  const { type } = shape;
  const decimal = decimalTypeInfo(type);
  const integerWidth = Number(INTEGER_TYPE.exec(type)?.[1] ?? 0);
  if (integerWidth > 64 || (decimal !== undefined && decimal.width > 64)) {
    return (sink, value) => writeMsgPackBinary(sink, encodeRowBinaryValue(type as DataType, value));
  }
  if (type.startsWith('DateTime64')) return (sink, value) => writeMsgPackInteger(sink, BigInt.asUintN(64, value as bigint));
  if (integerWidth > 0 || decimal !== undefined || type === 'Date' || type === 'Date32' || type.startsWith('DateTime')) {
    return (sink, value) => writeMsgPackInteger(sink, value as number | bigint);
  }
  if (type === 'Bool') return (sink, value) => sink.byte(Number(value));
  if (type.startsWith('Enum')) return (sink, value) => writeMsgPackInteger(sink, enumCodeForValue(type, value));
  if (type === 'IPv4') return (sink, value) => writeMsgPackInteger(sink, encodeRowBinaryValue('IPv4', value).readUInt32LE(0));
  if (type === 'IPv6') return (sink, value) => writeMsgPackBinary(sink, encodeRowBinaryValue('IPv6', value));
  if (type === 'Nothing') return (sink) => sink.byte(0xc0);
  if (type === 'Float32') {
    return (sink, value) => {
      sink.reserve(5);
      sink.buffer[sink.position] = 0xca;
      sink.position = sink.buffer.writeFloatBE(value as number, sink.position + 1);
    };
  }
  if (type === 'Float64') {
    return (sink, value) => {
      sink.reserve(9);
      sink.buffer[sink.position] = 0xcb;
      sink.position = sink.buffer.writeDoubleBE(value as number, sink.position + 1);
    };
  }
  if (type === 'String' || type.startsWith('FixedString(')) return (sink, value) => writeMsgPackBinary(sink, textBytes(type, value));
  if (type === 'UUID') {
    const representation = settings.text('output_format_msgpack_uuid_representation', 'ext');
    if (representation === 'bin') return (sink, value) => writeMsgPackBinary(sink, encodeRowBinaryValue('UUID', value));
    if (representation === 'str') {
      const text = typeText('UUID', textOutputSettings(settings));
      return (sink, value) => {
        sink.byte(0xd9);
        sink.byte(36);
        text.text(sink, value);
      };
    }
    return (sink, value) => {
      sink.byte(0xd8);
      sink.byte(2);
      sink.bytes(uuidBytes(value));
    };
  }
  return unsupported(type);
}

export function* writeMsgPack(sink: ByteSink, table: FormatTable, settings: FormatSettings): FormatSteps {
  const writers = table.types.map((type) => msgPackWriter(type, settings));
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    writers.forEach((write, column) => write(sink, table.value(row, column)));
    sink.boundary();
  }
}

// BSON

type BsonWriter = (sink: ByteSink, name: string, value: unknown) => void;

function bsonHeader(sink: ByteSink, kind: number, name: string): void {
  sink.byte(kind);
  // Names are written like JSON strings, without the quotes.
  if (/^\w*$/.test(name)) sink.ascii(name);
  else {
    const text = sink.capture(() => sink.jsonString(name));
    sink.bytes(text.subarray(1, -1));
  }
  sink.byte(0);
}

function bsonDocument(sink: ByteSink, write: () => void): void {
  const start = sink.position;
  writeInt32LE(sink, 0);
  write();
  sink.byte(0);
  sink.buffer.writeInt32LE(sink.position - start, start);
}

function bsonBinary(sink: ByteSink, name: string, subtype: number, value: Uint8Array): void {
  bsonHeader(sink, 5, name);
  writeInt32LE(sink, value.length);
  sink.byte(subtype);
  sink.bytes(value);
}

function bsonWriter(source: string, settings: FormatSettings): BsonWriter {
  const shape = typeShape(source);
  const unsupported = (type: string): BsonWriter => () => {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Type ${type} is not supported in BSON output format.`);
  };
  switch (shape.kind) {
    case 'nullable': {
      const inner = bsonWriter(shape.inner, settings);
      return (sink, name, value) => value === null ? bsonHeader(sink, 10, name) : inner(sink, name, value);
    }
    case 'array': {
      const element = bsonWriter(shape.element, settings);
      return (sink, name, value) => {
        bsonHeader(sink, 4, name);
        bsonDocument(sink, () => (value as readonly unknown[]).forEach((item, index) => element(sink, String(index), item)));
      };
    }
    case 'tuple': {
      const { fields } = shape;
      const named = fields[0]?.name !== undefined;
      const writers = fields.map((field) => bsonWriter(field.type, settings));
      return (sink, name, value) => {
        bsonHeader(sink, named ? 3 : 4, name);
        bsonDocument(sink, () => writers.forEach((write, index) =>
          write(sink, named ? fields[index]!.name! : String(index + 1), (value as readonly unknown[])[index])));
      };
    }
    case 'map': {
      const key = typeText(shape.key, textOutputSettings(settings));
      const item = bsonWriter(shape.value, settings);
      return (sink, name, value) => {
        bsonHeader(sink, 3, name);
        bsonDocument(sink, () => {
          for (const [entryKey, entryValue] of value as readonly (readonly [unknown, unknown])[]) {
            item(sink, sink.capture(() => key.text(sink, entryKey)).toString('utf8'), entryValue);
          }
        });
      };
    }
    case 'variant': return unsupported(source);
    case 'scalar': break;
  }
  const { type } = shape;
  const int32 = (convert: (value: unknown) => number): BsonWriter => (sink, name, value) => {
    bsonHeader(sink, 16, name);
    writeInt32LE(sink, convert(value));
  };
  const int64 = (kind: number): BsonWriter => (sink, name, value) => {
    bsonHeader(sink, kind, name);
    writeUInt64LE(sink, value as number | bigint);
  };
  const decimal = decimalTypeInfo(type);
  const integerWidth = Number(INTEGER_TYPE.exec(type)?.[1] ?? 0);
  if (integerWidth > 64 || (decimal !== undefined && decimal.width > 64)) {
    return (sink, name, value) => bsonBinary(sink, name, 0, encodeRowBinaryValue(type as DataType, value));
  }
  if (type === 'UInt32' || integerWidth === 64 || decimal?.width === 64 || type === 'DateTime' || type.startsWith('DateTime(')) {
    return int64(18);
  }
  if (type.startsWith('DateTime64')) return int64(9);
  if (integerWidth > 0 || decimal !== undefined || type === 'Date' || type === 'Date32') return int32(Number);
  if (type.startsWith('Enum')) return int32((value) => enumCodeForValue(type, value));
  if (type === 'IPv4') return int32((value) => encodeRowBinaryValue('IPv4', value).readInt32LE(0));
  if (type === 'IPv6') return (sink, name, value) => bsonBinary(sink, name, 0, encodeRowBinaryValue('IPv6', value));
  if (type === 'UUID') return (sink, name, value) => bsonBinary(sink, name, 4, encodeRowBinaryValue('UUID', value));
  if (type === 'Nothing') return (sink, name) => bsonHeader(sink, 10, name);
  if (type === 'Bool') {
    return (sink, name, value) => {
      bsonHeader(sink, 8, name);
      sink.byte(Number(value));
    };
  }
  if (type === 'Float32' || type === 'Float64') {
    return (sink, name, value) => {
      bsonHeader(sink, 1, name);
      writeDoubleLE(sink, value as number);
    };
  }
  if (type === 'String' || type.startsWith('FixedString(')) {
    if (!settings.flag('output_format_bson_string_as_string')) {
      return (sink, name, value) => bsonBinary(sink, name, 0, textBytes(type, value));
    }
    return (sink, name, value) => {
      const data = textBytes(type, value);
      bsonHeader(sink, 2, name);
      writeInt32LE(sink, data.length + 1);
      sink.bytes(data);
      sink.byte(0);
    };
  }
  return unsupported(type);
}

export function* writeBsonEachRow(sink: ByteSink, table: FormatTable, settings: FormatSettings): FormatSteps {
  const writers = table.types.map((type) => bsonWriter(type, settings));
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    bsonDocument(sink, () => writers.forEach((write, column) => write(sink, table.columns[column]!, table.value(row, column))));
    sink.boundary();
  }
}

// Npy

const NPY_NUMBERS: Readonly<Record<string, string>> = {
  Bool: '<u1', UInt8: '<u1', UInt16: '<u2', UInt32: '<u4', UInt64: '<u8', Int8: '<i1', Int16: '<i2', Int32: '<i4', Int64: '<i8',
  Float32: '<f4', Float64: '<f8',
};

export function writeNpy(sink: ByteSink, table: FormatTable): void {
  if (table.types.length !== 1) {
    throw new ClickHouseError('TOO_MANY_COLUMNS', `Expected single column for Npy output format, got ${table.types.length}`);
  }
  const type = table.types[0]!;
  let element: string = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  while (element.startsWith('Array(')) element = element.slice(6, -1);
  const text = element === 'String' || element.startsWith('FixedString(');
  if (NPY_NUMBERS[element] === undefined && !text) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Type ${type} is not supported for Npy output format`);
  }
  const shape = [table.rowCount];
  if (table.rowCount > 0) for (let value = table.value(0, 0); Array.isArray(value); value = value[0]) shape.push(value.length);
  const body = new ByteSink();
  const texts: Buffer[] = [];
  const visit = (value: unknown, level: number): void => {
    if (Array.isArray(value)) {
      if (value.length !== shape[level]) {
        throw new ClickHouseError('ILLEGAL_COLUMN', "ClickHouse doesn't support object types, cannot format ragged nested " +
          'sequences (which is a list of arrays with different shapes)');
      }
      for (const item of value) visit(item, level + 1);
    } else if (text) texts.push(textBytes(element, value));
    else body.bytes(encodeRowBinaryValue(element as DataType, value));
  };
  for (let row = 0; row < table.rowCount; row += 1) visit(table.value(row, 0), 1);
  if (shape.includes(0, 1)) {
    throw new ClickHouseError('ILLEGAL_COLUMN', `Shape (${shape.join(',')},) is invalid, as dimension size cannot be 0`);
  }
  let description = NPY_NUMBERS[element];
  if (description === undefined) {
    const width = element === 'String' ? texts.reduce((longest, item) => Math.max(longest, item.length), 0)
      : Number(element.slice(12, -1));
    description = `|S${width}`;
    for (const item of texts) {
      body.bytes(item);
      body.repeat(0, width - item.length);
    }
  }
  const header = `{'descr':'${description}','fortran_order':False,'shape':(${shape.join(',')},),}`;
  const padded = Math.ceil((12 + header.length + 1) / 64) * 64 - 12;
  sink.byte(0x93);
  sink.ascii('NUMPY');
  sink.byte(3);
  sink.byte(0);
  writeInt32LE(sink, padded);
  sink.ascii(header.padEnd(padded - 1) + '\n');
  sink.bytes(body.finish());
}

// ODBCDriver2

export function writeOdbcDriver2(sink: ByteSink, table: FormatTable, source: FormatSettings): void {
  const writers = table.types.map((type) => typeText(type, textOutputSettings(source)));
  const field = (write: () => void): void => {
    writeInt32LE(sink, 0);
    const start = sink.position;
    write();
    sink.buffer.writeInt32LE(sink.position - start, start - 4);
  };
  const header = (title: string, values: readonly string[]): void => {
    writeInt32LE(sink, values.length + 1);
    for (const value of [title, ...values]) field(() => sink.utf8(value));
  };
  const row = (value: (column: number) => unknown): void => {
    writers.forEach((writer, column) => {
      const item = value(column);
      if (item === null) writeInt32LE(sink, -1);
      else field(() => writer.text(sink, item));
    });
  };
  writeInt32LE(sink, 2);
  header('name', table.columns);
  header('type', table.types.map((type) => isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type));
  for (let index = 0; index < table.rowCount; index += 1) {
    row((column) => table.value(index, column));
    sink.boundary();
  }
  const { totals } = table;
  if (totals !== undefined) row((column) => totals[column]);
}

// Buffers

export function writeBuffers(sink: ByteSink, table: FormatTable, settings: FormatSettings): void {
  if (table.rowCount === 0) return;
  const json = {
    ...jsonOptions(undefined, true), decimalTrailingZeros: settings.flag('output_format_decimal_trailing_zeros'),
  };
  writeUInt64LE(sink, table.columns.length);
  writeUInt64LE(sink, table.rowCount);
  table.types.forEach((type, column) => {
    const data = encodeNativeColumnData(type, Array.from({ length: table.rowCount }, (_item, row) => table.value(row, column)), json);
    writeUInt64LE(sink, data.length);
    sink.bytes(data);
  });
}

// Hash

/** Writes the bytes of a value that ClickHouse adds to its row hash. */
function hashWriter(source: string): ValueWriter {
  const shape = typeShape(source);
  switch (shape.kind) {
    case 'nullable': {
      const inner = hashWriter(shape.inner);
      return (sink, value) => {
        sink.byte(value === null ? 1 : 0);
        if (value !== null) inner(sink, value);
      };
    }
    case 'array': {
      const element = hashWriter(shape.element);
      return (sink, value) => {
        writeUInt64LE(sink, (value as readonly unknown[]).length);
        for (const item of value as readonly unknown[]) element(sink, item);
      };
    }
    case 'tuple': {
      const fields = shape.fields.map((field) => hashWriter(field.type));
      return (sink, value) => fields.forEach((field, index) => field(sink, (value as readonly unknown[])[index]));
    }
    case 'map': {
      const key = hashWriter(shape.key);
      const item = hashWriter(shape.value);
      return (sink, value) => {
        writeUInt64LE(sink, (value as readonly unknown[]).length);
        for (const entry of value as readonly (readonly [unknown, unknown])[]) {
          key(sink, entry[0]);
          item(sink, entry[1]);
        }
      };
    }
    case 'variant': break;
    case 'scalar': {
      const { type } = shape;
      if (type === 'Nothing') return () => undefined;
      if (type === 'String') {
        return (sink, value) => {
          const text = stringBytes(value);
          writeUInt64LE(sink, text.length + 1);
          sink.bytes(text);
          sink.byte(0);
        };
      }
      if (type !== 'Dynamic' && !isJsonDataType(type) && !type.startsWith('AggregateFunction(')) {
        return (sink, value) => sink.bytes(encodeRowBinaryValue(type as DataType, value));
      }
    }
  }
  throw new ClickHouseError('NOT_IMPLEMENTED', `Output format Hash is not supported for type ${source}`);
}

export function writeHash(sink: ByteSink, table: FormatTable): void {
  const writers = table.types.map(hashWriter);
  const data = new ByteSink();
  for (let row = 0; row < table.rowCount; row += 1) {
    writers.forEach((write, column) => write(data, table.value(row, column)));
    data.boundary();
  }
  sink.ascii(sipHash128(data.finish()).toString('hex') + '\n');
}

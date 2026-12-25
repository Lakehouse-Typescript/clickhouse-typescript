import { randomBytes } from 'node:crypto';
import { crc32, deflateRawSync, zstdCompressSync } from 'node:zlib';
import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { enumTypeInfo } from '../../storage/enums.js';
import { dateTime64PrecisionOf, isDynamicValue, type DataType } from '../../storage/types.js';
import { encodeRowBinaryValue } from '../row-binary.js';
import { textBytes, type ValueWriter } from './binary-output.js';
import { typeShape } from './format-types.js';
import type { FormatSettings } from './settings.js';
import { ByteSink } from './sink.js';
import { snappyCompress } from './snappy.js';
import type { FormatTable } from './table.js';
import { typeText } from './text-output.js';
import { textOutputSettings } from './text-settings.js';

/** The schema as JSON; the key order of the objects is the order that ClickHouse writes. */
type AvroSchema = string | readonly AvroSchema[] | { readonly [key: string]: unknown };

interface AvroColumn {
  readonly schema: AvroSchema;
  readonly write: ValueWriter;
}

const AVRO_NAME = /^[\w.]+$/;

function avroError(text: string): never {
  throw new ClickHouseError('STD_EXCEPTION', `std::exception. Code: 1001, type: avro::Exception, e.what() = ${text}`);
}

function checkNames(names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (!AVRO_NAME.test(name)) avroError(`Invalid name: ${name}`);
    if (seen.has(name)) avroError(`Cannot add duplicate name: ${name}`);
    seen.add(name);
  }
}

export function writeAvroLong(sink: ByteSink, input: number | bigint): void {
  let value: bigint | number = input;
  if (typeof value === 'bigint') {
    value = BigInt.asIntN(64, value);
    if (value > 0x3fffffffn || value < -0x3fffffffn) {
      let encoded = BigInt.asUintN(64, (value << 1n) ^ (value >> 63n));
      for (; encoded >= 0x80n; encoded >>= 7n) sink.byte(Number(encoded & 0x7fn) | 0x80);
      sink.byte(Number(encoded));
      return;
    }
    value = Number(value);
  }
  let encoded = value >= 0 ? value * 2 : -value * 2 - 1;
  for (; encoded >= 0x80; encoded = Math.floor(encoded / 128)) sink.byte((encoded % 128) | 0x80);
  sink.byte(encoded);
}

function writeAvroBytes(sink: ByteSink, value: Uint8Array): void {
  writeAvroLong(sink, value.length);
  sink.bytes(value);
}

class AvroSchemaBuilder {
  private counter = 0;

  constructor(private readonly settings: FormatSettings) {}

  /** The names of nested schemas contain a counter over all visited types. */
  column(source: string, name: string, columnName: string): AvroColumn {
    this.counter += 1;
    const id = this.counter;
    const shape = typeShape(source);
    switch (shape.kind) {
      case 'nullable': {
        const inner = this.column(shape.inner, name, columnName);
        if (inner.schema === 'null') return inner;
        return { schema: ['null', inner.schema], write: (sink, value) => {
          sink.byte(value === null ? 0 : 2);
          if (value !== null) inner.write(sink, value);
        } };
      }
      case 'array': {
        const element = this.column(shape.element, name, columnName);
        return { schema: { type: 'array', items: element.schema }, write: (sink, value) => {
          const items = value as readonly unknown[];
          if (items.length > 0) writeAvroLong(sink, items.length);
          for (const item of items) element.write(sink, item);
          sink.byte(0);
        } };
      }
      case 'tuple': {
        const fields = shape.fields.map((field, index) => {
          const fieldName = field.name ?? String(index + 1);
          return { name: fieldName, ...this.column(field.type, fieldName, columnName) };
        });
        checkNames(fields.map((field) => field.name));
        const separator = name.lastIndexOf('.');
        return {
          schema: {
            type: 'record', ...(separator < 0 ? {} : { namespace: name.slice(0, separator) }),
            name: `${name.slice(separator + 1)}_${id}`, fields: fields.map((field) => ({ name: field.name, type: field.schema })),
          },
          write: (sink, value) => fields.forEach((field, index) => field.write(sink, (value as readonly unknown[])[index])),
        };
      }
      case 'map': {
        const key = typeText(shape.key, textOutputSettings(this.settings));
        const item = this.column(shape.value, `${name}.value`, columnName);
        return { schema: { type: 'map', values: item.schema }, write: (sink, value) => {
          const entries = value as readonly (readonly [unknown, unknown])[];
          if (entries.length > 0) writeAvroLong(sink, entries.length);
          for (const [entryKey, entryValue] of entries) {
            const scratch = new ByteSink();
            key.text(scratch, entryKey);
            writeAvroBytes(sink, scratch.finish());
            item.write(sink, entryValue);
          }
          sink.byte(0);
        } };
      }
      case 'variant': {
        const options = shape.types.map((type) => this.column(type, name, columnName));
        return { schema: [...options.map((option) => option.schema), 'null'], write: (sink, value) => {
          const index = isDynamicValue(value) ? shape.types.indexOf(value.type) : -1;
          writeAvroLong(sink, index < 0 ? options.length : index);
          if (index >= 0 && isDynamicValue(value)) options[index]!.write(sink, value.value);
        } };
      }
      case 'scalar': return this.scalar(shape.type, id, columnName);
    }
  }

  private scalar(type: string, id: number, columnName: string): AvroColumn {
    const long: ValueWriter = (sink, value) => writeAvroLong(sink, value as number | bigint);
    const fixed = (name: string, size: number): AvroColumn => ({
      schema: { type: 'fixed', name: `${name}${id}`, size },
      write: (sink, value) => sink.bytes(encodeRowBinaryValue(type as DataType, value)),
    });
    const decimalBytes = (precision: number, scale: number, width: number): AvroColumn => ({
      schema: { type: 'bytes', logicalType: 'decimal', precision, scale },
      write: (sink, value) => {
        const data = Buffer.allocUnsafe(width);
        let rest = BigInt.asUintN(width * 8, BigInt(value as bigint));
        for (let index = width - 1; index >= 0; index -= 1, rest >>= 8n) data[index] = Number(rest & 0xffn);
        writeAvroBytes(sink, data);
      },
    });
    const decimal = decimalTypeInfo(type);
    if (decimal !== undefined) return decimalBytes(decimal.maxPrecision, decimal.scale, decimal.width / 8);
    switch (type) {
      case 'UInt8': case 'UInt16': case 'UInt32': case 'Int8': case 'Int16': case 'Int32':
        return { schema: 'int', write: (sink, value) => writeAvroLong(sink, (value as number) | 0) };
      case 'UInt64': case 'Int64': return { schema: 'long', write: long };
      case 'UInt128': return fixed('uint128', 16);
      case 'Int128': return fixed('int128', 16);
      case 'UInt256': return fixed('uint256', 32);
      case 'Int256': return fixed('int256', 32);
      case 'Float32': return { schema: 'float', write: (sink, value) => {
        sink.reserve(4);
        sink.position = sink.buffer.writeFloatLE(value as number, sink.position);
      } };
      case 'Float64': return { schema: 'double', write: (sink, value) => {
        sink.reserve(8);
        sink.position = sink.buffer.writeDoubleLE(value as number, sink.position);
      } };
      case 'Bool': return { schema: 'boolean', write: (sink, value) => sink.byte(Number(value)) };
      case 'Date': case 'Date32': return { schema: { type: 'int', logicalType: 'date' }, write: long };
      case 'IPv4': return { schema: 'int', write: (sink, value) =>
        writeAvroLong(sink, encodeRowBinaryValue('IPv4', value).readInt32LE(0)) };
      case 'IPv6': return fixed('ipv6_', 16);
      case 'UUID': {
        const text = typeText('UUID', textOutputSettings(this.settings));
        return { schema: { type: 'string', logicalType: 'uuid' }, write: (sink, value) => {
          writeAvroLong(sink, 36);
          text.text(sink, value);
        } };
      }
      case 'Nothing': return { schema: 'null', write: () => undefined };
      case 'String': {
        const pattern = this.settings.text('output_format_avro_string_column_pattern', '');
        const schema = pattern !== '' && !new RegExp(pattern).test(columnName) ? 'bytes' : 'string';
        return { schema, write: (sink, value) => writeAvroBytes(sink, textBytes(type, value)) };
      }
    }
    if (type.startsWith('FixedString(')) return fixed('fixed_', Number(type.slice(12, -1)));
    if (type.startsWith('Enum')) {
      const entries = [...enumTypeInfo(type)!.values].sort((left, right) => left.value - right.value);
      const positions = new Map(entries.flatMap((entry, index) => [[entry.name as unknown, index], [entry.value, index]]));
      checkNames(entries.map((entry) => entry.name));
      return {
        schema: { type: 'enum', name: `${type.startsWith('Enum8') ? 'enum8_' : 'enum16'}${id}`,
          symbols: entries.map((entry) => entry.name) },
        write: (sink, value) => writeAvroLong(sink, positions.get(value)!),
      };
    }
    if (type === 'DateTime' || type.startsWith('DateTime(')) {
      return { schema: 'int', write: (sink, value) => writeAvroLong(sink, (value as number) | 0) };
    }
    if (type.startsWith('DateTime64')) {
      const precision = dateTime64PrecisionOf(type as DataType) ?? 3;
      if (precision === 3 || precision === 6) {
        return { schema: { type: 'long', logicalType: precision === 3 ? 'timestamp-millis' : 'timestamp-micros' }, write: long };
      }
      return decimalBytes(18, precision, 8);
    }
    throw new ClickHouseError('ILLEGAL_COLUMN', `Type ${type} is not supported for Avro output: column ${columnName}.`);
  }
}

function compressor(codec: string): (data: Buffer) => Buffer {
  switch (codec) {
    case 'null': return (data) => data;
    case 'deflate': return (data) => deflateRawSync(data);
    case 'zstd': return (data) => zstdCompressSync(data);
    case 'snappy': return (data) => {
      const checksum = Buffer.allocUnsafe(4);
      checksum.writeUInt32BE(crc32(data));
      return Buffer.concat([snappyCompress(data), checksum]);
    };
    default: throw new ClickHouseError('BAD_ARGUMENTS', `Avro codec ${codec} is not available`);
  }
}

/** Writes an Avro object container file. */
export function writeAvro(sink: ByteSink, table: FormatTable, settings: FormatSettings): void {
  const builder = new AvroSchemaBuilder(settings);
  const columns = table.types.map((type, index) => {
    const name = table.columns[index]!;
    return builder.column(type, name, name);
  });
  checkNames(table.columns);
  const schema = {
    type: 'record', name: 'row', fields: columns.map((column, index) => ({ name: table.columns[index], type: column.schema })),
  };
  const codec = settings.text('output_format_avro_codec', '') || 'snappy';
  const compress = compressor(codec);
  const interval = settings.number('output_format_avro_sync_interval', 16_384);
  const marker = randomBytes(16);
  sink.ascii('Obj\x01');
  writeAvroLong(sink, 2);
  for (const [key, value] of [['avro.codec', codec], ['avro.schema', JSON.stringify(schema)]] as const) {
    writeAvroBytes(sink, Buffer.from(key));
    writeAvroBytes(sink, Buffer.from(value));
  }
  sink.byte(0);
  sink.bytes(marker);
  let block = new ByteSink();
  let count = 0;
  const flush = (): void => {
    if (count === 0) return;
    writeAvroLong(sink, count);
    writeAvroBytes(sink, compress(block.finish()));
    sink.bytes(marker);
    sink.boundary();
    block = new ByteSink();
    count = 0;
  };
  for (let row = 0; row < table.rowCount; row += 1) {
    columns.forEach((column, index) => column.write(block, table.value(row, index)));
    count += 1;
    if (block.size >= interval) flush();
  }
  flush();
}

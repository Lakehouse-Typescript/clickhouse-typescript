import { inflateRawSync, zstdDecompressSync } from 'node:zlib';
import { snappyUncompress } from '../snappy.js';
import { BinaryCursor } from './binary-cursor.js';
import { fail } from './byte-reader.js';
import type { InputColumn, InputRow, InputTable } from './row-input.js';
import { NULL_TOKEN, type Token, TokenConverter } from './token-value.js';

type JsonSchema = string | readonly JsonSchema[] | { readonly [key: string]: unknown };

interface AvroType {
  /** The ClickHouse type for schema inference. */
  readonly type: string;
  readonly nullable?: boolean;
  readonly fields?: readonly { readonly name: string; readonly type: AvroType }[];
  read(cursor: AvroCursor): Token;
}

class AvroCursor extends BinaryCursor {
  long(): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = this.byte();
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return BigInt.asIntN(64, (value >> 1n) ^ -(value & 1n));
    }
    return fail('INCORRECT_DATA', 'Invalid Avro varint');
  }

  /** Small numbers do not need BigInt. */
  integer(): number {
    let value = 0;
    for (let factor = 1; factor < 2 ** 49; factor *= 128) {
      const byte = this.byte();
      value += (byte & 127) * factor;
      if (byte < 128) return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
    }
    return fail('INCORRECT_DATA', 'Invalid Avro length');
  }

  bytes(): Buffer {
    return this.take(this.integer());
  }

  /** Calls the action for each item of an Avro array or map. */
  blocks(item: () => void): void {
    for (let count = this.integer(); count !== 0; count = this.integer()) {
      if (count < 0) {
        this.integer();
        count = -count;
      }
      for (let index = 0; index < count; index += 1) item();
    }
  }
}

function bigEndian(data: Buffer): bigint {
  return data.length === 0 ? 0n : BigInt.asIntN(data.length * 8, BigInt(`0x${data.toString('hex')}`));
}

function quoteEnum(name: string): string {
  return `'${name.replace(/[\\']/g, '\\$&')}'`;
}

class SchemaCompiler {
  private readonly named = new Map<string, AvroType>();

  compile(schema: JsonSchema, namespace = ''): AvroType {
    if (typeof schema === 'string') return this.primitive(schema, namespace);
    if (Array.isArray(schema)) return this.union(schema as readonly JsonSchema[], namespace);
    const object = schema as { readonly [key: string]: unknown };
    const kind = object.type;
    if (typeof kind !== 'string') return this.compile(kind as JsonSchema, namespace);
    const logical = object.logicalType;
    const wrapper: { -readonly [Key in keyof AvroType]: AvroType[Key] } = { type: '', read: () => NULL_TOKEN };
    const inner = typeof object.namespace === 'string' ? object.namespace : namespace;
    if (typeof object.name === 'string' && (kind === 'record' || kind === 'enum' || kind === 'fixed')) {
      this.named.set(object.name.includes('.') || inner === '' ? object.name : `${inner}.${object.name}`, wrapper);
    }
    Object.assign(wrapper, this.complex(kind, object, logical, inner));
    return wrapper;
  }

  private complex(kind: string, object: { readonly [key: string]: unknown }, logical: unknown, namespace: string): AvroType {
    const precision = Number(object.precision);
    const scale = Number(object.scale ?? 0);
    switch (kind) {
      case 'record': {
        const fields = (object.fields as readonly { name: string; type: JsonSchema }[])
          .map((field) => ({ name: field.name, type: this.compile(field.type, namespace) }));
        return {
          fields, type: `Tuple(${fields.map((field) => `\`${field.name}\` ${columnType(field.type)}`).join(', ')})`,
          read: (cursor) => ({ kind: 'record', fields: fields.map((field) => [field.name, field.type.read(cursor)] as const) }),
        };
      }
      case 'enum': {
        const symbols = object.symbols as readonly string[];
        const values = symbols.map((name) => Buffer.from(name));
        return {
          type: `Enum${symbols.length < 128 ? 8 : 16}(${symbols.map((name, index) => `${quoteEnum(name)} = ${index}`).join(', ')})`,
          read: (cursor) => ({
            kind: 'text', value: values[cursor.integer()] ?? fail('INCORRECT_DATA', 'Avro enum index is out of range') }),
        };
      }
      case 'fixed': {
        const size = Number(object.size);
        if (logical === 'decimal') {
          return { type: `Decimal(${precision}, ${scale})`,
            read: (cursor) => ({ kind: 'decimal', value: bigEndian(cursor.take(size)), scale }) };
        }
        return { type: `FixedString(${size})`, read: (cursor) => ({ kind: 'bytes', value: cursor.take(size) }) };
      }
      case 'array': {
        const element = this.compile(object.items as JsonSchema, namespace);
        return { type: `Array(${columnType(element)})`, read: (cursor) => {
          const items: Token[] = [];
          cursor.blocks(() => items.push(element.read(cursor)));
          return { kind: 'array', items };
        } };
      }
      case 'map': {
        const value = this.compile(object.values as JsonSchema, namespace);
        return { type: `Map(String, ${columnType(value)})`, read: (cursor) => {
          const entries: (readonly [Token, Token])[] = [];
          cursor.blocks(() => entries.push([{ kind: 'text', value: cursor.bytes() }, value.read(cursor)]));
          return { kind: 'map', entries };
        } };
      }
      case 'bytes':
        if (logical !== 'decimal') break;
        return { type: `Decimal(${precision}, ${scale})`,
          read: (cursor) => ({ kind: 'decimal', value: bigEndian(cursor.bytes()), scale }) };
      case 'string':
        if (logical === 'uuid') return { ...this.primitive('string', namespace), type: 'UUID' };
        break;
      case 'int':
        if (logical === 'date') return { ...this.primitive('int', namespace), type: 'Date32' };
        break;
      case 'long':
        if (logical === 'timestamp-millis' || logical === 'timestamp-micros') {
          const digits = logical === 'timestamp-millis' ? 3 : 6;
          return { type: `DateTime64(${digits})`, read: (cursor) => ({ kind: 'ticks', value: cursor.long(), precision: digits }) };
        }
    }
    return this.primitive(kind, namespace);
  }

  private union(options: readonly JsonSchema[], namespace: string): AvroType {
    const types = options.map((option) => this.compile(option, namespace));
    const nullIndex = options.indexOf('null');
    const read = (cursor: AvroCursor): Token => {
      const type = types[cursor.integer()] ?? fail('INCORRECT_DATA', 'Avro union index is out of range');
      return type.read(cursor);
    };
    const others = types.filter((_type, index) => index !== nullIndex);
    if (others.length === 1) {
      return nullIndex < 0 ? { ...others[0]!, read } : { ...others[0]!, nullable: true, read };
    }
    return { type: others.length === 0 ? 'Nothing' : `Variant(${others.map((type) => type.type).sort().join(', ')})`, read };
  }

  private primitive(name: string, namespace: string): AvroType {
    switch (name) {
      case 'null': return { type: 'Nothing', nullable: true, read: () => NULL_TOKEN };
      case 'boolean': return { type: 'Bool', read: (cursor) => ({ kind: 'bool', value: cursor.byte() !== 0 }) };
      case 'int': return { type: 'Int32', read: (cursor) => ({ kind: 'integer', value: cursor.long() }) };
      case 'long': return { type: 'Int64', read: (cursor) => ({ kind: 'integer', value: cursor.long() }) };
      case 'float': return { type: 'Float32',
        read: (cursor) => ({ kind: 'float', value: cursor.data.readFloatLE(cursor.advance(4)) }) };
      case 'double': return { type: 'Float64',
        read: (cursor) => ({ kind: 'float', value: cursor.data.readDoubleLE(cursor.advance(8)) }) };
      case 'bytes': return { type: 'String', read: (cursor) => ({ kind: 'bytes', value: cursor.bytes() }) };
      case 'string': return { type: 'String', read: (cursor) => ({ kind: 'text', value: cursor.bytes() }) };
    }
    const type = this.named.get(name) ?? this.named.get(`${namespace}.${name}`);
    return type ?? fail('INCORRECT_DATA', `Unknown Avro type ${name}`);
  }
}

function columnType(type: AvroType): string {
  return type.nullable === true && !/^(?:Array|Map|Nothing)\b/.test(type.type) ? `Nullable(${type.type})` :
    type.type === 'Nothing' ? 'Nullable(Nothing)' : type.type;
}

function decompressor(codec: string): (data: Buffer) => Buffer {
  switch (codec) {
    case 'null': return (data) => data;
    case 'deflate': return (data) => inflateRawSync(data);
    case 'snappy': return (data) => snappyUncompress(data.subarray(0, -4));
    case 'zstandard':
    case 'zstd': return (data) => zstdDecompressSync(data);
    default: return fail('NOT_IMPLEMENTED', `Avro codec ${codec} is not supported by this server`);
  }
}

function openFile(data: Buffer): { cursor: AvroCursor; root: AvroType; decompress: (data: Buffer) => Buffer; marker: Buffer } {
  const cursor = new AvroCursor(data);
  if (data.length < 4 || cursor.take(4).toString('latin1') !== 'Obj\x01') {
    fail('INCORRECT_DATA', 'Invalid data file. Magic does not match');
  }
  const metadata = new Map<string, Buffer>();
  cursor.blocks(() => metadata.set(cursor.bytes().toString('utf8'), cursor.bytes()));
  const marker = cursor.take(16);
  const schema = metadata.get('avro.schema') ?? fail('INCORRECT_DATA', 'No schema in the Avro file');
  const root = new SchemaCompiler().compile(JSON.parse(schema.toString('utf8')) as JsonSchema);
  if (root.fields === undefined) fail('TYPE_MISMATCH', 'Root schema must be a record');
  return { cursor, root, decompress: decompressor(metadata.get('avro.codec')?.toString('utf8') ?? 'null'), marker };
}

export function avroSchema(data: Buffer): InputColumn[] {
  return openFile(data).root.fields!.map((field) => ({ name: field.name, type: columnType(field.type) }));
}

/** Reads an Avro object container file. */
export function readAvro(data: Buffer, table: InputTable): InputRow[] {
  if (data.length === 0) return [];
  const { cursor, root, decompress, marker } = openFile(data);
  const fields = root.fields!;
  const mapping = fields.map((field) => table.position(field.name));
  const allowMissing = table.settings.flag('input_format_avro_allow_missing_fields');
  table.columns.forEach((column, index) => {
    if (!mapping.includes(index) && !allowMissing) {
      fail('THERE_IS_NO_COLUMN', `Field ${column.name} not found in Avro schema. Set input_format_avro_allow_missing_fields to ignore`);
    }
  });
  const nullAsDefault = table.settings.flag('input_format_avro_null_as_default') || table.input.nullAsDefault;
  const converter = new TokenConverter(table, 'Avro');
  const rows: InputRow[] = [];
  while (!cursor.eof) {
    const count = cursor.integer();
    const block = new AvroCursor(decompress(cursor.bytes()));
    if (!cursor.take(16).equals(marker)) fail('INCORRECT_DATA', 'Avro sync marker does not match');
    for (let index = 0; index < count; index += 1) {
      const row: InputRow = {};
      fields.forEach((field, position) => {
        const token = field.type.read(block);
        const target = mapping[position];
        if (target === undefined) return;
        if (token.kind === 'null' && !nullAsDefault && !table.readers[target]!.holdsNull) {
          fail('INCORRECT_DATA', `Cannot insert Avro null into non-nullable column ${field.name}`);
        }
        table.set(row, target, converter.column(target, token));
      });
      table.finish(row);
      rows.push(row);
    }
  }
  return rows;
}

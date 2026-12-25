import type { DataType } from '../../storage/types.js';
import { encodeRowBinaryValue } from '../row-binary.js';
import type { ValueWriter } from './binary-output.js';
import { typeShape } from './format-types.js';
import { ByteSink } from './sink.js';
import { hasRow, type FormatSteps, type FormatTable } from './table.js';

function writeVarUInt(sink: ByteSink, input: number): void {
  let value = input;
  for (; value >= 128; value = Math.floor(value / 128)) sink.byte((value % 128) | 128);
  sink.byte(value);
}

function writeText(sink: ByteSink, value: string | Uint8Array): void {
  if (typeof value !== 'string') {
    writeVarUInt(sink, value.length);
    sink.bytes(value);
    return;
  }
  const { length } = value;
  // Short text is mostly ASCII: its byte length is written first and corrected when a wide character follows.
  if (length < 128) {
    sink.reserve(length * 3 + 2);
    const start = sink.position;
    sink.position = start + 1;
    sink.utf8(value);
    const size = sink.position - start - 1;
    if (size < 128) {
      sink.buffer[start] = size;
      return;
    }
    sink.position = start;
  }
  writeVarUInt(sink, Buffer.byteLength(value));
  sink.utf8(value);
}

function fixedWriter(width: number, write: (buffer: Buffer, value: never, position: number) => number): ValueWriter {
  return (sink, value) => {
    sink.reserve(width);
    sink.position = write(sink.buffer, value as never, sink.position);
  };
}

/** A writer for the RowBinary form of a type. The common types do not allocate; the others use the general encoder. */
export function rowBinaryWriter(source: string): ValueWriter {
  const shape = typeShape(source);
  switch (shape.kind) {
    case 'nullable': {
      const inner = rowBinaryWriter(shape.inner);
      return (sink, value) => {
        sink.byte(value === null ? 1 : 0);
        if (value !== null) inner(sink, value);
      };
    }
    case 'array': {
      const element = rowBinaryWriter(shape.element);
      return (sink, value) => {
        const items = value as readonly unknown[];
        writeVarUInt(sink, items.length);
        for (const item of items) element(sink, item);
      };
    }
    case 'tuple': {
      const fields = shape.fields.map((field) => rowBinaryWriter(field.type));
      return (sink, value) => fields.forEach((field, index) => field(sink, (value as readonly unknown[])[index]));
    }
    case 'scalar':
      switch (/^\w+/.exec(shape.type)?.[0]) {
        case 'String': return (sink, value) => writeText(sink, value as string | Uint8Array);
        case 'UInt8': case 'Bool': return (sink, value) => sink.byte(Number(value));
        case 'UInt16': case 'Date': return fixedWriter(2, (buffer, value: number, position) => buffer.writeUInt16LE(value, position));
        case 'UInt32': case 'DateTime': return fixedWriter(4, (buffer, value: number, position) => buffer.writeUInt32LE(value, position));
        case 'Int32': case 'Date32': return fixedWriter(4, (buffer, value: number, position) => buffer.writeInt32LE(value, position));
        case 'UInt64': return fixedWriter(8, (buffer, value: bigint, position) => buffer.writeBigUInt64LE(BigInt(value), position));
        case 'Int64': case 'DateTime64':
          return fixedWriter(8, (buffer, value: bigint, position) => buffer.writeBigInt64LE(BigInt(value), position));
        case 'Float64': return fixedWriter(8, (buffer, value: number, position) => buffer.writeDoubleLE(value, position));
      }
  }
  return (sink, value) => sink.bytes(encodeRowBinaryValue(source as DataType, value));
}

export function* writeRowBinary(sink: ByteSink, table: FormatTable, format: string): FormatSteps {
  if (format !== 'RowBinary') {
    writeVarUInt(sink, table.columns.length);
    for (const name of table.columns) writeText(sink, name);
    if (format.endsWith('AndTypes')) for (const type of table.types) writeText(sink, type);
  }
  const writers = table.types.map(rowBinaryWriter);
  for (let row = 0; row < table.rowCount || (yield* hasRow(table, row)); row += 1) {
    for (let column = 0; column < writers.length; column += 1) writers[column]!(sink, table.value(row, column));
    sink.boundary();
  }
}

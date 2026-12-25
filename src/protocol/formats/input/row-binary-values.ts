import { isUtf8 } from 'node:buffer';
import { RowBinaryIncompleteError } from '../../../error-definitions.js';
import { type DataType, dateTime64PrecisionOf, exactNumericLiteral } from '../../../storage/types.js';
import { decodeRowBinaryValue } from '../../row-binary.js';
import { typeShape } from '../format-types.js';
import type { BinaryCursor } from './binary-cursor.js';
import { fail } from './byte-reader.js';
import { scaledText } from './numbers.js';
import { storedValueConverter } from './stored-value.js';

export type BinaryValueReader = (cursor: BinaryCursor) => unknown;

function readString(cursor: BinaryCursor): string | Buffer {
  const length = cursor.varUInt();
  const from = cursor.advance(length);
  const { data, position } = cursor;
  if (length < 48) {
    let index = from;
    while (index < position && data[index]! < 128) index += 1;
    if (index === position) return data.toString('latin1', from, position);
  }
  const bytes = data.subarray(from, position);
  return isUtf8(bytes) ? data.toString('utf8', from, position) : Buffer.from(bytes);
}

function generalReader(type: string): BinaryValueReader {
  const convert = storedValueConverter(type);
  return (cursor) => {
    try {
      const { value, nextOffset } = decodeRowBinaryValue(type as DataType, cursor.data, cursor.position);
      cursor.position = nextOffset;
      return convert === undefined ? value : convert(value);
    } catch (error) {
      if (error instanceof RowBinaryIncompleteError) fail('CANNOT_READ_ALL_DATA', `Cannot read all data: ${error.message}`);
      throw error;
    }
  };
}

/** A reader of RowBinary values that are ready for an INSERT. */
export function rowBinaryReader(source: string): BinaryValueReader {
  const shape = typeShape(source);
  switch (shape.kind) {
    case 'nullable': {
      const inner = rowBinaryReader(shape.inner);
      return (cursor) => cursor.byte() === 0 ? inner(cursor) : null;
    }
    case 'array': {
      const element = rowBinaryReader(shape.element);
      return (cursor) => {
        const length = cursor.varUInt();
        if (length > 1 << 30) fail('TOO_LARGE_ARRAY_SIZE', `Too large array size: ${length}`);
        const items: unknown[] = [];
        for (let index = 0; index < length; index += 1) items.push(element(cursor));
        return items;
      };
    }
    case 'tuple': {
      const fields = shape.fields.map((field) => rowBinaryReader(field.type));
      return (cursor) => fields.map((field) => field(cursor));
    }
    case 'scalar':
      switch (/^\w+/.exec(shape.type)?.[0]) {
        case 'String': return readString;
        case 'UInt8': return (cursor) => cursor.byte();
        case 'UInt16': case 'Date': return (cursor) => cursor.data.readUInt16LE(cursor.advance(2));
        case 'UInt32': case 'DateTime': return (cursor) => cursor.data.readUInt32LE(cursor.advance(4));
        case 'Int32': case 'Date32': return (cursor) => cursor.data.readInt32LE(cursor.advance(4));
        case 'UInt64': return (cursor) => cursor.data.readBigUInt64LE(cursor.advance(8));
        case 'Int64': return (cursor) => cursor.data.readBigInt64LE(cursor.advance(8));
        case 'Float64': return (cursor) => cursor.data.readDoubleLE(cursor.advance(8));
        case 'DateTime64': {
          const precision = dateTime64PrecisionOf(shape.type as DataType) ?? 3;
          return (cursor) => exactNumericLiteral(scaledText(cursor.data.readBigInt64LE(cursor.advance(8)), precision));
        }
      }
  }
  return generalReader(source);
}

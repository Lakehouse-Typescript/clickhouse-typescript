import { aggregateColumnValueParts, decodeAggregateColumnValue } from '../aggregate-state.js';
import { isFixedStringDataType } from '../fixed-string.js';
import { isNullableDataType, type DataType } from '../types.js';
import type { StateReader, StateWriter } from './stream.js';
import { decodeByteString } from '../byte-string.js';
import { integerLayout, isFloatType, plainType } from './support.js';

/** Writes and reads one value in the states of the functions that collect values. */
export interface ElementCodec {
  write(out: StateWriter, value: unknown): void;
  read(input: StateReader): unknown;
}

/** The bytes of a value in ClickHouse's arena format. */
export function arenaBytes(type: DataType, value: unknown): Buffer {
  return Buffer.concat(aggregateColumnValueParts(type, value));
}

/** Types that the collecting functions store as plain numbers. The others become length-prefixed bytes. */
export function isPlainElement(type: DataType): boolean {
  return !isNullableDataType(type) && (integerLayout(type) !== undefined || isFloatType(type) || type.startsWith('Enum'));
}

export function numberCodec(type: DataType): ElementCodec {
  const stored = plainType(type) === 'Bool' ? 'UInt8' : type;
  const isBool = stored !== type;
  return {
    write: (out, value) => out.value(stored, isBool ? Number(value) : value),
    read: (input) => isBool ? input.u8() !== 0 : input.value(stored),
  };
}

export function arenaCodec(type: DataType): ElementCodec {
  return {
    write: (out, value) => out.string(arenaBytes(type, value)),
    read: (input) => {
      const bytes = input.string();
      return decodeAggregateColumnValue(type, bytes, 0, bytes.length).value;
    },
  };
}

/** The element format of `groupArray` and its relatives. */
export function groupArrayCodec(type: DataType): ElementCodec {
  if (isPlainElement(type) || /^(?:Date(?:Time)?$|DateTime\(|IPv4$)/.test(type)) return numberCodec(type);
  if (type === 'String' && !isFixedStringDataType(type)) {
    return {
      write: (out, value) => out.string(typeof value === 'string' ? Buffer.from(value) : value as Uint8Array),
      read: (input) => decodeByteString(input.string()),
    };
  }
  return arenaCodec(type);
}

import { decodeSingleValueState, encodeSingleValueState, singleValueStateLayout } from '../aggregate-state.js';
import type { DataType } from '../types.js';
import type { StateReader, StateWriter } from './stream.js';
import { plainType } from './support.js';

export interface SingleValue {
  has: boolean;
  key: unknown;
}

/** Reads and writes one optional value, like the state of `any`, `min` and `max`. */
export function singleValueCodec(type: DataType): {
  write(out: StateWriter, has: boolean, value: unknown): void;
  read(input: StateReader): SingleValue;
} {
  const layout = singleValueStateLayout(type) ?? singleValueStateLayout(plainType(type) === type ? type : plainType(type)) ??
    { kind: 'generic' as const, type };
  return {
    write: (out, has, value) => out.raw(encodeSingleValueState(layout, value, has)),
    read: (input) => input.decode((data, offset) => {
      const decoded = decodeSingleValueState(layout, data, offset);
      return { value: { has: decoded.hasValue, key: decoded.value }, nextOffset: offset + decoded.byteLength };
    }) as SingleValue,
  };
}

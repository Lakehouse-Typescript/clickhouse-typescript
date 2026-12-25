import { aggregateFunctionStateBinaryLength } from '../storage/aggregate-state.js';
import { IncompleteStateError } from '../error-definitions.js';
import type { DataType } from '../storage/types.js';

/** A stream that can show the bytes that it has already received. */
export interface StateSource {
  readBytes(length: number): Promise<Buffer>;
  peekBytes?(): Buffer;
}

function stateLength(type: DataType, data: Buffer, offset: number): number | IncompleteStateError {
  try {
    return aggregateFunctionStateBinaryLength(type, data, offset)!;
  } catch (error) {
    if (error instanceof IncompleteStateError) return error;
    throw error;
  }
}

/** Reads a state of an aggregate from the registry. The states carry no length, so parsing finds their end. */
export async function readRegisteredState(type: DataType, source: StateSource): Promise<Buffer> {
  let data: Buffer = Buffer.alloc(0);
  for (;;) {
    const received = source.peekBytes?.() ?? Buffer.alloc(0);
    const length = stateLength(type, data.length === 0 ? received : Buffer.concat([data, received]), 0);
    const missing = typeof length === 'number' ? length - data.length : Math.max(received.length, length.required - data.length);
    const next = await source.readBytes(missing);
    data = data.length === 0 ? Buffer.from(next) : Buffer.concat([data, next]);
    if (typeof length === 'number') return data;
  }
}

/** The length of a state inside a buffer, or the buffer length that it needs. */
export function registeredStateSize(type: DataType, data: Buffer, offset: number): { readonly length: number } | { readonly required: number } {
  const length = stateLength(type, data, offset);
  return typeof length === 'number' ? { length } : { required: length.required };
}

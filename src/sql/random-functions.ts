import { randomBytes, randomUUID } from 'node:crypto';
import { normalizeAddressValue } from '../storage/address-types.js';
import type { DataType } from '../storage/types.js';

type RandomValue = number | bigint;

export interface RandomFunctionState {
  readonly constants: Map<string, RandomValue>;
  readonly rows: WeakMap<object, Map<string, RandomValue>>;
}

const randomTypes: Readonly<Record<string, DataType>> = {
  rand: 'UInt32', rand32: 'UInt32', rand64: 'UInt64', randcanonical: 'Float64', randconstant: 'UInt32',
  generateuuidv4: 'UUID',
};

export function randomFunctionType(name: string, argumentCount: number, hasParameters: boolean): DataType | undefined {
  if (!Object.prototype.hasOwnProperty.call(randomTypes, name)) return undefined;
  if (hasParameters || argumentCount > 1) throw new Error(`${name} expects zero or one argument`);
  return randomTypes[name];
}

export function randomFunctionValue(name: string, key: string, row: object, state?: RandomFunctionState): RandomValue {
  const cache = name === 'randconstant' ? state?.constants : state?.rows.get(row);
  const existing = cache?.get(key);
  if (existing !== undefined) return existing;
  const bytes = name === 'generateuuidv4' ? undefined : randomBytes(8);
  const value = name === 'generateuuidv4' ? normalizeAddressValue('UUID', randomUUID()) :
    name === 'rand64' ? bytes!.readBigUInt64LE() :
    name === 'randcanonical' ? Number(bytes!.readBigUInt64LE() >> 11n) / 9007199254740992 : bytes!.readUInt32LE();
  if (state !== undefined) {
    if (name === 'randconstant') state.constants.set(key, value);
    else {
      const values = cache ?? new Map<string, RandomValue>();
      values.set(key, value);
      state.rows.set(row, values);
    }
  }
  return value;
}

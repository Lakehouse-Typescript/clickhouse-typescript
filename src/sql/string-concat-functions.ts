import { decodeByteString } from '../storage/byte-string.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import {
  isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const names = new Set(['concat', 'concatassumeinjective', 'concatwithseparator', 'concatwithseparatorassumeinjective', 'concat_ws']);

export function isStringConcatFunction(name: string): boolean {
  return names.has(name);
}

export function isSeparatorConcat(name: string): boolean {
  return name === 'concatwithseparator' || name === 'concatwithseparatorassumeinjective' || name === 'concat_ws';
}

export function stringConcatMode(name: string, types: readonly (DataType | undefined)[]): 'single' | 'array' | 'map' | 'tuple' | 'text' {
  if (name !== 'concat') return 'text';
  if (types.length === 1) return 'single';
  if (types.length < 2 || types.some((type) => type === undefined || type === 'Nullable(Nothing)')) return 'text';
  const known = types as readonly DataType[];
  if (known.every(isArrayDataType)) return 'array';
  if (known.every(isMapDataType)) return 'map';
  if (known.every(isTupleDataType)) return 'tuple';
  return 'text';
}

function element(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function scalar(type: DataType): DataType {
  const nested = element(type);
  return isNullableDataType(nested) ? nested.slice(9, -1) as DataType : nested;
}

export function stringConcatPart(value: unknown, type: DataType, serialize: (value: unknown, type: DataType) => Buffer): Buffer {
  const nested = scalar(type);
  if (nested === 'String' || isFixedStringDataType(nested)) {
    if (typeof value === 'string') return Buffer.from(value, 'utf8');
    if (value instanceof Uint8Array) return Buffer.from(value);
  }
  return serialize(value, type);
}

export function stringConcatFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!names.has(name)) return undefined;
  if (hasParameters) throw new Error(`${name} does not accept parameters`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (isSeparatorConcat(name) && types.length === 0 || name === 'concatassumeinjective' && types.length === 1) {
    throw new Error(`Invalid argument count for ${name}`);
  }
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (isSeparatorConcat(name) && !/^(?:String|FixedString\(\d+\))$/.test(scalar(known[0]!))) {
    throw new Error(`${name} expects a String or FixedString separator`);
  }
  let result: DataType = known.some((type) => isNullableDataType(element(type))) ? 'Nullable(String)' : 'String';
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})`;
  }
  return result;
}

export function evaluateStringConcat(
  name: string, values: readonly unknown[], types: readonly DataType[], constants: readonly boolean[],
  serialize: (value: unknown, type: DataType) => Buffer,
): string | Buffer | null {
  if (values.includes(null)) return null;
  const separated = isSeparatorConcat(name);
  if (separated && values.length === 1 || values.length === 0) return '';
  if (separated && !constants[0]) throw new Error(`${name} expects a constant separator`);
  const rawString = (index: number): Buffer => stringConcatPart(values[index], types[index]!, serialize);
  const separator = separated ? rawString(0) : Buffer.alloc(0);
  const start = separated ? 1 : 0;
  const parts: Buffer[] = [];
  for (let index = start; index < values.length; index++) {
    if (index > start && separator.length > 0) parts.push(separator);
    parts.push(rawString(index));
  }
  return decodeByteString(Buffer.concat(parts));
}

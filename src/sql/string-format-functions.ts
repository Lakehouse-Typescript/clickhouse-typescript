import { ClickHouseError } from '../error-definitions.js';
import { decodeByteString } from '../storage/byte-string.js';
import {
  isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';
import { stringConcatPart } from './string-concat-functions.js';

export function isStringFormatFunction(name: string): boolean {
  return name === 'format';
}

export function stringFormatFunctionType(
  types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (hasParameters || types.length < 2 || !constants[0]) throw new Error('format expects a constant pattern and at least one value');
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  let result: DataType = known.some((type) => isNullableDataType(isLowCardinalityDataType(type)
    ? lowCardinalityElementDataType(type) : type)) ? 'Nullable(String)' : 'String';
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})`;
  }
  return result;
}

type Token = Buffer | number;
const plans = new Map<string, readonly Token[]>();

function parsePattern(pattern: Buffer, argumentCount: number): readonly Token[] {
  const key = pattern.length <= 4096 ? `${argumentCount}:${pattern.toString('hex')}` : undefined;
  if (key !== undefined) {
    const cached = plans.get(key);
    if (cached !== undefined) return cached;
  }
  const tokens: Token[] = [];
  let literal: Buffer[] = [];
  let start = 0;
  let automatic: boolean | undefined;
  let next = 0;
  const flush = (): void => {
    if (literal.length > 0) {
      tokens.push(Buffer.concat(literal));
      literal = [];
    }
  };
  for (let index = 0; index < pattern.length;) {
    const byte = pattern[index]!;
    if (byte !== 123 && byte !== 125) { index++; continue; }
    if (index > start) literal.push(pattern.subarray(start, index));
    if (pattern[index + 1] === byte) {
      literal.push(pattern.subarray(index, index + 1));
      index += 2;
      start = index;
      continue;
    }
    if (byte === 125) throw new Error('Closing brace without an opening brace');
    flush();
    const end = pattern.indexOf(125, index + 1);
    if (end < 0) throw new Error('Unclosed opening brace');
    const plain = end === index + 1;
    if (automatic !== undefined && automatic !== plain) throw new Error('Cannot mix automatic and numbered fields');
    automatic = plain;
    let argument = 0;
    if (plain) argument = next++;
    else for (let position = index + 1; position < end; position++) {
      const digit = pattern[position]! - 48;
      if (digit < 0 || digit > 9) throw new Error('Invalid field number');
      argument = argument * 10 + digit;
      if (argument >= argumentCount) throw new Error('Field number is out of range');
    }
    if (argument >= argumentCount) throw new Error('Not enough values for the format pattern');
    tokens.push(argument);
    index = end + 1;
    start = index;
  }
  if (start < pattern.length) literal.push(pattern.subarray(start));
  flush();
  if (key !== undefined) {
    if (plans.size >= 256) plans.delete(plans.keys().next().value!);
    plans.set(key, tokens);
  }
  return tokens;
}

function badPattern(value: unknown): ClickHouseError {
  const kind = Array.isArray(value) ? 'Array' : typeof value === 'bigint' && value < 0n || typeof value === 'number' && value < 0 ? 'Int64'
    : typeof value === 'number' && !Number.isInteger(value) ? 'Float64' : 'UInt64';
  return new ClickHouseError('BAD_GET', `Bad get: has ${kind}, requested String`);
}

export function evaluateStringFormat(
  values: readonly unknown[], types: readonly DataType[], serialize: (value: unknown, type: DataType) => Buffer,
): string | Buffer | null {
  if (values.includes(null)) return null;
  const value = values[0];
  const pattern = typeof value === 'string' ? Buffer.from(value, 'utf8') : value instanceof Uint8Array ? Buffer.from(value) : undefined;
  if (pattern === undefined) throw badPattern(value);
  const tokens = parsePattern(pattern, values.length - 1);
  const parts = tokens.map((token) => typeof token === 'number'
    ? stringConcatPart(values[token + 1], types[token + 1]!, serialize) : token);
  return decodeByteString(Buffer.concat(parts));
}

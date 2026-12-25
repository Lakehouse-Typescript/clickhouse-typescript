import { decodeByteString } from '../storage/byte-string.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import {
  isDataType, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';

const names = new Set(['bitand', 'bitor', 'bitxor', 'bitwise_and', 'bitwise_or', 'bitwise_xor', 'bitnot', 'bitcount',
  'bithammingdistance', 'bitshiftleft', 'bitshiftright', 'bitrotateleft', 'bitrotateright', 'bittest', 'bittestall',
  'bittestany', 'bitpositionstoarray', 'bitslice']);

export function isBitFunction(name: string): boolean { return names.has(name); }

function unwrap(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) type = lowCardinalityElementDataType(type);
  if (isNullableDataType(type)) type = type.slice(9, -1) as DataType;
  return type === 'Bool' ? 'UInt8' : type;
}

function integerType(type: DataType): { width: number; signed: boolean } | undefined {
  const match = /^(U?Int)(8|16|32|64|128|256)$/.exec(unwrap(type));
  return match === null ? undefined : { width: Number(match[2]), signed: match[1] === 'Int' };
}

function stringType(type: DataType): boolean {
  const base = unwrap(type);
  return base === 'String' || isFixedStringDataType(base);
}

function floatWidth(type: DataType): number | undefined {
  const match = /^Float(32|64)$/.exec(unwrap(type));
  return match === null ? undefined : Number(match[1]);
}

function integerName(width: number, signed: boolean): DataType {
  return `${signed ? 'Int' : 'UInt'}${width}` as DataType;
}

export function bitFunctionType(
  name: string, types: readonly (DataType | undefined)[], hasParameters: boolean,
): DataType | undefined {
  if (!isBitFunction(name)) return undefined;
  const unary = ['bitnot', 'bitcount', 'bitpositionstoarray'].includes(name);
  const variadic = name === 'bittestall' || name === 'bittestany';
  const slice = name === 'bitslice';
  if (hasParameters || (unary ? types.length !== 1 : variadic ? types.length < 2 :
      slice ? types.length < 2 || types.length > 3 : types.length !== 2)) {
    throw new Error(`Invalid arguments for ${name}`);
  }
  if (types.some((type) => type === undefined)) return undefined;
  if (types.includes('Nullable(Nothing)')) return name === 'bitpositionstoarray' ? 'Array(UInt64)' : 'Nullable(Nothing)';
  const known = types as readonly DataType[];
  const first = unwrap(known[0]!);
  const integer = integerType(first);
  const float = floatWidth(first);
  const string = stringType(first);
  const binary = ['bitand', 'bitor', 'bitxor', 'bitwise_and', 'bitwise_or', 'bitwise_xor'].includes(name);
  const shift = name.startsWith('bitshift') || name.startsWith('bitrotate');
  const test = name.startsWith('bittest');
  let result: string;
  if (slice) {
    if (!string || known.slice(1).some((type) => integerType(type) === undefined && floatWidth(type) === undefined)) {
      throw new Error('bitSlice expects a String and numeric offsets');
    }
    result = 'String';
  } else if (name === 'bitcount') {
    if (integer === undefined && float === undefined && !string) throw new Error('Invalid bitCount argument');
    result = first === 'String' ? 'UInt64' : isFixedStringDataType(first) ? 'UInt16' :
      integer?.width === 256 ? 'UInt16' : 'UInt8';
  } else if (name === 'bitnot') {
    if (integer === undefined && float === undefined && !string) throw new Error('Invalid bitNot argument');
    result = float === undefined ? first : integerName(float, true);
  } else if (name === 'bitpositionstoarray') {
    if (integer === undefined) throw new Error('bitPositionsToArray expects an integer');
    return 'Array(UInt64)';
  } else if (test) {
    if (integer === undefined || integer.width > 64 || known.slice(1).some((type) => (integerType(type)?.width ?? 1000) > 64)) {
      throw new Error(`${name} expects integers up to 64 bits`);
    }
    result = 'UInt8';
  } else if (name === 'bithammingdistance') {
    const second = unwrap(known[1]!);
    const other = integerType(second);
    if (string) {
      if (first !== second) throw new Error('bitHammingDistance expects matching string types');
      result = first === 'String' ? 'UInt64' : 'UInt16';
    } else {
      if (integer === undefined && float === undefined || other === undefined && floatWidth(second) === undefined) {
        throw new Error('Invalid bitHammingDistance arguments');
      }
      result = integer?.width === 256 ? 'UInt16' : 'UInt8';
    }
  } else if (binary || shift) {
    const second = integerType(known[1]!);
    if (shift && name.startsWith('bitshift') && string && second !== undefined) result = first;
    else {
      if (integer === undefined || second === undefined) throw new Error(`Invalid ${name} arguments`);
      result = integerName(Math.max(integer.width, second.width), integer.signed || second.signed);
    }
  } else return undefined;
  if (known.some((type) => isNullableDataType(isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type))) {
    result = `Nullable(${result})`;
  }
  if (isLowCardinalityDataType(known[0]!)) result = `LowCardinality(${result})`;
  if (!isDataType(result)) throw new Error(`${name} cannot return ${result}`);
  return result;
}

function integer(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'boolean') return value ? 1n : 0n;
  throw new Error('Expected a numeric value');
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

function popcount(value: bigint): number {
  let count = 0;
  while (value !== 0n) { value &= value - 1n; count++; }
  return count;
}

function byteCount(value: Buffer): number {
  let count = 0;
  for (let byte of value) while (byte !== 0) { byte &= byte - 1; count++; }
  return count;
}

function floatBits(value: unknown, width: number): bigint {
  const data = Buffer.allocUnsafe(width / 8);
  if (width === 32) { data.writeFloatLE(Number(value)); return BigInt(data.readUInt32LE()); }
  data.writeDoubleLE(Number(value));
  return data.readBigUInt64LE();
}

function numericResult(value: bigint, type: DataType): number | bigint {
  const info = integerType(type)!;
  const normalized = info.signed ? BigInt.asIntN(info.width, value) : BigInt.asUintN(info.width, value);
  return info.width <= 32 ? Number(normalized) : normalized;
}

function stringShift(input: Buffer, amount: bigint, left: boolean, fixed: boolean): Buffer {
  if (amount < 0n) throw new Error('Shift positions must be non-negative');
  if (amount === 0n) return input;
  if (amount >= BigInt(input.length * 8)) return fixed ? Buffer.alloc(input.length) : Buffer.alloc(0);
  const shift = Number(amount);
  const whole = shift >>> 3;
  const remainder = shift & 7;
  const length = fixed ? input.length : left ? input.length + Math.ceil(shift / 8) : input.length - whole;
  const result = Buffer.alloc(length);
  for (let index = 0; index < input.length; index++) {
    const byte = input[index]!;
    if (left) {
      const target = length - input.length + index - whole;
      if (target >= 0 && target < length) result[target] = result[target]! | (byte << remainder & 255);
      if (remainder !== 0 && target - 1 >= 0 && target - 1 < length) result[target - 1] = result[target - 1]! | byte >> (8 - remainder);
    } else {
      const target = length - input.length + index + whole;
      if (target >= 0 && target < length) result[target] = result[target]! | byte >> remainder;
      if (remainder !== 0 && target + 1 >= 0 && target + 1 < length) result[target + 1] = result[target + 1]! | (byte << (8 - remainder) & 255);
    }
  }
  return result;
}

function bitSlice(input: Buffer, offset: bigint, length: bigint | undefined): Buffer {
  if (offset === 0n) return Buffer.alloc(0);
  const size = BigInt(input.length * 8);
  const start = offset > 0n ? offset - 1n : size + offset;
  const end = length === undefined ? size : length < 0n ? size + length : start + length;
  const from = start < 0n ? 0n : start;
  const to = end > size ? size : end;
  if (to <= from) return Buffer.alloc(0);
  const result = Buffer.alloc(Number((to - from + 7n) / 8n));
  for (let bit = 0; bit < Number(to - from); bit++) {
    const source = Number(from) + bit;
    if ((input[source >>> 3]! & (128 >>> (source & 7))) !== 0) result[bit >>> 3] = result[bit >>> 3]! | (128 >>> (bit & 7));
  }
  return result;
}

export function evaluateBitFunction(name: string, values: readonly unknown[], types: readonly DataType[], resultType: DataType): unknown {
  if (values.some((value) => value === null)) return name === 'bitpositionstoarray' ? [] : null;
  const first = unwrap(types[0]!);
  const info = integerType(first);
  const float = floatWidth(first);
  if (name === 'bitslice') return decodeByteString(bitSlice(bytes(values[0]), integer(values[1]),
    values[2] === undefined ? undefined : integer(values[2])));
  if (name === 'bitcount') {
    const count = stringType(first) ? byteCount(bytes(values[0])) : float !== undefined ? popcount(floatBits(values[0], float)) :
      popcount(BigInt.asUintN(info!.width, integer(values[0])));
    return unwrap(resultType) === 'UInt64' ? BigInt(count) : unwrap(resultType) === 'UInt16' ? count & 65535 : count;
  }
  if (name === 'bitnot') {
    if (stringType(first)) {
      const data = bytes(values[0]);
      for (let index = 0; index < data.length; index++) data[index] = data[index]! ^ 255;
      return first === 'String' ? decodeByteString(data) : data;
    }
    return numericResult(~integer(values[0]), resultType);
  }
  if (name === 'bithammingdistance') {
    if (stringType(first)) {
      const a = bytes(values[0]); const b = bytes(values[1]);
      let count = 0;
      for (let index = 0; index < Math.max(a.length, b.length); index++) count += byteCount(Buffer.from([(a[index] ?? 0) ^ (b[index] ?? 0)]));
      return first === 'String' ? BigInt(count) : count & 65535;
    }
    const other = integerType(types[1]!);
    if (((info?.width ?? 0) > 64) !== ((other?.width ?? 0) > 64)) {
      throw new Error('Unsupported data type combination in function bitHammingDistance');
    }
    const width = Math.max(64, info?.width ?? 0, other?.width ?? 0);
    const count = popcount(BigInt.asUintN(width, integer(values[0]) ^ integer(values[1])));
    return unwrap(resultType) === 'UInt8' ? count & 255 : count & 65535;
  }
  if (name === 'bitpositionstoarray') {
    const value = BigInt.asUintN(info!.width, integer(values[0]));
    const positions: bigint[] = [];
    for (let bit = 0; bit < info!.width; bit++) if ((value & (1n << BigInt(bit))) !== 0n) positions.push(BigInt(bit));
    return positions;
  }
  if (name.startsWith('bittest')) {
    const value = BigInt.asUintN(info!.width, integer(values[0]));
    const bits = values.slice(1).map((item) => {
      const position = integer(item);
      if (position < 0n || position >= BigInt(info!.width)) throw new Error('Bit position is out of bounds');
      return (value & (1n << position)) !== 0n;
    });
    return Number(name === 'bittestany' ? bits.some(Boolean) : bits.every(Boolean));
  }
  if (name.startsWith('bitshift') || name.startsWith('bitrotate')) {
    if (name.startsWith('bitshift') && (integerType(types[1]!)?.width ?? 0) > 64) {
      throw new Error(`BitShift${name.endsWith('left') ? 'Left' : 'Right'} is not implemented for big integers as second argument`);
    }
    const amount = integer(values[1]);
    const left = name.endsWith('left');
    if (stringType(first)) {
      const result = stringShift(bytes(values[0]), amount, left, isFixedStringDataType(first));
      return first === 'String' ? decodeByteString(result) : result;
    }
    const value = integer(values[0]);
    if (name.startsWith('bitshift')) {
      if (amount < 0n) throw new Error('Shift positions must be non-negative');
      if (amount >= BigInt(info!.width)) return numericResult(0n, resultType);
      const output = integerType(resultType)!;
      const promoted = output.signed ? BigInt.asIntN(output.width, value) : BigInt.asUintN(output.width, value);
      return numericResult(left ? promoted << amount : promoted >> amount, resultType);
    }
    const output = integerType(resultType)!;
    if (output.width > 64) throw new Error('Bit rotate is not implemented for big integers');
    const width = BigInt(output.width);
    const shift = ((left ? amount : -amount) % width + width) % width;
    const bits = BigInt.asUintN(output.width, value);
    return numericResult((bits << shift) | (bits >> (width - shift)), resultType);
  }
  const a = integer(values[0]); const b = integer(values[1]);
  return numericResult(name === 'bitand' || name === 'bitwise_and' ? a & b :
    name === 'bitor' || name === 'bitwise_or' ? a | b : a ^ b, resultType);
}

import { decodeByteString } from '../storage/byte-string.js';
import { decodeNativeValue, encodeNativeValue } from '../storage/codec.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { fixedStringLength, isFixedStringDataType } from '../storage/fixed-string.js';
import {
  arrayElementDataType, baseDataType, isArrayDataType, isDataType, isLowCardinalityDataType,
  isNullableDataType, lowCardinalityElementDataType, type ColumnValue, type DataType,
} from '../storage/types.js';
import { removeLowCardinalityFromType } from '../storage/low-cardinality.js';
import { parseDataType } from './parser.js';

const targets: Readonly<Record<string, DataType>> = {
  reinterpretasuint8: 'UInt8', reinterpretasuint16: 'UInt16', reinterpretasuint32: 'UInt32',
  reinterpretasuint64: 'UInt64', reinterpretasuint128: 'UInt128', reinterpretasuint256: 'UInt256',
  reinterpretasint8: 'Int8', reinterpretasint16: 'Int16',
  reinterpretasint32: 'Int32', reinterpretasint64: 'Int64', reinterpretasint128: 'Int128',
  reinterpretasint256: 'Int256', reinterpretasfloat32: 'Float32',
  reinterpretasfloat64: 'Float64', reinterpretasdate: 'Date', reinterpretasdatetime: 'DateTime',
  reinterpretasbfloat16: 'BFloat16',
  reinterpretasuuid: 'UUID', reinterpretasstring: 'String',
};

export function isReinterpretFunction(name: string): boolean {
  return name === 'reinterpret' || name === 'reinterpretasfixedstring' || Object.prototype.hasOwnProperty.call(targets, name);
}

function unwrappedType(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) type = lowCardinalityElementDataType(type);
  if (isNullableDataType(type)) type = type.slice('Nullable('.length, -1) as DataType;
  return type;
}

function numericReinterpretType(type: DataType): boolean {
  if (isArrayDataType(type)) return false;
  const base = baseDataType(type);
  return /^(?:U?Int(?:8|16|32|64|128|256|512)|Float32|Float64|BFloat16|Bool|Date|DateTime|DateTime64|UUID)$/.test(base) ||
    decimalTypeInfo(type) !== undefined;
}

function fixedByteWidth(type: DataType): number | undefined {
  if (isNullableDataType(type) || isLowCardinalityDataType(type) || isArrayDataType(type)) return undefined;
  const base = baseDataType(type);
  if (isFixedStringDataType(base)) return fixedStringLength(base);
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return decimal.width / 8;
  const integer = /^(?:U?Int)(8|16|32|64|128|256|512)$/.exec(base);
  if (integer !== null) return Number(integer[1]) / 8;
  switch (base) {
    case 'Bool': case 'Enum8': return 1;
    case 'Date': case 'Enum16': case 'BFloat16': return 2;
    case 'Float32': case 'Date32': case 'DateTime': case 'Time': case 'IPv4': return 4;
    case 'Float64': case 'DateTime64': case 'Time64': return 8;
    case 'UUID': case 'IPv6': return 16;
    default: return undefined;
  }
}

function stringType(type: DataType): boolean {
  if (isArrayDataType(type)) return false;
  const base = baseDataType(type);
  return base === 'String' || isFixedStringDataType(base);
}

export function reinterpretFunctionType(
  name: string, source: DataType | undefined, nullLiteral: boolean, argumentCount: number,
  targetName: string | undefined, hasParameters: boolean,
): DataType | undefined {
  if (!isReinterpretFunction(name)) return undefined;
  const generic = name === 'reinterpret';
  if (hasParameters || argumentCount !== (generic ? 2 : 1) || (generic && targetName === undefined)) {
    throw new Error(`${name} expects ${generic ? 'a value and a constant type name' : 'one argument'}`);
  }
  let target = generic ? parseDataType(targetName!) : targets[name];
  if (target !== undefined && (isNullableDataType(target) || isLowCardinalityDataType(target))) {
    throw new Error(`Cannot reinterpret to ${target}`);
  }
  if (nullLiteral) return 'Nullable(Nothing)';
  if (source === undefined) return undefined;
  const lowCardinality = isLowCardinalityDataType(source);
  const element = lowCardinality ? lowCardinalityElementDataType(source) : source;
  const nullable = isNullableDataType(element);
  const scalar = removeLowCardinalityFromType(unwrappedType(source));
  if (scalar === 'Nothing') return 'Nullable(Nothing)';
  if (name === 'reinterpretasfixedstring') {
    const width = fixedByteWidth(scalar);
    if (width === undefined) throw new Error(`Cannot reinterpret ${source} as FixedString`);
    const fixed = `FixedString(${width})`;
    if (!isDataType(fixed)) throw new Error(`Invalid fixed string type ${fixed}`);
    target = fixed;
  }
  if (target === undefined) throw new Error(`Unknown reinterpretation ${name}`);
  if (isArrayDataType(target)) {
    if (!stringType(scalar) || fixedByteWidth(arrayElementDataType(target)) === undefined) {
      throw new Error(`Cannot reinterpret ${source} as ${target}`);
    }
    return target;
  }
  const targetBase = baseDataType(target);
  if (targetBase === 'String') {
    const contiguous = stringType(scalar) || fixedByteWidth(scalar) !== undefined ||
      isArrayDataType(scalar) && fixedByteWidth(arrayElementDataType(scalar)) !== undefined;
    if (!contiguous) throw new Error(`Cannot reinterpret ${source} as String`);
  } else if (isFixedStringDataType(targetBase)) {
    if (fixedByteWidth(scalar) === undefined) throw new Error(`Cannot reinterpret ${source} as ${target}`);
  } else if (!numericReinterpretType(target) || (!numericReinterpretType(scalar) && !stringType(scalar))) {
    throw new Error(`Cannot reinterpret ${source} as ${target}`);
  }
  let result: string = nullable ? `Nullable(${target})` : target;
  if (lowCardinality) result = `LowCardinality(${result})`;
  if (!isDataType(result)) throw new Error(`Cannot return ${result} from ${name}`);
  return result;
}

export function evaluateReinterpretation(value: unknown, source: DataType | undefined, result: DataType | undefined): unknown {
  if (source === undefined || result === undefined) {
    if (value === null) return null;
    throw new Error('Cannot infer reinterpretation types');
  }
  const from = unwrappedType(source);
  const to = unwrappedType(result);
  if (from === 'Nothing') return null;
  if (isArrayDataType(to)) {
    const bytes = value === null ? Buffer.alloc(fixedByteWidth(from) ?? 0) : scalarBytes(from, value);
    const element = arrayElementDataType(to);
    const width = fixedByteWidth(element)!;
    if (bytes.length % width !== 0) throw new Error('Incorrect length for reinterpreted array');
    const values: ColumnValue[] = [];
    for (let offset = 0; offset < bytes.length; offset += width) {
      values.push(decodeNativeValue(element, bytes, offset).value);
    }
    return values;
  }
  if (value === null) return null;
  const base = baseDataType(to);
  if (base === 'String') {
    if (from === 'String') return value;
    if (isArrayDataType(from)) {
      const element = arrayElementDataType(from);
      if (!Array.isArray(value)) throw new Error('Expected an array for reinterpretation');
      return decodeByteString(Buffer.concat(value.map((item) => encodeNativeValue(element, item as ColumnValue))));
    }
    const bytes = scalarBytes(from, value);
    let length = bytes.length;
    while (length > 0 && bytes[length - 1] === 0) length--;
    return decodeByteString(bytes.subarray(0, length));
  }
  const width = fixedByteWidth(to);
  if (width === undefined) throw new Error(`Cannot reinterpret to ${to}`);
  const bytes = Buffer.alloc(width);
  scalarBytes(from, value).copy(bytes, 0, 0, width);
  if (isFixedStringDataType(base)) return bytes;
  return decodeNativeValue(to, bytes).value;
}

function scalarBytes(type: DataType, value: unknown): Buffer {
  if (type === 'String') {
    if (typeof value === 'string') return Buffer.from(value, 'utf8');
    if (value instanceof Uint8Array) return Buffer.from(value);
    throw new Error('Expected a String for reinterpretation');
  }
  return encodeNativeValue(type, value as ColumnValue);
}

import { ClickHouseError } from '../error-definitions.js';
import { cityHash64, combineCityHash64, intHash32, intHash64 } from '../storage/cityhash.js';
import { combineFarmFingerprint64, farmFingerprint64, farmHash64 } from '../storage/farmhash.js';
import { encodeNativeValue } from '../storage/codec.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { sipHash64, sipHash128, sipHash128Reference } from '../storage/siphash.js';
import { xxHash32, xxHash64 } from '../storage/xxhash.js';
import {
  arrayElementDataType, baseDataType, isArrayDataType, isDataType, isDynamicValue, isJsonDataType, isLowCardinalityDataType,
  isMapDataType, isNullableDataType, isTupleDataType, isVariantDataType, lowCardinalityElementDataType,
  mapKeyValueDataTypes, tupleFields, type ColumnValue, type DataType,
} from '../storage/types.js';
import { serializeHashValue } from './hash-serialization.js';

const hashNames = new Set([
  'cityhash64', 'farmhash64', 'farmfingerprint64', 'inthash32', 'inthash64', 'siphash64', 'siphash64keyed', 'siphash128',
  'siphash128keyed', 'siphash128reference', 'siphash128referencekeyed', 'xxhash32', 'xxhash64',
]);
const INT_HASH32_SALT = 0x75d9543de018bf45n;
const FILLER = 0xe28dbde7fe22e41cn;
const NULL_HASH = 0x5715f196cbea7a40c58ad2da03d9a871n;
const MASK_64 = (1n << 64n) - 1n;
type HashKey = readonly [bigint, bigint];

export function isHashFunction(name: string): boolean {
  return hashNames.has(name);
}

function isKeyed(name: string): boolean { return name.endsWith('keyed'); }
function isWide(name: string): boolean { return name.includes('128'); }
function isIntegerHash(name: string): boolean { return name.startsWith('inthash'); }

function unwrap(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

function nullableInner(type: DataType): DataType {
  return isNullableDataType(type) ? type.slice('Nullable('.length, -1) as DataType : type;
}

function isIntegerHashType(type: DataType): boolean {
  const base = baseDataType(type);
  const decimal = decimalTypeInfo(type);
  return /^(?:U?Int(?:8|16|32|64)|Date|Date32|DateTime|Bool|IPv4)$/.test(base) ||
    decimal !== undefined && decimal.width <= 64;
}

function validKeyType(type: DataType): boolean {
  if (!isTupleDataType(type) || type === 'Tuple()') return false;
  const fields = tupleFields(type);
  return fields.length === 2 && fields.every((field) => field.type === 'UInt64');
}

export function hashFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!isHashFunction(name)) return undefined;
  if (hasParameters || isIntegerHash(name) && types.length !== 1) throw new Error(`${name} has invalid arguments`);
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (known.some((type) => nullableInner(unwrap(type)) === 'Nothing')) return 'Nullable(Nothing)';
  if (isKeyed(name) && known.length > 0 && !validKeyType(unwrap(known[0]!))) {
    throw new ClickHouseError('BAD_ARGUMENTS', 'The key must be of type Tuple(UInt64, UInt64)');
  }
  if (isIntegerHash(name) && nullableInner(unwrap(known[0]!)) !== 'Dynamic' &&
      !isIntegerHashType(nullableInner(unwrap(known[0]!)))) {
    throw new Error(`${name} expects an integer argument`);
  }
  let result: string = isWide(name) ? 'FixedString(16)' :
    name === 'inthash32' || name === 'xxhash32' ? 'UInt32' : 'UInt64';
  if (known.some((type) => isNullableDataType(unwrap(type)) || unwrap(type) === 'Dynamic')) result = `Nullable(${result})`;
  if (known.some(isLowCardinalityDataType) &&
      known.every((type, index) => isLowCardinalityDataType(type) || constants[index])) {
    result = `LowCardinality(${result})`;
  }
  if (!isDataType(result)) throw new Error(`Invalid hash result type ${result}`);
  return result;
}

export function evaluateHashFunction(name: string, values: readonly unknown[], types: readonly (DataType | undefined)[]): unknown {
  if (types.some((type) => type === undefined)) throw new Error(`${name} cannot infer argument types`);
  const known = [...types] as DataType[];
  const resolved = [...values];
  for (let index = 0; index < known.length; index++) {
    const type = unwrap(known[index]!);
    const value = resolved[index];
    if (type === 'Dynamic') {
      if (value === null || isDynamicValue(value) && value.type === 'Nothing') return null;
      if (!isDynamicValue(value)) throw new Error('Expected a typed Dynamic hash value');
      known[index] = value.type as DataType;
      resolved[index] = value.value;
    } else if (value === null && !isVariantDataType(type)) return null;
  }
  if (isIntegerHash(name)) {
    const type = nullableInner(unwrap(known[0]!));
    if (!isIntegerHashType(type)) throw new Error(`${name} expects an integer argument`);
    const value = integerValue(type, resolved[0]);
    return name === 'inthash32' ? intHash32(value, INT_HASH32_SALT) : intHash64(value);
  }
  let key: HashKey = [0n, 0n];
  let start = 0;
  if (isKeyed(name) && resolved.length > 0) {
    const pair = resolved[0];
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error(`${name} expects a two-element key`);
    key = [BigInt(pair[0] as bigint), BigInt(pair[1] as bigint)];
    start = 1;
  }
  let hash: bigint | undefined;
  for (let index = start; index < resolved.length; index++) {
    hash = appendValue(name, key, hash, known[index]!, resolved[index]);
  }
  hash ??= FILLER;
  return isWide(name) ? hashBytes(hash, 16) : name === 'xxhash32' ? Number(hash & 0xffffffffn) : hash;
}

function integerValue(type: DataType, value: unknown): bigint {
  if (baseDataType(type) === 'IPv4') return BigInt(encodeNativeValue(type, value as ColumnValue).readUInt32LE());
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Expected an integer hash value');
}

function appendValue(name: string, key: HashKey, hash: bigint | undefined, type: DataType, value: unknown): bigint {
  type = unwrap(type);
  if (isArrayDataType(type) || isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Expected an array hash value');
    const sizeHash = isWide(name) || name === 'xxhash32' ? BigInt(intHash32(BigInt(value.length), INT_HASH32_SALT)) :
      intHash64(BigInt(value.length));
    hash = hash === undefined ? sizeHash : combine(name, key, hash, sizeHash);
    if (isArrayDataType(type)) {
      const element = arrayElementDataType(type);
      for (const item of value) hash = combine(name, key, hash, appendValue(name, key, undefined, element, item));
    } else {
      const [keyType, valueType] = mapKeyValueDataTypes(type);
      for (const entry of value) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Expected a map entry');
        let element = appendValue(name, key, undefined, keyType, entry[0]);
        element = appendValue(name, key, element, valueType, entry[1]);
        hash = combine(name, key, hash, element);
      }
    }
    return hash;
  }
  if (isTupleDataType(type)) {
    if (type === 'Tuple()') return hash ?? FILLER;
    if (!Array.isArray(value)) throw new Error('Expected a tuple hash value');
    const fields = tupleFields(type);
    for (let index = 0; index < fields.length; index++) {
      hash = appendValue(name, key, hash, fields[index]!.type, value[index]);
    }
    return hash ?? FILLER;
  }
  const part = valueHash(name, key, type, value);
  return hash === undefined ? part : combine(name, key, hash, part);
}

function valueHash(name: string, key: HashKey, type: DataType, value: unknown): bigint {
  if (isNullableDataType(type)) {
    if (value === null) {
      const nullHash = isWide(name) ? NULL_HASH : name === 'xxhash32' ? NULL_HASH & 0xffffffffn : NULL_HASH & MASK_64;
      return isKeyed(name) ? combine(name, key, nullHash, 0n) : nullHash;
    }
    return valueHash(name, key, nullableInner(type), value);
  }
  if (type === 'Nothing') return 0n;
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) {
    return hashData(name, key, serializeHashValue(type, value));
  }
  const base = baseDataType(type);
  let bytes: Buffer;
  if (base === 'String') {
    if (typeof value === 'string') bytes = Buffer.from(value, 'utf8');
    else if (value instanceof Uint8Array) bytes = Buffer.from(value);
    else throw new Error('Expected a string hash value');
  } else {
    bytes = encodeNativeValue(type, value as ColumnValue);
  }
  if ((name === 'cityhash64' || name === 'farmhash64' || name === 'farmfingerprint64') &&
      /^(?:U?Int(?:8|16|32|64)|Float32|Float64|Bool|Date|Date32|DateTime|IPv4|Enum8|Enum16)$/.test(base)) {
    let word = 0n;
    for (let index = bytes.length - 1; index >= 0; index--) word = (word << 8n) | BigInt(bytes[index]!);
    return intHash64(word);
  }
  return hashData(name, key, bytes);
}

function hashBytes(hash: bigint, width: 8 | 16): Buffer {
  const bytes = Buffer.allocUnsafe(width);
  bytes.writeBigUInt64LE(hash & MASK_64, 0);
  if (width === 16) bytes.writeBigUInt64LE(hash >> 64n, 8);
  return bytes;
}

function bytesHash(bytes: Buffer): bigint {
  return bytes.readBigUInt64LE(0) | (bytes.readBigUInt64LE(8) << 64n);
}

function hashData(name: string, key: HashKey, bytes: Buffer): bigint {
  if (name === 'cityhash64') return cityHash64(bytes);
  if (name === 'farmhash64') return farmHash64(bytes);
  if (name === 'farmfingerprint64') return farmFingerprint64(bytes);
  if (name === 'xxhash32') return BigInt(xxHash32(bytes));
  if (name === 'xxhash64') return xxHash64(bytes);
  if (!isWide(name)) return sipHash64(bytes, key[0], key[1]);
  const hash = name.includes('reference') ? sipHash128Reference(bytes, key[0], key[1]) : sipHash128(bytes, key[0], key[1]);
  return bytesHash(hash);
}

function combine(name: string, key: HashKey, left: bigint, right: bigint): bigint {
  if (name === 'farmfingerprint64') return combineFarmFingerprint64(left, right);
  if (name === 'cityhash64' || name === 'farmhash64' || name === 'xxhash64') return combineCityHash64(left, right);
  if (name === 'xxhash32') return BigInt((intHash32(left, INT_HASH32_SALT) ^ Number(right)) >>> 0);
  const width = isWide(name) ? 16 : 8;
  return hashData(name, key, Buffer.concat([hashBytes(left, width), hashBytes(right, width)]));
}

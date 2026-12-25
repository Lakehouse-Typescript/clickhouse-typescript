import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { ClickHouseError } from '../../error-definitions.js';
import { blake3 } from '../../storage/blake3.js';
import { combineCityHash64 } from '../../storage/cityhash.js';
import { encodeNativeValue } from '../../storage/codec.js';
import { jumpConsistentHash, kostikConsistentHash } from '../../storage/consistent-hash.js';
import { crc32Plain, crc64Plain, weakHash32 } from '../../storage/crc.js';
import { keccak256 } from '../../storage/keccak.js';
import { md4 } from '../../storage/md4.js';
import { metroHash64 } from '../../storage/metrohash.js';
import { mix64, murmurHash2x32, murmurHash2x64, murmurHash3x32, murmurHash3x128 } from '../../storage/murmurhash.js';
import { sparseGramTokens } from '../../storage/text-tokenizer.js';
import {
  arrayElementDataType, isArrayDataType, isDynamicValue, isJsonDataType, isLowCardinalityDataType, isMapDataType,
  isNullableDataType, isTupleDataType, isVariantDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, tupleFields,
  type ColumnValue, type DataType,
} from '../../storage/types.js';
import { add64, high, multiply64, rotateLeft64, splitBigInt, wordsToBigInt } from '../../storage/word64.js';
import { wyHash64 } from '../../storage/wyhash.js';
import { xxHash64 } from '../../storage/xxhash.js';
import { xxh3, xxh3Wide } from '../../storage/xxh3.js';
import { serializeHashValue } from '../hash-serialization.js';
import { illegalType, type ScalarFunction } from './registry.js';
import {
  bytesOf, integerType, isStringLike, plainBigInt, requireInteger, stringFromBytes,
} from './support.js';

type Hash = bigint | number;
/** Hashes a value, and combines it with the hash of the values before it. */
type ValueHasher = (value: unknown, previous: Hash | undefined) => Hash;

interface HashAlgorithm {
  readonly name: string;
  readonly type: DataType;
  readonly bytes: (data: Buffer) => Hash;
  readonly combine: (left: Hash, right: Hash) => Hash;
  /** Hashes numbers of up to 64 bits as integers instead of bytes. */
  readonly number?: (type: DataType) => ((value: unknown) => Hash) | undefined;
  /** Turns the hash into a value of the result type. */
  readonly result?: (hash: Hash) => unknown;
}

const SALT_LOW = 0xe018bf45 | 0;
const SALT_HIGH = 0x75d9543d;
const EMPTY_HASH = 0xe28dbde7fe22e41cn;
const NULL_HASH = 0x5715f196cbea7a40c58ad2da03d9a871n;

/** ClickHouse's intHash64: the MurmurHash 3 finalizer of the salted value. */
function mixInteger64(value: bigint): bigint {
  const low = splitBigInt(value) ^ 0xae6da887;
  const mixed = mix64(low, high ^ 0x4cf2d2ba);
  return wordsToBigInt(mixed, high);
}

/** ClickHouse's intHash32 with the salt that the hash functions use, for a value of up to 32 bits. */
function mixInteger32(value: number): number {
  let low = value ^ SALT_LOW;
  let upper = SALT_HIGH;
  low = add64(~low, ~upper, low << 18, upper << 18 | low >>> 14);
  upper = high;
  low ^= rotateLeft64(low, upper, 33);
  low = multiply64(low, upper ^ high, 21, 0);
  upper = high;
  low ^= rotateLeft64(low, upper, 53);
  upper ^= high;
  low = add64(low, upper, low << 6, upper << 6 | low >>> 26);
  return (low ^ rotateLeft64(low, high, 42)) >>> 0;
}

const pairBytes = Buffer.alloc(32);

/** Hashes the bytes of both hashes, like ClickHouse's combineHashesFunc. */
function hashPair64(hash: (data: Buffer) => Hash): (left: Hash, right: Hash) => Hash {
  const pair = pairBytes.subarray(0, 16);
  return (left, right) => {
    pair.writeBigUInt64LE(left as bigint, 0);
    pair.writeBigUInt64LE(right as bigint, 8);
    return hash(pair);
  };
}

function writeWide(value: bigint, offset: number): void {
  pairBytes.writeBigUInt64LE(BigInt.asUintN(64, value), offset);
  pairBytes.writeBigUInt64LE(value >> 64n, offset + 8);
}

function hashPair128(hash: (data: Buffer) => Hash): (left: Hash, right: Hash) => Hash {
  return (left, right) => {
    writeWide(left as bigint, 0);
    writeWide(right as bigint, 16);
    return hash(pairBytes);
  };
}

const combine32 = (left: Hash, right: Hash): Hash => (mixInteger32(left as number) ^ (right as number)) >>> 0;
const combine64 = (left: Hash, right: Hash): Hash => mixInteger64(left as bigint) ^ (right as bigint);
const combineCity = (left: Hash, right: Hash): Hash => combineCityHash64(left as bigint, right as bigint);

function notCombinable(name: string): () => never {
  return () => {
    throw new ClickHouseError('NOT_IMPLEMENTED', `${name} hash is not combineable for multiple arguments`);
  };
}

const halfMd5 = (data: Buffer): bigint => createHash('md5').update(data).digest().readBigUInt64BE(0);
const wideMurmur = (data: Buffer): bigint => {
  const [low, upper] = murmurHash3x128(data);
  return upper << 64n | low;
};

function javaBytes(data: Uint8Array): number {
  let hash = 0;
  for (let index = 0; index < data.length; index += 1) hash = Math.imul(hash, 31) + (data[index]! << 24 >> 24) | 0;
  return hash;
}

function javaText(data: Uint8Array): number {
  if (data.length % 2 !== 0) {
    throw new ClickHouseError('BAD_ARGUMENTS', 'Arguments for javaHashUTF16LE must be in the form of UTF-16');
  }
  let hash = 0;
  const start = data[0] === 0xff && data[1] === 0xfe ? 2 : 0;
  for (let index = start; index < data.length; index += 2) hash = Math.imul(hash, 31) + (data[index]! | data[index + 1]! << 8) | 0;
  return hash;
}

/** Java hashes integers like Integer.hashCode and Long.hashCode. Java has no unsigned integers. */
function javaNumber(type: DataType): ((value: unknown) => Hash) | undefined {
  const layout = integerType(type);
  if (layout?.signed === true && layout.bits <= 32) return (value) => value as number;
  if (layout?.signed === true && layout.bits === 64) {
    return (value) => {
      const low = splitBigInt(plainBigInt(value));
      return low ^ high;
    };
  }
  if (type === 'Date32' || type.startsWith('Enum')) {
    const encode = leafEncoder(type);
    return (value) => { const bytes = encode(value); return bytes.readIntLE(0, bytes.length); };
  }
  if (layout !== undefined && layout.bits <= 64 || type === 'Date' || /^DateTime\b/.test(type)) {
    return () => { throw new ClickHouseError('NOT_IMPLEMENTED', 'Unsigned types are not supported'); };
  }
  return undefined;
}

const POD_TYPE = /^(?:U?Int(?:8|16|32|64)|Float32|Float64|Bool|Date|Date32|IPv4)$|^(?:DateTime|Enum8|Enum16)\b/;

function integerNumber(type: DataType): ((value: unknown) => Hash) | undefined {
  if (!POD_TYPE.test(type)) return undefined;
  const encode = leafEncoder(type);
  return (value) => {
    const bytes = encode(value);
    let word = 0n;
    for (let index = bytes.length - 1; index >= 0; index -= 1) word = word << 8n | BigInt(bytes[index]!);
    return mixInteger64(word);
  };
}

const signed = (hash: Hash): number => Number(BigInt.asIntN(32, BigInt(hash)));
const FIXED_16 = 'FixedString(16)' as DataType;

const ALGORITHMS: readonly HashAlgorithm[] = [
  { name: 'halfMD5', type: 'UInt64', bytes: halfMd5, combine: hashPair64(halfMd5) },
  { name: 'metroHash64', type: 'UInt64', bytes: metroHash64, combine: combineCity, number: integerNumber },
  { name: 'murmurHash2_32', type: 'UInt32', bytes: (data) => murmurHash2x32(data), combine: combine32 },
  { name: 'murmurHash2_64', type: 'UInt64', bytes: (data) => murmurHash2x64(data), combine: combine64 },
  { name: 'gccMurmurHash', type: 'UInt64', bytes: (data) => murmurHash2x64(data, 0xc70f6907), combine: combine64 },
  { name: 'kafkaMurmurHash', type: 'UInt32', bytes: (data) => murmurHash2x32(data, 0x9747b28c) & 0x7fffffff, combine: combine32 },
  { name: 'murmurHash3_32', type: 'UInt32', bytes: (data) => murmurHash3x32(data), combine: combine32 },
  {
    name: 'murmurHash3_64', type: 'UInt64', combine: combine64,
    bytes: (data) => { const [low, upper] = murmurHash3x128(data); return low ^ upper; },
  },
  {
    name: 'murmurHash3_128', type: FIXED_16, bytes: wideMurmur, combine: hashPair128(wideMurmur),
    result: (hash) => {
      const bytes = Buffer.allocUnsafe(16);
      bytes.writeBigUInt64LE(BigInt.asUintN(64, hash as bigint), 0);
      bytes.writeBigUInt64LE((hash as bigint) >> 64n, 8);
      return stringFromBytes(bytes);
    },
  },
  { name: 'xxh3', type: 'UInt64', bytes: xxh3, combine: combineCity },
  { name: 'xxh3_128', type: 'UInt128', bytes: xxh3Wide, combine: hashPair128(xxh3Wide) },
  { name: 'wyHash64', type: 'UInt64', bytes: wyHash64, combine: hashPair64(wyHash64) },
  { name: 'javaHash', type: 'Int32', bytes: javaBytes, combine: notCombinable('Java'), number: javaNumber, result: signed },
  { name: 'javaHashUTF16LE', type: 'Int32', bytes: javaText, combine: notCombinable('Java'), result: signed },
  { name: 'hiveHash', type: 'Int32', bytes: (data) => javaBytes(data) & 0x7fffffff, combine: notCombinable('Hive'), result: signed },
];

/** Prepares the native little-endian bytes of a value. The buffer is only valid until the next call. */
function leafEncoder(type: DataType): (value: unknown) => Buffer {
  if (isStringLike(type)) return bytesOf;
  const layout = integerType(type);
  if (layout !== undefined && layout.bits <= 64) {
    const width = layout.bits / 8;
    const bytes = Buffer.alloc(width);
    if (width === 8) return (value) => { bytes.writeBigInt64LE(BigInt.asIntN(64, plainBigInt(value))); return bytes; };
    return (value) => {
      let word = Number(value);
      for (let index = 0; index < width; index += 1, word >>= 8) bytes[index] = word;
      return bytes;
    };
  }
  return (value) => encodeNativeValue(type, value as ColumnValue);
}

function hashConstant(value: bigint, algorithm: HashAlgorithm): Hash {
  if (algorithm.type === 'UInt128' || algorithm.type === FIXED_16) return value;
  return algorithm.type === 'UInt64' ? BigInt.asUintN(64, value) : Number(BigInt.asUintN(32, value));
}

function leafHasher(algorithm: HashAlgorithm, type: DataType): (value: unknown) => Hash {
  if (isNullableDataType(type)) {
    const inner = leafHasher(algorithm, type.slice('Nullable('.length, -1) as DataType);
    const missing = hashConstant(NULL_HASH, algorithm);
    return (value) => value === null ? missing : inner(value);
  }
  if (type === 'Nothing') {
    const zero = hashConstant(0n, algorithm);
    return () => zero;
  }
  if (type === 'Dynamic' || isVariantDataType(type) || isJsonDataType(type)) {
    return (value) => algorithm.bytes(serializeHashValue(type, value));
  }
  const number = algorithm.number?.(type);
  if (number !== undefined) return number;
  const encode = leafEncoder(type);
  return (value) => algorithm.bytes(encode(value));
}

function valueHasher(algorithm: HashAlgorithm, declared: DataType): ValueHasher {
  const type = isLowCardinalityDataType(declared) ? lowCardinalityElementDataType(declared) as DataType : declared;
  const { combine } = algorithm;
  if (isArrayDataType(type) || isMapDataType(type)) {
    let item: ValueHasher;
    if (isArrayDataType(type)) item = valueHasher(algorithm, arrayElementDataType(type));
    else {
      const [key, value] = mapKeyValueDataTypes(type).map((part) => valueHasher(algorithm, part)) as [ValueHasher, ValueHasher];
      item = (entry) => value((entry as readonly unknown[])[1], key((entry as readonly unknown[])[0], undefined));
    }
    const sizeHash: (size: number) => Hash = algorithm.type === 'UInt64'
      ? (size) => mixInteger64(BigInt(size))
      : algorithm.type === 'UInt128' || algorithm.type === FIXED_16 ? (size) => BigInt(mixInteger32(size)) : mixInteger32;
    return (value, previous) => {
      const items = value as readonly unknown[];
      let hash = sizeHash(items.length);
      if (previous !== undefined) hash = combine(previous, hash);
      for (const element of items) hash = combine(hash, item(element, undefined));
      return hash;
    };
  }
  if (isTupleDataType(type)) {
    const empty = hashConstant(EMPTY_HASH, algorithm);
    if (type === 'Tuple()') return (_value, previous) => previous ?? empty;
    const fields = tupleFields(type).map((field) => valueHasher(algorithm, field.type));
    return (value, previous) => {
      let hash = previous;
      for (let index = 0; index < fields.length; index += 1) hash = fields[index]!((value as readonly unknown[])[index], hash);
      return hash!;
    };
  }
  const leaf = leafHasher(algorithm, type);
  return (value, previous) => previous === undefined ? leaf(value) : combine(previous, leaf(value));
}

/** A hash of any number of arguments of any type. */
function anyHash(algorithm: HashAlgorithm): ScalarFunction {
  const nothing = 'Nullable(Nothing)' as DataType;
  const finish = algorithm.result ?? ((hash: Hash): unknown => hash);
  return {
    name: algorithm.name,
    arguments: [0, Infinity],
    nulls: 'custom',
    result(args) {
      if (args.some((argument) => argument.type === nothing)) return nothing;
      const missing = args.some((argument) => isNullableDataType(argument.type) || argument.type === 'Dynamic');
      return missing ? `Nullable(${algorithm.type})` as DataType : algorithm.type;
    },
    prepare(args) {
      if (args.some((argument) => argument.type === nothing)) return () => null;
      const hashers = args.map((argument): ValueHasher => {
        if (argument.type === 'Dynamic') {
          const byType = new Map<string, ValueHasher>();
          return (value, previous) => {
            if (!isDynamicValue(value)) throw new ClickHouseError('ILLEGAL_COLUMN', 'Expected a Dynamic value');
            let hasher = byType.get(value.type);
            if (hasher === undefined) byType.set(value.type, hasher = valueHasher(algorithm, value.type as DataType));
            return hasher(value.value, previous);
          };
        }
        return valueHasher(algorithm, argument.type);
      });
      const optional = args.map((argument) => isNullableDataType(argument.type) || argument.type === 'Dynamic');
      const checked = optional.includes(true);
      const empty = hashConstant(EMPTY_HASH, algorithm);
      return (values) => {
        if (checked) {
          for (let index = 0; index < values.length; index += 1) {
            const value = values[index];
            if (optional[index] && (value === null || isDynamicValue(value) && value.type === 'Nothing')) return null;
          }
        }
        let hash: Hash | undefined;
        for (let index = 0; index < hashers.length; index += 1) hash = hashers[index]!(values[index], hash);
        return finish(hash ?? empty);
      };
    },
  };
}

/** A hash of the bytes of one String, FixedString or, for most digests, IPv6. */
function stringHash(
  name: string, type: DataType, hash: (data: Buffer) => unknown, acceptsAddress = true,
): ScalarFunction {
  return {
    name,
    arguments: 1,
    result(args, context) {
      const argument = args[0]!;
      if (!isStringLike(argument.type) && !(acceptsAddress && argument.type === 'IPv6')) {
        throw illegalType(context, argument.declaredType);
      }
      return type;
    },
    prepare(args) {
      const encode = leafEncoder(args[0]!.type);
      return (values) => hash(encode(values[0]));
    },
  };
}

const digest = (bytes: Buffer): string | Uint8Array => stringFromBytes(bytes);

const xxHash64Spark: ScalarFunction = {
  name: 'xxHash64Spark',
  arguments: 1,
  nulls: 'custom',
  result(args) {
    const { type } = args[0]!;
    if (type !== 'String' && type !== 'Nullable(String)' && type !== 'Nullable(Nothing)') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${args[0]!.declaredType} of argument of function xxHash64Spark. Must be String or NULL`);
    }
    return 'Int64';
  },
  // Spark starts with seed 42 and leaves the hash unchanged for NULL.
  prepare: () => ([value]) => value === null ? 42n : BigInt.asIntN(64, xxHash64(bytesOf(value), 42n)),
};

function consistentHash(
  name: string, type: DataType, maximum: number, hash: (key: bigint, buckets: number) => number,
): ScalarFunction {
  return {
    name,
    arguments: 2,
    constants: [1],
    result([key, buckets]) {
      const layout = integerType(key!.type);
      if (layout === undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal type ${key!.declaredType} of the first argument of function ${name}`);
      }
      if (layout.bits > 64) {
        throw new ClickHouseError('BAD_ARGUMENTS', `Function ${name} accepts 64-bit integers at most, got ${key!.declaredType}`);
      }
      const count = integerType(buckets!.type);
      if (count === undefined || count.bits > 64) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `The second argument of function ${name} (number of buckets) ` +
          `must be a native integer (up to 64-bit), got ${buckets!.declaredType}`);
      }
      return type;
    },
    prepare(args) {
      const count = plainBigInt(args[1]!.value);
      if (count <= 0n) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `The second argument of function ${name} (number of buckets) must be positive number`);
      }
      if (count > maximum) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `The value of the second argument of function ${name} (number of buckets) must not be greater than ${maximum}`);
      }
      const buckets = Number(count);
      return ([key]) => hash(plainBigInt(key), buckets);
    },
  };
}

/** The weak hash of every n-gram that sparseGrams returns. */
function sparseGramHashes(name: string, utf8: boolean): ScalarFunction {
  return {
    name,
    arguments: [1, 4],
    constants: [1, 2, 3],
    result(args, context) {
      if (args[0]!.type !== 'String') throw illegalType(context, args[0]!.declaredType, 0, 'String');
      for (let index = 1; index < args.length; index += 1) {
        if (requireInteger(args, index, context).bits > 64) {
          throw illegalType(context, args[index]!.declaredType, index, 'const Number');
        }
      }
      return 'Array(UInt32)' as DataType;
    },
    prepare(args) {
      const [minimum = 3n, maximum = 100n, cutoff] = args.slice(1).map((argument) => plainBigInt(argument.value));
      if (minimum < 3n) throw new ClickHouseError('BAD_ARGUMENTS', "Argument 'min_ngram_length' must be greater or equal to 3");
      if (maximum < minimum) {
        throw new ClickHouseError('BAD_ARGUMENTS', "Argument 'max_ngram_length' must be greater or equal to 'min_ngram_length'");
      }
      if (cutoff !== undefined && (cutoff < minimum || cutoff > maximum)) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          "Argument 'min_cutoff_length' must be between 'min_ngram_length' and 'max_ngram_length'");
      }
      const limits = [minimum, maximum].map(Number) as [number, number];
      const least = cutoff === undefined ? undefined : Number(cutoff);
      return ([value]) => sparseGramTokens(bytesOf(value), limits[0], limits[1], least, utf8).map((gram) => weakHash32(gram));
    },
  };
}

export const HASH_FUNCTIONS: readonly ScalarFunction[] = [
  ...ALGORITHMS.map(anyHash),
  stringHash('BLAKE3', 'FixedString(32)' as DataType, (data) => digest(blake3(data))),
  stringHash('MD4', FIXED_16, (data) => digest(md4(data))),
  stringHash('SHA512_256', 'FixedString(32)' as DataType, (data) => digest(createHash('sha512-256').update(data).digest())),
  stringHash('keccak256', 'FixedString(32)' as DataType, (data) => digest(keccak256(data))),
  stringHash('CRC32', 'UInt32', (data) => crc32(data), false),
  stringHash('CRC32IEEE', 'UInt32', crc32Plain, false),
  stringHash('CRC64', 'UInt64', crc64Plain, false),
  xxHash64Spark,
  consistentHash('jumpConsistentHash', 'Int32', 0x7fff_ffff, jumpConsistentHash),
  consistentHash('kostikConsistentHash', 'UInt16', 32_768, kostikConsistentHash),
  sparseGramHashes('sparseGramsHashes', false),
  sparseGramHashes('sparseGramsHashesUTF8', true),
];

import { randomBytes } from 'node:crypto';
import { bfloat16Value } from '../storage/bfloat16.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { enumTypeInfo } from '../storage/enums.js';
import { fixedStringLength, isFixedStringDataType } from '../storage/fixed-string.js';
import { parseJsonDataTypeOptions, setJsonPathValue, type JsonObject, type JsonValue } from '../storage/json-data.js';
import { time64PrecisionOf } from '../storage/time-value.js';
import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, DynamicValue, isAggregateFunctionDataType,
  dayNumberToDate, secondNumberToDateTime,
  isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isSimpleAggregateFunctionDataType,
  isTupleDataType, isVariantDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, normalizeValue,
  simpleAggregateFunctionInfo, tupleFields, variantDataTypes, type ColumnDefinition, type ColumnValue, type DataType,
} from '../storage/types.js';

const MASK64 = (1n << 64n) - 1n;
const MASK128 = (1n << 128n) - 1n;
const MULTIPLIER = (2549297995355413924n << 64n) | 4865540595714422341n;
const INCREMENT = (6364136223846793005n << 64n) | 1442695040888963407n;
const MAX_BLOCK_VALUES = 4_000_000;
const MAX_BLOCK_BYTES = 64 * 1024 * 1024;

function rotateLeft(value: bigint, bits: number): bigint {
  return ((value << BigInt(bits)) | (value >> BigInt(64 - bits))) & MASK64;
}

export class Pcg64 {
  private state: bigint;

  constructor(seed: bigint, readonly storageSeed = 0n) {
    this.state = ((seed + INCREMENT) * MULTIPLIER + INCREMENT) & MASK128;
  }

  next(): bigint {
    this.state = (this.state * MULTIPLIER + INCREMENT) & MASK128;
    const mixed = (this.state >> 64n) ^ (this.state & MASK64);
    const rotation = Number(this.state >> 122n);
    return ((mixed >> BigInt(rotation)) | (mixed << BigInt((64 - rotation) & 63))) & MASK64;
  }

  below(limit: number): number {
    return Number(this.next() % BigInt(limit));
  }
}

function sipHash64(bytes: Buffer): bigint {
  let a = 0x736f6d6570736575n;
  let b = 0x646f72616e646f6dn;
  let c = 0x6c7967656e657261n;
  let d = 0x7465646279746573n;
  const round = () => {
    a = (a + b) & MASK64; b = rotateLeft(b, 13) ^ a; a = rotateLeft(a, 32);
    c = (c + d) & MASK64; d = rotateLeft(d, 16) ^ c;
    a = (a + d) & MASK64; d = rotateLeft(d, 21) ^ a;
    c = (c + b) & MASK64; b = rotateLeft(b, 17) ^ c; c = rotateLeft(c, 32);
  };
  const absorb = (word: bigint) => { d ^= word; round(); round(); a ^= word; };
  let offset = 0;
  for (; offset + 8 <= bytes.length; offset += 8) absorb(bytes.readBigUInt64LE(offset));
  let last = BigInt(bytes.length & 255) << 56n;
  for (let i = offset; i < bytes.length; i++) last |= BigInt(bytes[i]!) << BigInt((i - offset) * 8);
  absorb(last);
  c ^= 255n;
  for (let i = 0; i < 4; i++) round();
  return a ^ b ^ c ^ d;
}

export function randomSeed(): bigint {
  return randomBytes(8).readBigUInt64LE();
}

export function randomTableStream(seed?: bigint): Pcg64 {
  let storageSeed = seed ?? randomSeed();
  if (seed !== undefined) {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeBigUInt64LE(seed);
    storageSeed = sipHash64(bytes);
  }
  return new Pcg64(new Pcg64(storageSeed).next(), storageSeed);
}

function deriveSeed(seed: bigint, salt: number | string): bigint {
  const prefix = Buffer.allocUnsafe(8);
  prefix.writeBigUInt64LE(seed);
  const suffix = typeof salt === 'string' ? Buffer.from(salt) : Buffer.allocUnsafe(8);
  if (typeof salt === 'number') suffix.writeBigUInt64LE(BigInt(salt));
  return sipHash64(Buffer.concat([prefix, suffix]));
}

export interface RandomTableOptions {
  readonly seed?: bigint;
  readonly maxStringLength: number;
  readonly maxArrayLength: number;
  readonly nullRatio: number;
  readonly maxJsonDepth: number;
  readonly maxJsonKeys: number;
}

interface GenerationBudget {
  values: number;
  bytes: number;
}

function reserve(budget: GenerationBudget, values: number, bytes = 0): void {
  budget.values += values;
  budget.bytes += bytes;
  if (budget.values > MAX_BLOCK_VALUES || budget.bytes > MAX_BLOCK_BYTES) {
    throw new Error('GenerateRandom block is too large. Reduce max_block_size or the generated lengths.');
  }
}

function randomBuffer(length: number, rng: Pcg64, budget: GenerationBudget): Buffer {
  reserve(budget, 0, length);
  const result = Buffer.allocUnsafe(length);
  let offset = 0;
  for (; offset + 8 <= length; offset += 8) result.writeBigUInt64LE(rng.next(), offset);
  if (offset < length) {
    let word = rng.next();
    for (; offset < length; offset++) { result[offset] = Number(word & 255n); word >>= 8n; }
  }
  return result;
}

function randomPrintable(length: number, rng: Pcg64): string {
  const result = Buffer.allocUnsafe(length);
  for (let offset = 0; offset < length;) {
    let word = rng.next();
    for (let i = 0; i < 4 && offset < length; i++, offset++) {
      result[offset] = 32 + Number(((word & 65535n) * 95n) >> 16n);
      word >>= 16n;
    }
  }
  return result.toString('ascii');
}

function drawNullThreshold(rng: Pcg64, threshold: number): boolean {
  let word = Number(rng.next() & 65535n);
  let reversed = 0;
  for (let i = 0; i < 16; i++, word >>= 1) reversed = (reversed << 1) | (word & 1);
  return reversed < threshold;
}

function nullThreshold(ratio: number): number {
  return Math.round(Math.fround(ratio) * 65536);
}

function drawChance(rng: Pcg64, probability: number): boolean {
  return rng.below(65536) < Math.round(probability * 65536);
}

const SCALAR_TYPES = [
  ['String', 35], ['Int64', 30], ['Float64', 10], ['Bool', 10],
  ['DateTime', 5], ['Date', 5], ['UInt64', 5],
] as const;

function scalarTypes(rng: Pcg64, count: number, wrapArrays: boolean): DataType[] {
  const pool = [...SCALAR_TYPES];
  const result: DataType[] = [];
  let weight = 100;
  for (let index = 0; index < count; index++) {
    let draw = rng.below(weight);
    const position = pool.findIndex(([, amount]) => { if (draw < amount) return true; draw -= amount; return false; });
    const [type, amount] = pool.splice(position, 1)[0]!;
    weight -= amount;
    result.push((wrapArrays && drawChance(rng, 0.15) ? `Array(Nullable(${type}))` : type) as DataType);
  }
  return result;
}

function dynamicTypes(seed: bigint, arrayElement: boolean): readonly DataType[] {
  const rng = new Pcg64(seed);
  return arrayElement ? ['String', drawChance(rng, 0.5) ? 'Int64' : 'Float64'] :
    scalarTypes(rng, 1 + rng.below(4), true);
}

const JSON_KEYS = (
  'id name type status user_id email created_at updated_at timestamp count value price amount currency tags url title description address city country zip lat ' +
  'lon items total enabled version message level source host region session event duration score rating comment parent children metadata attributes properties settings ' +
  'payload data result error code label category group owner author avatar image thumbnail width height size format mime hash token key secret phone first_name ' +
  'last_name birthday gender language locale timezone ip user_agent referrer path method query params headers body response request latency bytes retries priority ' +
  'state active deleted verified visible public order_id product_id sku quantity discount tax shipping subtotal notes reason role permissions scope expires_at ' +
  'started_at finished_at started finished progress stage step retry_count attempt cluster node shard replica table database column partition offset limit cursor ' +
  'page per_page sort filter search text summary content link links mentions likes shares views followers following'
).split(' ');

interface JsonLeaf {
  readonly path: string;
  readonly types: readonly DataType[];
  readonly threshold: number;
}

function jsonLeaves(type: DataType, seed: bigint, options: RandomTableOptions): JsonLeaf[] {
  const json = parseJsonDataTypeOptions(type)!;
  const rng = new Pcg64(seed);
  const leaves: JsonLeaf[] = [];
  const typed = new Set(json.typedPaths.map((path) => path.path));
  const skipped = json.skippedPathRegexps.map((pattern) => new RegExp(`^(?:${pattern})$`));
  let attempts = 0;
  const generateObject = (prefix: string, depth: number): void => {
    if (options.maxJsonKeys === 0 || leaves.length >= 1024 || attempts >= 65536) return;
    const minimum = depth === 1 ? Math.ceil(options.maxJsonKeys / 2) : 1;
    const count = minimum + rng.below(options.maxJsonKeys - minimum + 1);
    const names = new Set<string>();
    for (let index = 0; index < count && leaves.length < 1024 && attempts++ < 65536; index++) {
      const start = rng.below(JSON_KEYS.length);
      let name = 'word_' + names.size;
      for (let offset = 0; offset < JSON_KEYS.length; offset++) {
        const candidate = JSON_KEYS[(start + offset) % JSON_KEYS.length]!;
        if (!names.has(candidate)) { name = candidate; break; }
      }
      names.add(name);
      const path = prefix === '' ? name : prefix + '.' + name;
      if (typed.has(path) || json.skippedPaths.some((skip) => path.startsWith(skip)) || skipped.some((pattern) => pattern.test(path))) continue;
      const canNest = depth < options.maxJsonDepth;
      if ([...typed].some((item) => item.startsWith(path + '.'))) {
        if (canNest) generateObject(path, depth + 1);
        continue;
      }
      if (canNest && drawChance(rng, 0.30 / depth)) { generateObject(path, depth + 1); continue; }
      const base = nullThreshold(options.nullRatio);
      let threshold = base;
      if (drawChance(rng, 0.30)) {
        const factor = 4 + rng.below(9);
        threshold = Math.min(base * factor, 65536 - Math.floor((65536 - base) / 12));
      }
      let types: readonly DataType[];
      if (drawChance(rng, 0.15)) {
        if (canNest && drawChance(rng, 0.20)) {
          types = [`Array(${type})` as DataType];
        } else if (drawChance(rng, 0.15)) {
          types = ['Array(Dynamic)'];
        } else {
          types = [`Array(Nullable(${scalarTypes(rng, 1, false)[0]}))` as DataType];
        }
      } else {
        types = scalarTypes(rng, drawChance(rng, 0.10) ? 2 : 1, false);
      }
      leaves.push({ path, types, threshold });
    }
  };
  generateObject('', 1);
  leaves.sort((a, b) => a.threshold - b.threshold);
  const dynamic = Math.min(leaves.length, json.maxDynamicPaths);
  return [...leaves.slice(0, dynamic), ...leaves.slice(dynamic).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)];
}

function readInteger(bytes: Buffer, offset: number, width: number, signed: boolean): number | bigint {
  let value = 0n;
  for (let i = width / 8 - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[offset + i]!);
  if (signed) value = BigInt.asIntN(width, value);
  return width <= 32 ? Number(value) : value;
}

function randomSigned(width: number, rng: Pcg64): bigint {
  let value = 0n;
  for (let bits = 0; bits < width; bits += 64) value |= rng.next() << BigInt(bits);
  return BigInt.asIntN(width, value);
}

function fillColumn(
  type: DataType, count: number, options: RandomTableOptions, rng: Pcg64, budget: GenerationBudget,
  schemaSeed: bigint, arrayElement = false,
): ColumnValue[] {
  reserve(budget, count);
  if (isSimpleAggregateFunctionDataType(type)) {
    return fillColumn(simpleAggregateFunctionInfo(type)!.argumentType, count, options, rng, budget, schemaSeed, arrayElement);
  }
  if (isAggregateFunctionDataType(type) || type === 'Nothing') throw new Error(`GenerateRandom does not support ${type}`);
  if (isLowCardinalityDataType(type)) return fillColumn(lowCardinalityElementDataType(type), count, options, rng, budget, schemaSeed, arrayElement);
  if (isNullableDataType(type)) {
    const values = fillColumn(type.slice(9, -1) as DataType, count, options, rng, budget, schemaSeed, arrayElement);
    return values.map((value) => drawNullThreshold(rng, nullThreshold(options.nullRatio)) ? null : value);
  }
  if (isArrayDataType(type) || isMapDataType(type)) {
    const lengths: number[] = [];
    let total = 0;
    const maxLength = isMapDataType(type) ? Math.floor(options.maxArrayLength / 2) : options.maxArrayLength;
    for (let i = 0; i < count; i++) {
      const length = rng.below(maxLength + 1);
      total += length;
      if (total > MAX_BLOCK_VALUES) throw new Error('GenerateRandom array block is too large. Reduce max_array_length.');
      lengths.push(length);
    }
    const nested = { ...options, maxArrayLength: Math.floor(maxLength / 2) };
    if (isMapDataType(type)) {
      const [keyType, valueType] = mapKeyValueDataTypes(type);
      const tupleSeed = deriveSeed(deriveSeed(schemaSeed, 0), 0);
      const keys = fillColumn(keyType, total, nested, rng, budget, deriveSeed(tupleSeed, 0));
      const values = fillColumn(valueType, total, nested, rng, budget, deriveSeed(tupleSeed, 1));
      let offset = 0;
      return lengths.map((length) => {
        const entries: ColumnValue[] = [];
        for (let i = 0; i < length; i++, offset++) entries.push([keys[offset]!, values[offset]!]);
        return entries;
      });
    }
    const values = fillColumn(arrayElementDataType(type), total, nested, rng, budget, deriveSeed(schemaSeed, 0), true);
    let offset = 0;
    return lengths.map((length) => { const result = values.slice(offset, offset + length); offset += length; return result; });
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    const columns = fields.map((field, index) => fillColumn(field.type, count, options, rng, budget, deriveSeed(schemaSeed, index)));
    return Array.from({ length: count }, (_, index) => columns.map((column) => column[index]!));
  }
  if (isVariantDataType(type) || type === 'Dynamic') {
    const types = isVariantDataType(type) ? variantDataTypes(type) : dynamicTypes(schemaSeed, arrayElement);
    const counts = types.map(() => 0);
    const indices: number[] = [];
    for (let i = 0; i < count; i++) {
      const index = drawNullThreshold(rng, nullThreshold(options.nullRatio)) ? -1 : rng.below(types.length);
      indices.push(index);
      if (index >= 0) counts[index] = counts[index]! + 1;
    }
    const values = types.map((item, index) => fillColumn(item, counts[index]!, options, rng, budget, deriveSeed(schemaSeed, index)));
    const offsets = types.map(() => 0);
    return indices.map((index) => {
      if (index < 0) return null;
      const offset = offsets[index]!;
      offsets[index] = offset + 1;
      return new DynamicValue(types[index]!, values[index]![offset]!);
    });
  }
  const json = parseJsonDataTypeOptions(type);
  if (json !== undefined) {
    const nested = { ...options, maxArrayLength: Math.floor(options.maxArrayLength / 2) };
    const paths = [...json.typedPaths].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    const typed = paths.map((path) => fillColumn(path.type as DataType, count, nested, rng, budget, deriveSeed(schemaSeed, path.path)));
    const rows: JsonObject[] = Array.from({ length: count }, () => Object.create(null) as JsonObject);
    paths.forEach((path, index) => rows.forEach((row, i) =>
      setJsonPathValue(row, path.path, jsonValue(typed[index]![i]!))));
    for (const leaf of jsonLeaves(type, schemaSeed, options)) {
      const indices: number[] = [];
      const counts = leaf.types.map(() => 0);
      for (let index = 0; index < count; index++) {
        const choice = drawNullThreshold(rng, leaf.threshold) ? -1 :
          leaf.types.length > 1 && drawChance(rng, 0.10) ? 1 : 0;
        indices.push(choice);
        if (choice >= 0) counts[choice] = counts[choice]! + 1;
      }
      const leafSeed = deriveSeed(schemaSeed, leaf.path);
      const leafOptions = { ...nested, maxJsonDepth: options.maxJsonDepth - leaf.path.split('.').length };
      const values = leaf.types.map((leafType, index) =>
        fillColumn(leafType, counts[index]!, leafOptions, rng, budget, deriveSeed(leafSeed, index)));
      const offsets = leaf.types.map(() => 0);
      rows.forEach((row, index) => {
        const choice = indices[index]!;
        if (choice < 0) return;
        const offset = offsets[choice]!;
        offsets[choice] = offset + 1;
        const leafType = leaf.types[choice]!;
        const value = raiseJsonUInt64(values[choice]![offset]!, leafType);
        setJsonPathValue(row, leaf.path, jsonValue(value, leafType), leafType === 'Float64', leafType);
      });
    }
    return rows;
  }
  if (type === 'String') {
    return Array.from({ length: count }, () => {
      const length = rng.below(options.maxStringLength + 1);
      reserve(budget, 0, length);
      return randomPrintable(length, rng);
    });
  }
  if (isFixedStringDataType(type)) {
    const width = fixedStringLength(type);
    const bytes = randomBuffer(count * width, rng, budget);
    return Array.from({ length: count }, (_, index) => Buffer.from(bytes.subarray(index * width, (index + 1) * width)));
  }
  const enumeration = enumTypeInfo(type);
  if (enumeration !== undefined) {
    const values = [...enumeration.values].sort((a, b) => a.value - b.value);
    return Array.from({ length: count }, () => values[rng.below(values.length)]!.value);
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    const range = 10n ** BigInt(decimal.precision);
    return Array.from({ length: count }, () => randomSigned(decimal.width, rng) % range);
  }
  const timePrecision = time64PrecisionOf(type);
  if (type === 'Time' || timePrecision !== undefined) {
    const range = 3_600_000n * 10n ** BigInt(timePrecision ?? 0);
    return Array.from({ length: count }, () => {
      const value = randomSigned(timePrecision === undefined ? 32 : 64, rng) % range;
      return timePrecision === undefined ? Number(value) : value;
    });
  }
  const datePrecision = dateTime64PrecisionOf(type);
  if (datePrecision !== undefined) {
    const range = (1n << 32n) * 10n ** BigInt(datePrecision);
    return Array.from({ length: count }, () => rng.next() % range);
  }
  const base = baseDataType(type);
  if (base === 'Bool') return Array.from({ length: count }, () => rng.below(2) !== 0);
  if (base === 'Date32') return Array.from({ length: count }, () => rng.below(146097) - 25567);
  const integer = /^(U?)Int(8|16|32|64|128|256|512)$/.exec(base);
  if (integer !== null) {
    const width = Number(integer[2]);
    const bytes = randomBuffer(count * (width / 8), rng, budget);
    return Array.from({ length: count }, (_, index) => readInteger(bytes, index * (width / 8), width, integer[1] !== 'U'));
  }
  const width = base === 'Date' || base === 'BFloat16' ? 16 :
    base === 'DateTime' || base === 'IPv4' || base === 'Float32' ? 32 :
      base === 'Float64' ? 64 : base === 'UUID' || base === 'IPv6' ? 128 : undefined;
  if (width === undefined) throw new Error(`GenerateRandom does not support ${type}`);
  const bytes = randomBuffer(count * (width / 8), rng, budget);
  return Array.from({ length: count }, (_, index): ColumnValue => {
    const offset = index * (width / 8);
    switch (base) {
      case 'Float32': return bytes.readFloatLE(offset);
      case 'Float64': return bytes.readDoubleLE(offset);
      case 'BFloat16': return bfloat16Value(bytes.readUInt16LE(offset));
      case 'Date': return bytes.readUInt16LE(offset);
      case 'DateTime': return bytes.readUInt32LE(offset);
      case 'IPv4': return normalizeValue('IPv4', bytes.readUInt32LE(offset));
      case 'IPv6': return BigInt('0x' + bytes.subarray(offset, offset + 16).toString('hex'));
      case 'UUID': return (bytes.readBigUInt64LE(offset + 8) << 64n) | bytes.readBigUInt64LE(offset);
      default: throw new Error(`GenerateRandom does not support ${type}`);
    }
  });
}

function jsonValue(value: ColumnValue, type?: DataType): JsonValue {
  if (value instanceof DynamicValue) return jsonValue(value.value as ColumnValue);
  if (type !== undefined && value !== null) {
    if (isNullableDataType(type)) return jsonValue(value, type.slice(9, -1) as DataType);
    if (isArrayDataType(type) && Array.isArray(value)) return value.map((item) => jsonValue(item, arrayElementDataType(type)));
    if (type === 'Date' && typeof value === 'number') return dayNumberToDate(value);
    if (type === 'DateTime' && typeof value === 'number') return secondNumberToDateTime(value);
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
  if (Array.isArray(value)) return value.map((item) => jsonValue(item));
  return value as JsonValue;
}

function raiseJsonUInt64(value: ColumnValue, type: DataType): ColumnValue {
  if (type === 'UInt64' && typeof value === 'bigint') return value | (1n << 63n);
  if (isNullableDataType(type)) return value === null ? null : raiseJsonUInt64(value, type.slice(9, -1) as DataType);
  if (isArrayDataType(type) && Array.isArray(value)) return value.map((item) => raiseJsonUInt64(item, arrayElementDataType(type)));
  return value;
}

function estimateValueSize(type: DataType, options: RandomTableOptions, seed: bigint, arrayElement = false): number {
  if (isSimpleAggregateFunctionDataType(type)) return estimateValueSize(simpleAggregateFunctionInfo(type)!.argumentType, options, seed, arrayElement);
  if (isArrayDataType(type)) {
    return 8 + estimateValueSize(arrayElementDataType(type), { ...options, maxArrayLength: Math.floor(options.maxArrayLength / 2) }, deriveSeed(seed, 0), true);
  }
  if (isMapDataType(type)) {
    const [key, value] = mapKeyValueDataTypes(type);
    const nested = { ...options, maxArrayLength: Math.floor(options.maxArrayLength / 4) };
    const tupleSeed = deriveSeed(deriveSeed(seed, 0), 0);
    return 16 + estimateValueSize(key, nested, deriveSeed(tupleSeed, 0)) + estimateValueSize(value, nested, deriveSeed(tupleSeed, 1));
  }
  if (isTupleDataType(type)) return tupleFields(type).reduce((size, field, index) =>
    size + estimateValueSize(field.type, options, deriveSeed(seed, index)), 0);
  if (isNullableDataType(type)) return 1 + estimateValueSize(type.slice(9, -1) as DataType, options, seed, arrayElement);
  if (isLowCardinalityDataType(type)) return 8 + estimateValueSize(lowCardinalityElementDataType(type), options, seed, arrayElement);
  const widest = (types: readonly DataType[], nested: RandomTableOptions, parent: bigint): number =>
    Math.max(0, ...types.map((item, index) => estimateValueSize(item, nested, deriveSeed(parent, index))));
  if (isVariantDataType(type) || type === 'Dynamic') {
    const types = type === 'Dynamic' ? dynamicTypes(seed, arrayElement) : variantDataTypes(type);
    return 9 + widest(types, options, seed);
  }
  const json = parseJsonDataTypeOptions(type);
  if (json !== undefined) {
    const nested = { ...options, maxArrayLength: Math.floor(options.maxArrayLength / 2) };
    let size = 0;
    for (const path of json.typedPaths) size += estimateValueSize(path.type as DataType, nested, deriveSeed(seed, path.path));
    jsonLeaves(type, seed, options).forEach((leaf, index) => {
      const leafOptions = { ...nested, maxJsonDepth: options.maxJsonDepth - leaf.path.split('.').length };
      const shared = Math.max(0, ...leaf.types.slice(json.maxDynamicTypes).map((item) => 8 + item.length));
      size += (index < json.maxDynamicPaths ? 9 : leaf.path.length + 16) + shared +
        widest(leaf.types, leafOptions, deriveSeed(seed, leaf.path));
    });
    return size;
  }
  if (type === 'String') return options.maxStringLength + 8;
  if (isFixedStringDataType(type)) return fixedStringLength(type);
  const enumeration = enumTypeInfo(type);
  if (enumeration !== undefined) return enumeration.width / 8;
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) return decimal.width / 8;
  const base = baseDataType(type);
  const integer = /^(?:U?Int|Float)(8|16|32|64|128|256|512)$/.exec(base);
  if (integer !== null) return Number(integer[1]) / 8;
  if (base === 'Bool') return 1;
  if (base === 'Date' || base === 'BFloat16') return 2;
  if (base === 'Date32' || base === 'DateTime' || base === 'Time' || base === 'IPv4') return 4;
  if (base === 'DateTime64' || base === 'Time64') return 8;
  if (base === 'UUID' || base === 'IPv6') return 16;
  throw new Error(`GenerateRandom does not support ${type}`);
}

export function estimateRandomRowSize(columns: readonly ColumnDefinition[], options: RandomTableOptions, storageSeed: bigint): number {
  const nested = new Map<string, ColumnDefinition[]>();
  let size = 0;
  for (const column of columns) {
    const separator = column.name.indexOf('.');
    if (separator > 0 && separator + 1 < column.name.length && isArrayDataType(column.type)) {
      const prefix = column.name.slice(0, separator);
      const group = nested.get(prefix) ?? [];
      group.push(column);
      nested.set(prefix, group);
    } else size += estimateValueSize(column.type, options, deriveSeed(storageSeed, column.name));
  }
  for (const [prefix, group] of nested) {
    const tupleSeed = deriveSeed(deriveSeed(storageSeed, prefix), 0);
    const childOptions = { ...options, maxArrayLength: Math.floor(options.maxArrayLength / 2) };
    size += 8 + group.reduce((total, column, index) => total +
      estimateValueSize(arrayElementDataType(column.type as `Array(${string})`), childOptions, deriveSeed(tupleSeed, index)), 0);
  }
  return size;
}

export function generateRandomBlock(
  columns: readonly ColumnDefinition[], count: number, options: RandomTableOptions, rng: Pcg64,
): Readonly<Record<string, ColumnValue>>[] {
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_BLOCK_VALUES) {
    throw new Error('GenerateRandom block size is too large. Reduce max_block_size.');
  }
  const budget = { values: 0, bytes: 0 };
  const values: ColumnValue[][] = [];
  const nested = new Map<string, number[]>();
  for (let index = 0; index < columns.length; index++) {
    const column = columns[index]!;
    const separator = column.name.indexOf('.');
    if (separator > 0 && separator + 1 < column.name.length && isArrayDataType(column.type)) {
      const prefix = column.name.slice(0, separator);
      const group = nested.get(prefix) ?? [];
      group.push(index);
      nested.set(prefix, group);
    } else {
      values[index] = fillColumn(column.type, count, options, rng, budget, deriveSeed(rng.storageSeed, column.name));
    }
  }
  for (const prefix of [...nested.keys()].sort()) {
    const group = nested.get(prefix)!;
    const types = group.map((position) => arrayElementDataType(columns[position]!.type as `Array(${string})`));
    const tuples = fillColumn(`Array(Tuple(${types.join(', ')}))`, count, options, rng, budget, deriveSeed(rng.storageSeed, prefix));
    group.forEach((position, field) => {
      values[position] = tuples.map((row) => (row as readonly (readonly ColumnValue[])[]).map((tuple) => tuple[field]!));
    });
  }
  return Array.from({ length: count }, (_, index) =>
    Object.fromEntries(columns.map((column, position) => [column.name, values[position]![index]!])));
}

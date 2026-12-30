import { isUtf8 } from 'node:buffer';
import * as arrow from 'arrow-typescript';
import type { QueryResult } from '../sql/engine.js';
import { DEFAULT_INSERT_VALUE } from '../sql/ast.js';
import { queryResultColumnValue } from '../sql/result-columns.js';
import { formatAddressValue, normalizeAddressValue } from '../storage/address-types.js';
import { decodeByteString } from '../storage/byte-string.js';
import { decimalTypeInfo, formatDecimalText } from '../storage/decimal.js';
import { enumCodeForValue, enumLabelForValue } from '../storage/enums.js';
import { fixedStringLength, isFixedStringDataType, normalizeFixedStringValue } from '../storage/fixed-string.js';
import { formatFloatText } from '../storage/float-text.js';
import { blankValueForType } from '../storage/merge-tree.js';
import { formatTimeValue, time64PrecisionOf } from '../storage/time-value.js';
import { decimalLayout, listRange, runIndex, runValueField } from './arrow-layout.js';
import { decodeRowBinaryValue, encodeRowBinaryValue } from './row-binary.js';
import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, dayNumberToDate32,
  DynamicValue, formatDateTime64Value, isAggregateFunctionDataType, isArrayDataType, isDataType, isDynamicValue, isJsonDataType,
  isLowCardinalityDataType, isMapDataType, isVariantDataType,
  isNullableDataType, isTupleDataType, lowCardinalityElementDataType, mapKeyValueDataTypes,
  normalizeDynamicValue, simpleAggregateFunctionInfo, timeZoneOf, tupleFields, variantDataTypes, type DataType,
} from '../storage/types.js';

export interface ColumnarOutputSettings {
  readonly compression?: string;
  readonly rowGroupSize?: number;
  readonly dataPageSize?: number;
  readonly stringAsString?: boolean;
  readonly fixedStringAsFixed?: boolean;
  readonly dateAsUInt16?: boolean;
  readonly dateTimeAsUInt32?: boolean;
  readonly enumAsByteArray?: boolean;
  readonly unsupportedTypes?: 'binary' | 'throw';
  readonly lowCardinalityAsDictionary?: boolean;
  readonly dictionary64BitIndices?: boolean;
  readonly dictionarySignedIndices?: boolean;
}

export interface ColumnarInsertSchema {
  readonly columns: readonly string[];
  readonly columnTypes: readonly DataType[];
}

function unwrap(type: DataType): { type: DataType; nullable: boolean } {
  let nullable = false;
  for (;;) {
    const aggregate = simpleAggregateFunctionInfo(type);
    if (aggregate !== undefined) type = aggregate.argumentType;
    else if (isLowCardinalityDataType(type)) type = lowCardinalityElementDataType(type);
    else if (isNullableDataType(type)) {
      nullable = true;
      type = type.slice(9, -1) as DataType;
    } else return { type, nullable: nullable || type === 'Nothing' };
  }
}

function validity(values: readonly unknown[]): { nullCount: number; nullBitmap?: Uint8Array } {
  let nullCount = 0;
  const nullBitmap = new Uint8Array(Math.ceil(values.length / 8));
  values.forEach((value, index) => {
    if (value === null) nullCount++;
    else nullBitmap[index >> 3]! |= 1 << (index & 7);
  });
  return nullCount === 0 ? { nullCount } : { nullCount, nullBitmap };
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value === undefined || value === null) return Buffer.alloc(0);
  throw new Error('Expected string or bytes for Parquet output');
}

function integerBytes(value: bigint, width: number): Buffer {
  let unsigned = BigInt.asUintN(width * 8, value);
  const output = Buffer.alloc(width);
  for (let index = 0; index < width; index++) {
    output[index] = Number(unsigned & 255n);
    unsigned >>= 8n;
  }
  return output;
}

function scalarBytes(type: DataType, value: unknown): Buffer {
  if (value === null || value === undefined) return Buffer.alloc(0);
  const base = baseDataType(type);
  if (base === 'UUID') return Buffer.from(formatAddressValue('UUID', normalizeAddressValue('UUID', value)).replaceAll('-', ''), 'hex');
  if (base === 'IPv6') return integerBytes(normalizeAddressValue('IPv6', value), 16).reverse();
  if (base === 'Enum8' || base === 'Enum16') return Buffer.from(enumLabelForValue(type, value));
  if (base === 'JSON') {
    const json = JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? item.toString() : item);
    return Buffer.from(json ?? 'null');
  }
  return bytes(value);
}

interface BuiltColumn { readonly field: arrow.Field; readonly data: arrow.Vector }

function binaryColumn(
  name: string, nullable: boolean, parts: readonly Buffer[], utf8: boolean,
  valid: ReturnType<typeof validity>, metadata?: arrow.Metadata,
): BuiltColumn {
  const offsets = new Int32Array(parts.length + 1);
  let size = 0;
  parts.forEach((part, index) => {
    size += part.length;
    if (size > 0x7fff_ffff) throw new Error('Columnar binary column exceeds the Arrow offset limit');
    offsets[index + 1] = size;
  });
  const type = utf8 ? 'utf8' : 'binary';
  const props = { length: parts.length, ...valid, valueOffsets: offsets, data: Buffer.concat(parts) };
  return {
    field: arrow.field(name, type, nullable, metadata),
    data: arrow.vectorFromBuffers(type, props),
  };
}

// Build a single data buffer directly for ordinary strings. Binary strings
// still take the byte-preserving path, which checks UTF-8 one value at a time.
function stringColumn(
  name: string, nullable: boolean, values: readonly unknown[], utf8: boolean, valid: ReturnType<typeof validity>,
): BuiltColumn | undefined {
  const offsets = new Int32Array(values.length + 1);
  let size = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (typeof value === 'string') {
      size += Buffer.byteLength(value);
    } else if (value !== null && value !== undefined) {
      return undefined;
    }
    if (size > 0x7fff_ffff) {throw new Error('Columnar binary column exceeds the Arrow offset limit');}
    offsets[i + 1] = size;
  }
  const data = Buffer.allocUnsafe(size);
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (typeof value === 'string' && value.length) {data.write(value, offsets[i]!);}
  }
  const type = utf8 ? 'utf8' : 'binary';
  return {
    field: arrow.field(name, type, nullable),
    data: arrow.vectorFromBuffers(type, { length: values.length, ...valid, valueOffsets: offsets, data }),
  };
}

function extensionMetadata(name: string, metadata: string): arrow.Metadata {
  return { 'ARROW:extension:name': name, 'ARROW:extension:metadata': metadata };
}

function buildColumn(name: string, declared: DataType, values: readonly unknown[], settings: ColumnarOutputSettings, format: 'parquet' | 'arrow'): BuiltColumn {
  if (format === 'arrow' && settings.lowCardinalityAsDictionary && isLowCardinalityDataType(declared)) {
    const element = lowCardinalityElementDataType(declared);
    const unique: unknown[] = [];
    const indices = new Map<string, number>();
    const keys = values.map((value) => {
      if (value === null || value === undefined) return 0;
      const key = value instanceof Uint8Array ? 'bytes:' + Buffer.from(value).toString('hex') : typeof value + ':' + String(value);
      let index = indices.get(key);
      if (index === undefined) {
        index = unique.length;
        unique.push(value);
        indices.set(key, index);
      }
      return index;
    });
    const dictionary = buildColumn(name, element, unique, settings, format);
    const signed = settings.dictionarySignedIndices !== false;
    const wide = settings.dictionary64BitIndices === true;
    const indexType = wide ? signed ? 'int64' : 'uint64' : signed ? 'int32' : 'uint32';
    const data = wide ? signed ? BigInt64Array.from(keys, BigInt) : BigUint64Array.from(keys, BigInt) :
      signed ? Int32Array.from(keys) : Uint32Array.from(keys);
    const indicesVector = arrow.vectorFromBuffers(indexType, { length: values.length, ...validity(values), data });
    return {
      field: arrow.field(name, dictionary.field.type, unwrap(declared).nullable, dictionary.field.metadata),
      data: new arrow.DictionaryVector(indicesVector, dictionary.data),
    };
  }
  const { type, nullable } = unwrap(declared);
  const valid = validity(values);
  const length = values.length;
  const finish = (arrowType: arrow.DataType, props: Omit<arrow.VectorBuffers, "length">): BuiltColumn => ({
    field: arrow.field(name, arrowType, nullable),
    data: arrow.vectorFromBuffers(arrowType, { length, ...valid, ...props }),
  });

  if (type === 'Nothing') {
    return format === 'arrow'
      ? binaryColumn(name, nullable, values.map(() => Buffer.alloc(0)), false, valid)
      : finish('null', {});
  }
  if (isArrayDataType(type)) {
    const elementType = arrayElementDataType(type);
    const offsets = new Int32Array(length + 1);
    let size = 0;
    values.forEach((value, index) => {
      if (value !== null && value !== undefined) {
        if (!Array.isArray(value)) throw new Error('Expected an array for ' + declared);
        size += value.length;
        if (size > 0x7fff_ffff) throw new Error('Array exceeds the Arrow offset limit');
      }
      offsets[index + 1] = size;
    });
    // Embeddings go straight into the contiguous child buffer. Other arrays
    // can exceed the argument count limit of Array.push(...elements).
    if (elementType === 'Float32' || elementType === 'Float64') {
      const primitive = elementType === 'Float32' ? 'float32' : 'float64';
      const data = elementType === 'Float32' ? new Float32Array(size) : new Float64Array(size);
      values.forEach((value, index) => {
        if (Array.isArray(value)) data.set(value, offsets[index]!);
      });
      const child = arrow.vectorFromBuffers(primitive, { length: size, data });
      return finish({ kind: 'list', child: arrow.field('element', primitive, false) },
        { valueOffsets: offsets, children: [child] });
    }
    const elements = new Array<unknown>(size);
    let position = 0;
    for (const value of values) {
      if (Array.isArray(value)) for (const item of value) elements[position++] = item;
    }
    const child = buildColumn('element', elementType, elements, settings, format);
    return finish({ kind: 'list', child: child.field }, { valueOffsets: offsets, children: [child.data] });
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    if (fields.length === 0) throw new Error('Parquet does not support empty tuples');
    const children = fields.map((field, index) => buildColumn(
      field.name ?? String(index + 1), field.type,
      values.map((value) => Array.isArray(value) ? value[index] : undefined), settings, format,
    ));
    return finish(arrow.struct(children.map((child) => child.field)), { children: children.map((child) => child.data) });
  }
  if (isMapDataType(type)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    const keys: unknown[] = [];
    const items: unknown[] = [];
    const offsets = new Int32Array(length + 1);
    values.forEach((value, index) => {
      if (value !== null && value !== undefined) {
        if (!Array.isArray(value)) throw new Error('Expected map entries for ' + declared);
        for (const entry of value) {
          if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Expected a key/value pair for ' + declared);
          keys.push(entry[0]);
          items.push(entry[1]);
        }
      }
      offsets[index + 1] = keys.length;
    });
    const key = buildColumn('key', keyType, keys, settings, format);
    const item = buildColumn('value', valueType, items, settings, format);
    const entryType = arrow.struct([key.field, item.field]);
    const entry = arrow.vectorFromBuffers(entryType, { length: keys.length, children: [key.data, item.data] });
    return finish({ kind: 'map', child: arrow.field('entries', entryType, false), keysSorted: false }, { valueOffsets: offsets, children: [entry] });
  }

  const base = baseDataType(type);
  if (format === 'arrow' && isVariantDataType(type)) {
    const variants = variantDataTypes(type);
    if (variants.length > 127) throw new Error('Arrow unions support at most 127 variants');
    const groups = variants.map(() => [] as unknown[]);
    const ids = new Int8Array(length);
    const offsets = new Int32Array(length);
    values.forEach((value, index) => {
      if (value === null || value === undefined) {
        ids[index] = variants.length;
        return;
      }
      if (!isDynamicValue(value)) throw new Error('Expected a typed ' + type);
      const variant = variants.indexOf(value.type as DataType);
      if (variant < 0) throw new Error('Unknown ' + type + ' variant ' + value.type);
      ids[index] = variant;
      offsets[index] = groups[variant]!.length;
      groups[variant]!.push(value.value);
    });
    const children = variants.map((variant, index) => buildColumn(variant, variant, groups[index]!, settings, format));
    children.push({ field: arrow.field('NULL', 'null', true), data: arrow.vectorFromArray([null], 'null') });
    const union = arrow.union('denseUnion', children.map((child) => child.field));
    return {
      field: arrow.field(name, union, false),
      data: arrow.vectorFromBuffers(union, { length, typeIds: ids, valueOffsets: offsets, children: children.map((child) => child.data) }),
    };
  }
  if (format === 'arrow' && (base === 'Time' || base === 'Time64')) {
    const precision = base === 'Time' ? 0 : time64PrecisionOf(type) ?? 0;
    const unit = precision === 0 ? 0 : precision <= 3 ? 3 : precision <= 6 ? 6 : 9;
    const factor = 10n ** BigInt(unit - precision);
    const ticks = values.map((value) => BigInt(value as bigint | number | undefined ?? 0) * factor);
    if (unit <= 3) {
      if (ticks.some((value) => value < -0x8000_0000n || value > 0x7fff_ffffn)) {
        throw new Error('Time value is outside the Arrow time range');
      }
      return finish(unit === 0 ? { kind: 'time', unit: 's' } : { kind: 'time', unit: 'ms' }, { data: Int32Array.from(ticks, Number) });
    }
    return finish(unit === 6 ? { kind: 'time', unit: 'us' } : { kind: 'time', unit: 'ns' }, { data: BigInt64Array.from(ticks) });
  }
  if (format === 'arrow' && (isJsonDataType(type) || base === 'Dynamic' || base === 'AggregateFunction')) {
    if (settings.unsupportedTypes === 'throw') throw new Error('Unsupported Arrow output type ' + declared);
    const parts = values.map((value) => value === null || value === undefined ? Buffer.alloc(0) : encodeRowBinaryValue(type, value));
    return binaryColumn(name, nullable, parts, false, valid, extensionMetadata('clickhouse.opaque', type));
  }
  const decimal = decimalTypeInfo(type);
  if (decimal !== undefined) {
    if (decimal.precision > 76) throw new Error('Parquet decimal precision exceeds 76 for ' + declared);
    const width = decimal.precision <= 38 ? 4 : 8;
    const data = new Uint32Array(length * width);
    values.forEach((value, index) => {
      let scaled = BigInt.asUintN(width * 32, value === null || value === undefined ? 0n : BigInt(value as bigint));
      for (let word = 0; word < width; word++) {
        data[index * width + word] = Number(scaled & 0xffff_ffffn);
        scaled >>= 32n;
      }
    });
    return finish(arrow.decimal(decimal.precision, decimal.scale, width === 4 ? 128 : 256), { data });
  }

  const numbers = () => values.map((value) => Number(value ?? 0));
  const bigints = () => values.map((value) => BigInt(value as bigint | number | undefined ?? 0));
  const primitive: Partial<Record<string, readonly [arrow.DataType, (values: number[]) => ArrayBufferView]>> = {
    UInt8: ['uint8', (v) => Uint8Array.from(v)],
    UInt16: ['uint16', (v) => Uint16Array.from(v)],
    UInt32: ['uint32', (v) => Uint32Array.from(v)],
    Int8: ['int8', (v) => Int8Array.from(v)],
    Int16: ['int16', (v) => Int16Array.from(v)],
    Int32: ['int32', (v) => Int32Array.from(v)],
    Float32: ['float32', (v) => Float32Array.from(v)],
    BFloat16: ['float32', (v) => Float32Array.from(v)],
    Float64: ['float64', (v) => Float64Array.from(v)],
  };
  const numeric = primitive[base];
  if (numeric !== undefined) return finish(numeric[0], { data: numeric[1](numbers()) });
  if (base === 'UInt64') return finish('uint64', { data: BigUint64Array.from(bigints()) });
  if (base === 'Int64') return finish('int64', { data: BigInt64Array.from(bigints()) });
  if (base === 'Bool') {
    const data = new Uint8Array(Math.ceil(length / 8));
    values.forEach((value, index) => { if (value) data[index >> 3]! |= 1 << (index & 7); });
    return finish('bool', { data });
  }
  if (base === 'Date' || base === 'Date32') {
    if (base === 'Date' && settings.dateAsUInt16) return finish('uint16', { data: Uint16Array.from(numbers()) });
    return finish('date32', { data: Int32Array.from(numbers()) });
  }
  if (base === 'DateTime' || base === 'DateTime64') {
    if (base === 'DateTime' && (format === 'arrow' || settings.dateTimeAsUInt32)) return finish('uint32', { data: Uint32Array.from(numbers()) });
    const precision = base === 'DateTime' ? 0 : dateTime64PrecisionOf(type) ?? 3;
    const unit = format === 'arrow' && precision === 0 ? 0 : precision <= 3 ? 3 : precision <= 6 ? 6 : 9;
    const factor = 10n ** BigInt(unit - precision);
    const data = BigInt64Array.from(bigints(), (value) => {
      const ticks = value * factor;
      if (ticks < -(1n << 63n) || ticks >= (1n << 63n)) {
        throw new Error('DateTime64 value is outside the Parquet timestamp range');
      }
      return ticks;
    });
    const zone = timeZoneOf(type) ?? 'UTC';
    const arrowType = unit === 0 ? arrow.timestamp('s', zone) : unit === 3 ? arrow.timestamp('ms', zone) :
      unit === 6 ? arrow.timestamp('us', zone) : arrow.timestamp('ns', zone);
    return finish(arrowType, { data });
  }
  if (base === 'IPv4') {
    return finish('uint32', { data: Uint32Array.from(values, (value) =>
      value === null || value === undefined ? 0 : Number(normalizeAddressValue('IPv4', value) & 0xffff_ffffn)) });
  }
  if ((base === 'Enum8' || base === 'Enum16') && (settings.enumAsByteArray === false || (format === 'arrow' && settings.enumAsByteArray !== true))) {
    const codes = values.map((value) => value === null || value === undefined ? 0 : enumCodeForValue(type, value));
    return base === 'Enum8'
      ? finish('int8', { data: Int8Array.from(codes) })
      : finish('int16', { data: Int16Array.from(codes) });
  }

  const wide = /^(U?Int)(128|256|512)$/.exec(base);
  const fixed = isFixedStringDataType(type) ? fixedStringLength(type) : undefined;
  if (wide !== null || base === 'UUID' || base === 'IPv6' || (fixed !== undefined && settings.fixedStringAsFixed !== false)) {
    const width = wide !== null ? Number(wide[2]) / 8 : fixed ?? 16;
    const data = Buffer.alloc(length * width);
    values.forEach((value, index) => {
      const item = value === null || value === undefined ? Buffer.alloc(width) :
        wide !== null ? integerBytes(BigInt(value as bigint), width) :
          fixed !== undefined ? normalizeFixedStringValue(type, value) : scalarBytes(type, value);
      item.copy(data, index * width);
    });
    const column = finish({ kind: 'fixedSizeBinary', byteWidth: width }, { data });
    return format === 'arrow' && base === 'UUID'
      ? { ...column, field: arrow.field(name, column.field.type, nullable, extensionMetadata('arrow.uuid', '')) }
      : column;
  }
  if (base === 'String') {
    const column = stringColumn(name, nullable, values, settings.stringAsString !== false, valid);
    if (column) {return column;}
  }
  if (base === 'String' || base === 'JSON' || base === 'Enum8' || base === 'Enum16' || fixed !== undefined) {
    const parts = values.map((value) => scalarBytes(type, value));
    const utf8 = settings.stringAsString !== false && base !== 'Enum8' && base !== 'Enum16' &&
      parts.every((part) => isUtf8(part));
    return binaryColumn(name, nullable, parts, utf8, valid);
  }
  throw new Error('Unsupported Parquet output type ' + declared);
}


export function tableForResult(
  result: QueryResult, settings: ColumnarOutputSettings, format: 'parquet' | 'arrow',
): arrow.Table {
  const columns = result.columns.map((name, column) => {
    const type = result.columnTypes?.[column];
    if (type === undefined) throw new Error('Columnar output is missing a type for column ' + name);
    return buildColumn(name, type as DataType, result.rows.map((_row, index) =>
      queryResultColumnValue(result, index, column)), settings, format);
  });
  const schema = arrow.schema(columns.map((column) => column.field));
  const batch = new arrow.RecordBatch(schema, columns.map((column) => column.data), result.rows.length);
  return new arrow.Table(schema, [batch]);
}

export interface ColumnarInputSettings {
  readonly allowMissingColumns?: boolean;
  readonly caseInsensitiveColumnMatching?: boolean;
  readonly nullAsDefault?: boolean;
}

function bytesInteger(value: Uint8Array, littleEndian: boolean, signed: boolean): bigint {
  let result = 0n;
  for (let index = 0; index < value.length; index++) {
    const byte = value[littleEndian ? value.length - 1 - index : index]!;
    result = (result << 8n) | BigInt(byte);
  }
  return signed ? BigInt.asIntN(value.length * 8, result) : result;
}

function uuidText(value: Uint8Array): string {
  const hex = Buffer.from(value).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function scalarTarget(target: DataType | undefined): string | undefined {
  if (target === undefined) return undefined;
  const type = unwrap(target).type;
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type)) return undefined;
  return baseDataType(type);
}

function coerceScalar(value: unknown, target: DataType | undefined, source: arrow.DataType): unknown {
  const base = scalarTarget(target);
  if (base === undefined || value === null) return value;
  if (base === 'String' || isFixedStringDataType(base)) {
    if (typeof value === 'number') {
      return (source === 'float32' || source === 'float64' || source === 'float16')
        ? formatFloatText(value, source === 'float32' ? 32 : 64) : String(value);
    }
    if (typeof value === 'bigint' || typeof value === 'boolean') return String(value);
    return value;
  }
  const integer = /^(U?Int)(8|16|32|64|128|256|512)$/.exec(base);
  if (integer !== null) {
    let number: bigint;
    if (typeof value === 'bigint') number = value;
    else if (typeof value === 'number' && Number.isFinite(value)) number = BigInt(Math.trunc(value));
    else if (typeof value === 'boolean') number = BigInt(value);
    else if (typeof value === 'string' && /^[+-]?\d+$/.test(value)) {
      if (integer[1] === 'UInt' && value.startsWith('-')) throw new Error('Cannot parse ' + value + ' as ' + base);
      number = BigInt(value);
    } else return value;
    const bits = Number(integer[2]);
    const narrowed = integer[1] === 'UInt' ? BigInt.asUintN(bits, number) : BigInt.asIntN(bits, number);
    return bits <= 32 ? Number(narrowed) : narrowed;
  }
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
    if (typeof value === 'bigint' || typeof value === 'boolean') return Number(value);
    return value;
  }
  if (base === 'Bool') {
    if (typeof value === 'number' || typeof value === 'bigint') return value !== 0 && value !== 0n;
    if (typeof value === 'string' && /^(true|false|0|1)$/i.test(value)) return /^(true|1)$/i.test(value);
  }
  if (decimalTypeInfo(target!) !== undefined && typeof value === 'boolean') return Number(value);
  return value;
}

function readArrowValue(data: arrow.Vector, index: number, target?: DataType, field?: arrow.Field): unknown {
  if (data instanceof arrow.DictionaryVector) {
    if (!data.isValid(index)) return null;
    return readArrowValue(data.dictionary, Number(data.indices.get(index)), target, field);
  }
  const type = data.type;
  const run = runValueField(type);
  if (run) {
    const [ends, values] = data.children;
    if (!ends || !values) throw new Error('Arrow run-end encoding requires run ends and values');
    return readArrowValue(values, runIndex(ends, data.offset + index), target, run);
  }
  if (!data.isValid(index)) return null;
  const targetType = target === undefined ? undefined : unwrap(target).type;
  if (typeof type === 'object' && 'typeIds' in type) {
    const { child: childIndex, row: offset } = data.unionEntry(index);
    const child = data.children[childIndex];
    const field = type.fields[childIndex];
    if (child === undefined || field === undefined) throw new Error('Invalid Arrow union type');
    if (child.type === 'null') return null;
    if (targetType !== undefined && (isVariantDataType(targetType) || targetType === 'Dynamic')) {
      const variants = isVariantDataType(targetType) ? variantDataTypes(targetType) : undefined;
      const similar = variants?.filter((variant) => variant.startsWith(field.name + '(')) ?? [];
      const member = variants?.find((variant) => variant === field.name) ?? (similar.length === 1 ? similar[0] : undefined) ??
        (isDataType(field.name) ? field.name : undefined);
      if (member === undefined || variants !== undefined && !variants.includes(member)) {
        throw new Error('Unsupported Arrow union member ' + field.name + ' for ' + targetType);
      }
      return normalizeDynamicValue(new DynamicValue(member, readArrowValue(child, offset, member, field)));
    }
    return readArrowValue(child, offset, target, field);
  }
  if (type === 'null') return null;
  if (typeof type === 'object' && 'child' in type && type.kind !== 'map') {
    const child = data.children[0];
    if (child === undefined) throw new Error('Arrow list is missing its element column');
    const { start, size } = listRange(data, index, type.kind);
    const elementType = targetType !== undefined && isArrayDataType(targetType) ? arrayElementDataType(targetType) : undefined;
    const elements = new Array<unknown>(size);
    const direct = (child.type === 'float32' && elementType === 'Float32') ||
      (child.type === 'float64' && elementType === 'Float64');
    for (let offset = 0; offset < size; offset++) {
      elements[offset] = direct ? child.get(start + offset) :
        readArrowValue(child, start + offset, elementType, type.child);
    }
    return elements;
  }
  if (typeof type === 'object' && type.kind === 'map') {
    const item = type.child.type;
    if (typeof item !== 'object' || item.kind !== 'struct') throw new Error('Invalid map entries');
    const entries = data.children[0];
    const key = entries?.children[0];
    const value = entries?.children[1];
    if (key === undefined || value === undefined) throw new Error('Parquet map is missing its entries');
    const start = data.valueOffset(index);
    const end = data.valueOffset(index + 1);
    const types = targetType !== undefined && isMapDataType(targetType) ? mapKeyValueDataTypes(targetType) : undefined;
    const pairs = Array.from({ length: end - start }, (_unused, offset) => [
      readArrowValue(key, start + offset, types?.[0], item.fields[0]),
      readArrowValue(value, start + offset, types?.[1], item.fields[1]),
    ]);
    return targetType === 'JSON' ? Object.fromEntries(pairs.map(([k, v]) => [String(k), v])) : pairs;
  }
  if (typeof type === 'object' && type.kind === 'struct') {
    const fields = targetType !== undefined && isTupleDataType(targetType) ? tupleFields(targetType) : undefined;
    const row = data.offset + index;
    const values = data.children.map((child, column) => readArrowValue(child, row, fields?.[column]?.type, type.fields[column]));
    if (fields !== undefined) return values;
    return Object.fromEntries(type.fields.map((field, column) => [field.name, values[column]]));
  }
  if (typeof type === 'object' && type.kind === 'decimal') {
    const { scale } = decimalLayout(type);
    const coefficient = data.get(index) as bigint;
    const value = type.scale < 0 ? coefficient * 10n ** BigInt(-type.scale) : coefficient;
    const text = formatDecimalText(value, scale, true);
    const base = scalarTarget(target);
    if (base === 'String' || base !== undefined && isFixedStringDataType(base)) return formatDecimalText(value, scale);
    if (base !== undefined && /^(U?Int)(8|16|32|64|128|256|512)$/.test(base)) {
      return coerceScalar(value / (10n ** BigInt(scale)), target, type);
    }
    if (base === 'Bool') return value !== 0n;
    if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') return Number(text);
    return text;
  }
  if (type === 'date32' || type === 'date64') {
    const days = type === 'date32' ? Number(data.get(index)) :
      Math.floor(Number(data.get(index)) / 86_400_000);
    if (targetType === 'Date' || targetType === 'Date32') return days;
    if (targetType === 'DateTime') return days * 86_400;
    return dayNumberToDate32(days);
  }
  if (typeof type === 'object' && type.kind === 'timestamp') {
    const precision = ({ s: 0, ms: 3, us: 6, ns: 9 })[type.unit];
    const ticks = BigInt(data.get(index) as number | bigint);
    if (targetType === 'DateTime' || targetType?.startsWith("DateTime(")) {
      return Number(ticks / (10n ** BigInt(precision)));
    }
    if (targetType === 'Date' || targetType === 'Date32') {
      const divisor = 86_400n * (10n ** BigInt(precision));
      return Number(ticks >= 0n ? ticks / divisor : (ticks - divisor + 1n) / divisor);
    }
    if (targetType === 'DateTime64' || targetType?.startsWith("DateTime64(")) {
      const text = formatDecimalText(ticks, precision, true);
      return precision === 0 ? text + '.0' : text;
    }
    return formatDateTime64Value(ticks, precision as 0 | 3 | 6 | 9, 'UTC');
  }
  if (typeof type === 'object' && type.kind === 'time') {
    const precision = ({ s: 0, ms: 3, us: 6, ns: 9 })[type.unit];
    const ticks = BigInt(data.get(index) as number | bigint);
    if (targetType === 'Time') return Number(ticks / (10n ** BigInt(precision)));
    return formatTimeValue(ticks, precision);
  }
  if (type === 'utf8' || type === 'largeUtf8') {
    // ClickHouse strings may contain arbitrary bytes.
    const bytes = data.buffers[2]!.subarray(data.valueOffset(index), data.valueOffset(index + 1));
    return coerceScalar(decodeByteString(bytes), target, type);
  }
  const value: unknown = data.get(index);
  if (value instanceof Uint8Array) {
    const opaque = field?.metadata['ARROW:extension:name'] === 'clickhouse.opaque' &&
      field.metadata['ARROW:extension:metadata'] === targetType;
    if (targetType !== undefined && opaque && type === 'binary' &&
        (isJsonDataType(targetType) || targetType === 'Dynamic' || isAggregateFunctionDataType(targetType))) {
      const decoded = decodeRowBinaryValue(targetType, Buffer.from(value));
      if (decoded.nextOffset !== value.length) throw new Error('Trailing bytes in Arrow ' + targetType + ' value');
      return decoded.value;
    }
    if (targetType === 'UUID' && value.length === 16) return uuidText(value);
    if (targetType === 'IPv6' && value.length === 16) return bytesInteger(value, false, false);
    if (targetType === 'IPv4' && value.length === 4) return bytesInteger(value, false, false);
    if (targetType === 'Dynamic') return new DynamicValue('String', decodeByteString(value));
    const wide = targetType === undefined ? null : /^(U?Int)(128|256|512)$/.exec(targetType);
    if (wide !== null && typeof type === 'object' && type.kind === 'fixedSizeBinary' && value.length === Number(wide[2]) / 8) {
      return bytesInteger(value, true, wide[1] === 'Int');
    }
    if (targetType !== undefined && isFixedStringDataType(targetType)) return Buffer.from(value);
    return coerceScalar(decodeByteString(value), target, type);
  }
  return coerceScalar(value, target, type);
}

function fillNestedDefaults(value: unknown, declared: DataType): unknown {
  if (value !== null && !Array.isArray(value)) return value;
  const { type, nullable } = unwrap(declared);
  if (value === null) return nullable || isVariantDataType(type) || type === 'Dynamic' ? null : blankValueForType(declared);
  if (isArrayDataType(type)) {
    const element = arrayElementDataType(type);
    // readArrowValue allocated this array, so nested defaults can be filled in place.
    for (let i = 0; i < value.length; i++) {
      if (value[i] === null || Array.isArray(value[i])) value[i] = fillNestedDefaults(value[i], element);
    }
    return value;
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    return value.map((item, index) => fields[index] === undefined ? item : fillNestedDefaults(item, fields[index]!.type));
  }
  if (isMapDataType(type)) {
    const [key, item] = mapKeyValueDataTypes(type);
    return value.map((entry: unknown) => Array.isArray(entry)
      ? [fillNestedDefaults(entry[0], key), fillNestedDefaults(entry[1], item)] : entry);
  }
  return value;
}


const matchingScalars: Readonly<Record<string, string>> = {
  Int8: 'int8', Int16: 'int16', Int32: 'int32', Int64: 'int64',
  UInt8: 'uint8', UInt16: 'uint16', UInt32: 'uint32', UInt64: 'uint64',
  Float32: 'float32', Float64: 'float64', Bool: 'bool',
};

// Bind the physical reader once per batch. A dictionary and a plain vector
// can carry the same logical type with different buffers in successive batches.
function columnReader(data: arrow.Vector, declared: DataType, field: arrow.Field | undefined): (row: number) => unknown {
  const { type } = unwrap(declared);
  if (typeof data.type === 'string' && matchingScalars[type] === data.type) {
    return (row) => data.get(row);
  }
  if (type === 'String' && !(data instanceof arrow.DictionaryVector) && (data.type === 'utf8' || data.type === 'largeUtf8')) {
    const bytes = data.buffers[2]!;
    return (row) => data.isValid(row)
      ? decodeByteString(bytes.subarray(data.valueOffset(row), data.valueOffset(row + 1))) : null;
  }
  return (row) => readArrowValue(data, row, declared, field);
}

export function rowsFromArrowTable(
  table: arrow.Table,
  schema: ColumnarInsertSchema,
  settings: ColumnarInputSettings = {},
  format: 'Parquet' | 'Arrow' | 'ArrowStream' = 'Parquet',
): readonly Readonly<Record<string, unknown>>[] {
  const normalize = (name: string) => settings.caseInsensitiveColumnMatching ? name.toLowerCase() : name;
  const indices = new Map(table.schema.fields.map((field, index) => [normalize(field.name), index]));
  const mappings = schema.columns.map((name, index) => {
    const source = indices.get(normalize(name));
    if (source === undefined && settings.allowMissingColumns === false) {
      throw new Error('Column ' + name + ' was not found in ' + format + ' schema');
    }
    const type = schema.columnTypes[index]!;
    const unwrapped = unwrap(type);
    const acceptsNull = unwrapped.nullable || isVariantDataType(unwrapped.type) || unwrapped.type === 'Dynamic';
    return { name, source, type, acceptsNull };
  });
  const rows: Record<string, unknown>[] = [];
  const defaults = settings.nullAsDefault !== false;
  for (const batch of table.batches) {
    const readers = mappings.map(({ name, source, type, acceptsNull }) => {
      if (source === undefined) {return { name, read: () => DEFAULT_INSERT_VALUE };}
      const data = batch.columns[source];
      if (data === undefined) {throw new Error('Columnar column ' + name + ' is missing');}
      const get = columnReader(data, type, table.schema.fields[source]);
      return { name, read: (row: number) => {
        const value = get(row);
        if (!defaults) {return value;}
        if (value === null && !acceptsNull) {return DEFAULT_INSERT_VALUE;}
        return Array.isArray(value) ? fillNestedDefaults(value, type) : value;
      } };
    });
    for (let row = 0; row < batch.numRows; row++) {
      const result: Record<string, unknown> = {};
      for (const { name, read } of readers) {result[name] = read(row);}
      rows.push(result);
    }
  }
  return rows;
}

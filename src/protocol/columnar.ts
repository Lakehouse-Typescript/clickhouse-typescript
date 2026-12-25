import { isUtf8 } from 'node:buffer';
import * as arrow from 'apache-arrow';
import type { QueryResult } from '../sql/engine.js';
import { DEFAULT_INSERT_VALUE } from '../sql/ast.js';
import { queryResultColumnValue } from '../sql/result-columns.js';
import { formatAddressValue, normalizeAddressValue } from '../storage/address-types.js';
import { decodeByteString } from '../storage/byte-string.js';
import { decimalTypeInfo, formatDecimalText } from '../storage/decimal.js';
import { enumCodeForValue, enumLabelForValue } from '../storage/enums.js';
import { fixedStringLength, isFixedStringDataType, normalizeFixedStringValue } from '../storage/fixed-string.js';
import { formatFloatText } from '../storage/float-text.js';
import { defaultValueForType } from '../storage/merge-tree.js';
import { formatTimeValue, time64PrecisionOf } from '../storage/time-value.js';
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

interface BuiltColumn { readonly field: arrow.Field; readonly data: arrow.Data }

function binaryColumn(
  name: string, nullable: boolean, parts: readonly Buffer[], utf8: boolean,
  valid: ReturnType<typeof validity>, metadata?: Map<string, string>,
): BuiltColumn {
  const offsets = new Int32Array(parts.length + 1);
  let size = 0;
  parts.forEach((part, index) => {
    size += part.length;
    if (size > 0x7fff_ffff) throw new Error('Columnar binary column exceeds the Arrow offset limit');
    offsets[index + 1] = size;
  });
  const type = utf8 ? new arrow.Utf8() : new arrow.Binary();
  const props = { length: parts.length, ...valid, valueOffsets: offsets, data: Buffer.concat(parts) };
  return {
    field: new arrow.Field(name, type, nullable, metadata),
    data: utf8 ? arrow.makeData({ type: new arrow.Utf8(), ...props }) : arrow.makeData({ type: new arrow.Binary(), ...props }),
  };
}

function extensionMetadata(name: string, metadata: string): Map<string, string> {
  return new Map([['ARROW:extension:name', name], ['ARROW:extension:metadata', metadata]]);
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
    const indexType = wide ? signed ? new arrow.Int64() : new arrow.Uint64() : signed ? new arrow.Int32() : new arrow.Uint32();
    const data = wide ? signed ? BigInt64Array.from(keys, BigInt) : BigUint64Array.from(keys, BigInt) :
      signed ? Int32Array.from(keys) : Uint32Array.from(keys);
    const type = new arrow.Dictionary(dictionary.field.type, indexType as unknown as arrow.Int32);
    return {
      field: new arrow.Field(name, type, unwrap(declared).nullable, dictionary.field.metadata),
      data: arrow.makeData({
        type, length: values.length, ...validity(values), data: data as unknown as Int32Array,
        dictionary: arrow.makeVector(dictionary.data),
      }),
    };
  }
  const { type, nullable } = unwrap(declared);
  const valid = validity(values);
  const length = values.length;
  const finish = (arrowType: arrow.DataType, props: object): BuiltColumn => ({
    field: new arrow.Field(name, arrowType, nullable),
    data: arrow.makeData({ type: arrowType, length, ...valid, ...props }),
  });

  if (type === 'Nothing') {
    return format === 'arrow'
      ? binaryColumn(name, nullable, values.map(() => Buffer.alloc(0)), false, valid)
      : finish(new arrow.Null(), {});
  }
  if (isArrayDataType(type)) {
    const elementType = arrayElementDataType(type);
    const elements: unknown[] = [];
    const offsets = new Int32Array(length + 1);
    values.forEach((value, index) => {
      if (value !== null && value !== undefined) {
        if (!Array.isArray(value)) throw new Error('Expected an array for ' + declared);
        elements.push(...value);
      }
      offsets[index + 1] = elements.length;
    });
    const child = buildColumn('element', elementType, elements, settings, format);
    return finish(new arrow.List(child.field), { valueOffsets: offsets, child: child.data });
  }
  if (isTupleDataType(type)) {
    const fields = tupleFields(type);
    if (fields.length === 0) throw new Error('Parquet does not support empty tuples');
    const children = fields.map((field, index) => buildColumn(
      field.name ?? String(index + 1), field.type,
      values.map((value) => Array.isArray(value) ? value[index] : undefined), settings, format,
    ));
    return finish(new arrow.Struct(children.map((child) => child.field)), { children: children.map((child) => child.data) });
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
    const entryType = new arrow.Struct([key.field, item.field]);
    const entry = arrow.makeData({ type: entryType, length: keys.length, children: [key.data, item.data] });
    return finish(new arrow.Map_(new arrow.Field('entries', entryType, false)), { valueOffsets: offsets, child: entry });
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
    children.push({ field: new arrow.Field('NULL', new arrow.Null(), false), data: arrow.makeData({ type: new arrow.Null(), length: 1 }) });
    const union = new arrow.DenseUnion(variants.map((_variant, index) => index).concat(variants.length), children.map((child) => child.field));
    return {
      field: new arrow.Field(name, union, false),
      data: arrow.makeData({ type: union, length, typeIds: ids, valueOffsets: offsets, children: children.map((child) => child.data) }),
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
      return finish(unit === 0 ? new arrow.TimeSecond() : new arrow.TimeMillisecond(), { data: Int32Array.from(ticks, Number) });
    }
    return finish(unit === 6 ? new arrow.TimeMicrosecond() : new arrow.TimeNanosecond(), { data: BigInt64Array.from(ticks) });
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
    return finish(new arrow.Decimal(decimal.scale, decimal.precision, width * 32), { data });
  }

  const numbers = () => values.map((value) => Number(value ?? 0));
  const bigints = () => values.map((value) => BigInt(value as bigint | number | undefined ?? 0));
  const primitive: Partial<Record<string, readonly [arrow.DataType, (values: number[]) => ArrayBufferView]>> = {
    UInt8: [new arrow.Uint8(), (v) => Uint8Array.from(v)],
    UInt16: [new arrow.Uint16(), (v) => Uint16Array.from(v)],
    UInt32: [new arrow.Uint32(), (v) => Uint32Array.from(v)],
    Int8: [new arrow.Int8(), (v) => Int8Array.from(v)],
    Int16: [new arrow.Int16(), (v) => Int16Array.from(v)],
    Int32: [new arrow.Int32(), (v) => Int32Array.from(v)],
    Float32: [new arrow.Float32(), (v) => Float32Array.from(v)],
    BFloat16: [new arrow.Float32(), (v) => Float32Array.from(v)],
    Float64: [new arrow.Float64(), (v) => Float64Array.from(v)],
  };
  const numeric = primitive[base];
  if (numeric !== undefined) return finish(numeric[0], { data: numeric[1](numbers()) });
  if (base === 'UInt64') return finish(new arrow.Uint64(), { data: BigUint64Array.from(bigints()) });
  if (base === 'Int64') return finish(new arrow.Int64(), { data: BigInt64Array.from(bigints()) });
  if (base === 'Bool') {
    const data = new Uint8Array(Math.ceil(length / 8));
    values.forEach((value, index) => { if (value) data[index >> 3]! |= 1 << (index & 7); });
    return finish(new arrow.Bool(), { data });
  }
  if (base === 'Date' || base === 'Date32') {
    if (base === 'Date' && settings.dateAsUInt16) return finish(new arrow.Uint16(), { data: Uint16Array.from(numbers()) });
    return finish(new arrow.DateDay(), { data: Int32Array.from(numbers()) });
  }
  if (base === 'DateTime' || base === 'DateTime64') {
    if (base === 'DateTime' && (format === 'arrow' || settings.dateTimeAsUInt32)) return finish(new arrow.Uint32(), { data: Uint32Array.from(numbers()) });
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
    const arrowType = unit === 0 ? new arrow.TimestampSecond(zone) : unit === 3 ? new arrow.TimestampMillisecond(zone) :
      unit === 6 ? new arrow.TimestampMicrosecond(zone) : new arrow.TimestampNanosecond(zone);
    return finish(arrowType, { data });
  }
  if (base === 'IPv4') {
    return finish(new arrow.Uint32(), { data: Uint32Array.from(values, (value) =>
      value === null || value === undefined ? 0 : Number(normalizeAddressValue('IPv4', value) & 0xffff_ffffn)) });
  }
  if ((base === 'Enum8' || base === 'Enum16') && (settings.enumAsByteArray === false || (format === 'arrow' && settings.enumAsByteArray !== true))) {
    const codes = values.map((value) => value === null || value === undefined ? 0 : enumCodeForValue(type, value));
    return base === 'Enum8'
      ? finish(new arrow.Int8(), { data: Int8Array.from(codes) })
      : finish(new arrow.Int16(), { data: Int16Array.from(codes) });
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
    const column = finish(new arrow.FixedSizeBinary(width), { data });
    return format === 'arrow' && base === 'UUID'
      ? { ...column, field: new arrow.Field(name, column.field.type, nullable, extensionMetadata('arrow.uuid', '')) }
      : column;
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
  const schema = new arrow.Schema(columns.map((column) => column.field));
  const data = arrow.makeData({
    type: new arrow.Struct(schema.fields), length: result.rows.length, children: columns.map((column) => column.data),
  });
  return new arrow.Table(schema, new arrow.RecordBatch(schema, data));
}

export interface ColumnarInputSettings {
  readonly allowMissingColumns?: boolean;
  readonly caseInsensitiveColumnMatching?: boolean;
  readonly nullAsDefault?: boolean;
}

function arrowInteger(data: arrow.Data, index: number, signed: boolean): bigint {
  const words = data.values as Uint32Array;
  const width = data.stride * 32;
  let value = 0n;
  for (let word = data.stride - 1; word >= 0; word--) {
    value = (value << 32n) | BigInt(words[index * data.stride + word]!);
  }
  return signed ? BigInt.asIntN(width, value) : value;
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
      return arrow.DataType.isFloat(source)
        ? formatFloatText(value, source.precision === arrow.Precision.SINGLE ? 32 : 64) : String(value);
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

function readArrowValue(data: arrow.Data, index: number, target?: DataType, field?: arrow.Field): unknown {
  if (!data.getValid(index)) return null;
  const type = data.type;
  const targetType = target === undefined ? undefined : unwrap(target).type;
  if (arrow.DataType.isDictionary(type)) {
    const dictionary = data.dictionary;
    if (dictionary === undefined) throw new Error('Arrow dictionary is missing');
    let dictionaryIndex = Number(data.values[index]);
    for (const valueData of dictionary.data) {
      if (dictionaryIndex >= 0 && dictionaryIndex < valueData.length) {
        return readArrowValue(valueData, dictionaryIndex, target, field);
      }
      dictionaryIndex -= valueData.length;
    }
    throw new Error('Invalid Arrow dictionary index');
  }
  if (arrow.DataType.isUnion(type)) {
    const childIndex = type.typeIdToChildIndex[data.typeIds[index]!];
    const child = childIndex === undefined ? undefined : data.children[childIndex];
    const field = childIndex === undefined ? undefined : type.children[childIndex];
    if (child === undefined || field === undefined) throw new Error('Invalid Arrow union type');
    const offset = arrow.DataType.isDenseUnion(type) ? Number(data.valueOffsets[index]) : index;
    if (arrow.DataType.isNull(child.type)) return null;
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
  if (arrow.DataType.isNull(type)) return null;
  if (arrow.DataType.isList(type) || arrow.DataType.isLargeList(type) || arrow.DataType.isFixedSizeList(type)) {
    const child = data.children[0];
    if (child === undefined) throw new Error('Parquet list is missing its element column');
    const start = arrow.DataType.isFixedSizeList(type) ? index * type.listSize : Number(data.valueOffsets[index]);
    const end = arrow.DataType.isFixedSizeList(type) ? start + type.listSize : Number(data.valueOffsets[index + 1]);
    const elementType = targetType !== undefined && isArrayDataType(targetType) ? arrayElementDataType(targetType) : undefined;
    return Array.from({ length: end - start }, (_unused, offset) =>
      readArrowValue(child, start + offset, elementType, type.children[0]));
  }
  if (arrow.DataType.isMap(type)) {
    const entries = data.children[0];
    const key = entries?.children[0];
    const value = entries?.children[1];
    if (key === undefined || value === undefined) throw new Error('Parquet map is missing its entries');
    const start = Number(data.valueOffsets[index]);
    const end = Number(data.valueOffsets[index + 1]);
    const types = targetType !== undefined && isMapDataType(targetType) ? mapKeyValueDataTypes(targetType) : undefined;
    const pairs = Array.from({ length: end - start }, (_unused, offset) => [
      readArrowValue(key, start + offset, types?.[0], type.childType.children[0]),
      readArrowValue(value, start + offset, types?.[1], type.childType.children[1]),
    ]);
    return targetType === 'JSON' ? Object.fromEntries(pairs.map(([k, v]) => [String(k), v])) : pairs;
  }
  if (arrow.DataType.isStruct(type)) {
    const fields = targetType !== undefined && isTupleDataType(targetType) ? tupleFields(targetType) : undefined;
    const values = data.children.map((child, column) => readArrowValue(child, index, fields?.[column]?.type, type.children[column]));
    if (fields !== undefined) return values;
    return Object.fromEntries(type.children.map((field, column) => [field.name, values[column]]));
  }
  if (arrow.DataType.isDecimal(type)) {
    const value = arrowInteger(data, index, true);
    const text = formatDecimalText(value, type.scale, true);
    const base = scalarTarget(target);
    if (base === 'String' || base !== undefined && isFixedStringDataType(base)) return formatDecimalText(value, type.scale);
    if (base !== undefined && /^(U?Int)(8|16|32|64|128|256|512)$/.test(base)) {
      return coerceScalar(value / (10n ** BigInt(type.scale)), target, type);
    }
    if (base === 'Bool') return value !== 0n;
    if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') return Number(text);
    return text;
  }
  if (arrow.DataType.isDate(type)) {
    const days = type.unit === arrow.DateUnit.DAY ? Number(data.values[index]) :
      Math.floor(Number(data.values[index]) / 86_400_000);
    if (targetType === 'Date' || targetType === 'Date32') return days;
    if (targetType === 'DateTime') return days * 86_400;
    return dayNumberToDate32(days);
  }
  if (arrow.DataType.isTimestamp(type)) {
    const precision = type.unit * 3;
    const ticks = BigInt(data.values[index]);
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
  if (arrow.DataType.isTime(type)) {
    const precision = type.unit * 3;
    const ticks = BigInt(data.values[index]);
    if (targetType === 'Time') return Number(ticks / (10n ** BigInt(precision)));
    return formatTimeValue(ticks, precision);
  }
  if (arrow.DataType.isUtf8(type) || arrow.DataType.isLargeUtf8(type)) {
    // The library replaces invalid UTF-8 when it decodes text itself.
    const bytes = (data.values as Uint8Array).subarray(Number(data.valueOffsets[index]), Number(data.valueOffsets[index + 1]));
    return coerceScalar(decodeByteString(bytes), target, type);
  }
  const value: unknown = arrow.makeVector(data).get(index);
  if (value instanceof Uint8Array) {
    const opaque = field?.metadata.get('ARROW:extension:name') === 'clickhouse.opaque' &&
      field.metadata.get('ARROW:extension:metadata') === targetType;
    if (targetType !== undefined && opaque && arrow.DataType.isBinary(type) &&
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
    if (wide !== null && arrow.DataType.isFixedSizeBinary(type) && value.length === Number(wide[2]) / 8) {
      return bytesInteger(value, true, wide[1] === 'Int');
    }
    if (targetType !== undefined && isFixedStringDataType(targetType)) return Buffer.from(value);
    return coerceScalar(decodeByteString(value), target, type);
  }
  return coerceScalar(value, target, type);
}

function fillNestedDefaults(value: unknown, declared: DataType): unknown {
  const { type, nullable } = unwrap(declared);
  if (value === null) return nullable || isVariantDataType(type) || type === 'Dynamic' ? null : defaultValueForType(declared);
  if (!Array.isArray(value)) return value;
  if (isArrayDataType(type)) {
    const element = arrayElementDataType(type);
    return value.map((item) => fillNestedDefaults(item, element));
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


export function rowsFromArrowTable(
  table: arrow.Table,
  schema: ColumnarInsertSchema,
  settings: ColumnarInputSettings = {},
): readonly Readonly<Record<string, unknown>>[] {
  const normalize = (name: string) => settings.caseInsensitiveColumnMatching ? name.toLowerCase() : name;
  const indices = new Map(table.schema.fields.map((field, index) => [normalize(field.name), index]));
  const mappings = schema.columns.map((name, index) => {
    const source = indices.get(normalize(name));
    if (source === undefined && settings.allowMissingColumns === false) {
      throw new Error('Column ' + name + ' was not found in Parquet schema');
    }
    return { name, source, type: schema.columnTypes[index]! };
  });
  const rows: Record<string, unknown>[] = [];
  for (const batch of table.batches) {
    for (let row = 0; row < batch.numRows; row++) {
      const result: Record<string, unknown> = {};
      for (const { name, source, type } of mappings) {
        if (source === undefined) {
          result[name] = DEFAULT_INSERT_VALUE;
          continue;
        }
        const data = batch.data.children[source];
        if (data === undefined) throw new Error('Columnar column ' + name + ' is missing');
        const value = readArrowValue(data, row, type, table.schema.fields[source]);
        const unwrapped = unwrap(type);
        const acceptsNull = unwrapped.nullable || isVariantDataType(unwrapped.type) || unwrapped.type === 'Dynamic';
        result[name] = value === null && !acceptsNull && settings.nullAsDefault !== false
          ? DEFAULT_INSERT_VALUE
          : settings.nullAsDefault === false ? value : fillNestedDefaults(value, type);
      }
      rows.push(result);
    }
  }
  return rows;
}

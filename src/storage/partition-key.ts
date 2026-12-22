import { encodeAddressValue, formatAddressValue } from './address-types.js';
import { decimalTypeInfo, formatDecimalText } from './decimal.js';
import { enumLabelForValue } from './enums.js';
import { formatFloatText } from './float-text.js';
import { isFixedStringDataType } from './fixed-string.js';
import { sipHash128 } from './siphash.js';
import { quoteClickHouseString } from './text-escaping.js';
import { formatTimeValue, time64PrecisionOf } from './time-value.js';
import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, dayNumberToDate, dayNumberToDate32,
  formatDateTime64Value, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType,
  isTupleDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, secondNumberToDateTime,
  timeZoneOf, tupleFields, type ColumnValue, type DataType, type TableMetadata,
} from './types.js';

export interface PartitionField {
  readonly type: DataType;
  readonly value: ColumnValue;
}

export function partitionKeyTypes(metadata: Pick<TableMetadata, 'partitionBy' | 'columns'>): readonly DataType[] {
  const key = metadata.partitionBy;
  if (key === undefined || key.kind === 'expression' && key.tuple && key.column === '') return [];
  if (key.kind === 'toDate') return ['Date'];
  if (key.kind === 'toYYYYMM') return ['UInt32'];
  const column = metadata.columns.find((candidate) => candidate.name === key.column);
  if (column === undefined) throw new Error('Unknown partition column ' + key.column);
  if (key.kind === 'expression' && key.tuple) {
    if (!isTupleDataType(column.type)) throw new Error('Invalid partition tuple');
    return tupleFields(column.type).map((field) => field.type);
  }
  return [column.type];
}

export function partitionKeyInfo(fields: readonly PartitionField[]): {
  readonly partition: string;
  readonly partitionName: string;
} {
  if (fields.length === 0) return { partition: 'tuple()', partitionName: 'all' };
  const texts = fields.map((field) => partitionFieldText(field.type, field.value, fields.length > 1));
  const partition = fields.length === 1
    ? fields[0]!.value === null ? 'ᴺᵁᴸᴸ' : texts[0]!
    : '(' + texts.join(',') + ')';
  const integral = fields.map((field) => integralPartitionId(field.type, field.value));
  const partitionName = integral.every((value) => value !== undefined)
    ? integral.join('-')
    : sipHash128(Buffer.concat(fields.map((field) => partitionFieldBytes(field.type, field.value)))).toString('hex');
  return { partition, partitionName };
}

function unwrapType(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) return unwrapType(lowCardinalityElementDataType(type));
  if (isNullableDataType(type)) return unwrapType(type.slice(9, -1) as DataType);
  return type;
}

function integralPartitionId(type: DataType, value: ColumnValue): string | undefined {
  if (value === null) return undefined;
  const scalar = unwrapType(type);
  if (isArrayDataType(scalar) || isTupleDataType(scalar) || isMapDataType(scalar)) return undefined;
  const base = baseDataType(scalar);
  if (base === 'Date' && type === 'Date') return dayNumberToDate(Number(value)).replaceAll('-', '');
  if (base === 'IPv4' && typeof value === 'bigint') return String(value & 0xffff_ffffn);
  if (base === 'Bool') return value ? '1' : '0';
  if (/^(?:U?Int(?:8|16|32|64)|Date|Date32|DateTime|Time|Enum8|Enum16)$/.test(base)) {
    return String(value);
  }
  return undefined;
}

function partitionFieldText(type: DataType, value: ColumnValue, quoted: boolean): string {
  if (value === null) return 'NULL';
  const scalar = unwrapType(type);
  const quote = (text: string | Uint8Array): string => quoted ? quoteClickHouseString(text).toString() :
    typeof text === 'string' ? text : Buffer.from(text).toString();
  if (isArrayDataType(scalar) && Array.isArray(value)) {
    return '[' + value.map((item) => partitionFieldText(arrayElementDataType(scalar), item, true)).join(',') + ']';
  }
  if (isTupleDataType(scalar) && Array.isArray(value)) {
    const fields = tupleFields(scalar);
    return '(' + value.map((item, index) => partitionFieldText(fields[index]!.type, item, true)).join(',') + ')';
  }
  if (isMapDataType(scalar) && Array.isArray(value)) {
    const [keyType, valueType] = mapKeyValueDataTypes(scalar);
    return '{' + value.map((entry) => {
      if (!Array.isArray(entry)) throw new Error('Invalid partition map entry');
      return partitionFieldText(keyType, entry[0]!, true) + ':' + partitionFieldText(valueType, entry[1]!, true);
    }).join(',') + '}';
  }
  const decimal = decimalTypeInfo(scalar);
  if (decimal !== undefined && typeof value === 'bigint') return formatDecimalText(value, decimal.scale);
  const base = baseDataType(scalar);
  if (base === 'String' || isFixedStringDataType(base)) return quote(value as string | Uint8Array);
  if (base === 'Bool') return value ? 'true' : 'false';
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') return formatFloatText(Number(value), base === 'Float64' ? 64 : 32);
  if (base === 'Date') return quote(dayNumberToDate(Number(value)));
  if (base === 'Date32') return quote(dayNumberToDate32(Number(value)));
  if (base === 'DateTime') return quote(secondNumberToDateTime(Number(value), timeZoneOf(scalar)));
  if (base === 'DateTime64') {
    return quote(formatDateTime64Value(value as bigint, dateTime64PrecisionOf(scalar) ?? 3, timeZoneOf(scalar)));
  }
  if (base === 'Time' || base === 'Time64') return quote(formatTimeValue(value as number | bigint, time64PrecisionOf(scalar) ?? 0));
  if (base === 'UUID' || base === 'IPv4' || base === 'IPv6') return quote(formatAddressValue(base, value));
  if (base === 'Enum8' || base === 'Enum16') return quote(enumLabelForValue(scalar, value));
  return String(value);
}

function integerBytes(value: bigint, width: number): Buffer {
  const bytes = Buffer.alloc(width);
  let remaining = BigInt.asUintN(width * 8, value);
  for (let index = 0; index < width; index++) {
    bytes[index] = Number(remaining & 255n);
    remaining >>= 8n;
  }
  return bytes;
}

function taggedInteger(tag: number, value: bigint, width = 8): Buffer {
  return Buffer.concat([Buffer.from([tag]), integerBytes(value, width)]);
}

function sizedField(tag: number, length: number, contents: readonly Uint8Array[]): Buffer {
  return Buffer.concat([taggedInteger(tag, BigInt(length)), ...contents]);
}

function partitionFieldBytes(type: DataType, value: ColumnValue): Buffer {
  if (value === null) return Buffer.from([0]);
  const scalar = unwrapType(type);
  if (isArrayDataType(scalar) && Array.isArray(value)) {
    return sizedField(17, value.length, value.map((item) => partitionFieldBytes(arrayElementDataType(scalar), item)));
  }
  if (isTupleDataType(scalar) && Array.isArray(value)) {
    const fields = tupleFields(scalar);
    return sizedField(18, value.length, value.map((item, index) => partitionFieldBytes(fields[index]!.type, item)));
  }
  if (isMapDataType(scalar) && Array.isArray(value)) {
    const [keyType, valueType] = mapKeyValueDataTypes(scalar);
    return sizedField(26, value.length, value.map((entry) => {
      if (!Array.isArray(entry)) throw new Error('Invalid partition map entry');
      return sizedField(18, 2, [partitionFieldBytes(keyType, entry[0]!), partitionFieldBytes(valueType, entry[1]!)]);
    }));
  }
  const decimal = decimalTypeInfo(scalar);
  if (decimal !== undefined) {
    const tags = { 32: 19, 64: 20, 128: 21, 256: 23, 512: 34 };
    return taggedInteger(tags[decimal.width], value as bigint, decimal.width / 8);
  }
  const base = baseDataType(scalar);
  if (base === 'String' || isFixedStringDataType(base) || base === 'IPv6') {
    const bytes = base === 'IPv6' ? encodeAddressValue(base, value) :
      typeof value === 'string' ? Buffer.from(value) : Buffer.from(value as Uint8Array);
    return sizedField(16, bytes.length, [bytes]);
  }
  if (base === 'IPv4') return taggedInteger(30, (value as bigint) & 0xffff_ffffn, 4);
  if (base === 'UUID') {
    return taggedInteger(4, value as bigint, 16);
  }
  if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
    const bytes = Buffer.alloc(9);
    bytes[0] = 3;
    bytes.writeDoubleLE(Number(value), 1);
    return bytes;
  }
  if (base === 'DateTime64' || base === 'Time64') return taggedInteger(20, value as bigint);
  const wide = /^(U?Int)(128|256|512)$/.exec(base);
  if (wide !== null) {
    const tags: Record<string, number> = { UInt128: 4, Int128: 5, UInt256: 24, Int256: 25, UInt512: 35, Int512: 36 };
    return taggedInteger(tags[base]!, value as bigint, Number(wide[2]) / 8);
  }
  if (base === 'Bool') return taggedInteger(1, value ? 1n : 0n);
  if (/^(?:UInt(?:8|16|32|64)|Date|DateTime)$/.test(base)) return taggedInteger(1, BigInt(value as number | bigint));
  if (/^(?:Int(?:8|16|32|64)|Date32|Time|Enum8|Enum16)$/.test(base)) {
    return taggedInteger(2, BigInt(value as number | bigint));
  }
  throw new Error('Unsupported partition key type ' + type);
}

import {
  arrayElementDataType, baseDataType, dateTime64PrecisionOf, dayNumberToDate, dayNumberToDate32,
  DynamicValue, formatDateTime64Value, isAggregateFunctionDataType, isArrayDataType, isDataType, isDynamicValue,
  isJsonDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  isVariantDataType, lowCardinalityElementDataType, mapKeyValueDataTypes, secondNumberToDateTime,
  simpleAggregateFunctionInfo, timeZoneOf, tupleFields, type DataType,
} from './types.js';
import { formatAddressValue, isAddressDataType } from './address-types.js';
import { decimalTypeInfo, formatDecimalText, formatDecimalValue } from './decimal.js';
import { enumLabelForValue } from './enums.js';
import { isFixedStringDataType, trimFixedStringPadding } from './fixed-string.js';
import { mapPreservingFloatBits, pairPreservingFloatBits } from './float-bits.js';
import { formatFloatText } from './float-text.js';
import { formatTimeValue, time64PrecisionOf } from './time-value.js';
import { quoteClickHouseString } from './text-escaping.js';
import { jsonOptions, serializeSqlJson } from '../sql/json-serialization.js';

function comparisonStructureType(type: DataType | undefined): DataType | undefined {
  if (type === undefined) return undefined;
  let scalar = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  if (isLowCardinalityDataType(scalar)) scalar = lowCardinalityElementDataType(scalar);
  if (isNullableDataType(scalar)) scalar = scalar.slice('Nullable('.length, -1) as DataType;
  return scalar;
}

function truthy(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'bigint') return value !== 0n;
  return value !== null && value !== undefined && value !== '';
}

export function formatClickHouseText(
  value: unknown, type: DataType | undefined, quoted: boolean,
  decimalTrailingZeros = false, quoteWithQuote = false, settings?: ReadonlyMap<string, unknown>,
): Buffer {
  if (value === null || value === undefined) return Buffer.from('NULL');
  const scalar = comparisonStructureType(type);
  const join = (parts: readonly Buffer[], opening: string, closing: string): Buffer => {
    const buffers: Buffer[] = [Buffer.from(opening)];
    parts.forEach((part, index) => {
      if (index > 0) buffers.push(Buffer.from(','));
      buffers.push(part);
    });
    buffers.push(Buffer.from(closing));
    return Buffer.concat(buffers);
  };
  if (scalar !== undefined && isArrayDataType(scalar) && Array.isArray(value)) {
    const elementType = arrayElementDataType(scalar);
    return join(value.map((item) => formatClickHouseText(item, elementType, true, decimalTrailingZeros, quoteWithQuote, settings)), '[', ']');
  }
  if (scalar !== undefined && isTupleDataType(scalar) && Array.isArray(value)) {
    const fields = tupleFields(scalar);
    return join(value.map((item, index) => formatClickHouseText(item, fields[index]?.type, true, decimalTrailingZeros, quoteWithQuote, settings)), '(', ')');
  }
  if (scalar !== undefined && isMapDataType(scalar) && Array.isArray(value)) {
    const [keyType, valueType] = mapKeyValueDataTypes(scalar);
    return join(value.map((entry) => {
      if (!Array.isArray(entry) || entry.length !== 2) throw new Error(`Invalid ${scalar} entry`);
      return Buffer.concat([
        formatClickHouseText(entry[0], keyType, true, decimalTrailingZeros, quoteWithQuote, settings), Buffer.from(':'),
        formatClickHouseText(entry[1], valueType, true, decimalTrailingZeros, quoteWithQuote, settings),
      ]);
    }), '{', '}');
  }
  if ((scalar === 'Dynamic' || (scalar !== undefined && isVariantDataType(scalar))) && isDynamicValue(value)) {
    return formatClickHouseText(value.value, isDataType(value.type) ? value.type : undefined, quoted, decimalTrailingZeros, quoteWithQuote, settings);
  }
  if (scalar !== undefined && isJsonDataType(scalar)) {
    const json = serializeSqlJson(value, scalar, jsonOptions(settings), formatTypedValue);
    const bytes = typeof json === 'string' ? Buffer.from(json) : json;
    return quoted ? quoteClickHouseString(bytes, quoteWithQuote) : bytes;
  }
  const decimal = scalar === undefined ? undefined : decimalTypeInfo(scalar);
  if (decimal !== undefined && typeof value === 'bigint') {
    const trailing = quoted && decimalTrailingZeros;
    return Buffer.from(trailing ? formatDecimalValue(value, decimal.scale) : formatDecimalText(value, decimal.scale));
  }
  const base = scalar === undefined ? undefined : baseDataType(scalar);
  if (base === 'Bool') return Buffer.from(truthy(value) ? 'true' : 'false');
  if ((base === 'Float32' || base === 'Float64' || base === 'BFloat16') && typeof value === 'number') {
    return Buffer.from(formatFloatText(value, base === 'Float64' ? 64 : 32));
  }
  const formatted = formatTypedValue(value, scalar);
  if (typeof formatted === 'string' || formatted instanceof Uint8Array) {
    let bytes: Buffer = typeof formatted === 'string' ? Buffer.from(formatted) : Buffer.from(formatted);
    if (quoted) return quoteClickHouseString(bytes, quoteWithQuote);
    if (base !== undefined && isFixedStringDataType(base)) bytes = trimFixedStringPadding(bytes);
    return bytes;
  }
  return Buffer.from(String(formatted));
}

export function formatTypedValue(value: unknown, type: DataType | undefined): unknown {
  if (value === null || type === undefined) return value;
  if (isNullableDataType(type)) return formatTypedValue(value, type.slice('Nullable('.length, -1) as DataType);
  const simpleAggregate = simpleAggregateFunctionInfo(type);
  if (simpleAggregate !== undefined) return formatTypedValue(value, simpleAggregate.argumentType);
  if (type === 'Dynamic' && isDynamicValue(value)) {
    const valueType = isDataType(value.type) ? value.type : undefined;
    return new DynamicValue(value.type, formatTypedValue(value.value, valueType));
  }
  if (isVariantDataType(type) && isDynamicValue(value)) {
    return new DynamicValue(value.type, formatTypedValue(value.value, isDataType(value.type) ? value.type : undefined));
  }
  if (isAggregateFunctionDataType(type)) return value instanceof Uint8Array ? Buffer.from(value) : value;
  if (isArrayDataType(type) && Array.isArray(value)) {
    const elementType = arrayElementDataType(type);
    return mapPreservingFloatBits(value, (element) => formatTypedValue(element, elementType));
  }
  if (isTupleDataType(type) && Array.isArray(value)) {
    const fields = tupleFields(type);
    return mapPreservingFloatBits(value, (element, index) => formatTypedValue(element, fields[index]?.type));
  }
  if (isMapDataType(type) && Array.isArray(value)) {
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    return value.map((entry) => Array.isArray(entry)
      ? pairPreservingFloatBits(formatTypedValue(entry[0], keyType), formatTypedValue(entry[1], valueType))
      : entry);
  }
  const base = baseDataType(type);
  if (base === 'Bool' && (typeof value === 'number' || typeof value === 'boolean')) return Boolean(value);
  if ((base === 'UInt64' || base === 'Int64') && typeof value === 'number' && Number.isSafeInteger(value)) {
    return BigInt(value);
  }
  if (isAddressDataType(base) && typeof value === 'bigint') return formatAddressValue(base, value);
  if ((base === 'Enum8' || base === 'Enum16') && typeof value === 'number') {
    return enumLabelForValue(type, value);
  }
  if (base === 'Date' && (typeof value === 'number' || typeof value === 'bigint')) return dayNumberToDate(Number(value));
  if (base === 'Date32' && (typeof value === 'number' || typeof value === 'bigint')) return dayNumberToDate32(Number(value));
  if (base === 'DateTime' && (typeof value === 'number' || typeof value === 'bigint')) return secondNumberToDateTime(Number(value), timeZoneOf(type));
  if (base === 'DateTime64' && typeof value === 'bigint') {
    return formatDateTime64Value(value, dateTime64PrecisionOf(type) ?? 3, timeZoneOf(type));
  }
  if ((base === 'Time' && typeof value === 'number') || (base === 'Time64' && typeof value === 'bigint')) {
    return formatTimeValue(value, time64PrecisionOf(type) ?? 0);
  }
  return value;
}


import { encodeDynamicTypeTag, encodeVarUInt } from '../protocol/row-binary.js';
import { encodeNativeValue } from '../storage/codec.js';
import { jsonObjectPathEntries, parseJsonDataTypeOptions, type JsonObject } from '../storage/json-data.js';
import {
  arrayElementDataType, isArrayDataType, isJsonDataType, isLowCardinalityDataType, isMapDataType,
  isNullableDataType, isNullableValueType, isTupleDataType, isVariantDataType, isDynamicValue, jsonPathDefaultValue,
  lowCardinalityElementDataType, mapKeyValueDataTypes, tupleFields, variantDataTypes, type ColumnValue, type DataType,
} from '../storage/types.js';
import { inferJsonDynamicValue, jsonDynamicValueForType, jsonTypedDynamicValue } from './json-functions.js';

export function serializeHashValue(type: DataType, value: unknown): Buffer {
  if (isLowCardinalityDataType(type)) return serializeHashValue(lowCardinalityElementDataType(type), value);
  if (isNullableDataType(type)) {
    return value === null ? Buffer.from([1]) : Buffer.concat([
      Buffer.from([0]), serializeHashValue(type.slice('Nullable('.length, -1) as DataType, value),
    ]);
  }
  if (type === 'Dynamic') {
    if (value === null || isDynamicValue(value) && value.type === 'Nothing') return encodeNativeValue('String', 'Nothing');
    if (!isDynamicValue(value)) throw new Error('Expected a typed Dynamic hash value');
    return Buffer.concat([encodeDynamicTypeTag(value.type, true), serializeHashValue(value.type as DataType, value.value)]);
  }
  if (isVariantDataType(type)) {
    if (value === null) return Buffer.from([255]);
    if (!isDynamicValue(value)) throw new Error('Expected a typed Variant hash value');
    const variants = variantDataTypes(type);
    const index = variants.indexOf(value.type as DataType);
    if (index < 0) throw new Error(`Invalid ${type} hash value`);
    return Buffer.concat([Buffer.from([index]), serializeHashValue(variants[index]!, value.value)]);
  }
  if (isJsonDataType(type)) return serializeJsonHash(type, value);
  if (isArrayDataType(type) || isMapDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Expected a collection hash value');
    const chunks = [encodeVarUInt(value.length)];
    if (isArrayDataType(type)) {
      const element = arrayElementDataType(type);
      for (const item of value) chunks.push(serializeHashValue(element, item));
    } else {
      const [key, item] = mapKeyValueDataTypes(type);
      for (const entry of value) {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Expected a map hash entry');
        chunks.push(serializeHashValue(key, entry[0]), serializeHashValue(item, entry[1]));
      }
    }
    return Buffer.concat(chunks);
  }
  if (isTupleDataType(type)) {
    if (!Array.isArray(value)) throw new Error('Expected a tuple hash value');
    return Buffer.concat(tupleFields(type).map((field, index) => serializeHashValue(field.type, value[index])));
  }
  return encodeNativeValue(type, value as ColumnValue);
}

function serializeJsonHash(type: DataType, value: unknown): Buffer {
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined || typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected a ${type} hash value`);
  }
  const hints = new Map(options.typedPaths.map((hint) => [hint.path, hint.type]));
  const entries = jsonObjectPathEntries(value as JsonObject, (path) => hints.has(path));
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const paths = [...new Set([...byPath.keys(), ...hints.keys()])].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const chunks: Buffer[] = [];
  for (const path of paths) {
    const entry = byPath.get(path);
    const hint = hints.get(path);
    chunks.push(encodeNativeValue('String', path));
    if (hint !== undefined && hint !== 'Dynamic') {
      const item = entry?.value;
      const normalized = item === undefined || item === null && !isNullableValueType(hint)
        ? jsonPathDefaultValue(hint) : item;
      const dynamic = jsonDynamicValueForType(normalized as Parameters<typeof jsonDynamicValueForType>[0], hint, entry?.isFloat);
      chunks.push(serializeHashValue('Dynamic', dynamic));
    } else {
      const dynamic = hint === 'Dynamic' && entry !== undefined
        ? jsonTypedDynamicValue(entry.value, entry.isFloat, entry.type)
        : entry === undefined ? null : entry.type === undefined
        ? inferJsonDynamicValue(entry.value, entry.isFloat)
        : jsonDynamicValueForType(entry.value, entry.type, entry.isFloat);
      chunks.push(serializeHashValue('Dynamic', dynamic));
    }
  }
  return Buffer.concat(chunks);
}

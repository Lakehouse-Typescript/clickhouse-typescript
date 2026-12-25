import { fixedStringLength, isFixedStringDataType } from '../../storage/fixed-string.js';
import {
  arrayElementDataType, isArrayDataType, isJsonDataType, isMapDataType, isNullableDataType, isTupleDataType,
  isVariantDataType, mapKeyValueDataTypes, tupleDataType, tupleFields, variantDataTypes, type DataType,
} from '../../storage/types.js';
import { nullable, type FunctionContext } from './registry.js';
import { bytesOf } from './support.js';

export interface Subcolumn {
  readonly type: DataType;
  readonly read: (value: unknown) => unknown;
}

const count = (value: unknown) => BigInt((value as readonly unknown[]).length);
const entries = (value: unknown) => value as readonly (readonly [unknown, unknown])[];

function arraySubcolumn(element: DataType, name: string, context: FunctionContext): Subcolumn | undefined {
  if (name === 'size0') return { type: 'UInt64', read: count };
  const level = /^size([1-9][0-9]*)$/.exec(name);
  // The sizes of the first element's level are `size0` there.
  const nested = resolveSubcolumn(element, level === null ? name : `size${Number(level[1]) - 1}`, context);
  if (nested === undefined || level !== null && !isArrayDataType(element) && !isMapDataType(element)) return undefined;
  return { type: `Array(${nested.type})` as DataType, read: (value) => (value as readonly unknown[]).map(nested.read) };
}

function mapSubcolumn(type: DataType, name: string, context: FunctionContext): Subcolumn | undefined {
  const [keyType, valueType] = mapKeyValueDataTypes(type);
  if (name === 'keys') return { type: `Array(${keyType})` as DataType, read: (value) => entries(value).map((entry) => entry[0]) };
  if (name === 'values') return { type: `Array(${valueType})` as DataType, read: (value) => entries(value).map((entry) => entry[1]) };
  if (name.startsWith('key_')) {
    const wanted = name.slice('key_'.length);
    const missing = context.defaultValue(valueType);
    return {
      type: valueType,
      read: (value) => {
        const entry = entries(value).find(([key]) => String(context.text(key, keyType)) === wanted);
        return entry === undefined ? missing : entry[1];
      },
    };
  }
  return arraySubcolumn(tupleDataType([{ name: 'keys', type: keyType }, { name: 'values', type: valueType }]), name, context);
}

function tupleSubcolumn(type: DataType, name: string, context: FunctionContext): Subcolumn | undefined {
  const fields = tupleFields(type);
  for (const [index, field] of fields.entries()) {
    const own = field.name ?? String(index + 1);
    if (name === own) return { type: field.type, read: (value) => (value as readonly unknown[])[index] };
    if (!name.startsWith(`${own}.`)) continue;
    const nested = resolveSubcolumn(field.type, name.slice(own.length + 1), context);
    if (nested !== undefined) return { type: nested.type, read: (value) => nested.read((value as readonly unknown[])[index]) };
  }
  return undefined;
}

/** Finds a subcolumn that ClickHouse can read separately, such as `size0` of an Array or `keys` of a Map. */
export function resolveSubcolumn(type: DataType, name: string, context: FunctionContext): Subcolumn | undefined {
  if (isNullableDataType(type)) {
    if (name === 'null') return { type: 'UInt8', read: (value) => value === null ? 1 : 0 };
    const nested = resolveSubcolumn(type.slice('Nullable('.length, -1) as DataType, name, context);
    return nested === undefined ? undefined
      : { type: nullable(nested.type), read: (value) => value === null ? null : nested.read(value) };
  }
  if (isArrayDataType(type)) return arraySubcolumn(arrayElementDataType(type), name, context);
  if (isMapDataType(type)) return mapSubcolumn(type, name, context);
  if (isTupleDataType(type)) return tupleSubcolumn(type, name, context);
  if (type === 'String') return name === 'size' ? { type: 'UInt64', read: (value) => BigInt(bytesOf(value).length) } : undefined;
  if (isFixedStringDataType(type)) {
    const size = BigInt(fixedStringLength(type) ?? 0);
    return name === 'size' ? { type: 'UInt64', read: () => size } : undefined;
  }
  const text = { kind: 'literal', value: name } as const;
  const column = { kind: 'identifier', name: 'value' } as const;
  let expression;
  if (isVariantDataType(type)) {
    if (!variantDataTypes(type).includes(name as DataType)) return undefined;
    expression = { kind: 'function', name: 'variantelement', arguments: [column, text] } as const;
  } else if (type === 'Dynamic') {
    expression = { kind: 'function', name: 'dynamicelement', arguments: [column, text] } as const;
  } else if (isJsonDataType(type)) {
    expression = { kind: 'identifier', name: `value.${name}` } as const;
  } else return undefined;
  const call = context.expression(expression, new Map([['value', type]]));
  return { type: call.type, read: (value) => call.evaluate([{ value }]) };
}

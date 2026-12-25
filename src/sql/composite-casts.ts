import { ClickHouseError } from '../error-definitions.js';
import { defaultValueForType } from '../storage/merge-tree.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  lowCardinalityElementDataType, mapKeyValueDataTypes, simpleAggregateFunctionInfo, tupleFields, type ArrayDataType,
  normalizeValue, type DataType,
} from '../storage/types.js';

export type CastConverter = (value: unknown) => unknown;
/** Makes the converter for two types of which none is an Array, a Tuple or a Map. */
export type ScalarCastFactory = (source: DataType, target: DataType) => CastConverter;

const isComposite = (type: DataType): boolean => isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type);

/** Whether a CAST needs `compositeCast`: one of its types is an Array, a Tuple or a Map. */
export function isCompositeCast(source: DataType, target: DataType): boolean {
  return isComposite(plainType(source)) || isComposite(plainType(target));
}

/** The converter that CAST uses from one type to another, going into arrays, tuples and maps. */
export function compositeCast(from: DataType, to: DataType, scalar: ScalarCastFactory): CastConverter {
  const holdsNull = isNullableDataType(valueType(to));
  if (holdsNull || isNullableDataType(valueType(from))) {
    const convert = from === 'Nullable(Nothing)' ? undefined
      : isComposite(plainType(to)) || isComposite(plainType(from))
        ? compositeCast(plainType(from), plainType(to), scalar) : scalar(plainType(from), to);
    return (value) => {
      if (value === null) {
        if (holdsNull) return null;
        throw new ClickHouseError('CANNOT_INSERT_NULL_IN_ORDINARY_COLUMN', 'Cannot convert NULL value to non-Nullable type');
      }
      return convert === undefined ? value : convert(value);
    };
  }
  const source = plainType(from);
  const target = plainType(to);
  if (source === target && isComposite(target)) return (value) => value;
  if (source === 'String' || !isComposite(source) && !isComposite(target)) return scalar(source, target);
  if (isArrayDataType(target)) return arrayCast(source, target, scalar);
  if (isTupleDataType(target)) return tupleCast(source, target, scalar);
  if (isMapDataType(target)) return mapCast(source, target, scalar);
  if (target === 'String' || target === 'Dynamic' || target.startsWith('Variant(') ||
      /^JSON\b/.test(target) && !isArrayDataType(source)) return scalar(source, target);
  if (/^JSON\b/.test(target)) {
    throw new ClickHouseError('TYPE_MISMATCH', `Cast to JSON can be performed only from String/Map/Object/Tuple/JSON. Got: ${source}`);
  }
  throw compositeRefusal(source, target);
}

/** Why an Array, a Tuple or a Map cannot become a value of a simple type. */
export function compositeRefusal(source: DataType, target: DataType): ClickHouseError {
  if (/^(?:DateTime64|Time64|Decimal|Enum)/.test(target)) {
    return new ClickHouseError('CANNOT_CONVERT_TYPE', `Conversion from ${source} to ${target} is not supported`);
  }
  if (target.startsWith('FixedString')) {
    return new ClickHouseError('NOT_IMPLEMENTED', 'CAST AS FixedString is only implemented for types String and FixedString');
  }
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${source} of argument of function to${/^\w+/.exec(target)?.[0] ?? target}`);
}

function valueType(type: DataType): DataType {
  const stored = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  return isLowCardinalityDataType(stored) ? lowCardinalityElementDataType(stored) : stored;
}

function plainType(type: DataType): DataType {
  const value = valueType(type);
  return isNullableDataType(value) ? value.slice('Nullable('.length, -1) as DataType : value;
}

function arrayDepth(type: DataType): number {
  const plain = plainType(type);
  return isArrayDataType(plain) ? 1 + arrayDepth(arrayElementDataType(plain)) : 0;
}

function arrayCast(source: DataType, target: ArrayDataType, scalar: ScalarCastFactory): CastConverter {
  const element = arrayElementDataType(target);
  if (isMapDataType(source)) {
    return each(compositeCast(`Tuple(${mapKeyValueDataTypes(source).join(', ')})` as DataType, element, scalar));
  }
  if (!isArrayDataType(source)) {
    throw new ClickHouseError('TYPE_MISMATCH', 'CAST AS Array can only be performed between same-dimensional Array, Map or String types');
  }
  const from = arrayElementDataType(source);
  if (from === 'Nothing') return (value) => value;
  // The numbers of an Array(UInt8) stay as they are in an Array(Bool).
  if (from === 'UInt8' && element === 'Bool') return each((value) => normalizeValue('Bool', value));
  if (arrayDepth(source) !== arrayDepth(target) && !isMapDataType(from)) {
    throw new ClickHouseError('TYPE_MISMATCH', 'CAST AS Array can only be performed between same-dimensional array types');
  }
  return each(compositeCast(from, element, scalar));
}

function each(convert: CastConverter): CastConverter {
  return (value) => (value as readonly unknown[]).map(convert);
}

function tupleCast(source: DataType, target: DataType, scalar: ScalarCastFactory): CastConverter {
  if (!isTupleDataType(source)) {
    throw new ClickHouseError('TYPE_MISMATCH', 'CAST AS Tuple can only be performed between tuple types or from String.\n' +
      `Left type: ${source}, right type: ${target}`);
  }
  const from = tupleFields(source);
  const to = tupleFields(target);
  const named = [from, to].every((fields) => fields.length > 0 && fields.every((field) => field.name !== undefined));
  if (named) {
    // Elements with names are found by name; the others get their default.
    const items = to.map((field) => {
      const index = from.findIndex((candidate) => candidate.name === field.name);
      return index < 0 ? undefined : { index, convert: compositeCast(from[index]!.type, field.type, scalar) };
    });
    return (value) => items.map((item, position) => item === undefined
      ? defaultValueForType(to[position]!.type) : item.convert((value as readonly unknown[])[item.index]));
  }
  if (from.length !== to.length) {
    throw new ClickHouseError('TYPE_MISMATCH', 'CAST AS Tuple can only be performed between tuple types with the same number of ' +
      `elements or from String.\nLeft type: ${source}, right type: ${target}`);
  }
  const items = to.map((field, index) => compositeCast(from[index]!.type, field.type, scalar));
  return (value) => items.map((convert, index) => convert((value as readonly unknown[])[index]));
}

function mapCast(source: DataType, target: DataType, scalar: ScalarCastFactory): CastConverter {
  const [key, item] = mapKeyValueDataTypes(target);
  const pair = (fromKey: DataType, fromItem: DataType): CastConverter => {
    const convertKey = compositeCast(fromKey, key, scalar);
    const convertItem = compositeCast(fromItem, item, scalar);
    return (value) => [convertKey((value as readonly unknown[])[0]), convertItem((value as readonly unknown[])[1])];
  };
  if (isMapDataType(source)) return each(pair(...mapKeyValueDataTypes(source)));
  if (isTupleDataType(source)) {
    const fields = tupleFields(source).map((field) => plainType(field.type));
    if (fields.length !== 2) {
      throw new ClickHouseError('TYPE_MISMATCH',
        `CAST AS Map from tuple requires 2 elements. Left type: ${source}, right type: ${target}`);
    }
    if (!fields.every(isArrayDataType)) {
      throw new ClickHouseError('TYPE_MISMATCH',
        `CAST AS Map from tuple requires 2 array elements. Left type: ${source}, right type: ${target}`);
    }
    const convert = pair(arrayElementDataType(fields[0]!), arrayElementDataType(fields[1]!));
    return (value) => {
      const [keys, items] = value as readonly (readonly unknown[])[];
      if (keys!.length !== items!.length) {
        throw new ClickHouseError('TYPE_MISMATCH', 'CAST AS Map can only be performed from tuple of arrays with equal sizes.');
      }
      return keys!.map((entry, index) => convert([entry, items![index]]));
    };
  }
  if (isArrayDataType(source)) {
    const element = arrayElementDataType(source);
    if (element === 'Nothing') return (value) => value;
    const fields = isTupleDataType(element) ? tupleFields(element) : [];
    if (fields.length !== 2) {
      throw new ClickHouseError('TYPE_MISMATCH',
        `CAST AS Map from array requires nested tuple of 2 elements. Left type: ${source}, right type: ${target}`);
    }
    return each(pair(fields[0]!.type, fields[1]!.type));
  }
  throw new ClickHouseError('TYPE_MISMATCH', `Unsupported types to CAST AS Map. Left type: ${source}, right type: ${target}`);
}

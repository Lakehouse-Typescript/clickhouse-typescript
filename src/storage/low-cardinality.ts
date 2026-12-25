import { isGeoDataType } from './geo-types.js';
import {
  arrayElementDataType, isArrayDataType, isDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  lowCardinalityElementDataType, mapDataType, mapKeyValueDataTypes, tupleDataType, tupleFields, type DataType,
} from './types.js';

/** The type without LowCardinality, also inside arrays, maps and tuples. */
export function removeLowCardinalityFromType(type: DataType): DataType {
  if (isGeoDataType(type)) return type;
  if (isLowCardinalityDataType(type)) return removeLowCardinalityFromType(lowCardinalityElementDataType(type));
  if (isArrayDataType(type)) return `Array(${removeLowCardinalityFromType(arrayElementDataType(type))})` as DataType;
  if (isNullableDataType(type)) return `Nullable(${removeLowCardinalityFromType(type.slice(9, -1) as DataType)})` as DataType;
  if (isMapDataType(type)) {
    const [key, value] = mapKeyValueDataTypes(type);
    return mapDataType(removeLowCardinalityFromType(key), removeLowCardinalityFromType(value));
  }
  if (isTupleDataType(type)) return tupleDataType(tupleFields(type).map((field) => ({
    ...(field.name === undefined ? {} : { name: field.name }), type: removeLowCardinalityFromType(field.type),
  })));
  return type;
}

/** `LowCardinality(type)`, or the type itself where it cannot be inside LowCardinality. */
export function lowCardinalityIfAllowed(type: DataType): DataType {
  const wrapped = `LowCardinality(${type})`;
  return isDataType(wrapped) ? wrapped : type;
}

import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isTupleDataType, isVariantDataType,
  lowCardinalityElementDataType, mapKeyValueDataTypes, simpleAggregateFunctionInfo, tupleFields, variantDataTypes,
} from '../../storage/types.js';

const GEO_TYPES: Readonly<Record<string, string>> = {
  Point: 'Tuple(Float64, Float64)', Ring: 'Array(Tuple(Float64, Float64))', LineString: 'Array(Tuple(Float64, Float64))',
  MultiPoint: 'Array(Tuple(Float64, Float64))',
  Polygon: 'Array(Array(Tuple(Float64, Float64)))', MultiLineString: 'Array(Array(Tuple(Float64, Float64)))',
  MultiPolygon: 'Array(Array(Array(Tuple(Float64, Float64))))',
};

/** The type that decides the representation: without LowCardinality, SimpleAggregateFunction and geometric names. */
export function storedType(type: string): string {
  const simple = simpleAggregateFunctionInfo(type);
  if (simple !== undefined) return storedType(simple.argumentType);
  if (isLowCardinalityDataType(type)) return lowCardinalityElementDataType(type);
  return GEO_TYPES[type] ?? type;
}

export type TypeShape =
  | { readonly kind: 'nullable'; readonly inner: string }
  | { readonly kind: 'array'; readonly element: string }
  | { readonly kind: 'tuple'; readonly fields: readonly { readonly name?: string; readonly type: string }[] }
  | { readonly kind: 'map'; readonly key: string; readonly value: string }
  | { readonly kind: 'variant'; readonly types: readonly string[] }
  | { readonly kind: 'scalar'; readonly type: string };

export function typeShape(source: string): TypeShape {
  const type = storedType(source);
  if (type.startsWith('Nullable(')) return { kind: 'nullable', inner: type.slice(9, -1) };
  if (isArrayDataType(type)) return { kind: 'array', element: arrayElementDataType(type) };
  if (isTupleDataType(type)) return { kind: 'tuple', fields: tupleFields(type) };
  if (isMapDataType(type)) {
    const [key, value] = mapKeyValueDataTypes(type);
    return { kind: 'map', key, value };
  }
  if (isVariantDataType(type)) return { kind: 'variant', types: variantDataTypes(type) };
  return { kind: 'scalar', type };
}

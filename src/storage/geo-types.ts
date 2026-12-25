/**
 * ClickHouse's named geometric types. A type keeps its own name, but its values have the layout of the type it stands for.
 */
const LAYOUTS = {
  Point: 'Tuple(Float64, Float64)',
  Ring: 'Array(Point)',
  LineString: 'Array(Point)',
  MultiPoint: 'Array(Point)',
  MultiLineString: 'Array(LineString)',
  Polygon: 'Array(Ring)',
  MultiPolygon: 'Array(Polygon)',
  Geometry: 'Variant(LineString, MultiLineString, MultiPolygon, Point, Polygon, Ring, MultiPoint)',
} as const;

export type GeoArrayDataType = 'Ring' | 'LineString' | 'MultiPoint' | 'MultiLineString' | 'Polygon' | 'MultiPolygon';
export type GeoDataType = 'Point' | GeoArrayDataType | 'Geometry';

/** The types of a Geometry value in the order of their discriminators, which is not alphabetical. */
export const GEOMETRY_VARIANTS = ['LineString', 'MultiLineString', 'MultiPolygon', 'Point', 'Polygon', 'Ring', 'MultiPoint'] as const;

const layouts: ReadonlyMap<string, string> = new Map(Object.entries(LAYOUTS));

export function isGeoDataType(value: string): value is GeoDataType {
  return layouts.has(value);
}

export function isGeoArrayDataType(value: string): value is GeoArrayDataType {
  return layouts.get(value)?.startsWith('Array(') === true;
}

/** Replaces the name of a geometric type with the type it stands for. Other types stay as they are. */
export function geoTypeLayout(value: string): string {
  return layouts.get(value) ?? value;
}

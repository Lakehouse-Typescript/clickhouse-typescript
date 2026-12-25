import { ClickHouseError } from '../../error-definitions.js';
import { isGeoDataType, type GeoDataType } from '../../storage/geo-types.js';
import { arrayElementDataType, isArrayDataType, type DataType } from '../../storage/types.js';
import { samePoint, type GeoMultiPolygon, type GeoPoint, type GeoPolygon, type GeoRing } from './geo-geometry.js';
import { bytesOf } from './support.js';

export type GeometryKind = Exclude<GeoDataType, 'Geometry'>;

/** A geometry whose points have the engine's layout: pairs of numbers. */
export type GeometryValue =
  | { readonly kind: 'Point'; readonly value: GeoPoint }
  | { readonly kind: 'Ring' | 'LineString' | 'MultiPoint'; readonly value: GeoRing }
  | { readonly kind: 'Polygon' | 'MultiLineString'; readonly value: GeoPolygon }
  | { readonly kind: 'MultiPolygon'; readonly value: GeoMultiPolygon };

const KINDS_BY_DEPTH = ['Point', 'Ring', 'Polygon', 'MultiPolygon'] as const;
const NAMED_DEPTHS: Readonly<Record<GeometryKind, number>> = {
  Point: 0, Ring: 1, LineString: 1, MultiPoint: 1, Polygon: 2, MultiLineString: 2, MultiPolygon: 3,
};

/** How many arrays surround the points of a type, or `undefined` when its points are not pairs of Float64. */
export function geometryDepth(type: DataType): number | undefined {
  if (type === 'Tuple(Float64, Float64)') return 0;
  if (isGeoDataType(type)) return type === 'Geometry' ? undefined : NAMED_DEPTHS[type];
  if (!isArrayDataType(type)) return undefined;
  const depth = geometryDepth(arrayElementDataType(type));
  return depth === undefined || depth > 2 ? undefined : depth + 1;
}

/** The geometry that ClickHouse sees in a type. Plain arrays of points count as rings and polygons. */
export function geometryKind(type: DataType): GeometryKind | undefined {
  if (isGeoDataType(type)) return type === 'Geometry' ? undefined : type;
  const depth = geometryDepth(type);
  return depth === undefined ? undefined : KINDS_BY_DEPTH[depth];
}

function checkCoordinate(value: number): void {
  if (Number.isFinite(value)) return;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Point's component must not be ${Number.isNaN(value) ? 'NaN' : 'infinite'}`);
}

function checkPoints(value: unknown, depth: number): void {
  if (depth === 0) {
    checkCoordinate((value as GeoPoint)[0]);
    checkCoordinate((value as GeoPoint)[1]);
    return;
  }
  for (const item of value as readonly unknown[]) checkPoints(item, depth - 1);
}

/** Prepares reading a geometry argument. The reader refuses coordinates that are not finite, like ClickHouse. */
export function geometryReader(type: DataType): (value: unknown) => GeometryValue {
  const kind = geometryKind(type);
  if (kind === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Unknown geometry type ${type}`);
  const depth = NAMED_DEPTHS[kind];
  return (value) => {
    checkPoints(value, depth);
    return { kind, value } as GeometryValue;
  };
}

/** Repeats the first point at the end of an open ring, like boost::geometry does when it writes a polygon. */
export function closedPoints(ring: GeoRing): GeoRing {
  return ring.length > 1 && !samePoint(ring[0]!, ring[ring.length - 1]!) ? [...ring, ring[0]!] : ring;
}

export type { GeoMultiPolygon, GeoPoint, GeoPolygon, GeoRing };

/** Prints a coordinate like a C++ stream with the default precision of 6 digits. */
export function streamNumber(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  if (value === 0) return Object.is(value, -0) ? '-0' : '0';
  const [digits, power] = value.toExponential(5).split('e') as [string, string];
  const exponent = Number(power);
  if (exponent >= -4 && exponent < 6) return String(Number(value.toPrecision(6)));
  return `${Number(digits)}e${power[0]!}${power.slice(1).padStart(2, '0')}`;
}

/** Decodes text byte by byte, so that error messages and token positions keep invalid UTF-8. */
export function latinText(value: unknown): string {
  return typeof value === 'string' ? value : bytesOf(value).toString('latin1');
}

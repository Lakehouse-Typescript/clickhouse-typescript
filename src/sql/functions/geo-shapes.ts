import { ClickHouseError } from '../../error-definitions.js';
import { isDynamicValue, type DataType } from '../../storage/types.js';
import { asin, atan, cos, ExtendedSum, sin, tan } from './exact-math.js';
import { doubledArea, nearlyEqual, sideOf } from './geo-geometry.js';
import { withVariants } from './geo-support.js';
import {
  geometryKind, geometryReader, type GeometryKind, type GeometryValue, type GeoPoint, type GeoPolygon, type GeoRing,
} from './geo-values.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';

const RADIANS = Math.PI / 180;

/** The difference of two longitudes between -pi and pi, or pi when they are opposite. */
function longitudeStep(from: number, to: number): number {
  const isHalfTurn = (angle: number): boolean => nearlyEqual(Math.abs(angle), Math.PI);
  const step = to - from;
  if (isHalfTurn(step)) return Math.PI;
  if (Math.abs(step) <= Math.PI) return step;
  const wrapped = step > 0 ? (step + Math.PI) % (2 * Math.PI) - Math.PI : (step - Math.PI) % (2 * Math.PI) + Math.PI;
  return step > 0 ? isHalfTurn(wrapped) ? Math.PI : wrapped : Math.abs(wrapped) === Math.PI ? Math.PI : wrapped;
}

/** The signed area on the unit sphere with the formulas of boost::geometry::strategy::area::spherical. */
export function sphericalArea(ring: GeoRing): number {
  let sum = 0, crossings = 0;
  for (let index = 1; index < ring.length; index += 1) {
    const [lon1, lat1] = ring[index - 1]!, [lon2, lat2] = ring[index]!;
    if (nearlyEqual(lon1, lon2)) continue;
    const step = longitudeStep(lon1 * RADIANS, lon2 * RADIANS);
    if (step === Math.PI) {
      sum += Math.PI;
      crossings += 1;
      continue;
    }
    const tan1 = tan(lat1 * RADIANS * 0.5), tan2 = tan(lat2 * RADIANS * 0.5);
    sum += 2 * atan((tan1 + tan2) / (tan1 * tan2 + 1) * tan(step * 0.5));
    if (crossesPrimeMeridian(lon1 * RADIANS, lon2 * RADIANS)) crossings += 1;
  }
  if (crossings % 2 === 0) return sum;
  const rest = 2 * Math.PI * (1 + Math.trunc(crossings / 2)) - Math.abs(sum);
  return sum > 0 ? -rest : rest;
}

function crossesPrimeMeridian(lon1: number, lon2: number): boolean {
  const turn = 2 * Math.PI;
  const wrap = (lon: number): number => lon - Math.floor(lon / turn) * turn;
  const first = wrap(lon1), second = wrap(lon2);
  const smaller = Math.min(first, second), larger = Math.max(first, second);
  return larger > Math.PI && smaller < Math.PI && larger - smaller > Math.PI;
}

/** The distance on the unit sphere with the haversine formula. */
export function haversineDistance(a: GeoPoint, b: GeoPoint): number {
  return 2 * asin(Math.sqrt(haversine(a[0] * RADIANS, a[1] * RADIANS, b[0] * RADIANS, b[1] * RADIANS)));
}

export function haversine(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const latitude = sin((lat2 - lat1) / 2), longitude = sin((lon2 - lon1) / 2);
  return latitude * latitude + cos(lat1) * cos(lat2) * (longitude * longitude);
}

function planeDistance(a: GeoPoint, b: GeoPoint): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  return Math.sqrt(dx * dx + dy * dy);
}

type Measure = (geometry: GeometryValue) => number;

/** Areas add up over all rings. Points and lines have none. */
function areaMeasure(ofRing: (ring: GeoRing) => number): Measure {
  const ofClosedRing = (ring: GeoRing): number => ring.length < 4 ? 0 : ofRing(ring);
  const ofPolygon = (polygon: GeoPolygon): number =>
    polygon.length === 0 ? 0 : ofClosedRing(polygon[0]!) + polygon.slice(1).reduce((sum, ring) => sum + ofClosedRing(ring), 0);
  return ({ kind, value }) => {
    switch (kind) {
      case 'Ring': return ofClosedRing(value);
      case 'Polygon': return ofPolygon(value);
      case 'MultiPolygon': return value.reduce((sum, polygon) => sum + ofPolygon(polygon), 0);
      default: return 0;
    }
  };
}

/** Boost adds up lengths as long double. */
function perimeterMeasure(distance: (a: GeoPoint, b: GeoPoint) => number): Measure {
  const ofRing = (ring: GeoRing): ExtendedSum => {
    const sum = new ExtendedSum();
    for (let index = 1; index < ring.length; index += 1) sum.add(distance(ring[index - 1]!, ring[index]!));
    return sum;
  };
  const total = (sums: readonly ExtendedSum[]): ExtendedSum =>
    sums.reduce((sum, part) => sum.addSum(part), new ExtendedSum());
  const ofPolygon = (polygon: GeoPolygon): ExtendedSum =>
    polygon.length === 0 ? new ExtendedSum() : total(polygon.slice(1).map(ofRing)).addSum(ofRing(polygon[0]!));
  return ({ kind, value }) => {
    switch (kind) {
      case 'Ring': return ofRing(value).toNumber();
      case 'Polygon': return ofPolygon(value).toNumber();
      case 'MultiPolygon': return total(value.map(ofPolygon)).toNumber();
      default: return 0;
    }
  };
}

const areaOf = areaMeasure((ring) => doubledArea(ring) / 2);
const sphericalAreaOf = areaMeasure(sphericalArea);
const perimeterOf = perimeterMeasure(planeDistance);
const sphericalPerimeterOf = perimeterMeasure(haversineDistance);

/** A measure that knows the type Geometry and returns zero for a missing geometry. */
function geometryMeasure(name: string, measure: Measure): ScalarFunction {
  return {
    name,
    arguments: 1,
    nulls: 'custom',
    result: ([argument], context) => {
      const { type, declaredType } = argument!;
      if (type === 'Nullable(Nothing)') return type;
      if (type !== 'Geometry' && geometryKind(type) === undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `First argument of function ${context.name} should be Geometry, got ${declaredType}`);
      }
      return 'Float64';
    },
    prepare: ([argument]) => {
      const type = argument!.type;
      if (type === 'Nullable(Nothing)') return () => null;
      // These functions do not check that the coordinates are finite.
      if (type === 'Geometry') {
        return ([value]) => isDynamicValue(value) ? measure({ kind: value.type, value: value.value } as GeometryValue) : 0;
      }
      const kind = geometryKind(type);
      return ([value]) => measure({ kind, value } as GeometryValue);
    },
  };
}

/** Refuses the types that a polygon function cannot use, with ClickHouse's message. */
export function requirePolygons(
  args: readonly FunctionArgument[], context: FunctionContext, refused: readonly GeometryKind[] = ['Point'],
): void {
  for (const { type, declaredType } of args) {
    const kind = geometryKind(type);
    if (kind === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Unknown geometry type ${declaredType}`);
    if (!refused.includes(kind)) continue;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `${args.length === 1 ? 'The' : 'Any'} argument of function ${context.name} must not be ${kind}`);
  }
}

function polygonMeasure(name: string, measure: Measure): ScalarFunction {
  return withVariants({
    name,
    arguments: 1,
    result: (args, context) => {
      requirePolygons(args, context);
      return 'Float64' as DataType;
    },
    prepare: ([argument]) => {
      const read = geometryReader(argument!.type);
      return ([value]) => measure(read(value));
    },
  });
}

function pointsOf(value: unknown): readonly GeoPoint[] {
  const items = value as readonly unknown[];
  return typeof items[0] === 'number' ? [value as GeoPoint] : items.flatMap(pointsOf);
}

/** The convex hull as a closed clockwise ring that starts at the leftmost point, without points on its edges. */
function convexHull(input: readonly GeoPoint[]): GeoRing {
  if (input.length === 0) return [];
  const points = [...input].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const first = points[0]!, last = points[points.length - 1]!;
  const build = (keep: 1 | -1): GeoPoint[] => {
    const hull: GeoPoint[] = [first];
    for (const point of points) {
      if (sideOf(first, last, point) !== keep) continue;
      push(hull, point, keep);
    }
    push(hull, last, keep);
    return hull;
  };
  const push = (hull: GeoPoint[], point: GeoPoint, keep: 1 | -1): void => {
    while (hull.length > 1 && sideOf(hull[hull.length - 2]!, hull[hull.length - 1]!, point) !== -keep) hull.pop();
    hull.push(point);
  };
  const upper = build(1), lower = build(-1).reverse();
  const isPoint = first[0] === last[0] && first[1] === last[1];
  const ring = isPoint ? [first] : [...upper, ...lower.slice(1)];
  while (ring.length < 4) ring.push(first);
  return ring;
}

const polygonConvexHull: ScalarFunction = {
  name: 'polygonConvexHullCartesian',
  arguments: 1,
  result: ([argument], context) => {
    if (argument!.type === 'Geometry') return 'Polygon';
    const kind = geometryKind(argument!.type);
    if (kind === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Unknown geometry type ${argument!.declaredType}`);
    if (kind === 'Point') {
      throw new ClickHouseError('BAD_ARGUMENTS', `The argument of function ${context.name} must not be a Point`);
    }
    return 'Polygon';
  },
  prepare: ([argument], context) => {
    const isGeometry = argument!.type === 'Geometry';
    return ([value]) => {
      if (isGeometry && !isDynamicValue(value)) return [];
      const type = (isDynamicValue(value) ? value.type : argument!.type) as DataType;
      if (type === 'Point') {
        throw new ClickHouseError('BAD_ARGUMENTS', `The argument of function ${context.name} must not be a Point`);
      }
      return [convexHull(pointsOf(geometryReader(type)(isDynamicValue(value) ? value.value : value).value))];
    };
  },
};

export const GEO_SHAPE_FUNCTIONS: readonly ScalarFunction[] = [
  geometryMeasure('areaCartesian', areaOf), geometryMeasure('areaSpherical', sphericalAreaOf),
  geometryMeasure('perimeterCartesian', perimeterOf), geometryMeasure('perimeterSpherical', sphericalPerimeterOf),
  polygonMeasure('polygonAreaCartesian', areaOf), polygonMeasure('polygonAreaSpherical', sphericalAreaOf),
  polygonMeasure('polygonPerimeterCartesian', perimeterOf), polygonMeasure('polygonPerimeterSpherical', sphericalPerimeterOf),
  polygonConvexHull,
];

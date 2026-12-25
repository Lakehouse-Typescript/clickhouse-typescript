import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import { distanceBetween, intersect, isWithin, shapeOf, type Shape } from './geo-arrangement.js';
import { correctPolygon, correctRing, doubledArea, nearlyEqual, samePoint } from './geo-geometry.js';
import { requirePolygons } from './geo-shapes.js';
import { withVariants } from './geo-support.js';
import { PLANE, SPHERE, type Surface } from './geo-surfaces.js';
import { geometryKind, geometryReader, type GeometryKind, type GeometryValue, type GeoPolygon, type GeoRing } from './geo-values.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';

type Compare = (first: GeometryValue, second: GeometryValue) => number;

const NOT_AREAS: readonly GeometryKind[] = ['Point', 'MultiPoint', 'LineString', 'MultiLineString'];

function requireGeometries(args: readonly FunctionArgument[], context: FunctionContext): void {
  for (const { type, declaredType } of args) {
    if (geometryKind(type) !== undefined) continue;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Argument of function ${context.name} has type ${declaredType} which is not a geometry type`);
  }
}

function relation(
  name: string, type: DataType, check: (args: readonly FunctionArgument[], context: FunctionContext) => void, compare: Compare,
): ScalarFunction {
  return withVariants({
    name,
    arguments: 2,
    result: (args, context) => {
      check(args, context);
      return type;
    },
    prepare: (args) => {
      const [readFirst, readSecond] = [geometryReader(args[0]!.type), geometryReader(args[1]!.type)];
      return ([first, second]) => compare(readFirst(first), readSecond(second));
    },
  });
}

const isEmpty = <V>({ points, lines, polygons }: Shape<V>): boolean =>
  points.length === 0 && [...lines, ...polygons.flat()].every((path) => path.length === 0);

function distanceOn<V>(surface: Surface<V>): Compare {
  return (first, second) => {
    const a = shapeOf(surface, first), b = shapeOf(surface, second);
    if (isEmpty(a) || isEmpty(b)) {
      throw new ClickHouseError('STD_EXCEPTION', 'std::exception. Code: 1001, type: ' +
        'boost::wrapexcept<boost::geometry::empty_input_exception>, e.what() = Boost.Geometry Empty-Input exception');
    }
    return intersect(surface, a, b) ? 0 : distanceBetween(surface, a, b);
  };
}

const intersectOn = <V>(surface: Surface<V>): Compare => (first, second) =>
  Number(intersect(surface, shapeOf(surface, first), shapeOf(surface, second)));

function withinOn<V>(surface: Surface<V>): Compare {
  return (first, second) => {
    const isFlat = polygonsOf(first).flat().every((ring) => ring.length < 4 || nearlyEqual(doubledArea(ring), 0));
    return Number(isWithin(surface, shapeOf(surface, first), shapeOf(surface, second), isFlat));
  };
}

function polygonsOf({ kind, value }: GeometryValue): readonly GeoPolygon[] {
  switch (kind) {
    case 'Ring': return [[correctRing(value, true)]];
    case 'Polygon': return [correctPolygon(value, true)];
    case 'MultiPolygon': return value.map((polygon) => correctPolygon(polygon, true));
    default: return [];
  }
}

/** The start and the direction of a side of a ring. */
type Vector = readonly [x: number, y: number, dx: number, dy: number];

const isParallel = (a: Vector, b: Vector): boolean => nearlyEqual(a[2], b[2]) && nearlyEqual(a[3], b[3]);

/** The sides of a ring without corners in the middle of a straight side, like boost::geometry's collected vectors. */
function sidesOf(ring: GeoRing): Vector[] {
  const sides: Vector[] = [];
  for (let index = 1; index < ring.length; index += 1) {
    const [x, y] = ring[index - 1]!, [nextX, nextY] = ring[index]!;
    const length = Math.sqrt((nextX - x) * (nextX - x) + (nextY - y) * (nextY - y));
    if (!(length > 0)) continue;
    const side: Vector = [x, y, (nextX - x) / length, (nextY - y) / length];
    if (sides.length === 0 || !isParallel(side, sides[sides.length - 1]!)) sides.push(side);
  }
  return sides.length > 1 && isParallel(sides[0]!, sides[sides.length - 1]!) ? sides.slice(1) : sides;
}

function equalAreas(first: GeometryValue, second: GeometryValue): boolean {
  const a = polygonsOf(first).flat(), b = polygonsOf(second).flat();
  const area = (rings: readonly GeoRing[]): number =>
    rings.reduce((sum, ring) => sum + (ring.length < 4 ? 0 : doubledArea(ring) / 2), 0);
  if (!nearlyEqual(area(a), area(b))) return false;
  const order = (left: Vector, right: Vector): number => {
    const position = left.findIndex((value, index) => !nearlyEqual(value, right[index]!));
    return position < 0 ? 0 : left[position]! - right[position]!;
  };
  const sidesA = a.flatMap(sidesOf).sort(order), sidesB = b.flatMap(sidesOf).sort(order);
  return sidesA.length === sidesB.length && sidesA.every((side, index) => {
    const other = sidesB[index]!;
    return nearlyEqual(side[0], other[0]) && nearlyEqual(side[1], other[1]) && isParallel(side, other);
  });
}

function pointsCover(points: GeoRing, others: GeoRing): boolean {
  return others.every((other) => points.some((point) => samePoint(point, other)));
}

const equalsOnPlane: Compare = (first, second) => {
  const areas: readonly GeometryKind[] = ['Ring', 'Polygon', 'MultiPolygon'];
  if (areas.includes(first.kind) || areas.includes(second.kind)) {
    return Number(areas.includes(first.kind) && areas.includes(second.kind) && equalAreas(first, second));
  }
  if (first.kind === 'MultiPoint' || second.kind === 'MultiPoint') {
    return Number(first.kind === 'MultiPoint' && second.kind === 'MultiPoint' && first.value.length > 0 && second.value.length > 0
      && pointsCover(first.value, second.value) && pointsCover(second.value, first.value));
  }
  return Number(linesCover(first, second) && linesCover(second, first));
};

/** Whether the lines of the first geometry cover those of the second one. */
function linesCover(first: GeometryValue, second: GeometryValue): boolean {
  const pathsOf = ({ kind, value }: GeometryValue): readonly GeoRing[] =>
    kind === 'LineString' ? [value] : kind === 'MultiLineString' ? value : [];
  const segments = (geometry: GeometryValue): Segment[] => pathsOf(geometry).flatMap((path) =>
    path.slice(1).map((to, index): Segment => [path[index]!, to])).filter(([from, to]) => !samePoint(from, to));
  const covering = segments(first), covered = segments(second);
  return covered.length > 0 && covered.every((segment) => isCovered(segment, covering));
}

type Segment = readonly [GeoRing[number], GeoRing[number]];

function isCovered([from, to]: Segment, covering: readonly Segment[]): boolean {
  let start = from;
  for (;;) {
    // Moves on to the end of a segment that contains the start and goes the same way.
    let farthest = start;
    for (const [a, b] of covering) {
      if (PLANE.side(from, to, a) !== 0 || PLANE.side(from, to, b) !== 0 || !PLANE.isBetween(start, a, b)) continue;
      if (PLANE.isBetween(to, a, b)) return true;
      const next = [a, b].find((point) => PLANE.isBetween(point, start, to) && !samePoint(point, start));
      if (next !== undefined && PLANE.isBetween(farthest, start, next)) farthest = next;
    }
    if (samePoint(farthest, start)) return false;
    start = farthest;
  }
}

const areasOnly = (args: readonly FunctionArgument[], context: FunctionContext): void => requirePolygons(args, context, NOT_AREAS);
const noPoints = (args: readonly FunctionArgument[], context: FunctionContext): void => requirePolygons(args, context);

export const GEO_RELATION_FUNCTIONS: readonly ScalarFunction[] = [
  relation('polygonsDistanceCartesian', 'Float64', noPoints, distanceOn(PLANE)),
  relation('polygonsDistanceSpherical', 'Float64', noPoints, distanceOn(SPHERE)),
  relation('polygonsEqualsCartesian', 'UInt8', noPoints, equalsOnPlane),
  relation('polygonsWithinCartesian', 'UInt8', areasOnly, withinOn(PLANE)),
  relation('polygonsWithinSpherical', 'UInt8', areasOnly, withinOn(SPHERE)),
  relation('polygonsIntersectCartesian', 'UInt8', areasOnly, intersectOn(PLANE)),
  relation('polygonsIntersectSpherical', 'UInt8', areasOnly, intersectOn(SPHERE)),
  relation('geometryIntersectCartesian', 'UInt8', requireGeometries, intersectOn(PLANE)),
  relation('geometryIntersectSpherical', 'UInt8', requireGeometries, intersectOn(SPHERE)),
];

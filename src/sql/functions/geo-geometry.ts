// Plane geometry with the rules of Boost.Geometry, which ClickHouse uses: nearly equal coordinates count as equal.

export type GeoPoint = readonly [x: number, y: number];
export type GeoRing = readonly GeoPoint[];
/** The outer ring and then the holes. */
export type GeoPolygon = readonly GeoRing[];
export type GeoMultiPolygon = readonly GeoPolygon[];

const EPSILON = 2 ** -52;

/** Equality with a tolerance of one epsilon, relative to the larger number but at least absolute. */
export function nearlyEqual(a: number, b: number): boolean {
  if (a === b) return true;
  const difference = Math.abs(a - b);
  return difference < Infinity && difference <= EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
}

export function samePoint(a: GeoPoint, b: GeoPoint): boolean {
  return nearlyEqual(a[0], b[0]) && nearlyEqual(a[1], b[1]);
}

/** On which side of the line from `a` to `b` the point lies: 1 for left, -1 for right and 0 on the line. */
export function sideOf(a: GeoPoint, b: GeoPoint, point: GeoPoint): -1 | 0 | 1 {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const px = point[0] - a[0], py = point[1] - a[1];
  const value = dx * py - dy * px;
  if (value === 0) return 0;
  const factor = Math.max(1, Math.abs(dx), Math.abs(dy), Math.abs(px), Math.abs(py));
  return Math.abs(value) <= EPSILON * factor ? 0 : value > 0 ? 1 : -1;
}

/** Twice the area of a closed ring; positive when the points go clockwise. */
export function doubledArea(ring: GeoRing): number {
  let sum = 0;
  for (let index = 1; index < ring.length; index += 1) {
    const a = ring[index - 1]!, b = ring[index]!;
    sum += (a[0] + b[0]) * (a[1] - b[1]);
  }
  return sum;
}

export function isClosed(ring: GeoRing): boolean {
  return ring.length > 0 && samePoint(ring[0]!, ring[ring.length - 1]!);
}

/** Closes a ring and turns it to the wanted direction, like boost::geometry::correct. */
export function correctRing(ring: GeoRing, clockwise: boolean, areaOf = doubledArea): GeoRing {
  const closed = ring.length > 2 && !isClosed(ring) ? [...ring, ring[0]!] : ring;
  if (closed.length < 4) return closed;
  const area = areaOf(closed);
  return (clockwise ? area < 0 : area > 0) ? [...closed].reverse() : closed;
}

export function correctPolygon(polygon: GeoPolygon, clockwise: boolean, areaOf = doubledArea): GeoPolygon {
  return polygon.map((ring, index) => correctRing(ring, index === 0 ? clockwise : !clockwise, areaOf));
}

/** Position of a point relative to a closed ring: 1 inside, 0 on the border, -1 outside. */
export function positionInRing(x: number, y: number, ring: GeoRing): -1 | 0 | 1 {
  if (ring.length < 4) return -1;
  let count = 0;
  for (let index = 1; index < ring.length; index += 1) {
    const step = crossing(x, y, ring[index - 1]!, ring[index]!);
    if (step === undefined) return 0;
    count += step;
  }
  return count === 0 ? -1 : 1;
}

/**
 * What one edge adds to twice the winding number of a point, or `undefined` when the point lies on the edge.
 * An edge that starts or ends at the x of the point counts half.
 */
export function crossing(x: number, y: number, a: GeoPoint, b: GeoPoint): number | undefined {
  const [ax, ay] = a, [bx, by] = b;
  const startsHere = nearlyEqual(ax, x), endsHere = nearlyEqual(bx, x);
  if (startsHere && endsHere) return (ay <= y && by >= y) || (by <= y && ay >= y) ? undefined : 0;
  if (startsHere || endsHere) {
    const count = startsHere ? (bx > x ? 1 : -1) : ax > x ? -1 : 1;
    const level = startsHere ? ay : by;
    if (nearlyEqual(y, level)) return undefined;
    return y < level ? 0 : count;
  }
  const count = ax < x && bx > x ? 2 : bx < x && ax > x ? -2 : 0;
  if (count === 0) return 0;
  const side = sideOf(a, b, [x, y]);
  return side === 0 ? undefined : side * count > 0 ? count : 0;
}

/** Position of a point relative to a polygon with holes. */
export function positionInPolygon(x: number, y: number, polygon: GeoPolygon): -1 | 0 | 1 {
  for (let index = 0; index < polygon.length; index += 1) {
    const position = positionInRing(x, y, polygon[index]!);
    if (index === 0 ? position !== 1 : position !== -1) return index === 0 ? position : position === 0 ? 0 : -1;
  }
  return polygon.length === 0 ? -1 : 1;
}

export function positionInMultiPolygon(x: number, y: number, polygons: GeoMultiPolygon): -1 | 0 | 1 {
  let best: -1 | 0 | 1 = -1;
  for (const polygon of polygons) {
    const position = positionInPolygon(x, y, polygon);
    if (position === 1) return 1;
    if (position === 0) best = 0;
  }
  return best;
}

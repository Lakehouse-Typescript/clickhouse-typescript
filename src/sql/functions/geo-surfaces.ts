import { asin, atan2, cos, sin } from './exact-math.js';
import { doubledArea, nearlyEqual, positionInRing, samePoint, sideOf, type GeoPoint, type GeoRing } from './geo-geometry.js';
import { sphericalArea } from './geo-shapes.js';

// The plane and the sphere, with the rules and formulas of Boost.Geometry that ClickHouse uses.

export type Side = -1 | 0 | 1;

/** What the algorithms on geometries need to know about a surface. `V` is a prepared point. */
export interface Surface<V> {
  prepare(point: GeoPoint): V;
  /** A number with the sign of the area of a closed ring: positive when the points go clockwise. */
  area(ring: GeoRing): number;
  same(a: V, b: V): boolean;
  /** 1 when the point lies on the left of the line from `a` to `b`, -1 on the right and 0 on the line. */
  side(a: V, b: V, point: V): Side;
  /** Whether a point of the line through `a` and `b` lies between them. */
  isBetween(point: V, a: V, b: V): boolean;
  /** Whether two segments whose ends lie on different sides of each other really cross. */
  isCrossing(sideOfFirst: Side, sideOfSecond: Side): boolean;
  middle(a: V, b: V): V;
  /** The common point of two segments that cross. */
  crossing(a: V, b: V, c: V, d: V): GeoPoint;
  /** The angle, counterclockwise, in which the line from `a` to `b` leaves one of its points. */
  direction(point: V, a: V, b: V): number;
  /** A quick check whether two segments can have common points. */
  mayMeet(a: V, b: V, c: V, d: V): boolean;
  /** Position of a point relative to a closed ring: 1 inside, 0 on the border, -1 outside. */
  positionInRing(point: V, ring: readonly V[]): Side;
  /** A number that grows with the distance between a point and a segment. */
  comparableDistance(point: V, a: V, b: V): number;
  distance(comparable: number): number;
}

/** Computes the point from the shorter segment, unless the point is much closer to an end of the other one. */
function crossingOnPlane(a: GeoPoint, b: GeoPoint, c: GeoPoint, d: GeoPoint): GeoPoint {
  const ax = b[0] - a[0], ay = b[1] - a[1], cx = d[0] - c[0], cy = d[1] - c[1];
  const determinant = ax * cy - cx * ay;
  const partOfFirst = cx * (a[1] - c[1]) - (a[0] - c[0]) * cy, partOfSecond = ax * (c[1] - a[1]) - (c[0] - a[0]) * ay;
  const lengthOfFirst = ax * ax + ay * ay, lengthOfSecond = cx * cx + cy * cy;
  const longest = Math.max(lengthOfFirst, lengthOfSecond);
  const score = (length: number, part: number, whole: number): number =>
    1 - length / longest + 5 * Math.min(1, 2 * Math.abs(0.5 - part * 1e6 / whole / 1e6));
  const useFirst = score(lengthOfFirst, partOfFirst, determinant) > score(lengthOfSecond, partOfSecond, -determinant);
  let point: GeoPoint = useFirst
    ? [a[0] + ax * partOfFirst / determinant, a[1] + ay * partOfFirst / determinant]
    : [c[0] + cx * partOfSecond / -determinant, c[1] + cy * partOfSecond / -determinant];
  // The point can slip off segments that are almost parallel.
  if (Math.abs(determinant) < 0.001) {
    for (const [from, to] of [[a, b], [c, d]] as const) point = isBefore(point, from, to) ? from : isBefore(point, to, from) ? to : point;
  }
  return point;
}

/** Whether a point lies before the start of a segment. */
function isBefore(point: GeoPoint, from: GeoPoint, to: GeoPoint): boolean {
  return ([0, 1] as const).some((axis) => (from[axis] < to[axis] ? point[axis] < from[axis] : from[axis] > to[axis] && point[axis] > from[axis])
    && !nearlyEqual(point[axis], from[axis]));
}

export const PLANE: Surface<GeoPoint> = {
  prepare: (point) => point,
  area: doubledArea,
  same: samePoint,
  side: sideOf,
  isBetween: ([x, y], [ax, ay], [bx, by]) =>
    (x >= Math.min(ax, bx) || nearlyEqual(x, Math.min(ax, bx))) && (x <= Math.max(ax, bx) || nearlyEqual(x, Math.max(ax, bx)))
    && (y >= Math.min(ay, by) || nearlyEqual(y, Math.min(ay, by))) && (y <= Math.max(ay, by) || nearlyEqual(y, Math.max(ay, by))),
  isCrossing: () => true,
  middle: (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
  crossing: crossingOnPlane,
  direction: (_, a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]),
  mayMeet: (a, b, c, d) => [0, 1].every((axis) => {
    const low = Math.max(Math.min(a[axis]!, b[axis]!), Math.min(c[axis]!, d[axis]!));
    const high = Math.min(Math.max(a[axis]!, b[axis]!), Math.max(c[axis]!, d[axis]!));
    return low <= high || nearlyEqual(low, high);
  }),
  positionInRing: ([x, y], ring) => positionInRing(x, y, ring),
  comparableDistance([x, y], [ax, ay], [bx, by]) {
    const dx = bx - ax, dy = by - ay;
    const along = (x - ax) * dx + (y - ay) * dy, length = dx * dx + dy * dy;
    let nearestX = ax, nearestY = ay;
    if (along > 0) {
      if (length <= along) {
        nearestX = bx;
        nearestY = by;
      } else {
        const ratio = along / length;
        nearestX = ax + dx * ratio;
        nearestY = ay + dy * ratio;
      }
    }
    return (x - nearestX) * (x - nearestX) + (y - nearestY) * (y - nearestY);
  },
  distance: Math.sqrt,
};

const RADIANS = Math.PI / 180;
const DEGREES = 180 / Math.PI;

export interface SpherePoint {
  /** Longitude and latitude in radians. */
  readonly lon: number;
  readonly lat: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

function onSphere(lon: number, lat: number): SpherePoint {
  const cosLat = cos(lat);
  return { lon, lat, x: cosLat * cos(lon), y: cosLat * sin(lon), z: sin(lat) };
}

type Vector = Pick<SpherePoint, 'x' | 'y' | 'z'>;

/** Adds in the order of Boost, which is visible in the last digits. */
const dot = (a: Vector, b: Vector): number => a.x * b.x + (a.y * b.y + a.z * b.z);

const crossProduct = (a: Vector, b: Vector): Vector =>
  ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });

function unitVector({ x, y, z }: Vector): Vector {
  const length = Math.sqrt(dot({ x, y, z }, { x, y, z }));
  return { x: x / length, y: y / length, z: z / length };
}

function sideOnSphere(a: SpherePoint, b: SpherePoint, point: SpherePoint): Side {
  const distance = dot(crossProduct(a, b), point);
  return nearlyEqual(distance, 0) ? 0 : distance > 0 ? 1 : -1;
}

/** Brings a difference of longitudes into the range from -pi to pi. */
function normalizedTurn(difference: number): number {
  const turn = difference % (2 * Math.PI);
  return turn > Math.PI ? turn - 2 * Math.PI : turn < -Math.PI ? turn + 2 * Math.PI : turn;
}

const sameOnSphere = (a: SpherePoint, b: SpherePoint): boolean =>
  nearlyEqual(a.lat, b.lat) && (nearlyEqual(normalizedTurn(a.lon - b.lon), 0) || nearlyEqual(Math.abs(a.lat), Math.PI / 2));

/** 2 for a segment that crosses a meridian to the east, 1 for one that only starts or ends there, negative for the west. */
function crossesLongitude(from: number, to: number, longitude: number): number {
  const sign = (value: number): number => nearlyEqual(value, longitude) ? 0 : Math.sign(value - longitude);
  return sign(to) - sign(from);
}

/** The haversine of the angle between two points. */
function haversine(a: SpherePoint, b: SpherePoint): number {
  const byLatitude = sin((a.lat - b.lat) / 2), byLongitude = sin((a.lon - b.lon) / 2);
  return byLatitude * byLatitude + cos(a.lat) * cos(b.lat) * (byLongitude * byLongitude);
}

function azimuth(from: SpherePoint, to: SpherePoint): number {
  const turn = to.lon - from.lon;
  return atan2(sin(turn) * cos(to.lat), cos(from.lat) * sin(to.lat) - sin(from.lat) * cos(to.lat) * cos(turn));
}

/** The azimuth of the way back, computed from the difference of longitudes of the way there. */
function reverseAzimuth(from: SpherePoint, to: SpherePoint): number {
  const turn = to.lon - from.lon;
  return atan2(sin(turn) * cos(from.lat), sin(to.lat) * cos(from.lat) * cos(turn) - cos(to.lat) * sin(from.lat)) - Math.PI;
}

export const SPHERE: Surface<SpherePoint> = {
  prepare: ([longitude, latitude]) => onSphere(longitude * RADIANS, latitude * RADIANS),
  area: sphericalArea,
  same: sameOnSphere,
  side: sideOnSphere,
  isBetween(point, a, b) {
    if (sameOnSphere(point, a) || sameOnSphere(point, b)) return true;
    const middle = { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
    return dot(point, middle) >= dot(a, middle);
  },
  isCrossing: (first, second) => first === -second,
  middle(a, b) {
    const x = a.x + b.x, y = a.y + b.y, z = a.z + b.z;
    return onSphere(atan2(y, x), atan2(z, Math.sqrt(x * x + y * y)));
  },
  crossing(a, b, c, d) {
    const common = unitVector(crossProduct(unitVector(crossProduct(a, b)), unitVector(crossProduct(c, d))));
    const sign = dot(common, a) + dot(common, b) < 0 ? -1 : 1;
    return [atan2(sign * common.y, sign * common.x) * DEGREES, asin(sign * common.z) * DEGREES];
  },
  direction(point, a, b) {
    const { x, y, z } = crossProduct(crossProduct(a, b), point);
    const east = [-Math.sin(point.lon), Math.cos(point.lon)] as const;
    const toEast = x * east[0] + y * east[1], outwards = x * east[1] - y * east[0];
    return Math.atan2(z * Math.cos(point.lat) - outwards * Math.sin(point.lat), toEast);
  },
  mayMeet(a, b, c, d) {
    // An arc lies in the ball that has its chord as a diameter.
    const between = (p: Vector, q: Vector): number => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z);
    const sum = (p: Vector, q: Vector): Vector => ({ x: p.x + q.x, y: p.y + q.y, z: p.z + q.z });
    return between(sum(a, b), sum(c, d)) <= between(a, b) + between(c, d) + 1e-9;
  },
  positionInRing(point, ring) {
    if (ring.length < 4) return -1;
    // Counts the edges that pass the meridian of the point: all of them, those south of the point, and those on the far side.
    let passes = 0, passesBelow = 0, farPasses = 0;
    for (let index = 1; index < ring.length; index += 1) {
      const a = ring[index - 1]!, b = ring[index]!;
      if (sameOnSphere(a, point) || sameOnSphere(b, point)) return 0;
      const turn = normalizedTurn(b.lon - a.lon);
      const from = normalizedTurn(a.lon - point.lon), to = from + turn;
      const direction = turn > 0 ? 1 : -1;
      const startsHere = nearlyEqual(from, 0), endsHere = nearlyEqual(to, 0);
      farPasses += crossesLongitude(from, to, Math.PI) + crossesLongitude(from, to, -Math.PI);
      if (startsHere && endsHere) {
        if (point.lat >= Math.min(a.lat, b.lat) && point.lat <= Math.max(a.lat, b.lat)) return 0;
      } else if (startsHere || endsHere) {
        passes += direction;
        if (point.lat > (startsHere ? a.lat : b.lat)) passesBelow += direction;
      } else if (from < 0 !== to < 0) {
        const side = sideOnSphere(a, b, point);
        if (side === 0) return 0;
        passes += 2 * direction;
        if (side === direction) passesBelow += 2 * direction;
      }
    }
    // A ring that runs to the east all around the sphere contains the south pole, any other one does not.
    return passesBelow === (passes > 0 && farPasses !== 0 ? passes : 0) ? -1 : 1;
  },
  comparableDistance(point, a, b) {
    const fromStart = haversine(a, point), length = haversine(a, b);
    if (nearlyEqual(length, 0)) return fromStart;
    const fromEnd = haversine(b, point);
    // Same steps as Boost's comparable cross track strategy, so that the results have the same last digits.
    const startAngle = azimuth(a, point) - azimuth(a, b);
    const endAngle = azimuth(b, point) - reverseAzimuth(a, b);
    if (cos(startAngle) * fromStart / length > 0 && cos(endAngle) * fromEnd / length > 0) {
      const sine = sin(startAngle);
      const part = sine * fromStart;
      const square = part * (sine - part);
      return square / (Math.sqrt(0.25 - square) + 0.5);
    }
    return Math.min(fromStart, fromEnd);
  },
  distance: (comparable) => 2 * asin(Math.sqrt(comparable)),
};

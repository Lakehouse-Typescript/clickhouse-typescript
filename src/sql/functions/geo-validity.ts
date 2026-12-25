import {
  doubledArea, positionInRing, samePoint, sideOf,
  type GeoMultiPolygon, type GeoPoint, type GeoPolygon, type GeoRing,
} from './geo-geometry.js';
import { streamNumber } from './geo-values.js';

// The checks of boost::geometry::is_valid for closed rings, with its messages. Outer rings go counterclockwise.

const streamPoint = (point: GeoPoint): string => `(${streamNumber(point[0])}, ${streamNumber(point[1])})`;

function withoutRepeatedPoints(ring: GeoRing): GeoRing {
  return ring.filter((point, index) => index === 0 || !samePoint(point, ring[index - 1]!));
}

function ringProblem(ring: GeoRing, counterclockwise: boolean): string | undefined {
  if (ring.length < 4) return 'Geometry has too few points';
  const points = withoutRepeatedPoints(ring);
  if (points.length < 4) return 'Geometry has wrong topological dimension';
  for (let index = 1; index < points.length; index += 1) {
    const before = points[index - 1]!, apex = points[index]!, after = points[index + 1 === points.length ? 1 : index + 1]!;
    if (sideOf(before, apex, after) !== 0) continue;
    if ((apex[0] - before[0]) * (after[0] - apex[0]) + (apex[1] - before[1]) * (after[1] - apex[1]) < 0) {
      return `Geometry has spikes. A spike point was found with apex at ${streamPoint(apex)}`;
    }
  }
  const area = doubledArea(ring);
  return (counterclockwise ? area < 0 : area > 0) ? undefined : 'Geometry has wrong orientation';
}

interface Edge {
  readonly from: GeoPoint;
  readonly to: GeoPoint;
  readonly polygon: number;
  readonly ring: number;
  readonly index: number;
  readonly points: GeoRing;
  readonly west: number;
  readonly east: number;
  readonly order: number;
}

interface Touch {
  readonly polygon: number;
  readonly rings: readonly [number, number];
  readonly point: GeoPoint;
}

function collectEdges(polygons: GeoMultiPolygon): readonly Edge[] {
  const edges: Edge[] = [];
  polygons.forEach((polygon, polygonIndex) => polygon.forEach((ring, ringIndex) => {
    const points = withoutRepeatedPoints(ring);
    for (let index = 1; index < points.length; index += 1) {
      const from = points[index - 1]!, to = points[index]!;
      edges.push({
        from, to, polygon: polygonIndex, ring: ringIndex, index: index - 1, points,
        west: Math.min(from[0], to[0]), east: Math.max(from[0], to[0]), order: edges.length,
      });
    }
  }));
  return edges;
}

function onEdge(point: GeoPoint, edge: Edge): boolean {
  const { from, to } = edge;
  if (samePoint(point, from) || samePoint(point, to)) return true;
  return sideOf(from, to, point) === 0 && point[0] >= edge.west && point[0] <= edge.east &&
    point[1] >= Math.min(from[1], to[1]) && point[1] <= Math.max(from[1], to[1]);
}

/** The points before and after a point of an edge on the way along its ring. */
function neighbours(edge: Edge, point: GeoPoint): readonly [GeoPoint, GeoPoint] {
  const { points, index } = edge;
  if (samePoint(point, edge.from)) return [points[index === 0 ? points.length - 2 : index - 1]!, edge.to];
  if (samePoint(point, edge.to)) return [edge.from, points[index + 2 >= points.length ? 1 : index + 2]!];
  return [edge.from, edge.to];
}

/** Whether a direction lies strictly to the left of the path before -> centre -> after, or `undefined` when it is on the path. */
function isLeftOfPath(before: GeoPoint, centre: GeoPoint, after: GeoPoint, point: GeoPoint): boolean | undefined {
  const sideBefore = sideOf(before, centre, point), sideAfter = sideOf(centre, after, point);
  const towards = (end: GeoPoint): boolean =>
    (end[0] - centre[0]) * (point[0] - centre[0]) + (end[1] - centre[1]) * (point[1] - centre[1]) > 0;
  if (sideBefore === 0 && towards(before) || sideAfter === 0 && towards(after)) return undefined;
  const turn = sideOf(before, centre, after);
  return turn >= 0 ? sideBefore > 0 && sideAfter > 0 || turn === 0 && sideAfter > 0 : sideBefore > 0 || sideAfter > 0;
}

/** Compares two edges. Returns the point of a forbidden contact, or records an allowed touch of two rings. */
function contact(a: Edge, b: Edge, touches: Touch[]): GeoPoint | undefined {
  const sameRing = a.polygon === b.polygon && a.ring === b.ring;
  const count = a.points.length - 1;
  const adjacent = sameRing && (b.index - a.index === 1 || a.index === 0 && b.index === count - 1);
  const fromSide = sideOf(a.from, a.to, b.from), toSide = sideOf(a.from, a.to, b.to);
  if (fromSide * toSide > 0) return undefined;
  const otherFrom = sideOf(b.from, b.to, a.from), otherTo = sideOf(b.from, b.to, a.to);
  if (otherFrom * otherTo > 0) return undefined;
  if (fromSide * toSide < 0 && otherFrom * otherTo < 0) {
    const dax = a.to[0] - a.from[0], day = a.to[1] - a.from[1], dbx = b.to[0] - b.from[0], dby = b.to[1] - b.from[1];
    const ratio = ((b.from[0] - a.from[0]) * dby - (b.from[1] - a.from[1]) * dbx) / (dax * dby - day * dbx);
    return [a.from[0] + ratio * dax, a.from[1] + ratio * day];
  }
  if (adjacent) return undefined;
  const shared = [a.from, a.to].filter((point) => onEdge(point, b));
  for (const point of [b.from, b.to]) if (onEdge(point, a) && !shared.some((other) => samePoint(other, point))) shared.push(point);
  if (shared.length === 0) return undefined;
  if (shared.length > 1 || sameRing) return shared[shared.length - 1];
  const point = shared[0]!;
  const [before, after] = neighbours(a, point);
  const [otherBefore, otherAfter] = neighbours(b, point);
  const first = isLeftOfPath(before, point, after, otherBefore), second = isLeftOfPath(before, point, after, otherAfter);
  // A shared direction belongs to an overlap that another pair of edges reports.
  if (first !== undefined && second !== undefined && first !== second) return point;
  if (a.polygon === b.polygon) touches.push({ polygon: a.polygon, rings: [a.ring, b.ring], point });
  return undefined;
}

function findSelfIntersection(polygons: GeoMultiPolygon, touches: Touch[]): GeoPoint | undefined {
  const edges = [...collectEdges(polygons)].sort((a, b) => a.west - b.west);
  let active: Edge[] = [];
  let first: { readonly order: number; readonly point: GeoPoint } | undefined;
  for (const edge of edges) {
    const south = Math.min(edge.from[1], edge.to[1]), north = Math.max(edge.from[1], edge.to[1]);
    const margin = 4 * Number.EPSILON * Math.max(1, Math.abs(edge.west), Math.abs(south), Math.abs(north));
    active = active.filter((other) => other.east >= edge.west - margin);
    for (const other of active) {
      if (Math.max(other.from[1], other.to[1]) < south - margin || Math.min(other.from[1], other.to[1]) > north + margin) continue;
      const [a, b] = edge.order < other.order ? [edge, other] : [other, edge];
      const point = contact(a, b, touches);
      const order = a.order * edges.length + b.order;
      if (point !== undefined && (first === undefined || order < first.order)) first = { order, point };
    }
    active.push(edge);
  }
  return first?.point;
}

/** Position of a ring that does not cross another one: 1 when it lies inside. */
function ringPosition(ring: GeoRing, other: GeoRing): -1 | 0 | 1 {
  for (const point of ring) {
    const position = positionInRing(point[0], point[1], other);
    if (position !== 0) return position;
  }
  for (let index = 1; index < ring.length; index += 1) {
    const a = ring[index - 1]!, b = ring[index]!;
    const position = positionInRing((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, other);
    if (position !== 0) return position;
  }
  return 0;
}

/** Rings that touch in a cycle cut the interior of the polygon into pieces. */
function isDisconnected(touches: readonly Touch[]): boolean {
  const parents = new Map<string, string>();
  const root = (key: string): string => {
    let current = key;
    while (parents.get(current) !== undefined) current = parents.get(current)!;
    return current;
  };
  const seen = new Set<string>();
  for (const { rings, point } of touches) {
    const pointKey = `${point[0]},${point[1]}`;
    for (const ring of rings) {
      const ringKey = `#${ring}`, link = `${ringKey} ${pointKey}`;
      if (seen.has(link)) continue;
      seen.add(link);
      const a = root(ringKey), b = root(pointKey);
      if (a === b) return true;
      parents.set(a, b);
    }
  }
  return false;
}

function holeProblem(polygon: GeoPolygon, touches: readonly Touch[]): string | undefined {
  const [outer, ...holes] = polygon;
  if (holes.some((hole) => ringPosition(hole, outer!) < 0)) {
    return 'Geometry has interior rings defined outside the outer boundary';
  }
  if (holes.some((hole, index) => holes.some((other, position) => index !== position && ringPosition(hole, other) > 0))) {
    return 'Geometry has nested interior rings';
  }
  return isDisconnected(touches) ? 'Geometry has disconnected interior' : undefined;
}

/** Explains what is wrong with a polygon, or with a multi-polygon when there are several. */
export function polygonProblem(polygons: GeoMultiPolygon): string | undefined {
  for (const polygon of polygons) {
    if (polygon.length === 0) return 'Geometry has too few points';
    for (const [index, ring] of polygon.entries()) {
      const problem = ringProblem(ring, index === 0);
      if (problem !== undefined) return problem;
    }
  }
  const touches: Touch[] = [];
  const intersection = findSelfIntersection(polygons, touches);
  if (intersection !== undefined) {
    return `Geometry has invalid self-intersections. A self-intersection point was found at ${streamPoint(intersection)}`;
  }
  for (const [index, polygon] of polygons.entries()) {
    const problem = holeProblem(polygon, touches.filter((touch) => touch.polygon === index));
    if (problem !== undefined) return problem;
  }
  for (const [index, polygon] of polygons.entries()) {
    const overlaps = polygons.some((other, position) => position !== index && ringPosition(polygon[0]!, other[0]!) >= 0 &&
      other.slice(1).every((hole) => ringPosition(polygon[0]!, hole) < 0));
    if (overlaps) return 'Multi-polygon has intersecting interiors';
  }
  return undefined;
}

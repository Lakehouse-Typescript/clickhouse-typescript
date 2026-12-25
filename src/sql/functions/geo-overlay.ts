import { correctPolygon, type GeoMultiPolygon, type GeoPoint, type GeoRing } from './geo-geometry.js';
import { meetingOf } from './geo-arrangement.js';
import { meetingOrder } from './geo-overlay-order.js';
import type { Surface } from './geo-surfaces.js';

// The boolean operations on areas. The borders are cut where they meet, the pieces that bound the result are selected and
// then linked to rings. Order and start of the rings follow Boost.Geometry, which ClickHouse uses.

export type OverlayOperation = 'union' | 'intersection' | 'difference';

/** A closed ring of one of the two areas. The area lies on the right side of its edges. */
export interface OverlayRing<V> {
  readonly source: 0 | 1;
  readonly polygon: number;
  readonly points: GeoRing;
  readonly prepared: readonly V[];
}

/** A place where an edge starts, ends or meets an edge of the other area. */
interface Vertex<V> {
  readonly point: GeoPoint;
  readonly prepared: V;
  /** The vertex that stands for this one when two of them are so close that they count as the same. */
  mergedInto: Vertex<V> | undefined;
  /** Position in the order in which Boost finds the places where the two areas meet, and the point that it finds there. */
  order: number;
  meeting: GeoPoint;
}

interface Edge<V> {
  readonly ring: OverlayRing<V>;
  readonly index: number;
  readonly from: Vertex<V>;
  readonly to: Vertex<V>;
  /** The coordinates of the ends in the ring, which can differ a little from those of the vertices. */
  readonly ends: readonly [GeoPoint, GeoPoint];
  readonly stops: Vertex<V>[];
}

/** A piece of an edge that belongs to the border of the result. The result lies on its right side. */
interface Piece<V> {
  readonly edge: Edge<V>;
  readonly start: GeoPoint;
  readonly from: Vertex<V>;
  readonly to: Vertex<V>;
  used: boolean;
}

interface Loop<V> {
  readonly points: GeoRing;
  readonly prepared: readonly V[];
  readonly area: number;
  /** Rings that do not meet the other area come first, then the others in the order of their first meeting place. */
  readonly order: readonly number[];
}

export function overlay<V>(
  surface: Surface<V>, first: GeoMultiPolygon, second: GeoMultiPolygon, operation: OverlayOperation,
): GeoMultiPolygon {
  const areas = [first, second].map((polygons, source) => polygons.flatMap((polygon, index) =>
    correctPolygon(polygon, true, surface.area).map((ring): OverlayRing<V> => {
      const points = source === 1 && operation === 'difference' ? [...ring].reverse() : ring;
      return { source: source as 0 | 1, polygon: index, points, prepared: points.map(surface.prepare) };
    }))) as [OverlayRing<V>[], OverlayRing<V>[]];
  const edges = edgesOf(surface, [...areas[0], ...areas[1]]);
  cutEdges(surface, edges, areas);
  const position = (point: V, source: 0 | 1): number => {
    const place = positionInArea(surface, point, areas[source]);
    return source === 1 && operation === 'difference' ? -place : place;
  };
  const pieces = selectPieces(surface, edges, position, operation === 'union');
  return assemble(surface, linkPieces(surface, pieces, [...areas[0], ...areas[1]]));
}

const vertexOf = <V>(point: GeoPoint, prepared: V): Vertex<V> =>
  ({ point, prepared, mergedInto: undefined, order: Infinity, meeting: point });

function edgesOf<V>(surface: Surface<V>, rings: readonly OverlayRing<V>[]): Edge<V>[] {
  const known = new Map<string, Vertex<V>>();
  const vertexAt = (point: GeoPoint, prepared: V): Vertex<V> => {
    const key = `${point[0]} ${point[1]}`;
    let vertex = known.get(key);
    if (vertex === undefined) known.set(key, vertex = vertexOf(point, prepared));
    return vertex;
  };
  return rings.flatMap((ring) => {
    const edges: Edge<V>[] = [];
    let from = 0;
    for (let index = 1; index < ring.points.length; index += 1) {
      if (surface.same(ring.prepared[from]!, ring.prepared[index]!)) continue;
      edges.push({
        ring, index: index - 1, stops: [], ends: [ring.points[from]!, ring.points[index]!],
        from: vertexAt(ring.points[from]!, ring.prepared[from]!), to: vertexAt(ring.points[index]!, ring.prepared[index]!),
      });
      from = index;
    }
    return edges;
  });
}

function resolved<V>(vertex: Vertex<V>): Vertex<V> {
  let current = vertex;
  while (current.mergedInto !== undefined) current = current.mergedInto;
  return current;
}

/** Finds the places where the edges of the two areas meet. */
function cutEdges<V>(surface: Surface<V>, edges: readonly Edge<V>[], areas: readonly [readonly OverlayRing<V>[], readonly OverlayRing<V>[]]): void {
  const first = edges.filter(({ ring }) => ring.source === 0), second = edges.filter(({ ring }) => ring.source === 1);
  const meetings: { a: Edge<V>; b: Edge<V>; vertex: Vertex<V>; point: GeoPoint }[] = [];
  for (const a of first) {
    for (const b of second) {
      if (!surface.mayMeet(a.from.prepared, a.to.prepared, b.from.prepared, b.to.prepared)) continue;
      const lineOf = ({ from, to }: Edge<V>): { from: V; to: V } => ({ from: from.prepared, to: to.prepared });
      const meeting = meetingOf(surface, lineOf(a), lineOf(b));
      if (meeting === 'apart') continue;
      const places: Vertex<V>[] = [];
      if (meeting === 'crossing') {
        const point = surface.crossing(a.from.prepared, a.to.prepared, b.from.prepared, b.to.prepared);
        const prepared = surface.prepare(point);
        const near = [a.from, a.to, b.from, b.to].find((vertex) => surface.same(vertex.prepared, prepared));
        places.push(near ?? vertexOf(point, prepared));
      } else {
        for (const [edge, vertex] of [[b, a.from], [b, a.to], [a, b.from], [a, b.to]] as const) {
          if (surface.side(edge.from.prepared, edge.to.prepared, vertex.prepared) !== 0
            || !surface.isBetween(vertex.prepared, edge.from.prepared, edge.to.prepared)) continue;
          const same = places.find((other) => surface.same(other.prepared, vertex.prepared));
          if (same === undefined) places.push(vertex);
          else if (resolved(same) !== resolved(vertex)) resolved(vertex).mergedInto = resolved(same);
        }
      }
      for (const vertex of places) {
        a.stops.push(vertex);
        b.stops.push(vertex);
        // Boost reports a common corner for the edges that end there.
        if (!surface.same(vertex.prepared, a.from.prepared) && !surface.same(vertex.prepared, b.from.prepared)) {
          const end = [a, b].find(({ to }) => resolved(to) === resolved(vertex));
          meetings.push({ a, b, vertex, point: end?.ends[1] ?? vertex.point });
        }
      }
    }
  }
  if (meetings.length === 0) return;
  const orderOf = meetingOrder(areas);
  for (const { a, b, vertex, point } of meetings) {
    const kept = resolved(vertex), order = orderOf(a, b);
    if (order >= kept.order) continue;
    kept.order = order;
    kept.meeting = point;
  }
}

/** Position relative to the area of some rings: 1 inside, 0 on the border, -1 outside. */
function positionInArea<V>(surface: Surface<V>, point: V, rings: readonly OverlayRing<V>[]): number {
  let position = -1, polygon = -1, isInHole = false;
  for (const ring of rings) {
    if (ring.polygon !== polygon) {
      if (position === 1 && !isInHole) return 1;
      polygon = ring.polygon;
      isInHole = false;
      position = surface.positionInRing(point, ring.prepared);
    } else if (position === 1 && surface.positionInRing(point, ring.prepared) === 1) {
      isInHole = true;
    }
  }
  return position === 1 && !isInHole ? 1 : -1;
}

function selectPieces<V>(
  surface: Surface<V>, edges: readonly Edge<V>[], position: (point: V, source: 0 | 1) => number, outside: boolean,
): Piece<V>[] {
  const pieces: Piece<V>[] = [];
  for (const edge of edges) {
    const inner = new Map(edge.stops.map((stop) => [resolved(stop), {
      vertex: resolved(stop), point: stop.point, distance: surface.comparableDistance(stop.prepared, edge.from.prepared, edge.from.prepared),
    }]));
    const from = resolved(edge.from), to = resolved(edge.to);
    inner.delete(from);
    inner.delete(to);
    const stops = [{ vertex: from, point: edge.ends[0] }, ...[...inner.values()].sort((a, b) => a.distance - b.distance), { vertex: to }];
    for (let index = 1; index < stops.length; index += 1) {
      const start = stops[index - 1]! as { vertex: Vertex<V>; point: GeoPoint }, end = stops[index]!;
      if (start.vertex !== end.vertex) pieces.push({ edge, start: start.point, from: start.vertex, to: end.vertex, used: false });
    }
  }
  const numbers = new Map<Vertex<V>, number>();
  const numberOf = (vertex: Vertex<V>): number => {
    const number = numbers.get(vertex) ?? numbers.size;
    numbers.set(vertex, number);
    return number;
  };
  const keyOf = (from: Vertex<V>, to: Vertex<V>): string => `${numberOf(from)} ${numberOf(to)}`;
  const known = [new Set<string>(), new Set<string>()] as const;
  for (const { edge, from, to } of pieces) known[edge.ring.source].add(keyOf(from, to));

  const selected: Piece<V>[] = [];
  let ring: OverlayRing<V> | undefined, place: number | undefined;
  for (const piece of pieces) {
    const { source } = piece.edge.ring, other = source === 0 ? 1 : 0;
    // The place relative to the other area only changes where the borders meet.
    if (piece.edge.ring !== ring || piece.from.order < Infinity) place = undefined;
    ring = piece.edge.ring;
    if (known[source].has(keyOf(piece.to, piece.from))) continue;
    if (known[other].has(keyOf(piece.from, piece.to))) {
      if (source === 0) selected.push(piece);
    } else if (!known[other].has(keyOf(piece.to, piece.from))) {
      place ??= position(surface.middle(piece.from.prepared, piece.to.prepared), other);
      if (outside ? place < 0 : place > 0) selected.push(piece);
    }
  }
  return selected;
}

/** Links the pieces to closed rings that do not touch themselves. */
function linkPieces<V>(surface: Surface<V>, pieces: readonly Piece<V>[], rings: readonly OverlayRing<V>[]): Loop<V>[] {
  const leaving = new Map<Vertex<V>, { piece: Piece<V>; angle: number }[]>();
  const angleAt = (vertex: Vertex<V>, { edge }: Piece<V>): number =>
    surface.direction(vertex.prepared, edge.from.prepared, edge.to.prepared);
  for (const piece of pieces) {
    const list = leaving.get(piece.from) ?? [];
    list.push({ piece, angle: 0 });
    leaving.set(piece.from, list);
  }
  for (const [vertex, list] of leaving) {
    if (list.length > 1) for (const entry of list) entry.angle = angleAt(vertex, entry.piece);
  }
  const next = (piece: Piece<V>): Piece<V> | undefined => {
    const candidates = (leaving.get(piece.to) ?? []).filter((candidate) => !candidate.piece.used);
    if (candidates.length < 2) return candidates[0]?.piece;
    // The next border of the same part of the area, seen from the way back.
    const back = angleAt(piece.to, piece) + Math.PI;
    const turn = (angle: number): number => {
      const value = (angle - back) % (2 * Math.PI);
      return value <= 1e-12 ? value + 2 * Math.PI * (value < -2 * Math.PI + 1e-12 ? 2 : 1) : value;
    };
    return candidates.reduce((best, candidate) => turn(candidate.angle) < turn(best.angle) ? candidate : best).piece;
  };

  const loops: Loop<V>[] = [];
  for (const start of pieces) {
    if (start.used) continue;
    const path: Piece<V>[] = [];
    for (let piece: Piece<V> | undefined = start; piece !== undefined; piece = next(piece)) {
      piece.used = true;
      path.push(piece);
      // A ring is complete as soon as the path comes back to one of its corners.
      const end = piece.to;
      const position = path.findLastIndex(({ from }) => from === end);
      if (position < 0) continue;
      const loop = loopOf(surface, path.splice(position), rings);
      if (loop !== undefined) loops.push(loop);
      if (path.length === 0) break;
    }
  }
  return loops;
}

function loopOf<V>(surface: Surface<V>, pieces: readonly Piece<V>[], rings: readonly OverlayRing<V>[]): Loop<V> | undefined {
  let start = -1;
  pieces.forEach(({ from, edge }, index) => {
    if (from.order === Infinity) return;
    const best = pieces[start];
    if (best === undefined || from.order < best.from.order
      || (from.order === best.from.order && edge.ring.source < best.edge.ring.source)) start = index;
  });
  if (start < 0) {
    const ring = pieces[0]!.edge.ring;
    return { points: ring.points, prepared: ring.prepared, area: surface.area(ring.points), order: [0, rings.indexOf(ring)] };
  }
  const { order, meeting } = pieces[start]!.from;
  const vertices = [...pieces.slice(start), ...pieces.slice(0, start)].map((piece, index): Corner<V> =>
    ({ point: index === 0 ? meeting : piece.start, prepared: piece.from.prepared, isMeeting: piece.from.order < Infinity }));
  const corners = withoutStraightCorners(surface, [...vertices, vertices[0]!]);
  const points = corners.map(({ point }) => point);
  if (points.length < 4) return undefined;
  return {
    points, prepared: corners.map(({ prepared }) => prepared), area: surface.area(points), order: [1, order, pieces[start]!.edge.ring.source],
  };
}

interface Corner<V> {
  readonly point: GeoPoint;
  readonly prepared: V;
  readonly isMeeting: boolean;
}

function withoutStraightCorners<V>(surface: Surface<V>, vertices: readonly Corner<V>[]): Corner<V>[] {
  const isStraight = (a: Corner<V>, b: Corner<V>, c: Corner<V>): boolean => surface.side(a.prepared, b.prepared, c.prepared) === 0;
  const corners: Corner<V>[] = [];
  for (const vertex of vertices) {
    if (corners.length === 1 && surface.same(corners[0]!.prepared, vertex.prepared)) continue;
    // Boost only looks back for such corners from the places where the areas meet.
    while (vertex.isMeeting && corners.length > 1
      && isStraight(corners[corners.length - 2]!, corners[corners.length - 1]!, vertex)) corners.pop();
    corners.push(vertex);
  }
  while (corners.length > 4 && isStraight(corners[corners.length - 2]!, corners[0]!, corners[1]!)) {
    corners.shift();
    corners[corners.length - 1] = corners[0]!;
  }
  return corners;
}

/** Puts the holes into the rings that surround them. */
function assemble<V>(surface: Surface<V>, loops: Loop<V>[]): GeoMultiPolygon {
  loops.sort((a, b) => {
    const position = a.order.findIndex((value, index) => value !== b.order[index]);
    return position < 0 ? 0 : a.order[position]! - (b.order[position] ?? 0);
  });
  const polygons = loops.filter(({ area }) => area > 0).map((outer) => ({ outer, rings: [outer.points] }));
  for (const hole of loops) {
    if (!(hole.area < 0)) continue;
    let parent: typeof polygons[number] | undefined;
    for (const polygon of polygons) {
      if (parent !== undefined && polygon.outer.area >= parent.outer.area) continue;
      if (polygon.outer.area > -hole.area && isInside(surface, hole, polygon.outer)) parent = polygon;
    }
    parent?.rings.push(hole.points);
  }
  return polygons.map(({ rings }) => rings);
}

function isInside<V>(surface: Surface<V>, { prepared }: Loop<V>, outer: Loop<V>): boolean {
  for (const point of prepared) {
    const position = surface.positionInRing(point, outer.prepared);
    if (position !== 0) return position > 0;
  }
  return surface.positionInRing(surface.middle(prepared[0]!, prepared[1]!), outer.prepared) >= 0;
}

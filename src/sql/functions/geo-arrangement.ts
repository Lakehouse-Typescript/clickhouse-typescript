import { correctPolygon } from './geo-geometry.js';
import type { Side, Surface } from './geo-surfaces.js';
import type { GeometryValue, GeoRing } from './geo-values.js';

/** A geometry with prepared points. Rings are closed, outer rings go clockwise and holes counterclockwise. */
export interface Shape<V> {
  readonly points: readonly V[];
  readonly lines: readonly (readonly V[])[];
  readonly polygons: readonly (readonly (readonly V[])[])[];
}

export function shapeOf<V>(surface: Surface<V>, { kind, value }: GeometryValue): Shape<V> {
  const line = (points: GeoRing): readonly V[] => points.map(surface.prepare);
  const polygon = (rings: readonly GeoRing[]): readonly (readonly V[])[] => correctPolygon(rings, true, surface.area).map(line);
  const none = { points: [], lines: [], polygons: [] };
  switch (kind) {
    case 'Point': return { ...none, points: [surface.prepare(value)] };
    case 'MultiPoint': return { ...none, points: line(value) };
    case 'LineString': return { ...none, lines: [line(value)] };
    case 'MultiLineString': return { ...none, lines: value.map(line) };
    case 'Ring': return { ...none, polygons: [polygon([value])] };
    case 'Polygon': return { ...none, polygons: [polygon(value)] };
    case 'MultiPolygon': return { ...none, polygons: value.map(polygon) };
  }
}

export interface Edge<V> { readonly from: V; readonly to: V }

export function edgesOfPath<V>(surface: Surface<V>, path: readonly V[]): Edge<V>[] {
  const edges: Edge<V>[] = [];
  for (let index = 1; index < path.length; index += 1) {
    const from = path[index - 1]!, to = path[index]!;
    if (!surface.same(from, to)) edges.push({ from, to });
  }
  return edges;
}

export const ringsOf = <V>({ polygons }: Shape<V>): (readonly V[])[] => polygons.flat();

export function edgesOf<V>(surface: Surface<V>, shape: Shape<V>): Edge<V>[] {
  return [...shape.lines, ...ringsOf(shape)].flatMap((path) => edgesOfPath(surface, path));
}

export function positionInPolygons<V>(surface: Surface<V>, point: V, polygons: Shape<V>['polygons']): Side {
  let best: Side = -1;
  for (const [outer, ...holes] of polygons) {
    let position = outer === undefined ? -1 : surface.positionInRing(point, outer);
    for (let index = 0; position === 1 && index < holes.length; index += 1) {
      position = -surface.positionInRing(point, holes[index]!) as Side;
    }
    if (position === 1) return 1;
    if (position === 0) best = 0;
  }
  return best;
}

/** How two edges meet: they cross inside of both, touch at an end of one, run along each other or stay apart. */
export type Meeting = 'crossing' | 'touching' | 'overlapping' | 'apart';

export function meetingOf<V>(surface: Surface<V>, a: Edge<V>, b: Edge<V>): Meeting {
  const a1 = surface.side(b.from, b.to, a.from), a2 = surface.side(b.from, b.to, a.to);
  if (a1 === a2 && a1 !== 0) return 'apart';
  const b1 = surface.side(a.from, a.to, b.from), b2 = surface.side(a.from, a.to, b.to);
  if (b1 === b2 && b1 !== 0) return 'apart';
  if (a1 !== 0 && a2 !== 0 && b1 !== 0 && b2 !== 0) return surface.isCrossing(a1, b1) ? 'crossing' : 'apart';
  const ends = [
    a1 === 0 && surface.isBetween(a.from, b.from, b.to), a2 === 0 && surface.isBetween(a.to, b.from, b.to),
    b1 === 0 && surface.isBetween(b.from, a.from, a.to), b2 === 0 && surface.isBetween(b.to, a.from, a.to),
  ];
  if (!ends.includes(true)) return 'apart';
  if (a1 !== 0 || a2 !== 0 || b1 !== 0 || b2 !== 0) return 'touching';
  const meeting = [a.from, a.to, b.from, b.to].filter((_, index) => ends[index]);
  return meeting.some((point) => !surface.same(point, meeting[0]!)) ? 'overlapping' : 'touching';
}

/** Whether two geometries share a point. */
export function intersect<V>(surface: Surface<V>, first: Shape<V>, second: Shape<V>): boolean {
  const firstEdges = edgesOf(surface, first), secondEdges = edgesOf(surface, second);
  if (firstEdges.some((a) => secondEdges.some((b) => meetingOf(surface, a, b) !== 'apart'))) return true;
  const coversSome = (area: Shape<V>, other: Shape<V>): boolean => area.polygons.length > 0
    && [...other.lines, ...ringsOf(other)].some((path) =>
      path.length > 0 && positionInPolygons(surface, path[0]!, area.polygons) >= 0);
  if (coversSome(first, second) || coversSome(second, first)) return true;
  const holdsPoint = (points: readonly V[], other: Shape<V>, edges: readonly Edge<V>[]): boolean => points.some((point) =>
    other.points.some((candidate) => surface.same(point, candidate))
    || edges.some(({ from, to }) => surface.side(from, to, point) === 0 && surface.isBetween(point, from, to))
    || positionInPolygons(surface, point, other.polygons) >= 0);
  return holdsPoint(first.points, second, secondEdges) || holdsPoint(second.points, first, firstEdges);
}

/** Where a piece of an edge lies relative to an area. Borders can run in the same or in the opposite direction. */
export type Place = 'inside' | 'outside' | 'same' | 'opposite';

/** Splits an edge where it touches the borders of an area. Returns `undefined` when it crosses a border. */
function placesOf<V>(surface: Surface<V>, edge: Edge<V>, borders: readonly Edge<V>[], polygons: Shape<V>['polygons']): Set<Place> | undefined {
  const stops: V[] = [edge.from, edge.to];
  const shared: Edge<V>[] = [];
  for (const border of borders) {
    const meeting = meetingOf(surface, edge, border);
    if (meeting === 'crossing') return undefined;
    if (meeting === 'overlapping') shared.push(border);
    if (meeting === 'apart') continue;
    for (const point of [border.from, border.to]) {
      if (surface.side(edge.from, edge.to, point) === 0 && surface.isBetween(point, edge.from, edge.to)
        && !stops.some((stop) => surface.same(stop, point))) stops.push(point);
    }
  }
  const distances = new Map(stops.map((stop) => [stop, surface.comparableDistance(stop, edge.from, edge.from)]));
  stops.sort((a, b) => distances.get(a)! - distances.get(b)!);
  const places = new Set<Place>();
  for (let index = 1; index < stops.length; index += 1) {
    const middle = surface.middle(stops[index - 1]!, stops[index]!);
    const border = shared.find(({ from, to }) => surface.isBetween(middle, from, to));
    if (border === undefined) places.add(positionInPolygons(surface, middle, polygons) >= 0 ? 'inside' : 'outside');
    else places.add(runsAlong(surface, edge, border) ? 'same' : 'opposite');
  }
  return places;
}

function runsAlong<V>(surface: Surface<V>, edge: Edge<V>, border: Edge<V>): boolean {
  const isFirst = (a: V, b: V, start: V): boolean =>
    surface.comparableDistance(a, start, start) < surface.comparableDistance(b, start, start);
  if (surface.isBetween(border.from, edge.from, edge.to)) {
    return surface.isBetween(border.to, edge.from, edge.to)
      ? isFirst(border.from, border.to, edge.from) : surface.isBetween(edge.to, border.from, border.to) && !surface.same(edge.to, border.from);
  }
  return surface.isBetween(border.to, edge.from, edge.to)
    ? !surface.same(border.to, edge.from) : isFirst(edge.from, edge.to, border.from);
}

/** Whether the first area lies in the second one. Areas without a surface may not touch the corners of the second one. */
export function isWithin<V>(surface: Surface<V>, first: Shape<V>, second: Shape<V>, isFlat: boolean): boolean {
  const firstEdges = edgesOf(surface, first), secondEdges = edgesOf(surface, second);
  const firstRings = ringsOf(first).filter((ring) => ring.length > 0);
  if (firstRings.length === 0 || secondEdges.length === 0) return false;
  if (isFlat) {
    return !firstEdges.some((a) => secondEdges.some((b) => meetingOf(surface, a, b) === 'crossing'))
      && firstRings.flat().every((point) => positionInPolygons(surface, point, second.polygons) >= 0
        && !secondEdges.some(({ from }) => surface.same(point, from)));
  }
  for (const edge of firstEdges) {
    const places = placesOf(surface, edge, secondEdges, second.polygons);
    if (places === undefined || places.has('outside') || places.has('opposite')) return false;
  }
  return !secondEdges.some((edge) => placesOf(surface, edge, firstEdges, first.polygons)?.has('inside') ?? true);
}

/** The smallest distance between two geometries that do not intersect. */
export function distanceBetween<V>(surface: Surface<V>, first: Shape<V>, second: Shape<V>): number {
  let nearest = Infinity;
  const measure = (from: Shape<V>, to: Shape<V>): void => {
    const paths = [...to.points.map((point) => [point]), ...to.lines, ...ringsOf(to)];
    for (const point of new Set([...from.points, ...from.lines.flat(), ...ringsOf(from).flat()])) {
      for (const path of paths) {
        if (path.length === 1) nearest = Math.min(nearest, surface.comparableDistance(point, path[0]!, path[0]!));
        for (let index = 1; index < path.length; index += 1) {
          nearest = Math.min(nearest, surface.comparableDistance(point, path[index - 1]!, path[index]!));
        }
      }
    }
  };
  measure(first, second);
  measure(second, first);
  return surface.distance(nearest);
}

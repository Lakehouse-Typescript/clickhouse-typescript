import { cos } from './exact-math.js';
import {
  BASE_CELLS, cellAt, cellBoundary, cellCenter, CENTER, centerChild, createCell, formatIndex, INVALID_DIGIT, isPentagon,
  K_AXIS, type H3Cell, type H3Point,
} from './geo-h3-cells.js';
import { childCount } from './geo-h3-grid.js';
import {
  BASE_CELL_BOXES, HEXAGON_AREAS_KM2, MAX_EDGE_LENGTHS, NORTH_POLE_CELLS, SOUTH_POLE_CELLS,
} from './geo-h3-tables.js';

// TypeScript version of the polygon fill of the H3 library
// (https://github.com/uber/h3, Apache License 2.0, Copyright 2016-2024 Uber Technologies, Inc.).

export const CONTAINMENT_CENTER = 0, CONTAINMENT_FULL = 1, CONTAINMENT_OVERLAPPING = 2, CONTAINMENT_OVERLAPPING_BOX = 3;

const HALF_PI = Math.PI / 2, TURN = 2 * Math.PI;

/** A box in radians. Boxes that cross the antimeridian have their east side west of their west side. */
interface Box { readonly north: number; readonly south: number; readonly east: number; readonly west: number }
type Loop = readonly H3Point[];
interface BoxedLoop { readonly loop: Loop; readonly box: Box }

export interface H3Polygon { readonly outer: BoxedLoop; readonly holes: readonly BoxedLoop[] }

const VALID_RANGE: Box = { north: HALF_PI, south: -HALF_PI, east: Math.PI, west: -Math.PI };

const crossesAntimeridian = ({ east, west }: Box): boolean => east < west;
const boxWidth = ({ east, west }: Box): number => east < west ? east - west + TURN : east - west;

function boxAroundLoop(loop: Loop): Box {
  if (loop.length === 0) return { north: 0, south: 0, east: 0, west: 0 };
  let north = -Infinity, south = Infinity, east = -Infinity, west = Infinity;
  let smallestPositive = Number.MAX_VALUE, greatestNegative = -Number.MAX_VALUE;
  let isWide = false;
  loop.forEach(([latitude, longitude], index) => {
    south = Math.min(south, latitude);
    north = Math.max(north, latitude);
    west = Math.min(west, longitude);
    east = Math.max(east, longitude);
    if (longitude > 0) smallestPositive = Math.min(smallestPositive, longitude);
    if (longitude < 0) greatestNegative = Math.max(greatestNegative, longitude);
    if (Math.abs(longitude - loop[(index + 1) % loop.length]![1]) > Math.PI) isWide = true;
  });
  return isWide ? { north, south, east: greatestNegative, west: smallestPositive } : { north, south, east, west };
}

export function createPolygon(outer: Loop, holes: readonly Loop[]): H3Polygon {
  const boxed = (loop: Loop): BoxedLoop => ({ loop, box: boxAroundLoop(loop) });
  return { outer: boxed(outer), holes: holes.map(boxed) };
}

function boxContainsPoint(box: Box, latitude: number, longitude: number): boolean {
  if (latitude < box.south || latitude > box.north) return false;
  return crossesAntimeridian(box)
    ? longitude >= box.west || longitude <= box.east
    : longitude >= box.west && longitude <= box.east;
}

const eastward = (longitude: number): number => longitude < 0 ? longitude + TURN : longitude;
const westward = (longitude: number): number => longitude > 0 ? longitude - TURN : longitude;
const unchanged = (longitude: number): number => longitude;
type Shift = (longitude: number) => number;

/** How to move the longitudes of two boxes so that they can be compared. */
function comparableLongitudes(a: Box, b: Box): readonly [Shift, Shift] {
  const crossesA = crossesAntimeridian(a), crossesB = crossesAntimeridian(b);
  const isEastNearer = a.west - b.east < b.west - a.east;
  return [
    !crossesA ? unchanged : crossesB || isEastNearer ? eastward : westward,
    !crossesB ? unchanged : crossesA || !isEastNearer ? eastward : westward,
  ];
}

function boxesOverlap(a: Box, b: Box): boolean {
  if (a.north < b.south || a.south > b.north) return false;
  const [shiftA, shiftB] = comparableLongitudes(a, b);
  return shiftA(a.east) >= shiftB(b.west) && shiftA(a.west) <= shiftB(b.east);
}

function boxContainsBox(a: Box, b: Box): boolean {
  if (a.north < b.north || a.south > b.south) return false;
  const [shiftA, shiftB] = comparableLongitudes(a, b);
  return shiftA(a.west) <= shiftB(b.west) && shiftA(a.east) >= shiftB(b.east);
}

function wrapped(longitude: number): number {
  const once = longitude > Math.PI ? longitude - TURN : longitude;
  return once < -Math.PI ? once + TURN : once;
}

const CELL_SCALE = 1.1, CHILDREN_SCALE = 1.4;

function boxAroundCell(cell: H3Cell, coversChildren: boolean): Box {
  let box: Box;
  const { resolution } = cell;
  if (resolution === 0) {
    const entry = cell.baseCell * 4;
    box = {
      north: BASE_CELL_BOXES[entry]!, south: BASE_CELL_BOXES[entry + 1]!,
      east: BASE_CELL_BOXES[entry + 2]!, west: BASE_CELL_BOXES[entry + 3]!,
    };
  } else {
    const [latitude, longitude] = cellCenter(cell);
    const edge = MAX_EDGE_LENGTHS[resolution]!;
    const width = 1 / cos(latitude) * edge;
    box = { north: latitude + edge, south: latitude - edge, east: longitude + width, west: longitude - width };
  }
  const scale = coversChildren ? CHILDREN_SCALE : CELL_SCALE;
  const width = boxWidth(box), height = box.north - box.south;
  const moreWidth = (width * scale - width) * 0.5, moreHeight = (height * scale - height) * 0.5;
  const index = formatIndex(cell);
  const north = index === NORTH_POLE_CELLS[resolution] ? HALF_PI : Math.min(box.north + moreHeight, HALF_PI);
  const south = index === SOUTH_POLE_CELLS[resolution] ? -HALF_PI : Math.max(box.south - moreHeight, -HALF_PI);
  if (north === HALF_PI || south === -HALF_PI) return { north, south, east: Math.PI, west: -Math.PI };
  return { north, south, east: wrapped(box.east + moreWidth), west: wrapped(box.west - moreWidth) };
}

const cornersOfBox = ({ north, south, east, west }: Box): Loop => [[north, east], [north, west], [south, west], [south, east]];

/** Casts a ray to the east. Points on a corner or on an edge move by a tiny amount to the north and to the west. */
function loopContains({ loop, box }: BoxedLoop, point: H3Point): boolean {
  if (!boxContainsPoint(box, point[0], point[1])) return false;
  const shift = crossesAntimeridian(box) ? eastward : unchanged;
  let latitude = point[0], longitude = shift(point[1]);
  let isInside = false;
  for (let index = 0; index < loop.length; index += 1) {
    const first = loop[index]!, second = loop[index + 1 === loop.length ? 0 : index + 1]!;
    const [a, b] = first[0] > second[0] ? [second, first] : [first, second];
    if (latitude === a[0] || latitude === b[0]) latitude += Number.EPSILON;
    if (latitude < a[0] || latitude > b[0]) continue;
    const from = shift(a[1]), to = shift(b[1]);
    if (from === longitude || to === longitude) longitude -= Number.EPSILON;
    const ratio = (latitude - a[0]) / (b[0] - a[0]);
    if (shift(from + (to - from) * ratio) > longitude) isInside = !isInside;
  }
  return isInside;
}

function linesCross(a1: H3Point, a2: H3Point, b1: H3Point, b2: H3Point): boolean {
  const aLatitude = a2[0] - a1[0], aLongitude = a2[1] - a1[1];
  const bLatitude = b2[0] - b1[0], bLongitude = b2[1] - b1[1];
  const denominator = bLongitude * aLatitude - bLatitude * aLongitude;
  if (denominator === 0) return false;
  const onA = (bLatitude * (a1[1] - b1[1]) - bLongitude * (a1[0] - b1[0])) / denominator;
  if (onA < 0 || onA > 1) return false;
  const onB = (aLatitude * (a1[1] - b1[1]) - aLongitude * (a1[0] - b1[0])) / denominator;
  return onB >= 0 && onB <= 1;
}

function crossesLoop({ loop, box }: BoxedLoop, boundary: BoxedLoop): boolean {
  if (!boxesOverlap(box, boundary.box)) return false;
  const [shiftLoop, shiftBoundary] = comparableLongitudes(box, boundary.box);
  const corners = boundary.loop.map(([latitude, longitude]): H3Point => [latitude, shiftBoundary(longitude)]);
  const { north, south } = boundary.box;
  const east = shiftBoundary(boundary.box.east), west = shiftBoundary(boundary.box.west);
  for (let index = 0; index < loop.length; index += 1) {
    const [lat1, lng1] = loop[index]!, [lat2, lng2] = loop[(index + 1) % loop.length]!;
    const from: H3Point = [lat1, shiftLoop(lng1)], to: H3Point = [lat2, shiftLoop(lng2)];
    if (lat1 >= north && lat2 >= north || lat1 <= south && lat2 <= south
      || from[1] <= west && to[1] <= west || from[1] >= east && to[1] >= east) continue;
    for (let corner = 0; corner < corners.length; corner += 1) {
      if (linesCross(from, to, corners[corner]!, corners[(corner + 1) % corners.length]!)) return true;
    }
  }
  return false;
}

const contains = ({ outer, holes }: H3Polygon, point: H3Point): boolean =>
  loopContains(outer, point) && !holes.some((hole) => loopContains(hole, point));

const crosses = ({ outer, holes }: H3Polygon, boundary: BoxedLoop): boolean =>
  crossesLoop(outer, boundary) || holes.some((hole) => crossesLoop(hole, boundary));

function containsBoundary(polygon: H3Polygon, boundary: BoxedLoop): boolean {
  if (!contains(polygon, boundary.loop[0]!) || crossesLoop(polygon.outer, boundary)) return false;
  return !polygon.holes.some((hole) =>
    hole.loop.length > 0 && (loopContains(boundary, hole.loop[0]!) || crossesLoop(hole, boundary)));
}

function matches(polygon: H3Polygon, cell: H3Cell, mode: number): boolean {
  if (mode !== CONTAINMENT_FULL && contains(polygon, cellCenter(cell))) return true;
  if (mode === CONTAINMENT_CENTER) return false;
  if (mode !== CONTAINMENT_FULL) {
    // The whole polygon can lie inside the cell.
    const [latitude, longitude] = polygon.outer.loop[0]!;
    if (boxContainsPoint(VALID_RANGE, latitude, longitude)) {
      const cellOfPoint = cellAt(latitude, longitude, cell.resolution);
      if (cellOfPoint !== undefined && formatIndex(cellOfPoint) === formatIndex(cell)) return true;
    }
  }
  const boundary = { loop: cellBoundary(cell), box: boxAroundCell(cell, false) };
  if ((mode === CONTAINMENT_FULL || mode === CONTAINMENT_OVERLAPPING_BOX) && containsBoundary(polygon, boundary)) return true;
  if (mode === CONTAINMENT_FULL) return false;
  if (crosses(polygon, boundary)) return true;
  if (mode === CONTAINMENT_OVERLAPPING) return false;
  const box = boxAroundCell(cell, true);
  if (!boxesOverlap(polygon.outer.box, box)) return false;
  const corners = cornersOfBox(box);
  return boxContainsBox(box, polygon.outer.box) || contains(polygon, corners[0]!) || crosses(polygon, { loop: corners, box });
}

/** Visits the cells of a polygon in the order of their numbers. Coarser cells stand for all their children. */
export function visitPolygonCells(polygon: H3Polygon, resolution: number, mode: number, visit: (cell: H3Cell) => void): void {
  if (polygon.outer.loop.length === 0) return;
  const { box } = polygon.outer;
  const scan = (cell: H3Cell): void => {
    if (cell.resolution === resolution) {
      if (matches(polygon, cell, mode)) visit(cell);
      return;
    }
    const cellBox = boxAroundCell(cell, true);
    if (!boxesOverlap(box, cellBox)) return;
    if (boxContainsBox(box, cellBox) && containsBoundary(polygon, { loop: cornersOfBox(cellBox), box: cellBox })) {
      visit(cell);
      return;
    }
    const child = centerChild(cell, cell.resolution + 1);
    const hasNoK = isPentagon(cell);
    for (let digit = CENTER; digit < INVALID_DIGIT; digit += 1) {
      if (hasNoK && digit === K_AXIS) continue;
      child.digits[child.resolution] = digit;
      scan(child);
    }
  };
  for (let baseCell = 0; baseCell < BASE_CELLS; baseCell += 1) scan(createCell(0, baseCell));
}

const EARTH_RADIUS_KM = 6371.007180918475;
const ENOUGH_CELLS = 10;

/** An upper bound for the number of cells, found with a coarser resolution. */
export function estimateCellCount(polygon: H3Polygon, resolution: number): number {
  if (polygon.outer.loop.length === 0) return 0;
  const { box } = polygon.outer;
  const area = (box.north - box.south) * boxWidth(box) / cos(Math.min(Math.abs(box.north), Math.abs(box.south)))
    * EARTH_RADIUS_KM * EARTH_RADIUS_KM;
  let coarse = resolution;
  while (coarse > 0 && area / HEXAGON_AREAS_KM2[coarse - 1]! > ENOUGH_CELLS) coarse -= 1;
  let count = 0;
  visitPolygonCells(polygon, coarse, CONTAINMENT_OVERLAPPING_BOX, (cell) => { count += childCount(cell, resolution); });
  return count;
}

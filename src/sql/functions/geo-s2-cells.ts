import { asin, atan2, cos, sin } from './exact-math.js';

// TypeScript version of the parts of the S2 geometry library that ClickHouse uses
// (https://github.com/google/s2geometry, Apache License 2.0, Copyright Google Inc.).

const LEVELS = 30, SIDE = 2 ** LEVELS;
const SWAP = 1, INVERT = 2;

/** Which quarter comes at each position of the Hilbert curve, for each orientation. Bit 1 is i and bit 0 is j. */
const QUARTER_AT = [[0, 1, 3, 2], [0, 2, 3, 1], [3, 2, 0, 1], [3, 1, 0, 2]] as const;
const POSITION_OF = QUARTER_AT.map((quarters) => [0, 1, 2, 3].map((quarter) => quarters.findIndex((other) => other === quarter)));
const ORIENTATION_CHANGE = [SWAP, 0, 0, INVERT | SWAP] as const;

export type Vector = readonly [x: number, y: number, z: number];
/** Latitude and longitude in radians. */
export interface LatLng { readonly lat: number; readonly lng: number }

const dot = (a: Vector, b: Vector): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vector, b: Vector): Vector =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scaled = (a: Vector, factor: number): Vector => [a[0] * factor, a[1] * factor, a[2] * factor];
const sum = (a: Vector, b: Vector): Vector => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const difference = (a: Vector, b: Vector): Vector => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

function normalized(vector: Vector): Vector {
  const norm = Math.sqrt(dot(vector, vector));
  return norm === 0 ? vector : scaled(vector, 1 / norm);
}

const toST = (u: number): number => u >= 0 ? 0.5 * Math.sqrt(1 + 3 * u) : 1 - 0.5 * Math.sqrt(1 - 3 * u);
const toUV = (s: number): number => s >= 0.5 ? 1 / 3 * (4 * s * s - 1) : 1 / 3 * (1 - 4 * (1 - s) * (1 - s));

function roundHalfToEven(value: number): number {
  const floor = Math.floor(value), rest = value - floor;
  return rest > 0.5 || rest === 0.5 && floor % 2 !== 0 ? floor + 1 : floor;
}

const toIJ = (s: number): number => Math.max(0, Math.min(SIDE - 1, roundHalfToEven(SIDE * s - 0.5)));

function pointOnFace(face: number, u: number, v: number): Vector {
  switch (face) {
    case 0: return [1, u, v];
    case 1: return [-u, 1, v];
    case 2: return [-u, -v, 1];
    case 3: return [-1, -v, -u];
    case 4: return [v, -1, -u];
    default: return [v, u, -1];
  }
}

function faceOf([x, y, z]: Vector): readonly [face: number, u: number, v: number] {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (ax > ay && ax > az) return x < 0 ? [3, z / x, y / x] : [0, y / x, z / x];
  if (ax <= ay && ay > az) return y < 0 ? [4, z / y, -x / y] : [1, -x / y, z / y];
  return z < 0 ? [5, -y / z, -x / z] : [2, -x / z, -y / z];
}

function leafAt(face: number, i: number, j: number): bigint {
  // The position on the curve has 60 bits: it is built from two halves of 30 bits.
  const halves = [0, 0];
  let orientation = face & SWAP;
  for (let bit = LEVELS - 1; bit >= 0; bit -= 1) {
    const position = POSITION_OF[orientation]![(i >> bit & 1) << 1 | j >> bit & 1]!;
    const half = bit >= LEVELS / 2 ? 0 : 1;
    halves[half] = halves[half]! * 4 + position;
    orientation ^= ORIENTATION_CHANGE[position]!;
  }
  return BigInt(face) << 61n | BigInt(halves[0]!) << 31n | BigInt(halves[1]!) << 1n | 1n;
}

export function cellOfPoint(point: Vector): bigint {
  const [face, u, v] = faceOf(point);
  return leafAt(face, toIJ(toST(u)), toIJ(toST(v)));
}

/** The leaf cell with the smallest i and j in a cell, and the size of the cell in leaf cells. */
function decode(cell: bigint): { readonly face: number; readonly i: number; readonly j: number; readonly isLeaf: boolean } {
  const face = Number(cell >> 61n);
  const halves = [Number(cell >> 31n & 0x3fffffffn), Number(cell >> 1n & 0x3fffffffn)] as const;
  let orientation = face & SWAP, i = 0, j = 0;
  for (let level = 0; level < LEVELS; level += 1) {
    const half = halves[level < LEVELS / 2 ? 0 : 1];
    const position = half >> 28 - level % 15 * 2 & 3;
    const quarter = QUARTER_AT[orientation]![position]!;
    i = i * 2 + (quarter >> 1);
    j = j * 2 + (quarter & 1);
    orientation ^= ORIENTATION_CHANGE[position]!;
  }
  return { face, i, j, isLeaf: (cell & 1n) === 1n };
}

/** The lowest set bit, which tells the level of a cell. */
const lowestBit = (cell: bigint): bigint => cell & -cell;

export const isValidS2Cell = (cell: bigint): boolean =>
  cell >> 61n < 6n && (lowestBit(cell) & 0x1555555555555555n) !== 0n;

/** The center of a cell as a vector that need not have the length 1. */
function rawCenter(cell: bigint): Vector {
  const { face, i, j, isLeaf } = decode(cell);
  const offset = isLeaf ? 1 : ((i ^ Number(cell >> 2n & 1n)) & 1) !== 0 ? 2 : 0;
  const scale = 1 / 2 ** 31;
  return pointOnFace(face, toUV(scale * (2 * i + offset)), toUV(scale * (2 * j + offset)));
}

export const centerOfCell = (cell: bigint): Vector => normalized(rawCenter(cell));

/** Adding zero turns -0 into 0, so that the longitude 180 does not become -180. */
export const latLngOf = ([x, y, z]: Vector): LatLng =>
  ({ lat: atan2(z + 0, Math.sqrt(x * x + y * y)), lng: atan2(y + 0, x + 0) });
export const latLngOfCell = (cell: bigint): LatLng => latLngOf(rawCenter(cell));

export function pointAt({ lat, lng }: LatLng): Vector {
  const cosLat = cos(lat);
  return [cos(lng) * cosLat, sin(lng) * cosLat, sin(lat)];
}

/** The four cells of the same level that share an edge with a cell. */
export function edgeNeighbors(cell: bigint): bigint[] {
  const { face, i, j } = decode(cell);
  const bit = lowestBit(cell);
  const size = Math.sqrt(Number(bit));
  const parentOf = (leaf: bigint): bigint => leaf & -bit | bit;
  const at = (ni: number, nj: number): bigint => {
    if (ni >= 0 && nj >= 0 && ni < SIDE && nj < SIDE) return parentOf(leafAt(face, ni, nj));
    // Slightly outside of the face: the projection finds the cell on the neighbouring face.
    const limit = 1 + Number.EPSILON;
    const position = (index: number): number => {
      const clamped = Math.max(-1, Math.min(SIDE, index));
      return Math.max(-limit, Math.min(limit, 1 / SIDE * (2 * (clamped - SIDE / 2) + 1)));
    };
    const [otherFace, u, v] = faceOf(pointOnFace(face, position(ni), position(nj)));
    return parentOf(leafAt(otherFace, toIJ(0.5 * (u + 1)), toIJ(0.5 * (v + 1))));
  };
  return [at(i, j - size), at(i + size, j), at(i, j + size), at(i - size, j)];
}

export function cellsIntersect(first: bigint, second: bigint): boolean {
  const range = (cell: bigint): readonly [bigint, bigint] => [cell - lowestBit(cell) + 1n, cell + lowestBit(cell) - 1n];
  const [firstLow, firstHigh] = range(first), [secondLow, secondHigh] = range(second);
  return secondLow <= firstHigh && secondHigh >= firstLow;
}

/** A disk on the sphere. The size is the squared length of the chord from the center to the border, or -1 for an empty cap. */
export interface Cap { readonly center: Vector; readonly size: number }

const FULL_SIZE = 4;

export function createCap(center: Vector, radius: number): Cap {
  if (radius < 0) return { center, size: -1 };
  const length = 2 * sin(0.5 * Math.min(Math.PI, radius));
  return { center, size: length * length };
}

export const capRadius = ({ size }: Cap): number => size < 0 ? -1 : 2 * asin(0.5 * Math.sqrt(size));

export function capContains({ center, size }: Cap, point: Vector): boolean {
  const chord = difference(center, point);
  return Math.min(FULL_SIZE, dot(chord, chord)) <= size;
}

export function capUnion(first: Cap, second: Cap): Cap {
  const [large, small] = first.size < second.size ? [second, first] : [first, second];
  if (large.size === FULL_SIZE || small.size < 0) return large;
  const largeRadius = capRadius(large), smallRadius = capRadius(small);
  const normal = cross(large.center, small.center);
  const distance = atan2(Math.sqrt(dot(normal, normal)), dot(large.center, small.center));
  if (largeRadius >= distance + smallRadius) return large;
  const radius = 0.5 * (distance + largeRadius + smallRadius);
  const move = 0.5 * (distance - largeRadius + smallRadius);
  const robustNormal = cross(difference(small.center, large.center), sum(small.center, large.center));
  const direction = normalized(cross(scaled(robustNormal, -1), large.center));
  return createCap(normalized(sum(scaled(large.center, cos(move)), scaled(direction, sin(move)))), radius);
}

/** An interval of longitudes. It crosses the antimeridian when `lo` is greater than `hi`. */
interface LngInterval { readonly lo: number; readonly hi: number }

function lngInterval(lo: number, hi: number): LngInterval {
  return {
    lo: lo === -Math.PI && hi !== Math.PI ? Math.PI : lo,
    hi: hi === -Math.PI && lo !== Math.PI ? Math.PI : hi,
  };
}

const EMPTY_LNG: LngInterval = { lo: Math.PI, hi: -Math.PI };
const isEmptyLng = ({ lo, hi }: LngInterval): boolean => lo === Math.PI && hi === -Math.PI;
const isFullLng = ({ lo, hi }: LngInterval): boolean => lo === -Math.PI && hi === Math.PI;

function holdsLng(interval: LngInterval, lng: number): boolean {
  const { lo, hi } = interval;
  return lo > hi ? (lng >= lo || lng <= hi) && !isEmptyLng(interval) : lng >= lo && lng <= hi;
}

function lngLength({ lo, hi }: LngInterval): number {
  if (hi >= lo) return hi - lo;
  const length = hi - lo + 2 * Math.PI;
  return length > 0 ? length : -1;
}

/** The distance from one longitude to the east until another one. */
const eastwardDistance = (from: number, to: number): number => to >= from ? to - from : to + Math.PI - (from - Math.PI);

function lngUnion(a: LngInterval, b: LngInterval): LngInterval {
  if (isEmptyLng(b)) return a;
  if (holdsLng(a, b.lo)) {
    if (!holdsLng(a, b.hi)) return { lo: a.lo, hi: b.hi };
    const contains = a.lo > a.hi
      ? b.lo > b.hi ? b.lo >= a.lo && b.hi <= a.hi : b.lo >= a.lo || b.hi <= a.hi
      : b.lo > b.hi ? isFullLng(a) : b.lo >= a.lo && b.hi <= a.hi;
    return contains ? a : { lo: -Math.PI, hi: Math.PI };
  }
  if (holdsLng(a, b.hi)) return { lo: b.lo, hi: a.hi };
  if (isEmptyLng(a) || holdsLng(b, a.lo)) return b;
  return eastwardDistance(b.hi, a.lo) < eastwardDistance(a.hi, b.lo) ? { lo: b.lo, hi: a.hi } : { lo: a.lo, hi: b.hi };
}

function lngIntersection(a: LngInterval, b: LngInterval): LngInterval {
  if (isEmptyLng(b)) return EMPTY_LNG;
  if (holdsLng(a, b.lo)) {
    if (!holdsLng(a, b.hi)) return { lo: b.lo, hi: a.hi };
    return lngLength(b) < lngLength(a) ? b : a;
  }
  if (holdsLng(a, b.hi)) return { lo: a.lo, hi: b.hi };
  return holdsLng(b, a.lo) ? a : EMPTY_LNG;
}

/** A rectangle of latitudes and longitudes. */
export interface Rect { readonly south: number; readonly north: number; readonly lng: LngInterval }

const EMPTY_RECT: Rect = { south: 1, north: 0, lng: EMPTY_LNG };

export const createRect = (low: LatLng, high: LatLng): Rect =>
  ({ south: low.lat, north: high.lat, lng: lngInterval(low.lng, high.lng) });

export const lowCorner = ({ south, lng }: Rect): LatLng => ({ lat: south, lng: lng.lo });
export const highCorner = ({ north, lng }: Rect): LatLng => ({ lat: north, lng: lng.hi });

export function isValidRect({ south, north, lng }: Rect): boolean {
  return Math.abs(south) <= Math.PI / 2 && Math.abs(north) <= Math.PI / 2 && south > north === isEmptyLng(lng);
}

const positiveLng = (lng: number): number => lng === -Math.PI ? Math.PI : lng;

export const rectContains = ({ south, north, lng }: Rect, point: LatLng): boolean =>
  point.lat >= south && point.lat <= north && holdsLng(lng, positiveLng(point.lng));

export function rectWithPoint(rect: Rect, point: LatLng): Rect {
  const longitude = positiveLng(point.lng);
  const isEmpty = rect.south > rect.north;
  const { lo, hi } = rect.lng;
  const lng = holdsLng(rect.lng, longitude) ? rect.lng
    : isEmpty ? { lo: longitude, hi: longitude }
      : eastwardDistance(longitude, lo) < eastwardDistance(hi, longitude) ? { lo: longitude, hi } : { lo, hi: longitude };
  return isEmpty ? { south: point.lat, north: point.lat, lng }
    : { south: Math.min(rect.south, point.lat), north: Math.max(rect.north, point.lat), lng };
}

export function rectUnion(a: Rect, b: Rect): Rect {
  const lng = lngUnion(a.lng, b.lng);
  if (a.south > a.north) return { ...b, lng };
  if (b.south > b.north) return { ...a, lng };
  return { south: Math.min(a.south, b.south), north: Math.max(a.north, b.north), lng };
}

export function rectIntersection(a: Rect, b: Rect): Rect {
  const south = Math.max(a.south, b.south), north = Math.min(a.north, b.north);
  const lng = lngIntersection(a.lng, b.lng);
  return south > north || isEmptyLng(lng) ? EMPTY_RECT : { south, north, lng };
}

import { acos, asin, atan, atan2, cos, sin, tan } from './exact-math.js';
import {
  ADJACENT_FACE_DIRECTION, BASE_CELL_DATA, FACE_AZIMUTHS, FACE_BASE_CELLS, FACE_CENTERS, FACE_NEIGHBORS,
} from './geo-h3-tables.js';

// TypeScript version of the algorithms of the H3 library
// (https://github.com/uber/h3, Apache License 2.0, Copyright 2016-2024 Uber Technologies, Inc.).

export const MAX_RESOLUTION = 15;
export const BASE_CELLS = 122;
const CELL_MODE = 1;
export const EDGE_MODE = 2;

export const CENTER = 0, K_AXIS = 1, J_AXIS = 2, JK_AXIS = 3, I_AXIS = 4, IK_AXIS = 5, IJ_AXIS = 6;
export const INVALID_DIGIT = 7;

/** An H3 index in parts. `digits[r]` is the digit for resolution `r`; `digits[0]` is not used. */
export interface H3Cell {
  readonly mode: number;
  readonly reserved: number;
  resolution: number;
  baseCell: number;
  readonly digits: Uint8Array;
}

const DIGIT_SPACE = 2 ** 45;
const LOWER_DIGIT_SPACE = 2 ** 24;

export function parseIndex(index: bigint): H3Cell {
  const header = Number(index >> 45n);
  const digits = new Uint8Array(MAX_RESOLUTION + 1);
  const rest = Number(index & 0x1fff_ffff_ffffn);
  let upper = Math.floor(rest / LOWER_DIGIT_SPACE), lower = rest % LOWER_DIGIT_SPACE;
  for (let position = MAX_RESOLUTION; position > 7; position -= 1) { digits[position] = lower & 7; lower >>= 3; }
  for (let position = 7; position > 0; position -= 1) { digits[position] = upper & 7; upper >>= 3; }
  // The highest bit joins the mode, so that an index with this bit never has a valid mode.
  return { mode: header >> 14, reserved: header >> 11 & 7, resolution: header >> 7 & 15, baseCell: header & 127, digits };
}

export function formatIndex(cell: H3Cell): bigint {
  let rest = 0;
  for (let position = 1; position <= MAX_RESOLUTION; position += 1) rest = rest * 8 + cell.digits[position]!;
  return BigInt((cell.mode * 8 + cell.reserved) * 2048 + cell.resolution * 128 + cell.baseCell) * BigInt(DIGIT_SPACE) + BigInt(rest);
}

export function createCell(resolution: number, baseCell: number): H3Cell {
  const digits = new Uint8Array(MAX_RESOLUTION + 1).fill(INVALID_DIGIT);
  digits.fill(CENTER, 1, resolution + 1);
  return { mode: CELL_MODE, reserved: 0, resolution, baseCell, digits };
}

export function copyCell(cell: H3Cell, changes: Partial<Pick<H3Cell, 'mode' | 'reserved'>> = {}): H3Cell {
  return { ...cell, ...changes, digits: cell.digits.slice() };
}

export const isClassIII = (resolution: number): boolean => resolution % 2 === 1;
export const isPentagonBaseCell = (baseCell: number): boolean => BASE_CELL_DATA[baseCell * 7 + 4] === 1;
export const isPolarPentagon = (baseCell: number): boolean => baseCell === 4 || baseCell === 117;

export function isClockwiseOffsetFace(baseCell: number, face: number): boolean {
  return BASE_CELL_DATA[baseCell * 7 + 5] === face || BASE_CELL_DATA[baseCell * 7 + 6] === face;
}

/** The first digit that is not zero, or zero for a centre cell. */
export function leadingDigit(cell: H3Cell): number {
  for (let position = 1; position <= cell.resolution; position += 1) {
    const digit = cell.digits[position]!;
    if (digit !== CENTER) return digit;
  }
  return CENTER;
}

export function isPentagon(cell: H3Cell): boolean {
  return isPentagonBaseCell(cell.baseCell) && leadingDigit(cell) === CENTER;
}

/** Whether the parts other than mode and reserved bits describe a cell. */
export function hasValidCell(cell: H3Cell): boolean {
  if (cell.baseCell >= BASE_CELLS) return false;
  for (let position = 1; position <= MAX_RESOLUTION; position += 1) {
    if ((cell.digits[position] === INVALID_DIGIT) !== position > cell.resolution) return false;
  }
  return !(isPentagonBaseCell(cell.baseCell) && leadingDigit(cell) === K_AXIS);
}

export function isValidCell(cell: H3Cell): boolean {
  return cell.mode === CELL_MODE && cell.reserved === 0 && hasValidCell(cell);
}

export function isValidEdge(edge: H3Cell): boolean {
  if (edge.mode !== EDGE_MODE || edge.reserved < K_AXIS || edge.reserved > IJ_AXIS || !hasValidCell(edge)) return false;
  return !(edge.reserved === K_AXIS && isPentagon(edge));
}

const COUNTERCLOCKWISE = [0, IK_AXIS, JK_AXIS, K_AXIS, IJ_AXIS, I_AXIS, J_AXIS, INVALID_DIGIT];
const CLOCKWISE = [0, JK_AXIS, IJ_AXIS, J_AXIS, IK_AXIS, K_AXIS, I_AXIS, INVALID_DIGIT];
export const turnCounterclockwise = (digit: number): number => COUNTERCLOCKWISE[digit]!;
export const turnClockwise = (digit: number): number => CLOCKWISE[digit]!;

function rotate(cell: H3Cell, turned: readonly number[]): void {
  for (let position = 1; position <= cell.resolution; position += 1) cell.digits[position] = turned[cell.digits[position]!]!;
}

/** Skips the K axis, which pentagons do not have. */
function rotateAroundPentagon(cell: H3Cell, turned: readonly number[]): void {
  rotate(cell, turned);
  if (leadingDigit(cell) === K_AXIS) rotate(cell, turned);
}

export function rotateCounterclockwise(cell: H3Cell, times = 1): void {
  for (let turn = 0; turn < times; turn += 1) rotate(cell, COUNTERCLOCKWISE);
}

export function rotateClockwise(cell: H3Cell, times = 1): void {
  for (let turn = 0; turn < times; turn += 1) rotate(cell, CLOCKWISE);
}

export function rotatePentagonCounterclockwise(cell: H3Cell, times: number): void {
  for (let turn = 0; turn < times; turn += 1) rotateAroundPentagon(cell, COUNTERCLOCKWISE);
}

export function rotatePentagonClockwise(cell: H3Cell, times = 1): void {
  for (let turn = 0; turn < times; turn += 1) rotateAroundPentagon(cell, CLOCKWISE);
}

/** Coordinates on three axes 120 degrees apart. */
export interface Ijk { i: number; j: number; k: number }
export interface FaceIjk extends Ijk { face: number }

export function normalize(point: Ijk): void {
  const smallest = Math.min(point.i, point.j, point.k);
  point.i -= smallest;
  point.j -= smallest;
  point.k -= smallest;
}

function setPoint(point: Ijk, i: number, j: number, k: number): void {
  point.i = i;
  point.j = j;
  point.k = k;
  normalize(point);
}

/** Moves to the grid of the next finer resolution; Class III resolutions are turned counterclockwise. */
export function toFinerGrid(point: Ijk, resolution: number): void {
  const { i, j, k } = point;
  if (isClassIII(resolution)) setPoint(point, 3 * i + j, 3 * j + k, i + 3 * k);
  else setPoint(point, 3 * i + k, i + 3 * j, j + 3 * k);
}

/** Rounds like C's `round`: halves go away from zero. */
export function roundAway(value: number): number {
  return Math.trunc(value + (value < 0 ? -0.49999999999999994 : 0.49999999999999994));
}

/** The opposite of `toFinerGrid`: moves from the grid of a resolution to the next coarser one. */
export function toCoarserGrid(point: Ijk, resolution: number): void {
  const i = point.i - point.k, j = point.j - point.k;
  const seventh = 1 / 7;
  if (isClassIII(resolution)) setPoint(point, roundAway((3 * i - j) * seventh), roundAway((i + 2 * j) * seventh), 0);
  else setPoint(point, roundAway((2 * i + j) * seventh), roundAway((3 * j - i) * seventh), 0);
}

export function turnPointCounterclockwise(point: Ijk): void {
  const { i, j, k } = point;
  setPoint(point, i + k, i + j, j + k);
}

export function turnPointClockwise(point: Ijk): void {
  const { i, j, k } = point;
  setPoint(point, i + j, j + k, i + k);
}

/** Digits are the bits of i, j and k. */
export function moveInDirection(point: Ijk, digit: number): void {
  setPoint(point, point.i + (digit >> 2), point.j + (digit >> 1 & 1), point.k + (digit & 1));
}

/** The digit of a normalized unit vector, or INVALID_DIGIT. */
export function unitDigit({ i, j, k }: Ijk): number {
  return i > 1 || j > 1 || k > 1 ? INVALID_DIGIT : i * 4 + j * 2 + k;
}

/** Splits off the digit for one resolution and moves the point to the next coarser grid. */
export function takeDigit(point: Ijk, resolution: number): number {
  const { i, j, k } = point;
  toCoarserGrid(point, resolution);
  const center = { ...point };
  toFinerGrid(center, resolution);
  const difference = { i: i - center.i, j: j - center.j, k: k - center.k };
  normalize(difference);
  return unitDigit(difference);
}

const HALF_SQRT_3 = 0.8660254037844386;
const SQRT_7 = 2.6457513110645907;
const INVERSE_SQRT_7 = 0.37796447300922725;
const CLASS_III_ROTATION = 0.3334731722518321;
const GNOMONIC_SCALE = 0.381966011250105;
const INVERSE_GNOMONIC_SCALE = 2.618033988749896;
const TURN = 2 * Math.PI;
const EPSILON = 1e-16;

function positiveAngle(angle: number): number {
  if (angle >= TURN) return angle - TURN;
  return angle < 0 ? angle + TURN : angle;
}

function hexagonAt(x: number, y: number, face: number): FaceIjk {
  const x2 = Math.abs(y) * 1.1547005383792515;
  const x1 = Math.abs(x) + x2 * 0.5;
  const m1 = Math.trunc(x1), m2 = Math.trunc(x2);
  const r1 = x1 - m1, r2 = x2 - m2;
  let i = m1, j = m2;
  if (r1 < 0.5) {
    if (r1 < 1 / 3) {
      if (r2 >= (1 + r1) * 0.5) j += 1;
    } else {
      if (r2 >= 1 - r1) j += 1;
      if (1 - r1 <= r2 && r2 < 2 * r1) i += 1;
    }
  } else if (r1 < 2 / 3) {
    if (r2 >= 1 - r1) j += 1;
    if (!(2 * r1 - 1 < r2 && r2 < 1 - r1)) i += 1;
  } else {
    i += 1;
    if (r2 >= r1 * 0.5) j += 1;
  }
  if (x < 0) i -= j % 2 === 0 ? 2 * (i - j / 2) : 2 * (i - (j + 1) / 2) + 1;
  if (y < 0) {
    i -= Math.trunc((2 * j + 1) / 2);
    j = -j;
  }
  const point = { face, i, j, k: 0 };
  normalize(point);
  return point;
}

/** The hexagon that contains a point of the unit sphere. */
function faceIjkOf(x: number, y: number, z: number, resolution: number): FaceIjk {
  let face = 0, distance = 5;
  for (let candidate = 0; candidate < 20; candidate += 1) {
    const dx = FACE_CENTERS[candidate * 3]! - x, dy = FACE_CENTERS[candidate * 3 + 1]! - y, dz = FACE_CENTERS[candidate * 3 + 2]! - z;
    const square = dx * dx + dy * dy + dz * dz;
    if (square < distance) { face = candidate; distance = square; }
  }
  const angle = acos(1 - distance * 0.5);
  if (angle < EPSILON) return { face, i: 0, j: 0, k: 0 };

  const fx = FACE_CENTERS[face * 3]!, fy = FACE_CENTERS[face * 3 + 1]!, fz = FACE_CENTERS[face * 3 + 2]!;
  const along = z * fz + (x * fx + y * fy);
  let nx = 0 - fx * fz, ny = 0 - fy * fz, nz = 1 - fz * fz;
  let dx = x - along * fx, dy = y - fy * along, dz = z - fz * along;
  const northSquare = nz * nz + (nx * nx + ny * ny), directionSquare = dz * dz + (dx * dx + dy * dy);
  const northScale = northSquare > 0 ? 1 / Math.sqrt(northSquare) : 0;
  const directionScale = directionSquare > 0 ? 1 / Math.sqrt(directionSquare) : 0;
  nx *= northScale; ny *= northScale; nz *= northScale;
  dx *= directionScale; dy *= directionScale; dz *= directionScale;
  const sine = dz * (fy * nx - fx * ny) + (dx * (fz * ny - fy * nz) + dy * (fx * nz - fz * nx));
  const cosine = dz * nz + (nx * dx + ny * dy);

  let theta = positiveAngle(FACE_AZIMUTHS[face]! - positiveAngle(atan2(sine, cosine)));
  if (isClassIII(resolution)) theta = positiveAngle(theta - CLASS_III_ROTATION);
  let radius = tan(angle) * INVERSE_GNOMONIC_SCALE;
  for (let step = 0; step < resolution; step += 1) radius *= SQRT_7;
  return hexagonAt(radius * cos(theta), radius * sin(theta), face);
}

function cellOfFaceIjk(position: FaceIjk, resolution: number): H3Cell | undefined {
  const cell = createCell(resolution, 0);
  for (let step = resolution; step > 0; step -= 1) cell.digits[step] = takeDigit(position, step);
  if (position.i > 2 || position.j > 2 || position.k > 2) return undefined;
  const entry = (((position.face * 3 + position.i) * 3 + position.j) * 3 + position.k) * 2;
  cell.baseCell = FACE_BASE_CELLS[entry]!;
  const rotations = FACE_BASE_CELLS[entry + 1]!;
  if (!isPentagonBaseCell(cell.baseCell)) {
    rotateCounterclockwise(cell, rotations);
    return cell;
  }
  if (leadingDigit(cell) === K_AXIS) {
    if (isClockwiseOffsetFace(cell.baseCell, position.face)) rotateClockwise(cell);
    else rotateCounterclockwise(cell);
  }
  rotatePentagonCounterclockwise(cell, rotations);
  return cell;
}

/** The cell at a position in radians. */
export function cellAt(latitude: number, longitude: number, resolution: number): H3Cell | undefined {
  const radius = cos(latitude);
  const position = faceIjkOf(radius * cos(longitude), radius * sin(longitude), sin(latitude), resolution);
  return cellOfFaceIjk(position, resolution);
}

/** Moves a point from the grid of the base cell to the cell. Returns whether it can lie on another face. */
export function descend(cell: H3Cell, point: Ijk): boolean {
  const canLeaveFace = isPentagonBaseCell(cell.baseCell)
    || cell.resolution !== 0 && (point.i !== 0 || point.j !== 0 || point.k !== 0);
  for (let step = 1; step <= cell.resolution; step += 1) {
    toFinerGrid(point, step);
    moveInDirection(point, cell.digits[step]!);
  }
  return canLeaveFace;
}

/** The size of a face for the Class II resolutions, which have the odd positions. */
const faceSize = (resolution: number): number => 2 * 7 ** (resolution / 2);

const NO_OVERAGE = 0, FACE_EDGE = 1, NEW_FACE = 2;
const IJ_QUADRANT = 1, KI_QUADRANT = 2, JK_QUADRANT = 3;

/** Moves a point beyond the edge of its face to the next face. */
function adjustOverage(point: FaceIjk, resolution: number, hasLeadingI: boolean, isSubstrate: boolean): number {
  const size = faceSize(resolution) * (isSubstrate ? 3 : 1);
  const sum = point.i + point.j + point.k;
  if (isSubstrate && sum === size) return FACE_EDGE;
  if (sum <= size) return NO_OVERAGE;
  let quadrant = IJ_QUADRANT;
  if (point.k > 0) {
    if (point.j > 0) quadrant = JK_QUADRANT;
    else {
      quadrant = KI_QUADRANT;
      // A pentagon misses a sector, so turn around its centre first.
      if (hasLeadingI) {
        const turned = { i: point.i - size, j: point.j, k: point.k };
        turnPointClockwise(turned);
        setPoint(point, turned.i + size, turned.j, turned.k);
      }
    }
  }
  moveToFace(point, quadrant, resolution, isSubstrate);
  return isSubstrate && point.i + point.j + point.k === size ? FACE_EDGE : NEW_FACE;
}

function moveToFace(point: FaceIjk, quadrant: number, resolution: number, isSubstrate: boolean): void {
  const entry = (point.face * 4 + quadrant) * 5;
  point.face = FACE_NEIGHBORS[entry]!;
  for (let turn = 0; turn < FACE_NEIGHBORS[entry + 4]!; turn += 1) turnPointCounterclockwise(point);
  const unit = 7 ** (resolution / 2) * (isSubstrate ? 3 : 1);
  setPoint(point, point.i + FACE_NEIGHBORS[entry + 1]! * unit, point.j + FACE_NEIGHBORS[entry + 2]! * unit,
    point.k + FACE_NEIGHBORS[entry + 3]! * unit);
}

/** Face and coordinates of the centre of a cell. */
export function faceIjkOfCell(source: H3Cell): FaceIjk {
  let cell = source;
  const isOnPentagon = isPentagonBaseCell(cell.baseCell);
  if (isOnPentagon && leadingDigit(cell) === IK_AXIS) {
    cell = copyCell(cell);
    rotateClockwise(cell);
  }
  const entry = cell.baseCell * 7;
  const point = {
    face: BASE_CELL_DATA[entry]!, i: BASE_CELL_DATA[entry + 1]!, j: BASE_CELL_DATA[entry + 2]!, k: BASE_CELL_DATA[entry + 3]!,
  };
  if (!descend(cell, point)) return point;
  const { i, j, k } = point;
  let resolution = cell.resolution;
  if (isClassIII(resolution)) {
    resolution += 1;
    toFinerGrid(point, resolution);
  }
  if (adjustOverage(point, resolution, isOnPentagon && leadingDigit(cell) === I_AXIS, false) !== NO_OVERAGE) {
    while (isOnPentagon && adjustOverage(point, resolution, false, false) !== NO_OVERAGE);
    if (resolution !== cell.resolution) toCoarserGrid(point, resolution);
  } else if (resolution !== cell.resolution) {
    point.i = i;
    point.j = j;
    point.k = k;
  }
  return point;
}

/** Latitude and longitude in radians. */
export type H3Point = readonly [latitude: number, longitude: number];

/** The position of a point in the plane of a face. Substrate grids are three times finer. */
function pointOnFace(x: number, y: number, face: number, resolution: number, isSubstrate: boolean): H3Point {
  const fx = FACE_CENTERS[face * 3]!, fy = FACE_CENTERS[face * 3 + 1]!, fz = FACE_CENTERS[face * 3 + 2]!;
  let radius = Math.sqrt(x * x + y * y);
  if (radius < EPSILON) return [asin(fz), atan2(fy, fx)];
  let theta = atan2(y, x);
  for (let step = 0; step < resolution; step += 1) radius *= INVERSE_SQRT_7;
  if (isSubstrate) radius *= 0.3333333333333333;
  else if (isClassIII(resolution)) theta = positiveAngle(theta + CLASS_III_ROTATION);
  const angle = atan(radius * GNOMONIC_SCALE);
  theta = positiveAngle(FACE_AZIMUTHS[face]! - theta);

  let nx = 0 - fx * fz, ny = 0 - fy * fz, nz = 1 - fz * fz;
  const northSquare = nz * nz + (nx * nx + ny * ny);
  const northScale = northSquare > 0 ? 1 / Math.sqrt(northSquare) : 0;
  nx *= northScale; ny *= northScale; nz *= northScale;
  const cosTheta = cos(theta), sinTheta = sin(theta), cosAngle = cos(angle), sinAngle = sin(angle);
  const tx = nx * cosTheta + (fz * ny - nz * fy) * sinTheta;
  const ty = ny * cosTheta + (fx * nz - nx * fz) * sinTheta;
  const tz = nz * cosTheta + (fy * nx - fx * ny) * sinTheta;
  const px = cosAngle * fx + sinAngle * tx, py = cosAngle * fy + sinAngle * ty, pz = cosAngle * fz + sinAngle * tz;
  const square = pz * pz + (px * px + py * py);
  const scale = square > 0 ? 1 / Math.sqrt(square) : 0;
  return [asin(pz * scale), atan2(py * scale, px * scale)];
}

const planeX = ({ i, j, k }: Ijk): number => i - k - 0.5 * (j - k);
const planeY = ({ j, k }: Ijk): number => (j - k) * HALF_SQRT_3;

export function cellCenter(cell: H3Cell): H3Point {
  const point = faceIjkOfCell(cell);
  return pointOnFace(planeX(point), planeY(point), point.face, cell.resolution, false);
}

// Corners of a hexagon in a substrate grid, counterclockwise from the i axis. Pentagons leave out the last one.
const CLASS_II_CORNERS: readonly (readonly [number, number, number])[] = [[2, 1, 0], [1, 2, 0], [0, 2, 1], [0, 1, 2], [1, 0, 2], [2, 0, 1]];
const CLASS_III_CORNERS: readonly (readonly [number, number, number])[] = [[5, 4, 0], [1, 5, 0], [0, 5, 4], [0, 1, 5], [4, 0, 5], [5, 0, 1]];

/** The corners of a cell on its own face, in a substrate grid of the returned Class II resolution. */
function cornersOnFace(center: FaceIjk, resolution: number, count: number): { readonly corners: FaceIjk[]; readonly resolution: number } {
  const { face } = center;
  const middle = { i: center.i, j: center.j, k: center.k };
  // Substrate grids are first turned counterclockwise, then clockwise, each time with the triple density.
  const { i, j, k } = middle;
  setPoint(middle, 2 * i + j, 2 * j + k, i + 2 * k);
  const { i: i2, j: j2, k: k2 } = middle;
  setPoint(middle, 2 * i2 + k2, i2 + 2 * j2, j2 + 2 * k2);
  const isOdd = isClassIII(resolution);
  if (isOdd) toFinerGrid(middle, 2);
  const corners = (isOdd ? CLASS_III_CORNERS : CLASS_II_CORNERS).slice(0, count).map(([ci, cj, ck]) => {
    const corner = { face, i: middle.i + ci, j: middle.j + cj, k: middle.k + ck };
    normalize(corner);
    return corner;
  });
  return { corners, resolution: isOdd ? resolution + 1 : resolution };
}

type PlanePoint = readonly [x: number, y: number];

const FACE_CORNER_FACTORS: readonly PlanePoint[] = [[3, 0], [-1.5, 2.598076211353316], [-1.5, -2.598076211353316]];

/** Where the line between two points crosses the edge of a face. */
function crossingOfFaceEdge([x0, y0]: PlanePoint, [x1, y1]: PlanePoint, quadrant: number, resolution: number): PlanePoint {
  const size = faceSize(resolution);
  const start = quadrant === IJ_QUADRANT ? 0 : quadrant === JK_QUADRANT ? 1 : 2;
  const from = FACE_CORNER_FACTORS[start]!, to = FACE_CORNER_FACTORS[(start + 1) % 3]!;
  const x2 = from[0] * size, y2 = from[1] * size;
  const edgeX = to[0] * size - x2, edgeY = to[1] * size - y2;
  const lineX = x1 - x0, lineY = y1 - y0;
  const t = ((y0 - y2) * edgeX - edgeY * (x0 - x2)) / (edgeY * lineX - lineY * edgeX);
  return [x0 + t * lineX, y0 + t * lineY];
}

const FLOAT_EPSILON = 1.1920928955078125e-7;
const almostSame = (a: PlanePoint, b: PlanePoint): boolean =>
  Math.abs(a[0] - b[0]) < FLOAT_EPSILON && Math.abs(a[1] - b[1]) < FLOAT_EPSILON;
const planePoint = (point: Ijk): PlanePoint => [planeX(point), planeY(point)];
const faceDirection = (from: number, to: number): number => ADJACENT_FACE_DIRECTION[from * 20 + to]!;

/** Boundary points of a hexagon from a corner on, with extra points where edges cross an edge of the icosahedron. */
function hexagonBoundary(center: FaceIjk, resolution: number, start: number, length: number): H3Point[] {
  const { corners, resolution: grid } = cornersOnFace(center, resolution, 6);
  const points: H3Point[] = [];
  let lastFace = -1, lastOverage = NO_OVERAGE;
  for (let vertex = start; vertex < start + length + (length === 6 ? 1 : 0); vertex += 1) {
    const corner = { ...corners[vertex % 6]! };
    const overage = adjustOverage(corner, grid, false, true);
    if (isClassIII(resolution) && vertex > start && corner.face !== lastFace && lastOverage !== FACE_EDGE) {
      const from = planePoint(corners[(vertex + 5) % 6]!), to = planePoint(corners[vertex % 6]!);
      const other = lastFace === center.face ? corner.face : lastFace;
      const crossing = crossingOfFaceEdge(from, to, faceDirection(center.face, other), grid);
      if (!almostSame(from, crossing) && !almostSame(to, crossing)) {
        points.push(pointOnFace(crossing[0], crossing[1], center.face, grid, true));
      }
    }
    if (vertex < start + 6) points.push(pointOnFace(planeX(corner), planeY(corner), corner.face, grid, true));
    lastFace = corner.face;
    lastOverage = overage;
  }
  return points;
}

/** All edges of Class III pentagons cross an edge of the icosahedron. */
function pentagonBoundary(center: FaceIjk, resolution: number, start: number, length: number): H3Point[] {
  const { corners, resolution: grid } = cornersOnFace(center, resolution, 5);
  const points: H3Point[] = [];
  let last: FaceIjk | undefined;
  for (let vertex = start; vertex < start + length + (length === 5 ? 1 : 0); vertex += 1) {
    const corner = { ...corners[vertex % 5]! };
    while (adjustOverage(corner, grid, false, true) === NEW_FACE);
    if (isClassIII(resolution) && last !== undefined) {
      const moved = { ...corner };
      moveToFace(moved, faceDirection(corner.face, last.face), grid, true);
      const crossing = crossingOfFaceEdge(planePoint(last), planePoint(moved), faceDirection(moved.face, corner.face), grid);
      points.push(pointOnFace(crossing[0], crossing[1], moved.face, grid, true));
    }
    if (vertex < start + 5) points.push(pointOnFace(planeX(corner), planeY(corner), corner.face, grid, true));
    last = corner;
  }
  return points;
}

export function cellBoundary(cell: H3Cell): H3Point[] {
  return isPentagon(cell) ? boundaryPart(cell, 0, 5) : boundaryPart(cell, 0, 6);
}

export function boundaryPart(cell: H3Cell, start: number, length: number): H3Point[] {
  const center = faceIjkOfCell(cell);
  return isPentagon(cell)
    ? pentagonBoundary(center, cell.resolution, start, length)
    : hexagonBoundary(center, cell.resolution, start, length);
}

/** The faces of the icosahedron that a cell touches, in the order of its corners. */
export function cellFaces(cell: H3Cell): number[] {
  const isPentagonal = isPentagon(cell);
  if (isPentagonal && !isClassIII(cell.resolution)) {
    // The corners of Class II pentagons lie on face edges, so ask the central child.
    return cellFaces(centerChild(cell, cell.resolution + 1));
  }
  const { corners, resolution } = cornersOnFace(faceIjkOfCell(cell), cell.resolution, isPentagonal ? 5 : 6);
  const faces: number[] = [];
  for (const corner of corners) {
    while (adjustOverage(corner, resolution, false, true) === NEW_FACE && isPentagonal);
    if (!faces.includes(corner.face)) faces.push(corner.face);
  }
  return faces;
}

export function centerChild(cell: H3Cell, resolution: number): H3Cell {
  const child = copyCell(cell);
  child.digits.fill(CENTER, cell.resolution + 1, resolution + 1);
  child.resolution = resolution;
  return child;
}

export function parentCell(cell: H3Cell, resolution: number): H3Cell {
  const parent = copyCell(cell);
  parent.digits.fill(INVALID_DIGIT, resolution + 1);
  parent.resolution = resolution;
  return parent;
}

/** The great circle distance on the unit sphere. */
export function arcLength([lat1, lng1]: H3Point, [lat2, lng2]: H3Point): number {
  const sinLatitude = sin((lat2 - lat1) * 0.5), sinLongitude = sin((lng2 - lng1) * 0.5);
  const square = cos(lat2) * cos(lat1) * sinLongitude * sinLongitude + sinLatitude * sinLatitude;
  return 2 * atan2(Math.sqrt(square), Math.sqrt(1 - square));
}

const QUARTER = Math.PI / 4;

/** The area of a cell on the unit sphere, with a compensated sum. */
export function cellArea(cell: H3Cell): number {
  const boundary = cellBoundary(cell);
  let sum = 0, compensation = 0;
  boundary.forEach(([lat1, lng1], index) => {
    const [lat2, lng2] = boundary[(index + 1) % boundary.length]!;
    let step = lng2 - lng1;
    if (Math.abs(step) > Math.PI) step = (lng1 < 0 ? -Math.PI : Math.PI) - lng1 + (lng2 - (lng2 < 0 ? -Math.PI : Math.PI));
    const half1 = lat1 * 0.5 + QUARTER, half2 = lat2 * 0.5 + QUARTER;
    const sines = sin(half1) * sin(half2), cosines = cos(half1) * cos(half2);
    const term = atan2(sines * sin(step), sines * cos(step) + cosines) * -2 - compensation;
    const total = sum + term;
    compensation = total - sum - term;
    sum = total;
  });
  return sum < 0 ? sum + (4 * Math.PI - compensation) : sum;
}

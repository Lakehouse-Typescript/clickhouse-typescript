import {
  BASE_CELLS, boundaryPart, CENTER, centerChild, copyCell, createCell, descend, EDGE_MODE, faceIjkOfCell, formatIndex,
  I_AXIS, IJ_AXIS, IK_AXIS, INVALID_DIGIT, isClassIII, isClockwiseOffsetFace, isPentagon, isPentagonBaseCell,
  isPolarPentagon, J_AXIS, JK_AXIS, K_AXIS, leadingDigit, moveInDirection, normalize, rotateClockwise,
  rotateCounterclockwise, rotatePentagonClockwise, rotatePentagonCounterclockwise, roundAway, takeDigit, toFinerGrid,
  turnClockwise, turnCounterclockwise, turnPointClockwise, unitDigit, type H3Cell, type H3Point, type Ijk,
} from './geo-h3-cells.js';
import {
  BASE_CELL_DATA, BASE_CELL_NEIGHBOR_ROTATIONS, BASE_CELL_NEIGHBORS, FACE_BASE_CELLS, FAILED_DIRECTIONS,
  NEW_ADJUSTMENT_CLASS_II, NEW_ADJUSTMENT_CLASS_III, NEW_DIGIT_CLASS_II, NEW_DIGIT_CLASS_III, PENTAGON_DIRECTION_FACES,
  PENTAGON_ROTATIONS, PENTAGON_ROTATIONS_REVERSE, PENTAGON_ROTATIONS_REVERSE_NONPOLAR, PENTAGON_ROTATIONS_REVERSE_POLAR,
} from './geo-h3-tables.js';

// TypeScript version of the algorithms of the H3 library
// (https://github.com/uber/h3, Apache License 2.0, Copyright 2016-2024 Uber Technologies, Inc.).

/** Error numbers of the H3 library, which ClickHouse shows in its messages. */
export const E_FAILED = 1, E_CELL_INVALID = 5, E_PENTAGON = 9, E_RES_MISMATCH = 12;

const INVALID_BASE_CELL = 127;

interface Step { readonly cell: H3Cell; readonly rotations: number }

/** The neighbour in a direction, and how often directions turn counterclockwise on the way; or an error number. */
export function neighborOf(origin: H3Cell, direction: number, startRotations: number): Step | number {
  let rotations = startRotations;
  let digit = direction;
  for (let turn = 0; turn < rotations; turn += 1) digit = turnCounterclockwise(digit);
  const cell = copyCell(origin);
  const oldBaseCell = origin.baseCell;
  const oldLeadingDigit = leadingDigit(origin);

  let newRotations = 0;
  for (let resolution = cell.resolution; digit !== CENTER; resolution -= 1) {
    if (resolution === 0) {
      let entry = oldBaseCell * 7 + digit;
      if (BASE_CELL_NEIGHBORS[entry] === INVALID_BASE_CELL) {
        // Pentagons have no K axis, so this edge borders the neighbour on the IK axis.
        entry = oldBaseCell * 7 + IK_AXIS;
        rotateCounterclockwise(cell);
        rotations += 1;
      }
      cell.baseCell = BASE_CELL_NEIGHBORS[entry]!;
      newRotations = BASE_CELL_NEIGHBOR_ROTATIONS[entry]!;
      break;
    }
    const entry = cell.digits[resolution]! * 7 + digit;
    const isOdd = isClassIII(resolution);
    cell.digits[resolution] = (isOdd ? NEW_DIGIT_CLASS_II : NEW_DIGIT_CLASS_III)[entry]!;
    digit = (isOdd ? NEW_ADJUSTMENT_CLASS_II : NEW_ADJUSTMENT_CLASS_III)[entry]!;
  }

  if (!isPentagonBaseCell(cell.baseCell)) {
    rotateCounterclockwise(cell, newRotations);
    return { cell, rotations: (rotations + newRotations) % 6 };
  }
  let isAdjusted = false;
  if (leadingDigit(cell) === K_AXIS) {
    if (oldBaseCell !== cell.baseCell) {
      if (isClockwiseOffsetFace(cell.baseCell, BASE_CELL_DATA[oldBaseCell * 7]!)) rotateClockwise(cell);
      else rotateCounterclockwise(cell);
      isAdjusted = true;
    } else if (oldLeadingDigit === CENTER) return E_PENTAGON;
    else if (oldLeadingDigit === JK_AXIS) {
      rotateCounterclockwise(cell);
      rotations += 1;
    } else if (oldLeadingDigit === IK_AXIS) {
      rotateClockwise(cell);
      rotations += 5;
    } else return E_FAILED;
  }
  rotatePentagonCounterclockwise(cell, newRotations);
  if (oldBaseCell !== cell.baseCell) {
    const leading = leadingDigit(cell);
    if (isPolarPentagon(cell.baseCell)) {
      if (oldBaseCell !== 118 && oldBaseCell !== 8 && leading !== JK_AXIS) rotations += 1;
    } else if (leading === IK_AXIS && !isAdjusted) rotations += 1;
  }
  return { cell, rotations: (rotations + newRotations) % 6 };
}

// Rings go counterclockwise and begin at the neighbour on the I axis.
const RING_DIRECTIONS = [J_AXIS, JK_AXIS, K_AXIS, IK_AXIS, I_AXIS, IJ_AXIS] as const;
const NEXT_RING_DIRECTION = I_AXIS;

export const ringSpace = (radius: number): number => 3 * radius * (radius + 1) + 1;

/** The rings from inside to outside, or `undefined` when a pentagon is in the way. */
function hexagonDisk(origin: H3Cell, radius: number): bigint[] | undefined {
  const cells = [formatIndex(origin)];
  let step: Step = { cell: origin, rotations: 0 };
  if (isPentagon(origin)) return undefined;
  const move = (direction: number): boolean => {
    const next = neighborOf(step.cell, direction, step.rotations);
    if (typeof next === 'number') return false;
    step = next;
    return true;
  };
  for (let ring = 1; ring <= radius; ring += 1) {
    if (!move(NEXT_RING_DIRECTION) || isPentagon(step.cell)) return undefined;
    for (const direction of RING_DIRECTIONS) {
      for (let position = 0; position < ring; position += 1) {
        if (!move(direction)) return undefined;
        cells.push(formatIndex(step.cell));
        if (isPentagon(step.cell)) return undefined;
      }
    }
  }
  return cells;
}

/** All cells within a distance. Near pentagons the order is that of the hash table in the H3 library. */
export function cellDisk(origin: H3Cell, radius: number): bigint[] {
  const simple = hexagonDisk(origin, radius);
  if (simple !== undefined) return simple;
  const size = ringSpace(radius);
  const slots = new Array<bigint>(size).fill(0n);
  const distances = new Int32Array(size);
  const visit = (cell: H3Cell, distance: number): void => {
    const index = formatIndex(cell);
    let slot = Number(index % BigInt(size));
    while (slots[slot] !== 0n && slots[slot] !== index) slot = (slot + 1) % size;
    if (slots[slot] === index && distances[slot]! <= distance) return;
    slots[slot] = index;
    distances[slot] = distance;
    if (distance >= radius) return;
    for (const direction of RING_DIRECTIONS) {
      const next = neighborOf(cell, direction, 0);
      if (typeof next !== 'number') visit(next.cell, distance + 1);
    }
  };
  visit(origin, 0);
  return slots.filter((index) => index !== 0n);
}

/** The cells at exactly one distance, or an error number near a pentagon. */
export function cellRing(origin: H3Cell, radius: number): bigint[] | number {
  if (radius === 0) return [formatIndex(origin)];
  if (isPentagon(origin)) return E_PENTAGON;
  let step: Step = { cell: origin, rotations: 0 };
  for (let ring = 0; ring < radius; ring += 1) {
    const next = neighborOf(step.cell, NEXT_RING_DIRECTION, step.rotations);
    if (typeof next === 'number') return next;
    if (isPentagon(next.cell)) return E_PENTAGON;
    step = next;
  }
  const first = formatIndex(step.cell);
  const cells = [first];
  for (const direction of RING_DIRECTIONS) {
    for (let position = 0; position < radius; position += 1) {
      const next = neighborOf(step.cell, direction, step.rotations);
      if (typeof next === 'number') return next;
      step = next;
      if (position === radius - 1 && direction === IJ_AXIS) continue;
      cells.push(formatIndex(step.cell));
      if (isPentagon(step.cell)) return E_PENTAGON;
    }
  }
  return formatIndex(step.cell) === first ? cells : E_PENTAGON;
}

/** The direction of a neighbour, or `undefined` when the cells do not touch. */
export function directionTo(origin: H3Cell, destination: bigint): number | undefined {
  for (let direction = isPentagon(origin) ? J_AXIS : K_AXIS; direction < INVALID_DIGIT; direction += 1) {
    const next = neighborOf(origin, direction, 0);
    if (typeof next !== 'number' && formatIndex(next.cell) === destination) return direction;
  }
  return undefined;
}

export const edgeInDirection = (origin: H3Cell, direction: number): bigint =>
  formatIndex(copyCell(origin, { mode: EDGE_MODE, reserved: direction }));

export const edgeOrigin = (edge: H3Cell): H3Cell => copyCell(edge, { mode: 1, reserved: 0 });

export function edgeDestination(edge: H3Cell): bigint {
  const next = neighborOf(edgeOrigin(edge), edge.reserved, 0);
  return typeof next === 'number' ? 0n : formatIndex(next.cell);
}

/** How often the corners of a cell are turned relative to its base cell. */
function cornerRotations(cell: H3Cell): number {
  const { face } = faceIjkOfCell(cell);
  let rotations = -1;
  for (let entry = face * 27; entry < (face + 1) * 27; entry += 1) {
    if (FACE_BASE_CELLS[entry * 2] === cell.baseCell) { rotations = FACE_BASE_CELLS[entry * 2 + 1]!; break; }
  }
  if (!isPentagonBaseCell(cell.baseCell)) return rotations;
  let row = 0;
  while (PENTAGON_DIRECTION_FACES[row] !== cell.baseCell) row += 6;
  const faceInDirection = (direction: number): number => PENTAGON_DIRECTION_FACES[row + direction - 1]!;
  if (face !== BASE_CELL_DATA[cell.baseCell * 7]! && (isPolarPentagon(cell.baseCell) || face === faceInDirection(IK_AXIS))) {
    rotations = (rotations + 1) % 6;
  }
  const leading = leadingDigit(cell);
  if (leading === JK_AXIS && face === faceInDirection(IK_AXIS)) rotations = (rotations + 5) % 6;
  else if (leading === IK_AXIS && face === faceInDirection(JK_AXIS)) rotations = (rotations + 1) % 6;
  return rotations;
}

const HEXAGON_CORNERS = [INVALID_DIGIT, 3, 1, 2, 5, 4, 0];
const PENTAGON_CORNERS = [INVALID_DIGIT, INVALID_DIGIT, 1, 2, 4, 3, 0];

/** Two corners, and a third point between them where the edge crosses an edge of the icosahedron. */
export function edgeBoundary(edge: H3Cell): H3Point[] {
  const origin = edgeOrigin(edge);
  const count = isPentagon(origin) ? 5 : 6;
  const corner = (count === 5 ? PENTAGON_CORNERS : HEXAGON_CORNERS)[edge.reserved]!;
  return boundaryPart(origin, (corner + count - cornerRotations(origin)) % count, 2);
}

function directionToBaseCell(origin: number, neighbor: number): number {
  for (let direction = CENTER; direction < INVALID_DIGIT; direction += 1) {
    if (BASE_CELL_NEIGHBORS[origin * 7 + direction] === neighbor) return direction;
  }
  return INVALID_DIGIT;
}

/** Coordinates of a cell in a plane that unfolds the icosahedron around an origin; or an error number. */
export function localCoordinates(origin: H3Cell, source: H3Cell): Ijk | number {
  if (origin.resolution !== source.resolution) return E_RES_MISMATCH;
  const { resolution } = origin;
  let direction = CENTER, reverse = CENTER;
  if (origin.baseCell !== source.baseCell) {
    direction = directionToBaseCell(origin.baseCell, source.baseCell);
    if (direction === INVALID_DIGIT) return E_FAILED;
    reverse = directionToBaseCell(source.baseCell, origin.baseCell);
  }
  const isOriginOnPentagon = isPentagonBaseCell(origin.baseCell);
  const isCellOnPentagon = isPentagonBaseCell(source.baseCell);
  const cell = copyCell(source);
  if (direction !== CENTER) {
    const rotations = BASE_CELL_NEIGHBOR_ROTATIONS[origin.baseCell * 7 + direction]!;
    for (let turn = 0; turn < rotations; turn += 1) {
      reverse = turnClockwise(reverse);
      if (isCellOnPentagon) {
        rotatePentagonClockwise(cell);
        if (reverse === K_AXIS) reverse = turnClockwise(reverse);
      } else rotateClockwise(cell);
    }
  }
  const point: Ijk = { i: 0, j: 0, k: 0 };
  descend(cell, point);

  if (direction !== CENTER) {
    let pentagonRotations = 0, directionRotations = 0;
    if (isOriginOnPentagon) {
      const entry = leadingDigit(origin) * 7 + direction;
      if (FAILED_DIRECTIONS[entry]) return E_FAILED;
      directionRotations = pentagonRotations = PENTAGON_ROTATIONS[entry]!;
    } else if (isCellOnPentagon) {
      const leading = leadingDigit(cell);
      if (FAILED_DIRECTIONS[leading * 7 + reverse]) return E_FAILED;
      pentagonRotations = PENTAGON_ROTATIONS[reverse * 7 + leading]!;
    }
    if (pentagonRotations < 0) return E_CELL_INVALID;
    for (let turn = 0; turn < pentagonRotations; turn += 1) turnPointClockwise(point);
    const offset: Ijk = { i: 0, j: 0, k: 0 };
    moveInDirection(offset, direction);
    for (let step = resolution; step > 0; step -= 1) toFinerGrid(offset, step);
    for (let turn = 0; turn < directionRotations; turn += 1) turnPointClockwise(offset);
    point.i += offset.i;
    point.j += offset.j;
    point.k += offset.k;
    normalize(point);
  } else if (isOriginOnPentagon && isCellOnPentagon) {
    const entry = leadingDigit(origin) * 7 + leadingDigit(cell);
    if (FAILED_DIRECTIONS[entry]) return E_FAILED;
    for (let turn = 0; turn < PENTAGON_ROTATIONS[entry]!; turn += 1) turnPointClockwise(point);
  }
  return point;
}

/** The opposite of `localCoordinates`. */
function cellAtLocalCoordinates(origin: H3Cell, target: Ijk): H3Cell | number {
  const { resolution } = origin;
  const isOriginOnPentagon = isPentagonBaseCell(origin.baseCell);
  const cell = createCell(resolution, 0);
  const point = { ...target };
  for (let step = resolution; step > 0; step -= 1) cell.digits[step] = takeDigit(point, step);
  let direction = unitDigit(point);
  if (direction === INVALID_DIGIT) return E_FAILED;
  cell.baseCell = BASE_CELL_NEIGHBORS[origin.baseCell * 7 + direction]!;
  if (resolution === 0) return cell.baseCell === INVALID_BASE_CELL ? E_FAILED : cell;
  const isCellOnPentagon = cell.baseCell !== INVALID_BASE_CELL && isPentagonBaseCell(cell.baseCell);

  if (direction !== CENTER) {
    let pentagonRotations = 0;
    if (isOriginOnPentagon) {
      pentagonRotations = PENTAGON_ROTATIONS_REVERSE[leadingDigit(origin) * 7 + direction]!;
      for (let turn = 0; turn < pentagonRotations; turn += 1) direction = turnCounterclockwise(direction);
      if (direction === K_AXIS) return E_PENTAGON;
      cell.baseCell = BASE_CELL_NEIGHBORS[origin.baseCell * 7 + direction]!;
    }
    const rotations = BASE_CELL_NEIGHBOR_ROTATIONS[origin.baseCell * 7 + direction]!;
    if (isCellOnPentagon) {
      const reverse = directionToBaseCell(cell.baseCell, origin.baseCell);
      rotateCounterclockwise(cell, rotations);
      const table = isPolarPentagon(cell.baseCell) ? PENTAGON_ROTATIONS_REVERSE_POLAR : PENTAGON_ROTATIONS_REVERSE_NONPOLAR;
      pentagonRotations = table[reverse * 7 + leadingDigit(cell)]!;
      if (pentagonRotations < 0) return E_CELL_INVALID;
      rotatePentagonCounterclockwise(cell, pentagonRotations);
    } else {
      if (pentagonRotations < 0) return E_CELL_INVALID;
      rotateCounterclockwise(cell, pentagonRotations + rotations);
    }
  } else if (isOriginOnPentagon && isCellOnPentagon) {
    const rotations = PENTAGON_ROTATIONS_REVERSE[leadingDigit(origin) * 7 + leadingDigit(cell)]!;
    if (rotations < 0) return E_CELL_INVALID;
    rotateCounterclockwise(cell, rotations);
  }
  if (isCellOnPentagon && leadingDigit(cell) === K_AXIS) return E_PENTAGON;
  return cell;
}

/** The number of steps between two cells, or a negative error number. */
export function gridDistance(origin: H3Cell, cell: H3Cell): number {
  const from = localCoordinates(origin, origin);
  if (typeof from === 'number') return -from;
  const to = localCoordinates(origin, cell);
  if (typeof to === 'number') return -to;
  const difference = { i: from.i - to.i, j: from.j - to.j, k: from.k - to.k };
  normalize(difference);
  return Math.max(difference.i, difference.j, difference.k);
}

/** A line of cells in the plane around its first cell; or an error number. */
function straightLine(start: H3Cell, end: H3Cell, distance: number): bigint[] | number {
  const from = localCoordinates(start, start);
  if (typeof from === 'number') return from;
  const to = localCoordinates(start, end);
  if (typeof to === 'number') return to;
  // Cube coordinates, whose sum is always zero, allow a linear interpolation.
  const i1 = from.k - from.i, j1 = from.j - from.k, k1 = -i1 - j1;
  const i2 = to.k - to.i, j2 = to.j - to.k, k2 = -i2 - j2;
  const scale = 1 / distance;
  const stepI = (i2 - i1) * scale, stepJ = (j2 - j1) * scale, stepK = (k2 - k1) * scale;
  const cells: bigint[] = [];
  for (let step = 0; step <= distance; step += 1) {
    const exactI = i1 + stepI * step, exactJ = j1 + stepJ * step, exactK = k1 + stepK * step;
    let i = roundAway(exactI), j = roundAway(exactJ);
    const k = roundAway(exactK);
    const errorI = Math.abs(i - exactI), errorJ = Math.abs(j - exactJ), errorK = Math.abs(k - exactK);
    if (errorI > errorJ && errorI > errorK) i = -j - k;
    else if (errorJ > errorK) j = -i - k;
    const point = { i: -i, j, k: 0 };
    normalize(point);
    const cell = cellAtLocalCoordinates(start, point);
    if (typeof cell === 'number') return cell;
    cells.push(formatIndex(cell));
  }
  return cells;
}

/** The cells between two cells; or an error number. A pentagon can make a line possible from one end only. */
export function gridPath(start: H3Cell, end: H3Cell): bigint[] | number {
  const distance = gridDistance(start, end);
  if (distance < 0) return -distance;
  if (distance === 0) return [formatIndex(start)];
  const cells = straightLine(start, end, distance);
  if (typeof cells !== 'number') return cells;
  const reversed = straightLine(end, start, distance);
  return typeof reversed === 'number' ? cells : reversed.reverse();
}

export function areNeighbors(first: H3Cell, second: H3Cell): boolean {
  return first.resolution === second.resolution && directionTo(first, formatIndex(second)) !== undefined;
}

/** How many cells of a finer resolution a cell contains. */
export function childCount(cell: H3Cell, resolution: number): number {
  const count = 7 ** (resolution - cell.resolution);
  return isPentagon(cell) ? 1 + 5 * (count - 1) / 6 : count;
}

export function childCells(cell: H3Cell, resolution: number): bigint[] {
  const children: bigint[] = [];
  const child = centerChild(cell, resolution);
  const hasNoK = isPentagon(cell);
  const visit = (position: number, isLeading: boolean): void => {
    if (position > resolution) {
      children.push(formatIndex(child));
      return;
    }
    for (let digit = CENTER; digit < INVALID_DIGIT; digit += 1) {
      if (hasNoK && isLeading && digit === K_AXIS) continue;
      child.digits[position] = digit;
      visit(position + 1, isLeading && digit === CENTER);
    }
  };
  visit(cell.resolution + 1, true);
  return children;
}

export function baseCells(): bigint[] {
  return Array.from({ length: BASE_CELLS }, (_, baseCell) => formatIndex(createCell(0, baseCell)));
}

export function pentagons(resolution: number): bigint[] {
  return Array.from({ length: BASE_CELLS }, (_, baseCell) => baseCell).filter(isPentagonBaseCell)
    .map((baseCell) => formatIndex(createCell(resolution, baseCell)));
}

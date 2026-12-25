import { ClickHouseError } from '../../error-definitions.js';
import {
  arrayElementDataType, isArrayDataType, isTupleDataType, tupleFields, type DataType,
} from '../../storage/types.js';
import {
  correctPolygon, crossing, sideOf, type GeoMultiPolygon, type GeoPoint, type GeoPolygon, type GeoRing,
} from './geo-geometry.js';
import { withoutLowCardinality, withVariants } from './geo-support.js';
import { polygonProblem } from './geo-validity.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { isNativeNumber } from './support.js';

const GRID_SIZE = 8;
const LARGEST_COORDINATE = 1e150;

function badArguments(message: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS', message);
}

function illegal(message: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
}

/** The line through one edge, with the interior of the polygon where a * x + b * y + c is not negative. */
interface HalfPlane {
  readonly a: number;
  readonly b: number;
  readonly c: number;
}

function halfPlane(from: GeoPoint, to: GeoPoint): HalfPlane {
  const a = -(to[1] - from[1]), b = to[0] - from[0];
  return { a, b, c: -from[0] * a - from[1] * b };
}

const contains = (plane: HalfPlane, x: number, y: number): boolean => plane.a * x + plane.b * y + plane.c >= 0;

const enum Cell { Outside, Inside, OnePlane, BothPlanes, EitherPlane, Edges }

/** The part of an edge inside a box, or `undefined` when it has no length there or runs along a side of the box. */
function clip(
  a: GeoPoint, b: GeoPoint, west: number, south: number, east: number, north: number,
): readonly [GeoPoint, GeoPoint] | undefined {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  let start = 0, end = 1;
  for (const [delta, low, high] of [[dx, west - a[0], east - a[0]], [dy, south - a[1], north - a[1]]] as const) {
    if (delta === 0) {
      if (low >= 0 || high <= 0) return undefined;
      continue;
    }
    const first = (delta > 0 ? low : high) / delta, last = (delta > 0 ? high : low) / delta;
    if (first > start) start = first;
    if (last < end) end = last;
  }
  if (!(start < end)) return undefined;
  return [start === 0 ? a : [a[0] + start * dx, a[1] + start * dy], end === 1 ? b : [a[0] + end * dx, a[1] + end * dy]];
}

/**
 * Looks up points in a polygon that stays the same for the whole query. The bounding box is split into cells, and most
 * cells need no more than two comparisons. Like in ClickHouse, the border belongs to the polygon in these simple cells
 * but not in cells that contain more than two edges.
 */
function buildGrid(polygon: GeoPolygon): (x: number, y: number) => boolean {
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (const [x, y] of polygon[0] ?? []) {
    west = Math.min(west, x); east = Math.max(east, x); south = Math.min(south, y); north = Math.max(north, y);
  }
  const width = (east - west) / GRID_SIZE, height = (north - south) / GRID_SIZE;
  if (!(width > 0 && height > 0)) return () => false;
  const scaleX = 1 / width, scaleY = 1 / height;
  if (!Number.isFinite(scaleX) || !Number.isFinite(scaleY)) {
    throw badArguments('The coordinates of the point are such that subsequent calculations cannot be performed correctly. ' +
      'Most likely they are very large in modulus');
  }

  const edges: (readonly [GeoPoint, GeoPoint])[] = [];
  for (const ring of polygon) {
    for (let index = 1; index < ring.length; index += 1) {
      const a = ring[index - 1]!, b = ring[index]!;
      if (a[0] !== b[0] || a[1] !== b[1]) edges.push([a, b]);
    }
  }

  // Slices along x with the edges that can matter for a point in them.
  const sliceCount = Math.min(4096, Math.max(1, edges.length));
  const slices: number[][] = Array.from({ length: sliceCount }, () => []);
  const sliceScale = sliceCount / (east - west);
  const sliceOf = (x: number): number => Math.min(sliceCount - 1, Math.max(0, Math.floor((x - west) * sliceScale)));
  const margin = 1e-9 * Math.max(1, Math.abs(west), Math.abs(east));
  edges.forEach(([a, b], index) => {
    const last = sliceOf(Math.max(a[0], b[0]) + margin);
    for (let slice = sliceOf(Math.min(a[0], b[0]) - margin); slice <= last; slice += 1) slices[slice]!.push(index);
  });
  const isInside = (x: number, y: number): boolean => {
    let count = 0;
    for (const index of slices[sliceOf(x)]!) {
      const edge = edges[index]!;
      const step = crossing(x, y, edge[0], edge[1]);
      if (step === undefined) return false;
      count += step;
    }
    return count !== 0;
  };

  const parts: (readonly [GeoPoint, GeoPoint])[][] = Array.from({ length: GRID_SIZE * GRID_SIZE }, () => []);
  const cellAt = (value: number, origin: number, scale: number): number =>
    Math.min(GRID_SIZE - 1, Math.max(0, Math.floor((value - origin) * scale)));
  for (const [a, b] of edges) {
    const firstColumn = Math.max(0, cellAt(Math.min(a[0], b[0]), west, scaleX) - 1);
    const lastColumn = Math.min(GRID_SIZE - 1, cellAt(Math.max(a[0], b[0]), west, scaleX) + 1);
    const firstRow = Math.max(0, cellAt(Math.min(a[1], b[1]), south, scaleY) - 1);
    const lastRow = Math.min(GRID_SIZE - 1, cellAt(Math.max(a[1], b[1]), south, scaleY) + 1);
    for (let row = firstRow; row <= lastRow; row += 1) {
      for (let column = firstColumn; column <= lastColumn; column += 1) {
        const cellWest = west + column * width, cellSouth = south + row * height;
        const part = clip(a, b, cellWest, cellSouth, cellWest + width, cellSouth + height);
        if (part !== undefined) parts[row * GRID_SIZE + column]!.push(part);
      }
    }
  }

  const planes: (readonly [HalfPlane, HalfPlane] | undefined)[] = [];
  const cells = Uint8Array.from(parts, (inside, index) => {
    if (inside.length === 0) {
      const column = index % GRID_SIZE, row = Math.floor(index / GRID_SIZE);
      return isInside(west + (column + 0.5) * width, south + (row + 0.5) * height) ? Cell.Inside : Cell.Outside;
    }
    if (inside.length > 2) return Cell.Edges;
    const [first, second = first] = inside as [readonly [GeoPoint, GeoPoint], (readonly [GeoPoint, GeoPoint])?];
    planes[index] = [halfPlane(...first), halfPlane(...second)];
    if (inside.length === 1) return Cell.OnePlane;
    const convex = second.every((point) => sideOf(first[0], first[1], point) >= 0) &&
      first.every((point) => sideOf(second[0], second[1], point) >= 0);
    return convex ? Cell.BothPlanes : Cell.EitherPlane;
  });

  return (x, y) => {
    const row = (y - south) * scaleY, column = (x - west) * scaleX;
    if (!(row >= 0 && row <= GRID_SIZE && column >= 0 && column <= GRID_SIZE)) return false;
    const index = Math.min(Math.trunc(row), GRID_SIZE - 1) * GRID_SIZE + Math.min(Math.trunc(column), GRID_SIZE - 1);
    const cell = cells[index]!;
    if (cell === Cell.Inside) return true;
    if (cell === Cell.Outside) return false;
    if (cell === Cell.Edges) return isInside(x, y);
    const [first, second] = planes[index]!;
    if (cell === Cell.EitherPlane) return contains(first, x, y) || contains(second, x, y);
    return contains(first, x, y) && contains(second, x, y);
  };
}

function prepareConstant(polygons: GeoMultiPolygon, single: boolean, validate: boolean): (x: number, y: number) => boolean {
  for (const [x, y] of polygons.flat(2) as unknown as readonly GeoPoint[]) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw badArguments('The coordinates of the point are such that subsequent calculations cannot be performed correctly. ' +
        'Most likely they are very large in modulus');
    }
  }
  const corrected = polygons.map((polygon) => correctPolygon(polygon.length === 0 ? [[]] : polygon, false));
  if (validate) {
    const kind = single ? 'Polygon' : 'MultiPolygon';
    for (const [x, y] of polygons.flat(2) as unknown as readonly GeoPoint[]) {
      if (Math.abs(x) > LARGEST_COORDINATE || Math.abs(y) > LARGEST_COORDINATE) {
        throw badArguments(`${kind} is not valid: a coordinate exceeds 1e+150 in absolute value`);
      }
    }
    const problem = polygonProblem(corrected);
    if (problem !== undefined) throw badArguments(`${kind} is not valid: ${problem}`);
  }
  const grids = corrected.map(buildGrid);
  return grids.length === 1 ? grids[0]! : (x, y) => grids.some((grid) => grid(x, y));
}

/** Ray casting for polygons that change from row to row. Only the left and bottom borders belong to the polygon. */
function isInRing(x: number, y: number, ring: GeoRing): boolean {
  if (ring.length < 2) return false;
  let result = false;
  let [otherX, otherY] = ring[ring.length - 1]!;
  otherX = Number(otherX); otherY = Number(otherY);
  for (const point of ring) {
    const pointX = Number(point[0]), pointY = Number(point[1]);
    if (pointY > y !== otherY > y && x < (otherX - pointX) * (y - pointY) / (otherY - pointY) + pointX) result = !result;
    otherX = pointX; otherY = pointY;
  }
  return result;
}

const isInRings = (x: number, y: number, polygon: GeoPolygon): boolean =>
  polygon.every((ring, index) => isInRing(x, y, ring) === (index === 0));

/** Checks a point type and names the wrong part like ClickHouse. */
function checkPoint(type: DataType, position: number, context: FunctionContext): void {
  const subject = `Argument ${position + 1} for function ${context.name}`;
  if (!isTupleDataType(type)) throw illegal(`${subject} must contain a tuple`);
  const fields = tupleFields(type);
  if (fields.length !== 2) throw badArguments(`${subject} must have exactly two elements`);
  fields.forEach((field, index) => {
    if (!isNativeNumber(withoutLowCardinality(field.type))) throw illegal(`${subject} must contain numeric tuple at position ${index + 1}`);
  });
}

/** How many arrays surround the points of a polygon argument. */
function arrayDepth(type: DataType): number {
  let depth = 0;
  for (let current = type; isArrayDataType(current); current = arrayElementDataType(current)) depth += 1;
  return depth;
}

function pointType(type: DataType): DataType {
  return isArrayDataType(type) ? pointType(arrayElementDataType(type)) : type;
}

function checkArguments(args: readonly FunctionArgument[], context: FunctionContext): void {
  if (args.length < 2) {
    throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION', `Function ${context.name} requires at least 2 arguments`);
  }
  checkPoint(args[0]!.type, 0, context);
  const firstDepth = arrayDepth(args[1]!.type);
  args.slice(1).forEach(({ type }, index) => {
    const subject = `Argument ${index + 2} for function ${context.name}`;
    const depth = arrayDepth(type);
    if (depth === 0 || depth > 3) {
      throw illegal(`${subject} must contain an array of tuples or an array of arrays of tuples or ` +
        'an array of arrays of arrays of tuples');
    }
    if (depth === 3 && args.length > 2) {
      throw illegal(`${subject}: an array of arrays of arrays of tuples can be used only when it is the sole polygon argument`);
    }
    if (depth !== firstDepth) {
      throw illegal(firstDepth === 2 ? `${subject} must be a array of arrays of tuples because an array of arrays of tuples ` +
        'of first polygon indicates that it is part of MultiPolygon' : `${subject} must be an array of tuples because an array ` +
        'of tuples of first polygon indicates that it is a hole');
    }
    checkPoint(pointType(type), index + 1, context);
  });
}

const plainRing = (ring: unknown): GeoRing =>
  (ring as readonly (readonly unknown[])[]).map((point) => [Number(point[0]), Number(point[1])]);
const plainPolygon = (polygon: unknown): GeoPolygon => (polygon as readonly unknown[]).map(plainRing);

const pointInPolygon: ScalarFunction = {
  name: 'pointInPolygon',
  arguments: [0, Infinity],
  result: (args, context) => {
    checkArguments(args, context);
    return 'UInt8' as DataType;
  },
  prepare: (args, context) => {
    const shapes = args.slice(1);
    const depth = arrayDepth(shapes[0]!.type);
    if (shapes.every((argument) => argument.constant)) {
      const values = shapes.map((argument) => argument.value);
      const polygons = depth === 1 ? [values.map(plainRing)] : depth === 2 ? values.map(plainPolygon) :
        (values[0] as readonly unknown[]).map(plainPolygon);
      const isInside = prepareConstant(polygons, depth === 1 || depth === 2 && values.length === 1,
        context.setting('validate_polygons') !== false);
      return ([point]) => {
        const [x, y] = point as readonly unknown[];
        return isInside(Number(x), Number(y)) ? 1 : 0;
      };
    }
    if (shapes.length > 1) {
      throw badArguments(`Multi-argument version of function ${context.name} works only with const Polygon/MultiPolygon`);
    }
    return ([point, shape]) => {
      const x = Number((point as readonly unknown[])[0]), y = Number((point as readonly unknown[])[1]);
      const inside = depth === 1 ? isInRing(x, y, shape as GeoRing) : depth === 2 ? isInRings(x, y, shape as GeoPolygon) :
        (shape as GeoMultiPolygon).some((polygon) => isInRings(x, y, polygon));
      return inside ? 1 : 0;
    };
  },
};

export const GEO_POINT_IN_POLYGON_FUNCTIONS: readonly ScalarFunction[] = [withVariants(pointInPolygon)];

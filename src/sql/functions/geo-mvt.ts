import { ClickHouseError } from '../../error-definitions.js';
import {
  DynamicValue, isDynamicValue, isNullableDataType, type ColumnValue, type DataType,
} from '../../storage/types.js';
import { atan, exp, log, tan } from './exact-math.js';
import { samePoint } from './geo-geometry.js';
import { isHole, type PixelPoint, type PixelRing } from './geo-mvt-rings.js';
import { sweepPolygons } from './geo-mvt-sweep.js';
import { correctTopology } from './geo-mvt-topology.js';
import { checkArguments, expectArgument } from './geo-support.js';
import {
  geometryKind, geometryReader, type GeometryValue, type GeoMultiPolygon, type GeoPoint, type GeoPolygon,
  type GeoRing,
} from './geo-values.js';
import type { FunctionArgument, FunctionContext, FunctionEvaluator, ScalarFunction } from './registry.js';
import { integerType, isDecimal, isFloat, numberReader } from './support.js';

// Mapbox vector tiles: the square world of the Web Mercator projection has 2^32 units, and y grows to the south.

const WORLD = 2 ** 32;
const MAXIMUM_ZOOM = 32;
const MAXIMUM_LATITUDE = 85.05112877980659;
const MAXIMUM_COMMAND = 2 ** 31 - 1;
/** Without clipping, polygons still have to stay within this distance from the tile. */
const UNCLIPPED = 2 ** 30;

const clamp = (value: number, minimum: number, maximum: number): number => Math.min(maximum, Math.max(minimum, value));

function worldX(lon: number): number {
  return (clamp(lon, -180, 180) + 180) * WORLD / 360;
}

function worldY(lat: number): number {
  const angle = (clamp(lat, -MAXIMUM_LATITUDE, MAXIMUM_LATITUDE) + 90) / 360 * Math.PI;
  return (log(tan(angle)) / (-2 * Math.PI) + 0.5) * WORLD;
}

const longitudeAt = (x: number): number => clamp(x / WORLD * 360 - 180, -180, 180);
const latitudeAt = (y: number): number =>
  clamp(atan(exp((0.5 - y / WORLD) * (2 * Math.PI))) * 360 / Math.PI - 90, -MAXIMUM_LATITUDE, MAXIMUM_LATITUDE);

function requireTile(name: string, zoom: number, x: bigint | number, y: bigint | number): void {
  const count = 2 ** zoom;
  if (x < count && y < count) return;
  throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
    `The tile indices (tile_x = ${x}, tile_y = ${y}) of function ${name} must be less than 2^zoom = ${count}`);
}

const isTileNumber = (type: DataType): boolean => {
  const integer = integerType(type);
  return integer !== undefined && !integer.signed && integer.bits <= 64;
};

const withoutNullable = (type: DataType): DataType =>
  isNullableDataType(type) ? type.slice(9, -1) as DataType : type;

function boundingBox(name: string, result: string, corners: (left: number, top: number, right: number, bottom: number) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: [0, 64],
    nulls: 'custom',
    result: (args, context) => {
      checkArguments(args, context, [
        expectArgument('zoom', 'UInt8', isTileNumber), expectArgument('tile_x', 'UInt32', isTileNumber),
        expectArgument('tile_y', 'UInt32', isTileNumber),
      ], [expectArgument('margin', 'Float64', (type) => isFloat(type) || isDecimal(type) || integerType(type) !== undefined)]);
      return result as DataType;
    },
    prepare: (args) => {
      const readMargin = args.length > 3 ? numberReader(args[3]!.type) : () => 0;
      return ([zoomValue, tileX, tileY, marginValue]) => {
        const zoom = Number(zoomValue);
        if (zoom > MAXIMUM_ZOOM) {
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
            `The 'zoom' argument (${String(zoomValue)}) of function ${name} must be between 0 and ${MAXIMUM_ZOOM}`);
        }
        requireTile(name, zoom, tileX as number, tileY as number);
        const margin = readMargin(marginValue);
        if (!(margin >= 0 && margin < Infinity)) {
          const text = Number.isNaN(margin) ? 'nan' : String(margin).replace('Infinity', 'inf');
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
            `The 'margin' argument (${text}) of function ${name} must be a finite, non-negative number`);
        }
        const size = 2 ** (MAXIMUM_ZOOM - zoom), border = margin * size;
        const left = Number(tileX) * size, top = Number(tileY) * size;
        return corners(Math.max(0, left - border), Math.max(0, top - border),
          Math.min(WORLD, left + size + border), Math.min(WORLD, top + size + border));
      };
    },
  };
}

/** How world coordinates become pixels of a tile, and the box that remains visible. */
interface Tile {
  readonly left: number;
  readonly top: number;
  readonly scale: number;
  readonly clips: boolean;
  readonly minimum: number;
  readonly maximum: number;
}

function roundHalfEven(value: number): number {
  const floor = Math.floor(value), rest = value - floor;
  return (rest > 0.5 || rest === 0.5 && floor % 2 !== 0 ? floor + 1 : floor) + 0;
}

const roundPoint = ([x, y]: GeoPoint): GeoPoint => [roundHalfEven(x), roundHalfEven(y)];
const pixelAt = ([lon, lat]: GeoPoint, tile: Tile): GeoPoint =>
  [(worldX(lon) - tile.left) * tile.scale, (worldY(lat) - tile.top) * tile.scale];

function isVisible([x, y]: GeoPoint, { clips, minimum, maximum }: Tile): boolean {
  return !clips || x >= minimum && x <= maximum && y >= minimum && y <= maximum;
}

/** The visible part of a segment as a range of positions between 0 and 1 (Liang-Barsky), or undefined. */
function visibleRange([x, y]: GeoPoint, width: number, height: number, { minimum, maximum }: Tile): [number, number] | undefined {
  let start = 0, end = 1;
  for (const [direction, distance] of [
    [-width, x - minimum], [width, maximum - x], [-height, y - minimum], [height, maximum - y],
  ] as const) {
    if (direction === 0) {
      if (distance < 0) return undefined;
      continue;
    }
    const position = distance / direction;
    if (direction < 0) {
      if (position > end) return undefined;
      start = Math.max(start, position);
    } else {
      if (position < start) return undefined;
      end = Math.min(end, position);
    }
  }
  return [start, end];
}

function clipLine(points: GeoRing, tile: Tile): GeoRing[] {
  const lines: GeoRing[] = [];
  let line: GeoPoint[] = [];
  const finish = (): void => {
    if (line.length > 0) lines.push(line.map(roundPoint));
    line = [];
  };
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1]!, to = points[index]!;
    const width = to[0] - from[0], height = to[1] - from[1];
    const range = visibleRange(from, width, height, tile);
    if (range === undefined) {
      finish();
      continue;
    }
    const [start, end] = range;
    const first: GeoPoint = start > 0 ? [from[0] + start * width, from[1] + start * height] : from;
    const last: GeoPoint = end < 1 ? [from[0] + end * width, from[1] + end * height] : to;
    if (line.length > 0 && !samePoint(line[line.length - 1]!, first)) finish();
    if (line.length === 0) line.push(first);
    if (!samePoint(line[line.length - 1]!, last)) line.push(last);
    if (end < 1) finish();
  }
  finish();
  return lines;
}

/** Keeps the part of a ring on one side of a horizontal or vertical line (Sutherland-Hodgman). */
function clipRingAt(ring: GeoRing, axis: 0 | 1, limit: number, isMinimum: boolean): GeoRing {
  const isInside = (point: GeoPoint): boolean => isMinimum ? point[axis] >= limit : point[axis] <= limit;
  const result: GeoPoint[] = [];
  ring.forEach((point, index) => {
    const previous = ring[(index + ring.length - 1) % ring.length]!;
    const inside = isInside(point);
    if (inside !== isInside(previous)) {
      const part = (limit - previous[axis]) / (point[axis] - previous[axis]);
      result.push(axis === 0 ?
        [limit, previous[1] + part * (point[1] - previous[1])] : [previous[0] + part * (point[0] - previous[0]), limit]);
    }
    if (inside) result.push(point);
  });
  return result;
}

function clipRing(ring: GeoRing, minimum: number, maximum: number): PixelPoint[] {
  const isClosed = ring.length > 1 && ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1];
  let points: GeoRing = isClosed ? ring.slice(0, -1) : ring;
  for (const axis of [0, 1] as const) {
    points = clipRingAt(points, axis, minimum, true);
    points = clipRingAt(points, axis, maximum, false);
  }
  return points.map((point) => {
    const [x, y] = roundPoint(point);
    return { x, y };
  });
}

function ringPoints(ring: PixelRing): GeoRing {
  const points: GeoPoint[] = [], start = ring.points!;
  let point = start;
  do {
    points.push([point.x, point.y]);
    point = point.next;
  } while (point !== start);
  points.push([start.x, start.y]);
  return points;
}

function collectPolygons(rings: readonly (PixelRing | null)[], polygons: GeoPolygon[]): void {
  for (const outer of rings) {
    if (outer?.points == null || outer.size < 3) continue;
    const holes = outer.children.filter((ring): ring is PixelRing => ring?.points != null && ring.size >= 3 && isHole(ring));
    polygons.push([outer, ...holes].map(ringPoints));
    for (const hole of holes) collectPolygons(hole.children, polygons);
  }
}

/** Clips polygons to the tile and makes them valid in pixel coordinates. */
function encodePolygons(polygons: GeoMultiPolygon, tile: Tile): GeoMultiPolygon {
  const minimum = tile.clips ? tile.minimum : -UNCLIPPED, maximum = tile.clips ? tile.maximum : UNCLIPPED;
  const rings = polygons.flat().map((ring) => clipRing(ring.map((point) => roundPoint(pixelAt(point, tile))), minimum, maximum))
    .filter((ring) => ring.length > 2);
  if (rings.length === 0) return [];
  const store = sweepPolygons(rings, [
    { x: minimum, y: minimum }, { x: maximum, y: minimum }, { x: maximum, y: maximum }, { x: minimum, y: maximum },
  ]);
  correctTopology(store);
  const result: GeoPolygon[] = [];
  collectPolygons(store.children, result);
  return result;
}

function encodeLines(lines: GeoPolygon, tile: Tile): GeoPolygon {
  const pixels = lines.map((line) => line.map((point) => roundPoint(pixelAt(point, tile))));
  return tile.clips ? pixels.flatMap((line) => clipLine(line, tile)) : pixels;
}

/** The geometry in pixels of the tile; it is empty when nothing is visible. */
function encode(geometry: GeometryValue, tile: Tile): GeometryValue {
  switch (geometry.kind) {
    case 'Point':
    case 'MultiPoint': {
      const points = geometry.kind === 'Point' ? [geometry.value] : geometry.value as GeoRing;
      const pixels = points.map((point) => roundPoint(pixelAt(point, tile))).filter((point) => isVisible(point, tile));
      return geometry.kind === 'Point' && pixels.length > 0 ? { kind: 'Point', value: pixels[0]! } : { kind: 'MultiPoint', value: pixels };
    }
    case 'LineString': return { kind: 'MultiLineString', value: encodeLines([geometry.value as GeoRing], tile) };
    case 'MultiLineString': return { kind: 'MultiLineString', value: encodeLines(geometry.value as GeoPolygon, tile) };
    case 'Ring': return { kind: 'MultiPolygon', value: encodePolygons([[geometry.value as GeoRing]], tile) };
    case 'Polygon': return { kind: 'MultiPolygon', value: encodePolygons([geometry.value as GeoPolygon], tile) };
    case 'MultiPolygon': return { kind: 'MultiPolygon', value: encodePolygons(geometry.value, tile) };
  }
}

function outOfRange(argument: string, range: string): ClickHouseError {
  return new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `The ${argument} of function MVTEncodeGeom must be in ${range}`);
}

function readTile(values: readonly unknown[]): Tile {
  const [, zoomValue, tileX, tileY, extentValue = 4096, bufferValue = 1, clipValue = 1] = values;
  const zoom = Number(zoomValue), extent = Number(extentValue), buffer = Number(bufferValue);
  if (zoom > MAXIMUM_ZOOM) throw outOfRange(`zoom argument (${String(zoomValue)})`, `[0, ${MAXIMUM_ZOOM}]`);
  if (extent < 1 || extent > MAXIMUM_COMMAND) throw outOfRange('extent argument', `[1, ${MAXIMUM_COMMAND}]`);
  if (buffer > MAXIMUM_COMMAND) throw outOfRange('buffer argument', `[0, ${MAXIMUM_COMMAND}]`);
  const clips = Number(clipValue) !== 0;
  if (clips && extent + 2 * buffer > MAXIMUM_COMMAND) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `extent + 2 * buffer (${extent + 2 * buffer}) of function MVTEncodeGeom ` +
      `must not exceed ${MAXIMUM_COMMAND} so the clipped geometry fits the MVT command stream`);
  }
  requireTile('MVTEncodeGeom', zoom, tileX as number, tileY as number);
  const size = 2 ** (MAXIMUM_ZOOM - zoom);
  return {
    left: Number(tileX) * size, top: Number(tileY) * size, scale: extent / size, clips, minimum: 0 - buffer, maximum: extent + buffer,
  };
}

function checkEncodeArguments(args: readonly FunctionArgument[], { name }: FunctionContext): void {
  if (args.length < 4 || args.length > 7) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Function ${name} requires 4 to 7 arguments ` +
      `(geometry, zoom, tile_x, tile_y[, extent[, buffer[, clip]]]), got ${args.length}`);
  }
  const [geometry, ...numbers] = args;
  if (geometry!.type !== 'Geometry' && geometryKind(withoutNullable(geometry!.type)) === undefined) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `The first argument of function ${name} must be a geometry (Point, ` +
      `MultiPoint, LineString, MultiLineString, Ring, Polygon, MultiPolygon or Geometry), got ${geometry!.declaredType}`);
  }
  numbers.forEach(({ type, declaredType }, index) => {
    if (isTileNumber(withoutNullable(type))) return;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Argument #${index + 2} of function ${name} must be an unsigned integer, got ${declaredType}`);
  });
}

const MVTEncodeGeom: ScalarFunction = {
  name: 'MVTEncodeGeom',
  arguments: [0, 64],
  nulls: 'custom',
  result: (args, context) => {
    checkEncodeArguments(args, context);
    return 'Geometry' as DataType;
  },
  prepare: (args): FunctionEvaluator => {
    const readers = new Map<DataType, (value: unknown) => GeometryValue>();
    const readAs = (type: DataType, value: unknown): GeometryValue => {
      let read = readers.get(type);
      if (read === undefined) {
        read = geometryReader(type);
        readers.set(type, read);
      }
      return read(value);
    };
    const type = withoutNullable(args[0]!.type);
    const constantTile = args.slice(1).every(({ constant }) => constant);
    let tile: Tile | undefined;
    return (values) => {
      if (values.includes(null)) return null;
      if (tile === undefined || !constantTile) tile = readTile(values);
      const [value] = values;
      const encoded = encode(isDynamicValue(value) ? readAs(value.type as DataType, value.value) : readAs(type, value), tile);
      return encoded.value.length === 0 ? null : new DynamicValue(encoded.kind, encoded.value as ColumnValue);
    };
  },
};

export const GEO_MVT_FUNCTIONS: readonly ScalarFunction[] = [
  boundingBox('MVTBoundingBox', 'Tuple(min_lon Float64, min_lat Float64, max_lon Float64, max_lat Float64)',
    (left, top, right, bottom) => [longitudeAt(left), latitudeAt(bottom), longitudeAt(right), latitudeAt(top)]),
  boundingBox('MVTBoundingBoxMercator', 'Tuple(min_x Float64, min_y Float64, max_x Float64, max_y Float64)',
    (left, top, right, bottom) => [left, top, right, bottom]),
  MVTEncodeGeom,
];

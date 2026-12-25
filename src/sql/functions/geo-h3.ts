import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import {
  arcLength, cellArea, cellAt, cellBoundary, cellCenter, cellFaces, centerChild, formatIndex, INVALID_DIGIT, isClassIII,
  isPentagon, isValidCell, isValidEdge, K_AXIS, MAX_RESOLUTION, parentCell, parseIndex, type H3Cell, type H3Point,
} from './geo-h3-cells.js';
import {
  areNeighbors, baseCells, cellDisk, cellRing, childCells, childCount, directionTo, edgeBoundary, edgeDestination,
  edgeInDirection, edgeOrigin, gridDistance, gridPath, pentagons, ringSpace,
} from './geo-h3-grid.js';
import {
  CONTAINMENT_CENTER, CONTAINMENT_OVERLAPPING_BOX, createPolygon, estimateCellCount, visitPolygonCells,
} from './geo-h3-polygon.js';
import { EDGE_LENGTHS_KM, EDGE_LENGTHS_M, HEXAGON_AREAS_KM2, HEXAGON_AREAS_M2 } from './geo-h3-tables.js';
import { correctPolygon, type GeoPolygon, type GeoRing } from './geo-geometry.js';
import { checkArguments, expectType, isNativeInteger, isUnsignedInteger, withVariants } from './geo-support.js';
import { geometryReader, latinText } from './geo-values.js';
import type { FunctionArgument, FunctionContext, FunctionEvaluator, ScalarFunction } from './registry.js';
import { isFloat, isStringLike } from './support.js';

const RADIANS = Math.PI / 180;
const EARTH_RADIUS_KM = 6371.007180918475;
/** 180 / pi / Earth radius with the digits that ClickHouse uses. */
const DEGREES_PER_METER = 8.99320592271288084e-6;
const MAX_RINGS = 10_000;
const MAX_ARRAY_SIZE = 2 ** 30;
/** Longer arrays would exhaust the memory of the JavaScript engine. */
const MAX_STORED_ARRAY_SIZE = 2 ** 25;

const degrees = (radians: number): number => radians * (180 / Math.PI);
const inDegrees = ([latitude, longitude]: H3Point): readonly [number, number] => [degrees(latitude), degrees(longitude)];

function checkType(args: readonly FunctionArgument[], context: FunctionContext, position: number, expected: string, isAccepted: boolean): void {
  if (isAccepted) return;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${args[position]!.declaredType} of argument ` +
    `${position + 1} of function ${context.name}. Must be ${expected}`);
}

function checkTypes(args: readonly FunctionArgument[], context: FunctionContext, types: readonly DataType[]): void {
  types.forEach((type, position) => checkType(args, context, position, type,
    args[position]!.type === type || type === 'UInt8' && args[position]!.type === 'Bool'));
}

function checkResolution(resolution: number, name: string): void {
  if (resolution <= MAX_RESOLUTION) return;
  throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `The argument 'resolution' (${resolution}) of function ${name} is ` +
    `out of bounds because the maximum resolution in H3 library is ${MAX_RESOLUTION}`);
}

function checkMemory(size: number, name: string): void {
  if (size <= MAX_STORED_ARRAY_SIZE) return;
  throw new ClickHouseError('MEMORY_LIMIT_EXCEEDED', `The result of function ${name} (array of ${size} elements) needs too much memory`);
}

/** Reads cells or edges. Returns `undefined` for an invalid index when the setting allows it, else throws. */
type IndexReader = (value: unknown) => H3Cell | undefined;

function indexReader(context: FunctionContext, kind: 'cell' | 'directed edge'): IndexReader {
  const usesDefault = Boolean(context.setting('functions_h3_default_if_invalid'));
  const isValid = kind === 'cell' ? isValidCell : isValidEdge;
  return (value) => {
    const cell = parseIndex(value as bigint);
    if (isValid(cell)) return cell;
    if (usesDefault) return undefined;
    throw new ClickHouseError('INCORRECT_DATA', `Invalid H3 ${kind} index: ${String(value)}`);
  };
}

/** A function of one index. Invalid indexes give the fallback value when the setting allows them. */
function indexFunction(
  name: string, kind: 'cell' | 'directed edge', type: DataType, fallback: unknown, evaluate: (cell: H3Cell) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: 1,
    result: (args, context) => {
      checkTypes(args, context, ['UInt64']);
      return type;
    },
    prepare: (_args, context) => {
      const read = indexReader(context, kind);
      return ([index]) => {
        const cell = read(index);
        return cell === undefined ? fallback : evaluate(cell);
      };
    },
  };
}

function describedCellFunction(name: string, argument: string, evaluate: (cell: H3Cell) => number): ScalarFunction {
  const definition = indexFunction(name, 'cell', 'UInt8', 0, evaluate);
  return {
    ...definition,
    result: (args, context) => {
      checkArguments(args, context, [expectType(argument, 'UInt64')]);
      return 'UInt8';
    },
  };
}

function cellPairFunction(
  name: string, type: DataType, fallback: unknown, evaluate: (first: H3Cell, second: H3Cell, context: FunctionContext) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: 2,
    result: (args, context) => {
      checkTypes(args, context, ['UInt64', 'UInt64']);
      return type;
    },
    prepare: (_args, context) => {
      const read = indexReader(context, 'cell');
      return (values) => {
        const first = read(values[0]), second = read(values[1]);
        return first === undefined || second === undefined ? fallback : evaluate(first, second, context);
      };
    },
  };
}

function resolutionFunction(name: string, type: DataType, evaluate: (resolution: number) => unknown): ScalarFunction {
  return {
    name,
    arguments: 1,
    result: (args, context) => {
      checkTypes(args, context, ['UInt8']);
      return type;
    },
    prepare: (_args, { name: usedName }) => ([value]) => {
      const resolution = Number(value);
      checkResolution(resolution, usedName);
      return evaluate(resolution);
    },
  };
}

function resizeFunction(
  name: string, type: DataType, fallback: unknown, evaluate: (cell: H3Cell, resolution: number, name: string) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: 2,
    result: (args, context) => {
      checkTypes(args, context, ['UInt64', 'UInt8']);
      return type;
    },
    prepare: (_args, context) => {
      const read = indexReader(context, 'cell');
      return ([index, resolution]) => {
        checkResolution(resolution as number, context.name);
        const cell = read(index);
        return cell === undefined ? fallback : evaluate(cell, resolution as number, context.name);
      };
    },
  };
}

function pointDistanceFunction(name: string, radius: number, unit = 1): ScalarFunction {
  return {
    name,
    arguments: 4,
    result: (args, context) => {
      checkTypes(args, context, ['Float64', 'Float64', 'Float64', 'Float64']);
      return 'Float64';
    },
    prepare: () => (values) => {
      const [lat1, lon1, lat2, lon2] = values as readonly number[] as readonly [number, number, number, number];
      return arcLength([lat1 * RADIANS, lon1 * RADIANS], [lat2 * RADIANS, lon2 * RADIANS]) * radius * unit;
    },
  };
}

function edgeLengthFunction(name: string, radius: number, unit = 1): ScalarFunction {
  return indexFunction(name, 'directed edge', 'Float64', 0, (edge) => {
    const points = edgeBoundary(edge);
    let length = 0;
    for (let index = 1; index < points.length; index += 1) length += arcLength(points[index - 1]!, points[index]!);
    return length * radius * unit;
  });
}

const geoToH3: ScalarFunction = {
  name: 'geoToH3',
  arguments: 3,
  result: (args, context) => {
    const names = context.setting('geotoh3_argument_order') === 'lon_lat' ? ['longitude', 'latitude'] : ['latitude', 'longitude'];
    checkArguments(args, context, [
      ...names.map((name) => ({ name, expected: 'Float64', accepts: isFloat })), expectType('resolution', 'UInt8'),
    ]);
    const position = args.findIndex(({ type }, index) => index < 2 && type !== 'Float64');
    if (position >= 0) {
      throw new ClickHouseError('ILLEGAL_COLUMN',
        `Illegal type ${args[position]!.type} of argument ${position + 1} of function ${context.name}. Must be Float64`);
    }
    return 'UInt64';
  },
  prepare: (_args, context): FunctionEvaluator => {
    const isLongitudeFirst = context.setting('geotoh3_argument_order') === 'lon_lat';
    return (values) => {
      checkResolution(values[2] as number, context.name);
      const latitude = (values[isLongitudeFirst ? 1 : 0] as number) * RADIANS;
      const longitude = (values[isLongitudeFirst ? 0 : 1] as number) * RADIANS;
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        const text = (value: number): string => String(context.text(value, 'Float64'));
        throw new ClickHouseError('INCORRECT_DATA',
          `Incorrect coordinates latitude: ${text(latitude)}, longitude: ${text(longitude)}, error: 3`);
      }
      const cell = cellAt(latitude, longitude, values[2] as number);
      return cell === undefined ? 0n : formatIndex(cell);
    };
  },
};

const h3ToGeo: ScalarFunction = {
  name: 'h3ToGeo',
  arguments: 1,
  result: (args, context) => {
    checkTypes(args, context, ['UInt64']);
    return (context.setting('h3togeo_lon_lat_result_order')
      ? 'Tuple(longitude Float64, latitude Float64)' : 'Tuple(latitude Float64, longitude Float64)') as DataType;
  },
  prepare: (_args, context) => {
    const read = indexReader(context, 'cell');
    const isLongitudeFirst = Boolean(context.setting('h3togeo_lon_lat_result_order'));
    return ([index]) => {
      const cell = read(index);
      if (cell === undefined) return [0, 0];
      const [latitude, longitude] = inDegrees(cellCenter(cell));
      return isLongitudeFirst ? [longitude, latitude] : [latitude, longitude];
    };
  },
};

const h3IsValid: ScalarFunction = {
  ...indexFunction('h3IsValid', 'cell', 'UInt8', 0, () => 1),
  prepare: () => ([index]) => Number(isValidCell(parseIndex(index as bigint))),
};

const h3UnidirectionalEdgeIsValid: ScalarFunction = {
  ...indexFunction('h3UnidirectionalEdgeIsValid', 'directed edge', 'UInt8', 0, () => 1),
  prepare: () => ([index]) => Number(isValidEdge(parseIndex(index as bigint))),
};

function invalidIndexText(text: string | bigint, name: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Invalid H3 index: ${text} in function ${name}`);
}

const h3ToString: ScalarFunction = {
  ...indexFunction('h3ToString', 'cell', 'String', '', () => ''),
  prepare: (_args, { name }) => ([index]) => {
    if (!isValidCell(parseIndex(index as bigint))) throw invalidIndexText(index as bigint, name);
    return (index as bigint).toString(16);
  },
};

const MAX_INDEX = 2n ** 64n - 1n;

const stringToH3: ScalarFunction = {
  name: 'stringToH3',
  arguments: 1,
  result: (args, context) => {
    checkType(args, context, 0, 'String or FixedString', isStringLike(args[0]!.type));
    return 'UInt64';
  },
  prepare: (_args, { name }) => ([value]) => {
    const text = latinText(value);
    // The H3 library reads the text with sscanf("%llx"), which ignores everything after the digits.
    const [, sign, digits] = /^[ \t\n\v\f\r]*([+-]?)(?:0[xX])?([0-9a-fA-F]+)/.exec(text) ?? [];
    const number = digits === undefined ? 0n : BigInt(`0x${digits}`);
    const index = number > MAX_INDEX ? MAX_INDEX : sign === '-' ? BigInt.asUintN(64, -number) : number;
    if (index === 0n) throw invalidIndexText(typeof value === 'string' ? value : text, name);
    return index;
  },
};

function checkRings(rings: unknown, name: string): number {
  if (Number(rings) > MAX_RINGS) {
    throw new ClickHouseError('PARAMETER_OUT_OF_BOUND', `Too large 'k' argument for ${name} function, maximum ${MAX_RINGS}`);
  }
  return Number(rings);
}

const h3kRing: ScalarFunction = {
  name: 'h3kRing',
  arguments: 2,
  result: (args, context) => {
    checkTypes(args, context, ['UInt64']);
    checkType(args, context, 1, 'unsigned native integer', isUnsignedInteger(args[1]!.type) && /^UInt(?:8|16|32|64)$/.test(args[1]!.type));
    return 'Array(UInt64)';
  },
  prepare: (_args, context) => {
    const read = indexReader(context, 'cell');
    return ([index, rings]) => {
      const radius = checkRings(rings, context.name);
      const cell = read(index);
      if (cell === undefined) return [];
      checkMemory(ringSpace(radius), context.name);
      return cellDisk(cell, radius);
    };
  },
};

const h3HexRing: ScalarFunction = {
  name: 'h3HexRing',
  arguments: 2,
  result: (args, context) => {
    checkTypes(args, context, ['UInt64', 'UInt16']);
    return 'Array(UInt64)';
  },
  prepare: (_args, context) => {
    const read = indexReader(context, 'cell');
    return ([index, rings]) => {
      const radius = checkRings(rings, context.name);
      const cell = read(index);
      if (cell === undefined) return [];
      const cells = cellRing(cell, radius);
      if (typeof cells !== 'number') return cells;
      throw new ClickHouseError('INCORRECT_DATA', `Incorrect arguments h3Index: ${String(index)}, k: ${radius}, error: ${cells}`);
    };
  },
};

function childrenOf(cell: H3Cell, resolution: number, name: string): bigint[] {
  if (resolution < cell.resolution) return [];
  const count = childCount(cell, resolution);
  if (count > MAX_ARRAY_SIZE) {
    throw new ClickHouseError('TOO_LARGE_ARRAY_SIZE', `The result of function ${name} (array of ${count} elements) will be ` +
      `too large with resolution argument = ${resolution}`);
  }
  checkMemory(count, name);
  return childCells(cell, resolution);
}

function edgesOf(cell: H3Cell): bigint[] {
  const hasNoK = isPentagon(cell);
  return Array.from({ length: INVALID_DIGIT - K_AXIS }, (_, index) =>
    hasNoK && index === 0 ? 0n : edgeInDirection(cell, index + K_AXIS));
}

function lineBetween(start: H3Cell, end: H3Cell): bigint[] {
  const cells = gridPath(start, end);
  if (typeof cells !== 'number') return cells;
  throw new ClickHouseError('INCORRECT_DATA', `Line cannot be computed between start H3 index ${formatIndex(start)} ` +
    `and end H3 index ${formatIndex(end)}, error: ${cells}`);
}

function polygonsOf(kind: string, value: unknown): readonly GeoPolygon[] {
  if (kind === 'Ring') return [[value as GeoRing]];
  return kind === 'Polygon' ? [value as GeoPolygon] : value as readonly GeoPolygon[];
}

function polygonCells(name: string, hasFlags: boolean): ScalarFunction {
  return withVariants({
    name,
    arguments: hasFlags ? 3 : 2,
    result: (args, context) => {
      const [geometry, resolution, flags] = args;
      const illegalColumn = (position: number, expected: string): ClickHouseError => new ClickHouseError('ILLEGAL_COLUMN',
        `Illegal column type ${args[position]!.declaredType} of argument ${position + 1} of function ${context.name}. Must be ${expected}`);
      const { type } = geometry!;
      if (type === 'Point' || !type.startsWith('Array(') && !/^(?:Ring|LineString|MultiPoint|Polygon|MultiLineString|MultiPolygon)$/.test(type)) {
        throw illegalColumn(0, 'Array');
      }
      if (resolution!.type !== 'UInt8') throw illegalColumn(1, 'UInt8');
      if (flags !== undefined) {
        checkType(args, context, 2, 'integer (values are converted to UInt32 for the H3 API)', isNativeInteger(flags.type));
      }
      return 'Array(UInt64)';
    },
    prepare: ([geometry], context) => {
      const read = geometryReader(geometry!.type);
      if (geometry!.type === 'LineString' || geometry!.type === 'MultiPoint' || geometry!.type === 'MultiLineString') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `The first argument of function ${context.name} must not be ${geometry!.type}`);
      }
      return ([value, resolutionValue, flags]) => {
        const resolution = resolutionValue as number;
        if (hasFlags && resolution > MAX_RESOLUTION) {
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `The argument 'resolution' (${resolution}) of function ` +
            `${context.name} is out of bounds (max ${MAX_RESOLUTION})`);
        }
        checkResolution(resolution, context.name);
        const mode = Number(flags ?? CONTAINMENT_CENTER);
        if (mode < CONTAINMENT_CENTER || mode > CONTAINMENT_OVERLAPPING_BOX) {
          throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `The argument 'flags' (${String(flags)}) of function ${context.name} ` +
            'is invalid (must be 0..3: 0=CONTAINMENT_CENTER, 1=CONTAINMENT_FULL, 2=CONTAINMENT_OVERLAPPING, 3=CONTAINMENT_OVERLAPPING_BBOX)');
        }
        const { kind, value: shape } = read(value);
        return fillPolygons(polygonsOf(kind, shape), resolution, mode, context);
      };
    },
  });
}

function fillPolygons(polygons: readonly GeoPolygon[], resolution: number, mode: number, context: FunctionContext): bigint[] {
  const cells: bigint[] = [];
  const radianLoop = (ring: GeoRing): H3Point[] => ring.map(([longitude, latitude]) => {
    if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      const vertex = [longitude, latitude].map((part) => String(context.text(part, 'Float64'))).join(', ');
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `The vertex (${vertex}) of the geometry passed to function ${context.name} ` +
        'is out of bounds (longitude must be -180..180 and latitude -90..90 degrees)');
    }
    return [latitude * Math.PI / 180, longitude * Math.PI / 180];
  });
  for (const source of polygons) {
    if (source.length === 0) continue;
    const [outer, ...holes] = correctPolygon(source, true);
    const polygon = createPolygon(radianLoop(outer!), holes.map(radianLoop));
    const size = estimateCellCount(polygon, resolution);
    if (cells.length + size > MAX_ARRAY_SIZE) {
      throw new ClickHouseError('TOO_LARGE_ARRAY_SIZE', `The result of function ${context.name} (array of ` +
        `${cells.length + size} elements) will be too large with resolution = ${resolution}`);
    }
    visitPolygonCells(polygon, resolution, mode, (cell) => {
      checkMemory(cells.length + childCount(cell, resolution), context.name);
      if (cell.resolution === resolution) cells.push(formatIndex(cell));
      else for (const child of childCells(cell, resolution)) cells.push(child);
    });
  }
  return cells;
}

const cellNumber = (cell: H3Cell): bigint => formatIndex(cell);

export const GEO_H3_FUNCTIONS: readonly ScalarFunction[] = [
  geoToH3,
  h3ToGeo,
  indexFunction('h3ToGeoBoundary', 'cell', 'Array(Tuple(Float64, Float64))', [], (cell) => cellBoundary(cell).map(inDegrees)),
  h3IsValid,
  h3ToString,
  stringToH3,
  describedCellFunction('h3GetResolution', 'h3Index', (cell) => cell.resolution),
  describedCellFunction('h3GetBaseCell', 'index', (cell) => cell.baseCell),
  indexFunction('h3IsPentagon', 'cell', 'UInt8', 0, (cell) => Number(isPentagon(cell))),
  indexFunction('h3IsResClassIII', 'cell', 'UInt8', 0, (cell) => Number(isClassIII(cell.resolution))),
  indexFunction('h3GetFaces', 'cell', 'Array(UInt8)', [], cellFaces),
  indexFunction('h3CellAreaM2', 'cell', 'Float64', 0, (cell) => cellArea(cell) * (EARTH_RADIUS_KM * EARTH_RADIUS_KM) * 1e6),
  indexFunction('h3CellAreaRads2', 'cell', 'Float64', 0, cellArea),
  h3kRing,
  h3HexRing,
  cellPairFunction('h3Distance', 'Int64', -1n, (first, second) => BigInt(Math.max(gridDistance(first, second), -1))),
  cellPairFunction('h3Line', 'Array(UInt64)', [], lineBetween),
  cellPairFunction('h3IndexesAreNeighbors', 'UInt8', 0, (first, second) => Number(areNeighbors(first, second))),
  resizeFunction('h3ToParent', 'UInt64', 0n, (cell, resolution) =>
    resolution > cell.resolution ? 0n : cellNumber(parentCell(cell, resolution))),
  resizeFunction('h3ToCenterChild', 'UInt64', 0n, (cell, resolution) =>
    resolution < cell.resolution ? 0n : cellNumber(centerChild(cell, resolution))),
  resizeFunction('h3ToChildren', 'Array(UInt64)', [], childrenOf),
  cellPairFunction('h3GetUnidirectionalEdge', 'UInt64', 0n, (origin, destination) => {
    const direction = directionTo(origin, formatIndex(destination));
    return direction === undefined ? 0n : edgeInDirection(origin, direction);
  }),
  h3UnidirectionalEdgeIsValid,
  indexFunction('h3GetOriginIndexFromUnidirectionalEdge', 'directed edge', 'UInt64', 0n, (edge) => cellNumber(edgeOrigin(edge))),
  indexFunction('h3GetDestinationIndexFromUnidirectionalEdge', 'directed edge', 'UInt64', 0n, edgeDestination),
  indexFunction('h3GetIndexesFromUnidirectionalEdge', 'directed edge', 'Tuple(origin UInt64, destination UInt64)' as DataType, [0n, 0n],
    (edge) => [cellNumber(edgeOrigin(edge)), edgeDestination(edge)]),
  indexFunction('h3GetUnidirectionalEdgesFromHexagon', 'cell', 'Array(UInt64)', [], edgesOf),
  indexFunction('h3GetUnidirectionalEdgeBoundary', 'directed edge', 'Array(Tuple(Float64, Float64))', [],
    (edge) => edgeBoundary(edge).map(inDegrees)),
  edgeLengthFunction('h3ExactEdgeLengthRads', 1),
  edgeLengthFunction('h3ExactEdgeLengthKm', EARTH_RADIUS_KM),
  edgeLengthFunction('h3ExactEdgeLengthM', EARTH_RADIUS_KM, 1000),
  pointDistanceFunction('h3PointDistRads', 1),
  pointDistanceFunction('h3PointDistKm', EARTH_RADIUS_KM),
  pointDistanceFunction('h3PointDistM', EARTH_RADIUS_KM, 1000),
  resolutionFunction('h3HexAreaKm2', 'Float64', (resolution) => HEXAGON_AREAS_KM2[resolution]),
  resolutionFunction('h3HexAreaM2', 'Float64', (resolution) => HEXAGON_AREAS_M2[resolution]),
  resolutionFunction('h3EdgeLengthKm', 'Float64', (resolution) => EDGE_LENGTHS_KM[resolution]),
  resolutionFunction('h3EdgeLengthM', 'Float64', (resolution) => EDGE_LENGTHS_M[resolution]),
  resolutionFunction('h3EdgeAngle', 'Float64', (resolution) => EDGE_LENGTHS_M[resolution]! * DEGREES_PER_METER),
  resolutionFunction('h3NumHexagons', 'Int64', (resolution) => 2n + 120n * 7n ** BigInt(resolution)),
  resolutionFunction('h3GetPentagonIndexes', 'Array(UInt64)', pentagons),
  { name: 'h3GetRes0Indexes', arguments: 0, result: () => 'Array(UInt64)', prepare: () => baseCells },
  polygonCells('h3PolygonToCells', false),
  polygonCells('h3PolygonToCellsWithContainment', true),
];

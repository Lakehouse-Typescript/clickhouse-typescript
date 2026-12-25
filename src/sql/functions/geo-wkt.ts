import { ClickHouseError } from '../../error-definitions.js';
import {
  arrayElementDataType, DynamicValue, isArrayDataType, isDynamicValue, isTupleDataType, tupleFields, type DataType,
} from '../../storage/types.js';
import { correctPolygon, correctRing } from './geo-geometry.js';
import { withVariants } from './geo-support.js';
import {
  closedPoints, geometryReader, latinText, streamNumber,
  type GeometryKind, type GeometryValue, type GeoPoint, type GeoPolygon, type GeoRing,
} from './geo-values.js';
import type { FunctionArgument, ScalarFunction } from './registry.js';
import { textOf } from './support.js';

const DECIMAL_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;
const HEXADECIMAL_NUMBER = /^([+-]?)0x([\da-f]*)\.?([\da-f]*)(?:p([+-]?\d+))?$/i;
const SPECIAL_NUMBER = /^([+-]?)(?:(nan)|inf(?:inity)?)$/i;

function parseCoordinate(token: string): number | undefined {
  if (DECIMAL_NUMBER.test(token)) {
    const value = Number(token);
    // ClickHouse refuses numbers that do not fit, in both directions.
    if (!Number.isFinite(value) || value === 0 && /[1-9]/.test(token.split(/e/i)[0]!)) return undefined;
    return value;
  }
  const special = SPECIAL_NUMBER.exec(token);
  if (special !== null) return special[2] !== undefined ? NaN : special[1] === '-' ? -Infinity : Infinity;
  const [, sign, whole, fraction, power] = HEXADECIMAL_NUMBER.exec(token) ?? [];
  if (whole === undefined || fraction === undefined || whole + fraction === '') return undefined;
  const value = Number(BigInt(`0x${whole}${fraction}`)) * 2 ** (Number(power ?? 0) - 4 * fraction.length);
  return Number.isFinite(value) ? sign === '-' ? -value : value : undefined;
}

/** Reads WKT with the grammar of boost::geometry::read_wkt, which is more tolerant than the standard. */
class WktReader {
  readonly #text: string;
  readonly #tokens: readonly string[];
  #position = 0;

  constructor(text: string) {
    this.#text = text;
    this.#tokens = text.match(/[,()]|[^\s,()]+/g) ?? [];
  }

  /** Reads the name of the geometry. Returns false when the geometry is EMPTY. */
  start(name: string): boolean {
    if (this.#tokens[this.#position]?.toUpperCase() !== name) {
      throw this.#error(`Should start with '${name}'' in (${this.#text})`);
    }
    this.#position += 1;
    let empty = false, hasZ = false;
    for (;;) {
      const token = this.#tokens[this.#position]?.toUpperCase();
      if (token === 'EMPTY') empty = true;
      else if (token === 'Z' || token === 'ZM') hasZ = true;
      else if (token !== 'M') break;
      this.#position += 1;
    }
    if (hasZ) throw this.#error(`Z only allowed for 3 or more dimensions' in (${this.#text})`);
    if (empty) this.finish();
    return !empty;
  }

  finish(): void {
    if (this.#position < this.#tokens.length) throw this.#errorHere('Too many tokens');
  }

  point(): GeoPoint {
    this.#expect('(');
    const point = this.#coordinates();
    this.#expect(')');
    return point;
  }

  points(): GeoRing {
    return this.#list(() => this.#coordinates());
  }

  /** The first point decides whether all points are in parentheses. */
  multiPoint(): GeoRing {
    const nested = this.#tokens[this.#position + 1] === '(';
    return this.#list(() => nested ? this.point() : this.#coordinates());
  }

  lines(): GeoPolygon {
    return this.#list(() => this.points());
  }

  polygon(): GeoPolygon {
    const rings = this.lines();
    return rings.length === 0 ? [[]] : rings;
  }

  polygons(): readonly GeoPolygon[] {
    return this.#list(() => this.polygon());
  }

  ring(): GeoRing {
    this.#expect('(');
    const ring = this.points();
    this.#expect(')');
    return ring;
  }

  #list<T>(read: () => T): readonly T[] {
    this.#expect('(');
    const items: T[] = [];
    while (this.#position < this.#tokens.length && this.#tokens[this.#position] !== ')') {
      items.push(read());
      if (this.#tokens[this.#position] === ',') this.#position += 1;
    }
    this.#expect(')');
    return items;
  }

  /** Missing coordinates are zero. */
  #coordinates(): GeoPoint {
    return [this.#coordinate(), this.#coordinate()];
  }

  #coordinate(): number {
    const token = this.#tokens[this.#position];
    if (token === undefined || token === ',' || token === ')') return 0;
    const value = parseCoordinate(token);
    if (value === undefined) {
      throw this.#errorHere('bad lexical cast: source type value could not be interpreted as target');
    }
    this.#position += 1;
    return value;
  }

  #expect(token: string): void {
    if (this.#tokens[this.#position] !== token) throw this.#errorHere(`Expected '${token}'`);
    this.#position += 1;
  }

  #errorHere(message: string): ClickHouseError {
    const token = this.#tokens[this.#position];
    return this.#error(`${message}${token === undefined ? '' : ` at '${token}'`} in '${this.#text}'`);
  }

  #error(message: string): ClickHouseError {
    return new ClickHouseError('CANNOT_PARSE_TEXT', `Cannot parse WKT string: ${message}`);
  }
}

function readWkt(text: string, kind: GeometryKind): unknown {
  const reader = new WktReader(text);
  const isFilled = reader.start(kind === 'Ring' ? 'POLYGON' : kind.toUpperCase());
  if (!isFilled) {
    if (kind === 'Point') throw new ClickHouseError('CANNOT_PARSE_TEXT', `Empty points are not supported: ${text}`);
    return kind === 'Polygon' ? [[]] : [];
  }
  const value = kind === 'Point' ? reader.point() : kind === 'LineString' ? reader.points() :
    kind === 'MultiPoint' ? reader.multiPoint() : kind === 'Ring' ? reader.ring() :
      kind === 'MultiLineString' ? reader.lines() : kind === 'Polygon' ? reader.polygon() : reader.polygons();
  reader.finish();
  return value;
}

function requireText(argument: FunctionArgument): void {
  if (argument.type !== 'String') throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'First argument should be String');
}

const readFunction = (kind: GeometryKind): ScalarFunction => ({
  name: `readWKT${kind}`,
  arguments: 1,
  result: ([argument]) => {
    requireText(argument!);
    return kind;
  },
  prepare: () => ([value]) => readWkt(latinText(value), kind),
});

const KINDS_BY_PREFIX: readonly GeometryKind[] =
  ['Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon', 'Ring'];

const readWktFunction: ScalarFunction = {
  name: 'readWKT',
  arguments: 1,
  result: ([argument]) => {
    requireText(argument!);
    return 'Geometry';
  },
  prepare: () => ([value]) => {
    const text = latinText(value);
    const start = text.trimStart().toUpperCase();
    const kind = KINDS_BY_PREFIX.find((candidate) => start.startsWith(candidate.toUpperCase()));
    if (kind === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Incorrect WKT format value: ${text}`);
    return new DynamicValue(kind, readWkt(text, kind));
  },
};

const pointText = (point: GeoPoint): string => `${streamNumber(point[0])} ${streamNumber(point[1])}`;
const pointsText = (points: GeoRing): string => `(${points.map(pointText).join(',')})`;

function polygonText(polygon: GeoPolygon): string {
  if (polygon.length < 2 && (polygon[0]?.length ?? 0) === 0) return '()';
  return `(${polygon.map((ring) => pointsText(closedPoints(ring))).join(',')})`;
}

function writeWkt(geometry: GeometryValue): string {
  const { kind, value } = geometry;
  switch (kind) {
    case 'Point': return `POINT(${pointText(value)})`;
    case 'Ring': return `POLYGON(${value.length === 0 ? '' : pointsText(value)})`;
    case 'LineString': return `LINESTRING${pointsText(value)}`;
    case 'MultiPoint': return `MULTIPOINT(${value.map((point) => `(${pointText(point)})`).join(',')})`;
    case 'Polygon': return `POLYGON${polygonText(value)}`;
    case 'MultiLineString': return `MULTILINESTRING(${value.map(pointsText).join(',')})`;
    case 'MultiPolygon': return `MULTIPOLYGON(${value.map(polygonText).join(',')})`;
  }
}

const wkt: ScalarFunction = {
  name: 'wkt',
  arguments: 1,
  result: ([argument]) => {
    geometryReader(argument!.type);
    return 'String';
  },
  prepare: ([argument]) => {
    const read = geometryReader(argument!.type);
    return ([value]) => writeWkt(read(value));
  },
};

const svgPoint = (point: GeoPoint): string => `${streamNumber(point[0])},${streamNumber(point[1])}`;
const svgPoints = (points: GeoRing): string => points.map(svgPoint).join(' ');
const svgCircle = (point: GeoPoint, style: string): string =>
  `<circle cx="${streamNumber(point[0])}" cy="${streamNumber(point[1])}" r="5" style="${style}"/>`;
const svgLine = (points: GeoRing, style: string): string =>
  `<polyline points="${svgPoints(points)}" style="${style};fill:none"/>`;

function svgPolygon(polygon: GeoPolygon, style: string): string {
  const path = correctPolygon(polygon, true)
    .map((ring) => ring.map((point, index) => `${index === 0 ? 'M' : ' L'} ${svgPoint(point)}`).join('')).join('');
  return `<g fill-rule="evenodd"><path d="${path} z " style="${style}"/></g>`;
}

function writeSvg(geometry: GeometryValue, style: string): string {
  const { kind, value } = geometry;
  switch (kind) {
    case 'Point': return svgCircle(value, style);
    case 'Ring': return `<polygon points="${svgPoints(correctRing(value, true))}" style="${style}"/>`;
    case 'LineString': return svgLine(value, style);
    case 'MultiPoint': return value.map((point) => svgCircle(point, style)).join('');
    case 'Polygon': return svgPolygon(value, style);
    case 'MultiLineString': return value.map((line) => svgLine(line, style)).join('');
    case 'MultiPolygon': return value.map((polygon) => svgPolygon(polygon, style)).join('');
  }
}

const svg: ScalarFunction = {
  name: 'svg',
  arguments: [0, Infinity],
  result: (args) => {
    if (args.length < 1 || args.length > 2) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Incorrect number of arguments: expected 1 or 2 arguments');
    }
    if (args.length === 2 && args[1]!.type !== 'String') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'Second argument should be String');
    }
    geometryReader(args[0]!.type);
    return 'String';
  },
  prepare: ([argument]) => {
    const read = geometryReader(argument!.type);
    return ([value, style]) => writeSvg(read(value), style === undefined ? '' : textOf(style));
  },
};

/** The number of arrays around the points, after checking that the points are pairs of Float64. */
function flipDepth(type: DataType, name: string, nested = false): number {
  const illegal = (message: string): ClickHouseError => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
  if (isArrayDataType(type)) return flipDepth(arrayElementDataType(type), name, true) + 1;
  if (!isTupleDataType(type)) {
    throw illegal(nested ? `Illegal nested type ${type} of argument of function ${name}` :
      `Illegal type ${type} of argument of function ${name}. Expected Point (Tuple), Ring (Array(Point)), ` +
      'Polygon (Array(Ring)), or MultiPolygon (Array(Polygon))');
  }
  const fields = tupleFields(type);
  if (fields.length !== 2) {
    throw illegal(`Function ${name} expects all Tuple elements to have exactly 2 values (x, y), ` +
      `but found a Tuple with ${fields.length} elements`);
  }
  fields.forEach((field, index) => {
    if (field.type === 'Float64') return;
    throw illegal(`Function ${name} expects tuple elements to be Float64, but element ${index + 1} has type ${field.type}`);
  });
  return 0;
}

const flip = (value: unknown, depth: number): unknown => depth === 0
  ? [(value as GeoPoint)[1], (value as GeoPoint)[0]] : (value as readonly unknown[]).map((item) => flip(item, depth - 1));

const flipCoordinates: ScalarFunction = {
  name: 'flipCoordinates',
  arguments: 1,
  result: ([argument], context) => {
    if (argument!.type !== 'Geometry') flipDepth(argument!.type, context.name);
    return argument!.type;
  },
  prepare: ([argument], context) => {
    if (argument!.type !== 'Geometry') {
      const depth = flipDepth(argument!.type, context.name);
      return ([value]) => flip(value, depth);
    }
    return ([value]) => isDynamicValue(value)
      ? new DynamicValue(value.type, flip(value.value, flipDepth(value.type as DataType, context.name))) : null;
  },
};

export const GEO_WKT_FUNCTIONS: readonly ScalarFunction[] = [
  readWktFunction,
  ...KINDS_BY_PREFIX.map(readFunction),
  withVariants(wkt), withVariants(svg), flipCoordinates,
];

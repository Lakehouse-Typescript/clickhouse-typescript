import { ClickHouseError } from '../../error-definitions.js';
import { DynamicValue } from '../../storage/types.js';
import { withVariants } from './geo-support.js';
import type { GeometryKind, GeometryValue, GeoPoint, GeoPolygon, GeoRing } from './geo-values.js';
import type { FunctionArgument, ScalarFunction } from './registry.js';
import { bytesOf, isStringLike, stringFromBytes } from './support.js';

type WkbKind = Exclude<GeometryKind, 'Ring'>;

const CODES: Readonly<Record<WkbKind, number>> = {
  Point: 1, LineString: 2, Polygon: 3, MultiPoint: 4, MultiLineString: 5, MultiPolygon: 6,
};
const KINDS = Object.keys(CODES) as WkbKind[];
/** The order in which ClickHouse's parser lists its results, for error messages. */
const PARSER_ORDER: readonly WkbKind[] = ['Point', 'LineString', 'Polygon', 'MultiLineString', 'MultiPolygon', 'MultiPoint'];
const LARGEST_COUNT = 1_000_000;

class WkbReader {
  readonly #bytes: Buffer;
  #position = 0;
  #littleEndian = true;

  constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }

  geometry(): { readonly kind: WkbKind; readonly value: unknown } {
    const kind = this.#header();
    return { kind, value: this.#body(kind) };
  }

  #header(): WkbKind {
    const flag = this.#bytes[this.#position];
    if (flag !== 0 && flag !== 1) {
      throw new ClickHouseError('BAD_ARGUMENTS', 'Error while reading WKB format: Incorrect first flag');
    }
    this.#position += 1;
    this.#littleEndian = flag === 1;
    const code = this.#unsigned();
    const kind = KINDS.find((candidate) => CODES[candidate] === code);
    if (kind === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Incorrect geometry type ${code}`);
    return kind;
  }

  #body(kind: WkbKind): unknown {
    switch (kind) {
      case 'Point': return this.#point();
      case 'LineString': return this.#points();
      case 'Polygon': return this.#polygon();
      default: return this.#list(kind === 'MultiPoint' ? 'points' : kind === 'MultiLineString' ? 'lines' : 'polygons', () => {
        const item = this.geometry();
        const expected = kind.slice('Multi'.length);
        if (item.kind === expected) return item.value;
        throw new ClickHouseError('BAD_ARGUMENTS',
          `${kind} contains an internal type ${item.kind} that differs from ${expected}`);
      });
    }
  }

  #points(): GeoRing {
    return this.#list('points', () => this.#point());
  }

  #polygon(): GeoPolygon {
    const rings = this.#list('rings', () => this.#points());
    return rings.length === 0 ? [[]] : rings;
  }

  #list<T>(noun: string, read: () => T): readonly T[] {
    const count = this.#unsigned();
    if (count > LARGEST_COUNT) {
      throw new ClickHouseError('TOO_LARGE_ARRAY_SIZE', `Too many ${noun} in WKB geometry: ${count} (limit: ${LARGEST_COUNT})`);
    }
    return Array.from({ length: count }, read);
  }

  #point(): GeoPoint {
    return [this.#double(), this.#double()];
  }

  #unsigned(): number {
    const offset = this.#take(4);
    return this.#littleEndian ? this.#bytes.readUInt32LE(offset) : this.#bytes.readUInt32BE(offset);
  }

  #double(): number {
    const offset = this.#take(8);
    return this.#littleEndian ? this.#bytes.readDoubleLE(offset) : this.#bytes.readDoubleBE(offset);
  }

  #take(size: number): number {
    const offset = this.#position;
    const available = this.#bytes.length - offset;
    if (available < size) {
      throw new ClickHouseError('CANNOT_READ_ALL_DATA', `Cannot read all data. Bytes read: ${available}. Bytes expected: ${size}`);
    }
    this.#position += size;
    return offset;
  }
}

class WkbWriter {
  readonly #parts: Buffer[] = [];

  geometry(kind: WkbKind, value: unknown): this {
    const header = Buffer.alloc(5);
    header[0] = 1;
    header.writeUInt32LE(CODES[kind], 1);
    this.#parts.push(header);
    switch (kind) {
      case 'Point': this.#points([value as GeoPoint]); break;
      case 'LineString': this.#counted(value as GeoRing); break;
      case 'Polygon': {
        const rings = value as GeoPolygon;
        const isEmpty = rings.length === 1 && rings[0]!.length === 0;
        this.#count(isEmpty ? 0 : rings.length);
        if (!isEmpty) for (const ring of rings) this.#counted(ring);
        break;
      }
      default: {
        const items = value as readonly unknown[];
        this.#count(items.length);
        for (const item of items) this.geometry(kind.slice('Multi'.length) as WkbKind, item);
      }
    }
    return this;
  }

  finish(): Buffer {
    return Buffer.concat(this.#parts);
  }

  #count(count: number): void {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(count);
    this.#parts.push(bytes);
  }

  #counted(points: GeoRing): void {
    this.#count(points.length);
    this.#points(points);
  }

  #points(points: GeoRing): void {
    const bytes = Buffer.alloc(points.length * 16);
    points.forEach(([x, y], index) => {
      bytes.writeDoubleLE(x, index * 16);
      bytes.writeDoubleLE(y, index * 16 + 8);
    });
    this.#parts.push(bytes);
  }
}

function requireText(argument: FunctionArgument): void {
  if (!isStringLike(argument.type)) throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'First argument should be String');
}

const readFunction = (kind: WkbKind): ScalarFunction => ({
  name: `readWKB${kind}`,
  arguments: 1,
  result: ([argument]) => {
    requireText(argument!);
    return kind;
  },
  prepare: (_args, context) => ([value]) => {
    const geometry = new WkbReader(bytesOf(value)).geometry();
    if (geometry.kind !== kind) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Function ${context.name}: expected geometry type ${kind}, ` +
        `got variant index ${PARSER_ORDER.indexOf(geometry.kind)}`);
    }
    return geometry.value;
  },
});

const readWkb: ScalarFunction = {
  name: 'readWKB',
  arguments: 1,
  result: ([argument]) => {
    requireText(argument!);
    return 'Geometry';
  },
  prepare: () => ([value]) => {
    const geometry = new WkbReader(bytesOf(value)).geometry();
    return new DynamicValue(geometry.kind, geometry.value as GeometryValue['value']);
  },
};

const wkb: ScalarFunction = {
  name: 'wkb',
  arguments: 1,
  result: () => 'String',
  prepare: ([argument]) => {
    // Only the named types say which geometry the numbers mean.
    if (!KINDS.includes(argument!.type as WkbKind)) {
      const error = new ClickHouseError('BAD_ARGUMENTS', `wkb function is not supported for type ${argument!.declaredType}`);
      return () => { throw error; };
    }
    const kind = argument!.type as WkbKind;
    return ([value]) => stringFromBytes(new WkbWriter().geometry(kind, value).finish());
  },
};

export const GEO_WKB_FUNCTIONS: readonly ScalarFunction[] = [readWkb, ...KINDS.map(readFunction), withVariants(wkb)];

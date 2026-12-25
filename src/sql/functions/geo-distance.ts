import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import { asin, cos } from './exact-math.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { isDecimal, isFloat, integerType, numberReader } from './support.js';

// Distances on the globe with the table lookups of ClickHouse, which trade a little accuracy for speed.

type Metric = 'degrees' | 'sphere' | 'ellipsoid';
type Distance = (lon1: number, lat1: number, lon2: number, lat2: number) => number;

const COS_SIZE = 1024;
const ASIN_SIZE = 512;
const METRIC_SIZE = 1024;
/** Authalic radius of the Earth in metres, the same value as in H3. */
const EARTH_RADIUS = 6371007.180918475;

interface Tables {
  readonly cos: Float32Array | Float64Array;
  /** asin(sqrt(x)) */
  readonly asin: Float32Array | Float64Array;
  /** Squared length of a degree of longitude, relative to a degree of latitude. */
  readonly angle: Float32Array | Float64Array;
  /** Squared metres in a degree of longitude on the sphere. */
  readonly sphere: Float32Array | Float64Array;
  /** Pairs of squared metres in a degree of latitude and of longitude on the WGS84 ellipsoid. */
  readonly ellipsoid: Float32Array | Float64Array;
}

const square = (value: number): number => value * value;

function buildTables(create: (length: number) => Float32Array | Float64Array): Tables {
  const tables = {
    cos: create(COS_SIZE + 1), asin: create(ASIN_SIZE + 1), angle: create(METRIC_SIZE + 1),
    sphere: create(METRIC_SIZE + 1), ellipsoid: create(2 * (METRIC_SIZE + 1)),
  };
  for (let index = 0; index <= COS_SIZE; index += 1) tables.cos[index] = cos(2 * Math.PI * index / COS_SIZE);
  for (let index = 0; index <= ASIN_SIZE; index += 1) tables.asin[index] = asin(Math.sqrt(index / ASIN_SIZE));
  for (let index = 0; index <= METRIC_SIZE; index += 1) {
    const latitude = index * (Math.PI / METRIC_SIZE) - Math.PI * 0.5;
    // The ellipsoid coefficients are those of https://github.com/mapbox/cheap-ruler (ISC licence).
    tables.ellipsoid[2 * index] = square(111132.09 - 566.05 * cos(2 * latitude) + 1.2 * cos(4 * latitude));
    tables.ellipsoid[2 * index + 1] =
      square(111415.13 * cos(latitude) - 94.55 * cos(3 * latitude) + 0.12 * cos(5 * latitude));
    tables.sphere[index] = square(2 * EARTH_RADIUS * Math.PI / 360 * cos(latitude));
    tables.angle[index] = square(cos(latitude));
  }
  return tables;
}

/** Builds the distance function for one precision; `r` rounds every intermediate result. */
function buildDistance(metric: Metric, single: boolean): Distance {
  const r = single ? Math.fround : (value: number): number => value;
  const tables = buildTables(single ? (length) => new Float32Array(length) : (length) => new Float64Array(length));
  const pi = r(Math.PI);
  const diameter = r(2 * r(EARTH_RADIUS));
  const halfRadians = r(pi / 360), radians = r(pi / 180);
  const cosScale = r(r(COS_SIZE / pi) / 2);
  const cosTable = tables.cos, asinTable = tables.asin;

  const interpolate = (table: Float32Array | Float64Array, index: number, next: number, fraction: number): number =>
    r(table[index]! + r(r(table[next]! - table[index]!) * fraction));
  const difference = (value: number): number => {
    const magnitude = Math.abs(value);
    return magnitude > 180 ? r(360 - magnitude) : magnitude;
  };
  const tableIndex = (value: number): number => Number.isFinite(value) ? Math.trunc(value) : 0;
  const fastCos = (value: number): number => {
    const position = r(Math.abs(value) * cosScale);
    const index = tableIndex(position);
    const slot = index & COS_SIZE - 1;
    return interpolate(cosTable, slot, slot + 1, r(position - index));
  };
  const fastSin = (value: number): number => {
    const position = r(Math.abs(value) * cosScale);
    const index = tableIndex(position);
    const slot = index - COS_SIZE / 4 & COS_SIZE - 1;
    return interpolate(cosTable, slot, slot + 1, r(position - index));
  };
  const fastAsinSqrt = (value: number): number => {
    if (value < r(0.122)) {
      const root = r(Math.sqrt(value));
      return r(r(r(root + r(r(value * root) * r(0.166666666666666))) + r(r(r(value * value) * root) * r(0.075))) +
        r(r(r(r(value * value) * value) * root) * r(0.044642857142857)));
    }
    if (value < r(0.948)) {
      const position = r(value * ASIN_SIZE);
      const index = Math.trunc(position);
      return interpolate(asinTable, index, index + 1, r(position - index));
    }
    return r(asin(r(Math.sqrt(value))));
  };
  const scale = metric === 'degrees' ? r(360 / pi) : diameter;
  const latitudeScale = metric === 'degrees' ? 1 : square(r(r(diameter * pi) / 360));
  const metricTable = metric === 'degrees' ? tables.angle : tables.sphere;

  return (lon1, lat1, lon2, lat2) => {
    const latitude = difference(r(lat1 - lat2));
    const longitude = difference(r(lon1 - lon2));
    if (longitude < 13) {
      const middle = r(r(r(r(lat1 + lat2) + 180) * METRIC_SIZE) / 360);
      const index = tableIndex(middle) & METRIC_SIZE - 1;
      const fraction = r(middle - index);
      let kLatitude = r(latitudeScale), kLongitude: number;
      if (metric === 'ellipsoid') {
        kLatitude = interpolate(tables.ellipsoid, 2 * index, 2 * index + 2, fraction);
        kLongitude = interpolate(tables.ellipsoid, 2 * index + 1, 2 * index + 3, fraction);
      } else {
        kLongitude = interpolate(metricTable, index, index + 1, fraction);
      }
      return r(Math.sqrt(r(r(r(kLatitude * latitude) * latitude) + r(r(kLongitude * longitude) * longitude))));
    }
    const sinLatitude = fastSin(r(latitude * halfRadians)), sinLongitude = fastSin(r(longitude * halfRadians));
    const haversine = r(r(sinLatitude * sinLatitude) + r(r(fastCos(r(lat1 * radians)) * fastCos(r(lat2 * radians))) *
      r(sinLongitude * sinLongitude)));
    return r(scale * fastAsinSqrt(haversine));
  };
}

function distanceFunction(name: string, metric: Metric): ScalarFunction {
  const wide = (args: readonly FunctionArgument[], context: FunctionContext): boolean =>
    args.some((argument) => argument.type === 'Float64') &&
    context.setting('geo_distance_returns_float64_on_float64_arguments') !== false;
  const cache: { single?: Distance; double?: Distance } = {};
  return {
    name,
    arguments: 4,
    result: (args, context) => {
      args.forEach(({ type, declaredType }, index) => {
        if (type !== 'Bool' && integerType(type) === undefined && !isFloat(type) && !isDecimal(type)) {
          throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${declaredType} of argument ${index + 1} ` +
            `of function ${context.name}. Must be numeric`);
        }
      });
      return wide(args, context) ? 'Float64' : 'Float32';
    },
    prepare: (args, context) => {
      const single = !wide(args, context);
      const distance = single ? cache.single ??= buildDistance(metric, true) : cache.double ??= buildDistance(metric, false);
      const round = single ? Math.fround : (value: number): number => value;
      const [lon1, lat1, lon2, lat2] = args.map((argument) => numberReader(argument.type)) as
        [(value: unknown) => number, (value: unknown) => number, (value: unknown) => number, (value: unknown) => number];
      return (values) => distance(round(lon1(values[0])), round(lat1(values[1])), round(lon2(values[2])), round(lat2(values[3])));
    },
  };
}

function ellipsesError(name: 'ILLEGAL_TYPE_OF_ARGUMENT' | 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH', message: string): ClickHouseError {
  return new ClickHouseError(name, message);
}

const pointInEllipses: ScalarFunction = {
  name: 'pointInEllipses',
  arguments: [0, Infinity],
  result: (args, context) => {
    if (args.length < 6 || args.length % 4 !== 2) {
      throw ellipsesError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Incorrect number of arguments of function ${context.name}. ` +
        'Must be 2 for your point plus 4 * N for ellipses (x_i, y_i, a_i, b_i)');
    }
    args.forEach(({ type, declaredType }, index) => {
      if (type === 'Float64') return;
      throw ellipsesError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${declaredType} of argument ${index + 1} of function ${context.name}. Must be Float64`);
    });
    return 'UInt8' as DataType;
  },
  prepare: (args, context) => {
    args.forEach((argument, index) => {
      if (index < 2 || argument.constant) return;
      throw ellipsesError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type Float64 of argument ${index + 1} of function ${context.name}. Must be const Float64`);
    });
    if (args[0]!.constant !== args[1]!.constant) {
      const shown = args.slice(0, 2).map((argument) => argument.constant ? 'Const(Float64)' : 'Float64').join(', ');
      throw ellipsesError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal types ${shown} of arguments 1, 2 of function ${context.name}. Both must be either const or vector`);
    }
    const ellipses = Float64Array.from(args.slice(2), (argument) => argument.value as number);
    return (values) => {
      const x = values[0] as number, y = values[1] as number;
      for (let index = 0; index < ellipses.length; index += 4) {
        const dx = x - ellipses[index]!, dy = y - ellipses[index + 1]!;
        const a = ellipses[index + 2]!, b = ellipses[index + 3]!;
        if (dx * dx / (a * a) + dy * dy / (b * b) <= 1) return 1;
      }
      return 0;
    };
  },
};

export const GEO_DISTANCE_FUNCTIONS: readonly ScalarFunction[] = [
  distanceFunction('greatCircleDistance', 'sphere'),
  distanceFunction('geoDistance', 'ellipsoid'),
  distanceFunction('greatCircleAngle', 'degrees'),
  pointInEllipses,
];

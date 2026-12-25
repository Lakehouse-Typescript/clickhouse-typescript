import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import { cos, powerThreeHalves, sin, tan } from './exact-math.js';
import { checkArguments, expectArgument, expectFloat, expectInteger, expectString, isNativeInteger } from './geo-support.js';
import { latinText } from './geo-values.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { bytesOf, integerType, isDecimal, isFloat, isStringLike, numberReader } from './support.js';

// The Universal Transverse Mercator projection with the series of J. P. Snyder, "Map Projections: A Working Manual"
// (US Geological Survey, 1987), equations 8-9 to 8-25, for the ellipsoid WGS 84.

const RADIANS = Math.PI / 180, DEGREES = 180 / Math.PI;
const RADIUS = 6378137;
const ECCENTRICITY = 0.0066943799901413165, SECOND_ECCENTRICITY = 0.006739496742276434;
const SCALE = 0.9996, FALSE_EASTING = 500_000, FALSE_NORTHING = 10_000_000;

/** Coefficients of the length of a meridian, and of the way back from the length to the latitude. */
const MERIDIAN = [0.9983242984527954, -0.002514607060518705, 2.6390465943376213e-6, -3.4180460865957878e-9] as const;
const FOOTPRINT = [0.002518826584390675, 3.7009490356204945e-6, 7.447813767503831e-9] as const;
const RECTIFYING_RADIUS = 6367449.145960817;

const BANDS = 'CDEFGHJKLMNPQRSTUVWX';

interface UtmPoint { readonly easting: number; readonly northing: number; readonly zone: number; readonly band: string }

const centralMeridian = (zone: number): number => (zone - 1) * 6 - 180 + 3;

/** The zone of a point, with the exceptions for Norway and Svalbard. */
function zoneAt(lon: number, lat: number): number {
  if (lat >= 72 && lat <= 84 && lon >= 0 && lon < 42) return lon < 9 ? 31 : lon < 21 ? 33 : lon < 33 ? 35 : 37;
  if (lat >= 56 && lat < 64 && lon >= 3 && lon < 12) return 32;
  return Math.max(0, Math.min(59, Math.floor((lon + 180) / 6))) + 1;
}

const bandAt = (lat: number): string => lat >= 72 ? 'X' : BANDS[Math.floor((lat + 80) * 0.125)]!;

function project(lon: number, lat: number, zone: number): UtmPoint {
  const phi = lat * RADIANS;
  const sine = sin(phi), cosine = cos(phi), tangent = tan(phi);
  const meridian = (phi * MERIDIAN[0] + sin(phi + phi) * MERIDIAN[1] + sin(phi * 4) * MERIDIAN[2] + sin(phi * 6) * MERIDIAN[3]) * RADIUS;
  const a = cosine * (lon * RADIANS - centralMeridian(zone) * RADIANS);
  const c = cosine * (cosine * SECOND_ECCENTRICITY);
  const t = tangent * tangent;
  const n = RADIUS / Math.sqrt(1 + sine * (sine * -ECCENTRICITY));
  const cubic = a * (a * (a * (c + (1 - t)))) / 6;
  const quintic = a * (a * (a * (a * (a * (5 + t * -18 + t * t + c * 72 - 58 * SECOND_ECCENTRICITY))))) / 120;
  const quartic = a * (a * (a * (a * (5 - t + c * 9 + c * (c * 4))))) / 24;
  const sextic = a * (a * (a * (a * (a * (a * (t * t + (t * -58 + 61) + c * 600 - 330 * SECOND_ECCENTRICITY)))))) / 720;
  const northing = (tangent * n * (a * a * 0.5 + quartic + sextic) + meridian) * SCALE;
  return {
    easting: n * SCALE * (quintic + (a + cubic)) + FALSE_EASTING,
    northing: lat < 0 ? northing + FALSE_NORTHING : northing,
    zone, band: bandAt(lat),
  };
}

function unproject(easting: number, northing: number, zone: number, isNorth: boolean): readonly [lon: number, lat: number] {
  const mu = (isNorth ? northing : northing - FALSE_NORTHING) / SCALE / RECTIFYING_RADIUS;
  const phi = mu + sin(mu + mu) * FOOTPRINT[0] + sin(mu * 4) * FOOTPRINT[1] + sin(mu * 6) * FOOTPRINT[2];
  const sine = sin(phi), cosine = cos(phi), tangent = tan(phi);
  const w = sine * (sine * -ECCENTRICITY) + 1;
  const n = RADIUS / Math.sqrt(w);
  const r = RADIUS * (1 - ECCENTRICITY) / powerThreeHalves(w);
  const d = (easting - FALSE_EASTING) / (n * SCALE);
  const t = tangent * tangent, c = cosine * (cosine * SECOND_ECCENTRICITY);
  const quartic = d * (d * (d * (d * (t * 3 + 5 + c * 10 - c * 4 * c - 9 * SECOND_ECCENTRICITY)))) / 24;
  const sextic = d * (d * (d * (d * (d * (d
    * (c * 298 + (t * 90 + 61) + t * (t * 45) - 252 * SECOND_ECCENTRICITY - c * (c * 3))))))) / 720;
  const lat = (phi - tangent * n / r * (d * d * 0.5 - quartic + sextic)) * DEGREES;
  const cubic = d * (d * (d * (c + (t + t + 1)))) / 6;
  const quintic = d * (d * (d * (d * (d * (5 - (c + c) + t * 28 - c * (c * 3) + 8 * SECOND_ECCENTRICITY + t * (t * 24)))))) / 120;
  return [(d - cubic + quintic) / cosine * DEGREES + centralMeridian(zone), lat];
}

function readPoint(values: readonly unknown[], name: string): readonly [lon: number, lat: number] {
  const [lon, lat] = values as readonly unknown[] as readonly [number, number];
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Arguments of function ${name} must be finite numbers`);
  }
  if (lon < -180 || lon > 180) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Longitude ${lon} is out of range [-180, 180] in function ${name}`);
  }
  if (lat < -80 || lat > 84) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Latitude ${lat} is out of the UTM domain [-80, 84] in function ${name}`);
  }
  return [lon, lat];
}

function readZone(value: unknown, name: string): number {
  const zone = Number(value);
  if (zone >= 1 && zone <= 60) return zone;
  throw new ClickHouseError('BAD_ARGUMENTS', `UTM zone ${String(value)} is out of range [1, 60] in function ${name}`);
}

function pointFunction(name: string, option: string, type: DataType, evaluate: (values: readonly unknown[], name: string) => unknown): ScalarFunction {
  return {
    name,
    arguments: [0, 255],
    result: (args, context) => {
      checkArguments(args, context, [expectFloat('longitude'), expectFloat('latitude')], [expectInteger(option)]);
      return type;
    },
    prepare: (_args, context) => (values) => evaluate(values, context.name),
  };
}

const geoToUTM = pointFunction('geoToUTM', 'zone',
  'Tuple(easting Float64, northing Float64, zone UInt8, band FixedString(1))' as DataType, (values, name) => {
    const [lon, lat] = readPoint(values, name);
    const zone = values.length > 2 ? readZone(values[2], name) : zoneAt(lon, lat);
    const point = project(lon, lat, zone);
    return [point.easting, point.northing, point.zone, point.band];
  });

/** The letters of the squares of 100 km. They start again after three zones, and the rows start later in every second zone. */
const COLUMN_SETS = ['STUVWXYZ', 'ABCDEFGH', 'JKLMNPQR'] as const;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ', ROWS = 'ABCDEFGHJKLMNPQRSTUV';
const SQUARE = 100_000;
const MAX_PRECISION = 5;

const rowShift = (zone: number): number => zone % 2 === 0 ? 5 : 0;

const geoToMGRS = pointFunction('geoToMGRS', 'precision', 'String', (values, name) => {
  const precision = Number(values[2] ?? MAX_PRECISION);
  const [lon, lat] = readPoint(values, name);
  if (precision < 0 || precision > MAX_PRECISION) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
      `Precision ${String(values[2])} is out of range [0, ${MAX_PRECISION}] in function ${name}`);
  }
  const { easting, northing, zone, band } = project(lon, lat, zoneAt(lon, lat));
  const column = COLUMN_SETS[zone % 3]![Math.floor(Math.floor(easting) / SQUARE) - 1]!;
  const row = ROWS[(Math.floor(Math.floor(northing) / SQUARE) + rowShift(zone)) % ROWS.length]!;
  const digits = (metres: number): string =>
    String(Math.floor(metres) % SQUARE).padStart(MAX_PRECISION, '0').slice(0, precision);
  return `${zone}${band}${column}${row}${digits(easting)}${digits(northing)}`;
});

/** The northing where each latitude band starts, rounded down to a square of 100 km. */
const BAND_STARTS: readonly number[] = [
  1_100_000, 2_000_000, 2_800_000, 3_700_000, 4_600_000, 5_500_000, 6_400_000, 7_300_000, 8_200_000, 9_100_000,
  0, 800_000, 1_700_000, 2_600_000, 3_500_000, 4_400_000, 5_300_000, 6_200_000, 7_000_000, 7_900_000,
];

/** Text with one character for each byte. Only ASCII letters change their case, and other bytes cannot appear in a valid string. */
function asciiUpperCase(value: unknown): string {
  return bytesOf(value).toString('latin1').replace(/\0+$/, '').replace(/[\x80-\xff]/g, '\ufffd').toUpperCase();
}

function decodeMGRS(value: unknown): readonly [lon: number, lat: number] {
  const shown = latinText(value).replace(/\0+$/, '');
  const text = asciiUpperCase(value).replace(/[ \t\n\v\f\r]/g, '');
  const invalid = (reason: string): ClickHouseError => new ClickHouseError('BAD_ARGUMENTS', `Invalid MGRS string '${shown}': ${reason}`);
  const zoneText = /^[0-9]*/.exec(text)![0];
  if (zoneText === '') throw invalid('missing zone number');
  if (zoneText.length > 2) throw invalid('zone designator must be one or two digits');
  const zone = Number(zoneText);
  if (zone < 1 || zone > 60) throw new ClickHouseError('BAD_ARGUMENTS', `Invalid MGRS zone number ${zone} in string '${shown}'`);
  if (text.length < zoneText.length + 3) throw invalid('too short');
  const [band, column, row] = text.slice(zoneText.length) as unknown as readonly [string, string, string];
  const bandIndex = BANDS.indexOf(band);
  if (bandIndex < 0) throw new ClickHouseError('BAD_ARGUMENTS', `Invalid MGRS latitude band '${band}' in string '${shown}'`);
  if (band === 'X' && (zone === 32 || zone === 34 || zone === 36)) {
    throw new ClickHouseError('BAD_ARGUMENTS', `MGRS zone ${zone} does not exist in the X band in string '${shown}'`);
  }
  if (!LETTERS.includes(column)) throw new ClickHouseError('BAD_ARGUMENTS', `Invalid MGRS 100km column letter '${column}'`);
  const columnIndex = COLUMN_SETS[zone % 3]!.indexOf(column);
  if (columnIndex < 0) {
    throw new ClickHouseError('BAD_ARGUMENTS', `MGRS 100km column letter '${column}' is out of range for the zone`);
  }
  const rowIndex = ROWS.indexOf(row);
  if (rowIndex < 0) throw new ClickHouseError('BAD_ARGUMENTS', `Invalid MGRS 100km row letter '${row}'`);
  const digits = text.slice(zoneText.length + 3);
  if (digits.length % 2 !== 0) throw invalid('odd number of location digits');
  if (digits.length > 2 * MAX_PRECISION) throw invalid('more than five digits per coordinate');
  if (/[^0-9]/.test(digits)) throw invalid('non-digit in location');

  const precision = digits.length / 2;
  const step = SQUARE / 10 ** precision;
  let northing = (rowIndex - rowShift(zone) + ROWS.length) % ROWS.length * SQUARE;
  while (northing < BAND_STARTS[bandIndex]!) northing += ROWS.length * SQUARE;
  // The result is the middle of the square that the string names.
  const [lon, lat] = unproject(
    (columnIndex + 1) * SQUARE + Number(digits.slice(0, precision)) * step + step / 2,
    northing + Number(digits.slice(precision)) * step + step / 2, zone, band >= 'N');
  const south = bandIndex * 8 - 80;
  if (lat < south - 1 || lat > (band === 'X' ? 85 : south + 8 + 1)) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `MGRS 100km square does not intersect latitude band '${band}' in string '${shown}'`);
  }
  return [lon, lat];
}

const LON_LAT = 'Tuple(longitude Float64, latitude Float64)' as DataType;

const MGRSToGeo: ScalarFunction = {
  name: 'MGRSToGeo',
  arguments: 1,
  result: (args, context) => {
    checkArguments(args, context, [expectString('mgrs')]);
    return LON_LAT;
  },
  prepare: () => ([value]) => decodeMGRS(value),
};

function hemisphereReader({ type }: FunctionArgument, { name }: FunctionContext): (value: unknown) => boolean {
  if (!isStringLike(type)) {
    return (value) => {
      const flag = Number(value);
      if (flag === 0 || flag === 1) return flag === 1;
      throw new ClickHouseError('BAD_ARGUMENTS', `Argument is_north of function ${name} must be 0 or 1, but got ${String(value)}`);
    };
  }
  return (value) => {
    const band = asciiUpperCase(value);
    if (band.length === 1 && BANDS.includes(band)) return band >= 'N';
    throw new ClickHouseError('BAD_ARGUMENTS', `The band argument of function ${name} must be a single MGRS latitude band letter ` +
      `in 'C'..'X' (excluding 'I' and 'O', case-insensitive), but got '${latinText(value).replace(/\0+$/, '')}'`);
  };
}

const isNumber = (type: DataType): boolean => isFloat(type) || isDecimal(type) || integerType(type) !== undefined;

const UTMToGeo: ScalarFunction = {
  name: 'UTMToGeo',
  arguments: 4,
  result: (args, context) => {
    checkArguments(args, context, [
      expectArgument('easting', 'Number', isNumber), expectArgument('northing', 'Number', isNumber), expectInteger('zone'),
      expectArgument('is_north', '(U)Int* (0 or 1) or String/FixedString (MGRS band letter)',
        (type) => type === 'Bool' || isNativeInteger(type) || isStringLike(type)),
    ]);
    return LON_LAT;
  },
  prepare: (args, context) => {
    const readEasting = numberReader(args[0]!.type), readNorthing = numberReader(args[1]!.type);
    const readHemisphere = hemisphereReader(args[3]!, context);
    return (values) => {
      const easting = readEasting(values[0]), northing = readNorthing(values[1]);
      if (!Number.isFinite(easting) || !Number.isFinite(northing)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Easting and northing arguments of function ${context.name} must be finite numbers`);
      }
      const zone = readZone(values[2], context.name);
      return unproject(easting, northing, zone, readHemisphere(values[3]));
    };
  },
};

export const GEO_PROJECTION_FUNCTIONS: readonly ScalarFunction[] = [geoToUTM, UTMToGeo, geoToMGRS, MGRSToGeo];

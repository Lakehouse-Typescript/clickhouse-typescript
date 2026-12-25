import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import { checkArguments, expectArgument, expectFloat, expectInteger, expectString, expectType } from './geo-support.js';
import type { FunctionContext, ScalarFunction } from './registry.js';
import { bytesOf } from './support.js';

const DIGITS = '0123456789bcdefghjkmnpqrstuvwxyz';
const DIGIT_VALUES = new Uint8Array(256).fill(31);
for (let index = 0; index < DIGITS.length; index += 1) DIGIT_VALUES[DIGITS.charCodeAt(index)] = index;
const MAX_LENGTH = 12;
const BITS_PER_DIGIT = 5;
const MAX_ITEMS = 10_000_000;

function lengthOf(precision: unknown): number {
  const length = Number(precision);
  return length < 1 || length > MAX_LENGTH ? MAX_LENGTH : length;
}

/** Digits take their bits from both coordinates in turn, beginning with the longitude. */
function encode(longitude: number, latitude: number, length: number): string {
  let west = -180, east = 180, south = -90, north = 90;
  let text = '', digit = 0;
  for (let bit = 1; bit <= length * BITS_PER_DIGIT; bit += 1) {
    if (bit % 2 === 1) {
      const middle = (west + east) / 2;
      if (longitude >= middle) { digit = digit << 1 | 1; west = middle; } else { digit <<= 1; east = middle; }
    } else {
      const middle = (south + north) / 2;
      if (latitude >= middle) { digit = digit << 1 | 1; south = middle; } else { digit <<= 1; north = middle; }
    }
    if (bit % BITS_PER_DIGIT === 0) { text += DIGITS[digit]!; digit = 0; }
  }
  return text;
}

function decode(bytes: Uint8Array): readonly [longitude: number, latitude: number] {
  let west = -180, east = 180, south = -90, north = 90;
  let isLongitude = true;
  for (let index = 0; index < bytes.length && index < MAX_LENGTH; index += 1) {
    const digit = DIGIT_VALUES[bytes[index]!]!;
    for (let bit = BITS_PER_DIGIT - 1; bit >= 0; bit -= 1) {
      const upper = (digit >> bit & 1) === 1;
      if (isLongitude) {
        if (upper) west = (west + east) / 2; else east = (west + east) / 2;
      } else if (upper) south = (south + north) / 2; else north = (south + north) / 2;
      isLongitude = !isLongitude;
    }
  }
  return [(west + east) / 2, (south + north) / 2];
}

const geohashEncode: ScalarFunction = {
  name: 'geohashEncode',
  arguments: [0, Infinity],
  result: (args, context) => {
    checkArguments(args, context, [expectFloat('longitude'), expectFloat('latitude')], [expectInteger('precision')]);
    return 'String';
  },
  prepare: () => (values) => encode(values[0] as number, values[1] as number, values.length > 2 ? lengthOf(values[2]) : MAX_LENGTH),
};

const geohashDecode: ScalarFunction = {
  name: 'geohashDecode',
  arguments: 1,
  result: (args, context) => {
    checkArguments(args, context, [expectString('encoded')]);
    return 'Tuple(longitude Float64, latitude Float64)' as DataType;
  },
  prepare: () => (values) => decode(bytesOf(values[0])),
};

function cellsInBox(values: readonly unknown[], context: FunctionContext): readonly string[] {
  const clamp = (value: unknown, limit: number): number => Math.min(Math.max(value as number, -limit), limit);
  const west = clamp(values[0], 180), south = clamp(values[1], 90);
  const east = clamp(values[2], 180), north = clamp(values[3], 90);
  if (!(west <= east && south <= north)) return [];
  const length = lengthOf(values[4]);
  const bits = length * BITS_PER_DIGIT;
  const width = 360 / 2 ** Math.ceil(bits / 2), height = 180 / 2 ** Math.floor(bits / 2);
  const firstLongitude = Math.floor(west / width) * width, firstLatitude = Math.floor(south / height) * height;
  const columns = Math.max(1, Math.trunc((Math.ceil(east / width) * width - firstLongitude) / width));
  const rows = Math.max(1, Math.trunc((Math.ceil(north / height) * height - firstLatitude) / height));
  if (columns * rows > MAX_ITEMS) {
    throw new ClickHouseError('TOO_LARGE_ARRAY_SIZE', `${context.name} would produce ${columns * rows} array elements, ` +
      `which is bigger than the allowed maximum of ${MAX_ITEMS}`);
  }
  const cells: string[] = [];
  for (let column = 0; column < columns; column += 1) {
    for (let row = 0; row < rows; row += 1) {
      cells.push(encode(firstLongitude + width * column, firstLatitude + height * row, length));
    }
  }
  return cells;
}

const geohashesInBox: ScalarFunction = {
  name: 'geohashesInBox',
  arguments: 5,
  result: (args, context) => {
    const coordinate = (name: string) =>
      expectArgument(name, 'Float32 or Float64', (type) => type === 'Float32' || type === 'Float64');
    // The first name has a typing error in ClickHouse.
    checkArguments(args, context, [
      coordinate('longitute_min'), coordinate('latitude_min'), coordinate('longitude_max'), coordinate('latitude_max'),
      expectType('precision', 'UInt8' as DataType),
    ]);
    const types = args.slice(0, 4).map((argument) => argument.type);
    if (types.some((type) => type !== types[0])) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type of argument of ${context.name} all coordinate ` +
        `arguments must have the same type, instead they are:${types.join(', ')}`);
    }
    return 'Array(String)' as DataType;
  },
  prepare: (_args, context) => (values) => cellsInBox(values, context),
};

export const GEO_HASH_FUNCTIONS: readonly ScalarFunction[] = [geohashEncode, geohashDecode, geohashesInBox];

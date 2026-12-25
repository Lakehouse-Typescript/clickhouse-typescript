import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { exactArcTangent, exactCubeRoot, exactSineCosine, fusedMultiplyAdd } from '../../storage/exact-math.js';
import {
  isLowCardinalityDataType, isTupleDataType, lowCardinalityElementDataType, tupleFields, type DataType,
} from '../../storage/types.js';
import type { ScalarFunction } from './registry.js';
import { integerType, isFloat, numberReader } from './support.js';

type Triple = [number, number, number];

const DEFAULT_GAMMA = 2.2;
/** Replaces a gamma of zero in the conversion to sRGB. */
const SMALLEST_GAMMA = 1e-6;
/** ClickHouse treats colours with less chroma as grey, without a hue. */
const GREY_CHROMA = 1e-6;
// ClickHouse has these rounded constants, which show in the last digits.
const DEGREES_PER_RADIAN = 57.2957795131;
const RADIANS_PER_DEGREE = 0.01745329251;

// The matrices are from Björn Ottosson's description of OKLab (https://bottosson.github.io/posts/oklab, public domain).

/** C semantics: 1 to any power is 1, also for NaN and infinity. */
const power = (base: number, exponent: number): number => base === 1 ? 1 : base ** exponent;

/** a x + b y + c z with the rounding of the fused instructions that ClickHouse is compiled to. */
function dot(a: number, x: number, b: number, y: number, c: number, z: number): number {
  return fusedMultiplyAdd(c, z, fusedMultiplyAdd(b, y, a * x));
}

function toLab(red: number, green: number, blue: number, gamma: number): Triple {
  const r = power(red / 255, gamma);
  const g = power(green / 255, gamma);
  const b = power(blue / 255, gamma);
  const l = exactCubeRoot(dot(0.4122214708, r, 0.5363325363, g, 0.0514459929, b));
  const m = exactCubeRoot(dot(0.2119034982, r, 0.6806995451, g, 0.1073969566, b));
  const s = exactCubeRoot(dot(0.0883024619, r, 0.2817188376, g, 0.6299787005, b));
  return [
    dot(0.2104542553, l, 0.7936177850, m, -0.0040720468, s),
    dot(1.9779984951, l, -2.4285922050, m, 0.45059370996, s),
    dot(0.0259040371, l, 0.7827717662, m, -0.8086757660, s),
  ];
}

const cube = (value: number): number => value * value * value;

function fromLab(lightness: number, a: number, b: number, gamma: number): Triple {
  const l = cube(dot(1, lightness, 0.3963377774, a, 0.2158037573, b));
  const m = cube(dot(1, lightness, -0.1055613458, a, -0.0638541728, b));
  const s = cube(dot(1, lightness, -0.0894841775, a, -1.2914855480, b));
  const inverse = 1 / (gamma === 0 ? SMALLEST_GAMMA : gamma);
  const channel = (value: number): number => power(value < 0 ? 0 : value > 1 ? 1 : value, inverse) * 255;
  return [
    channel(dot(4.0767416621, l, -3.3077115913, m, 0.2309699292, s)),
    channel(dot(-1.2684380046, l, 2.6097574011, m, -0.3413193965, s)),
    channel(dot(-0.0041960863, l, -0.7034186147, m, 1.7076147010, s)),
  ];
}

function toPolar([lightness, a, b]: Triple): Triple {
  const chroma = Math.sqrt(a * a + b * b);
  if (!(chroma >= GREY_CHROMA)) return [lightness, 0, 0];
  return [lightness, chroma, (exactArcTangent(b, a) * DEGREES_PER_RADIAN + 360) % 360];
}

function fromPolar(lightness: number, chroma: number, hue: number, gamma: number): Triple {
  const angle = hue * RADIANS_PER_DEGREE;
  const [sine, cosine] = exactSineCosine(angle);
  return fromLab(lightness, chroma * cosine, chroma * sine, gamma);
}

const plainType = (type: DataType): DataType => isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;

function isNumber(type: DataType): boolean {
  return integerType(type) !== undefined || isFloat(type) || !type.startsWith('Nullable') && decimalTypeInfo(type) !== undefined;
}

function colorFunction(name: string, convert: (x: number, y: number, z: number, gamma: number) => Triple): ScalarFunction {
  return {
    name,
    arguments: [0, Infinity],
    result(args, context) {
      const illegal = (message: string): ClickHouseError => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
      if (args.length < 1 || args.length > 2) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Function ${context.name} requires 1 or 2 arguments, ${args.length} provided`);
      }
      const { type } = args[0]!;
      if (!isTupleDataType(type)) throw illegal(`First argument for function ${context.name} must be a tuple`);
      const fields = tupleFields(type);
      if (fields.length !== 3) {
        throw illegal(`First argument of function ${context.name} must be a tuple of size 3, a tuple of size ${fields.length} ` +
          'was provided');
      }
      if (!fields.every((field) => isNumber(plainType(field.type)))) {
        throw illegal(`Tuple elements of first argument of function ${context.name} must be numbers`);
      }
      if (args.length === 2 && !isNumber(args[1]!.type)) {
        throw illegal(`Second argument of function ${context.name} must be a number`);
      }
      return 'Tuple(Float64, Float64, Float64)' as DataType;
    },
    prepare(args) {
      const [x, y, z] = tupleFields(args[0]!.type as string).map((field) => numberReader(plainType(field.type)));
      const readGamma = args[1] === undefined ? undefined : numberReader(args[1].type);
      return ([color, gamma]) => {
        const parts = color as unknown[];
        return convert(x!(parts[0]), y!(parts[1]), z!(parts[2]), readGamma === undefined ? DEFAULT_GAMMA : readGamma(gamma));
      };
    },
  };
}

export const COLOR_FUNCTIONS: readonly ScalarFunction[] = [
  colorFunction('colorSRGBToOKLAB', toLab),
  colorFunction('colorSRGBToOKLCH', (red, green, blue, gamma) => toPolar(toLab(red, green, blue, gamma))),
  colorFunction('colorOKLABToSRGB', fromLab),
  colorFunction('colorOKLCHToSRGB', fromPolar),
];

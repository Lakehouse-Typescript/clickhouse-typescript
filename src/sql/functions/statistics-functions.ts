import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { arrayElementDataType, isArrayDataType, type ArrayDataType, type DataType } from '../../storage/types.js';
import { normalProbability, normalQuantile } from '../normal-distribution.js';
import { realSpectrum } from '../real-fourier.js';
import { decomposeSeasonalTrend } from '../seasonal-trend.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { integerType, integerValue, isFloat, isNativeNumber, plainBigInt, plainNumber, textOf } from './support.js';
import { checkArguments, wrongArgumentCount, type ArgumentRule } from './typed-arguments.js';

const SAMPLE_SIZE = 'Tuple(minimum_sample_size Float64, detect_range_lower Float64, detect_range_upper Float64)' as DataType;
const Z_TEST = 'Tuple(z_statistic Float64, p_value Float64, confidence_interval_low Float64, confidence_interval_high Float64)' as DataType;

const isNativeFloat = (type: DataType): boolean => type === 'Float32' || type === 'Float64';
const isSampleNumber = (type: DataType): boolean => isNativeNumber(type) && type !== 'BFloat16';
const nativeNumber = (name: string): ArgumentRule => ({ name, expected: 'native numeric', accepts: isSampleNumber });
const float = (name: string): ArgumentRule => ({ name, expected: 'Float', accepts: isNativeFloat });

function requireCount(args: readonly FunctionArgument[], context: FunctionContext, count: number): void {
  if (args.length !== count) throw wrongArgumentCount(context, args.length, String(count));
}

/** The critical values of a test, or `undefined` when power, error rate and effect are not usable. */
function criticalValues(power: number, alpha: number, effect: number): readonly [alpha: number, beta: number] | undefined {
  if (!(power > 0 && power < 1 && alpha > 0 && alpha < 1 && effect > 0 && effect < Infinity)) return undefined;
  return [normalQuantile(1 - alpha / 2), normalQuantile(power)];
}

function proportionsTest(
  successesX: number, successesY: number, trialsX: number, trialsY: number, confidence: number, pooled: boolean,
): readonly number[] {
  const undefinedResult = [NaN, NaN, NaN, NaN];
  if (successesX === 0 || successesY === 0 || !(confidence >= 0 && confidence <= 1)) return undefinedResult;
  const x = successesX / trialsX;
  const y = successesY / trialsY;
  const difference = x - y;
  const separateError = Math.sqrt(x * (1 - x) / trialsX + y * (1 - y) / trialsY);
  const common = (successesX + successesY) / (trialsX + trialsY);
  const statistic = difference / (pooled ? Math.sqrt(common * (1 - common) * (1 / trialsX + 1 / trialsY)) : separateError);
  if (!Number.isFinite(statistic) || !(separateError > 0)) return undefinedResult;
  if (confidence === 1) {
    throw new ClickHouseError('STD_EXCEPTION', 'std::exception. Code: 1001, type: boost::wrapexcept<std::overflow_error>, ' +
      'e.what() = Error in function boost::math::erfc_inv<double>(double, double): Overflow Error');
  }
  const margin = -normalQuantile((1 - confidence) / 2) * separateError;
  return [statistic, 2 * (1 - normalProbability(Math.abs(statistic))), difference - margin, difference + margin];
}

function columnTypeName(type: DataType): string {
  if (isArrayDataType(type)) return `Array(${columnTypeName(arrayElementDataType(type))})`;
  return decimalTypeInfo(type)?.typeName ?? type;
}

const SERIES: ArgumentRule = { name: 'time_series', expected: 'Array', accepts: isArrayDataType };

/** Reads a series. The element type is only checked when there are rows, like in ClickHouse. */
function seriesReader(args: readonly FunctionArgument[], context: FunctionContext): (value: unknown) => number[] {
  const element = arrayElementDataType(args[0]!.type as ArrayDataType);
  const valid = isSampleNumber(element);
  return (value) => {
    if (!valid) {
      throw new ClickHouseError('ILLEGAL_COLUMN',
        `Illegal column ${columnTypeName(args[0]!.type)} of first argument of function ${context.name}`);
    }
    return (value as readonly unknown[]).map(plainNumber);
  };
}

function requireFourPoints(series: readonly number[], context: FunctionContext): void {
  if (series.length < 4) throw new ClickHouseError('BAD_ARGUMENTS', `At least four data points are needed for function ${context.name}`);
}

/** Sorts like the reference server, which leaves short series with NaN partly unsorted. */
function sortSeries(series: readonly number[]): number[] {
  const sorted = [...series];
  if (sorted.length >= 24) return sorted.sort((a, b) => Number.isNaN(a) ? 1 : Number.isNaN(b) ? -1 : a - b);
  for (let index = 1; index < sorted.length; index++) {
    const value = sorted[index]!;
    let target = index;
    for (; target > 0 && value < sorted[target - 1]!; target--) sorted[target] = sorted[target - 1]!;
    sorted[target] = value;
  }
  return sorted;
}

function percentile(sorted: readonly number[], level: number): number {
  const position = sorted.length * level;
  const index = Math.floor(position);
  return index === position ? (sorted[index - 1]! + sorted[index]!) / 2 : sorted[index]!;
}

function tukeyScores(series: readonly number[], low: number, high: number, factor: number): number[] {
  const sorted = sortSeries(series);
  const first = percentile(sorted, low);
  const third = percentile(sorted, high);
  const fence = factor * (third - first);
  const lower = first - fence;
  const upper = third + fence;
  return series.map((value) => {
    const below = value - lower;
    const above = value - upper;
    return (below > 0 ? 0 : below) + (above < 0 ? 0 : above) + 0;
  });
}

function dominantPeriod(series: readonly number[]): number {
  if (series.length < 4) return NaN;
  const bins = (series.length - 1) >> 1;
  const spectrum = realSpectrum(series);
  let strongest = 0;
  let magnitude = 0;
  for (let index = 1; index < bins; index++) {
    if (spectrum[index - 1]! > magnitude) {
      magnitude = spectrum[index - 1]!;
      strongest = index;
    }
  }
  return strongest === 0 ? 0 : Math.round(1 / (strongest * (0.5 / (bins - 1))));
}

const POWER_FUNCTIONS: readonly ScalarFunction[] = [
  {
    name: 'minSampleSizeContinuous',
    arguments: [0, Infinity],
    nulls: 'custom',
    constants: [2, 3, 4],
    result: (args, context) => {
      requireCount(args, context, 5);
      checkArguments(args, context, ['baseline', 'sigma', 'mde', 'power', 'alpha'].map(nativeNumber));
      return SAMPLE_SIZE;
    },
    prepare: (args) => {
      const [effect, power, alpha] = [args[2]!, args[3]!, args[4]!].map((argument) => plainNumber(argument.value)) as [number, number, number];
      const critical = criticalValues(power, alpha, effect);
      return ([baselineValue, sigmaValue]) => {
        const baseline = plainNumber(baselineValue);
        const sigma = plainNumber(sigmaValue);
        if (critical === undefined || effect >= 1 || !Number.isFinite(baseline) || !Number.isFinite(sigma)) return [NaN, NaN, NaN];
        const total = critical[0] + critical[1];
        const difference = baseline * effect;
        return [2 * (sigma * sigma) * (total * total) / (difference * difference), baseline - difference, baseline + difference];
      };
    },
  },
  {
    name: 'minSampleSizeConversion',
    arguments: [0, Infinity],
    nulls: 'custom',
    constants: [1, 2, 3],
    result: (args, context) => {
      requireCount(args, context, 4);
      checkArguments(args, context, ['p1', 'mde', 'power', 'alpha'].map(float));
      return SAMPLE_SIZE;
    },
    prepare: (args) => {
      const [effect, power, alpha] = [args[1]!, args[2]!, args[3]!].map((argument) => plainNumber(argument.value)) as [number, number, number];
      const critical = criticalValues(power, alpha, effect);
      return ([value]) => {
        const first = plainNumber(value);
        if (critical === undefined || !Number.isFinite(first)) return [NaN, NaN, NaN];
        const second = first + effect;
        const average = (first + second) / 2;
        const numerator = critical[0] * Math.sqrt(2 * average * (1 - average)) +
          critical[1] * Math.sqrt(first * (1 - first) + second * (1 - second));
        return [numerator * numerator / (effect * effect), first - effect, first + effect];
      };
    },
  },
  {
    name: 'proportionsZTest',
    arguments: [0, Infinity],
    nulls: 'custom',
    result: (args, context) => {
      requireCount(args, context, 6);
      args.slice(0, 4).forEach(({ type }, index) => {
        if (integerType(type)?.signed === false) return;
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `The ${index + 1}th Argument of function ${context.name} must be an unsigned integer`);
      });
      if (!isFloat(args[4]!.type)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `The fifth argument ${args[4]!.declaredType} of function ${context.name} should be a float,`);
      }
      if (args[5]!.type !== 'String' || !args[5]!.constant) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `The sixth argument ${args[5]!.declaredType} of function ${context.name} should be a constant string`);
      }
      return Z_TEST;
    },
    prepare: (args, context) => {
      const pool = textOf(args[5]!.value);
      return (values) => {
        if (pool !== 'pooled' && pool !== 'unpooled') {
          throw new ClickHouseError('BAD_ARGUMENTS',
            `The sixth argument ${args[5]!.declaredType} of function ${context.name} must be equal to \`pooled\` or \`unpooled\``);
        }
        const [successesX, successesY, trialsX, trialsY, confidence] = values.slice(0, 5).map(plainNumber) as [number, number, number, number, number];
        return proportionsTest(successesX, successesY, trialsX, trialsY, confidence, pool === 'pooled');
      };
    },
  },
];

const SERIES_FUNCTIONS: readonly ScalarFunction[] = [
  {
    name: 'seriesDecomposeSTL',
    arguments: [0, Infinity],
    result: (args, context) => {
      requireCount(args, context, 2);
      checkArguments(args, context, [SERIES, {
        name: 'period',
        expected: 'Unsigned Integer',
        accepts: (type) => {
          const layout = integerType(type);
          return layout !== undefined && !layout.signed && layout.bits <= 64;
        },
      }]);
      return 'Array(Array(Float32))' as DataType;
    },
    prepare: (args, context) => {
      const read = seriesReader(args, context);
      return ([value, periodValue]) => {
        const series = read(value);
        const period = plainNumber(periodValue);
        requireFourPoints(series, context);
        if (series.length < 2 * period) {
          throw new ClickHouseError('BAD_ARGUMENTS',
            `The series should have data of at least two period lengths for function ${context.name}`);
        }
        const { seasonal, trend, remainder } = decomposeSeasonalTrend(series, period);
        return [seasonal, trend, remainder, seasonal.map((season, index) => season + trend[index]!)].map((part) => Array.from(part));
      };
    },
  },
  {
    name: 'seriesOutliersDetectTukey',
    arguments: [0, Infinity],
    result: (args, context) => {
      if (args.length !== 1 && args.length !== 4) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Function ${context.name} needs either 1 or 4 arguments; passed ${args.length}`);
      }
      const level = (name: string): ArgumentRule => ({ name, expected: 'Number', accepts: isNativeFloat, constant: 'unmentioned' });
      checkArguments(args, context, [SERIES], [level('min_percentile'), level('max_percentile'),
        { name: 'k', expected: 'Number', accepts: isSampleNumber, constant: 'unmentioned' }]);
      return 'Array(Float64)' as DataType;
    },
    prepare: (args, context) => {
      const read = seriesReader(args, context);
      const [low, high, factor] = args.length === 1 ? [0.25, 0.75, 1.5] :
        args.slice(1).map((argument) => plainNumber(argument.value)) as [number, number, number];
      const outside = (position: string, minimum: number, value: number): void => {
        if (value >= minimum && value <= 0.98) return;
        throw new ClickHouseError('BAD_ARGUMENTS', `The ${position} argument of function ${context.name} must be in range [0.02, 0.98]`);
      };
      return ([value]) => {
        outside('second', 0.02, low);
        outside('third', low, high);
        if (!(factor >= 0 && factor < Infinity)) {
          throw new ClickHouseError('BAD_ARGUMENTS', `The fourth argument of function ${context.name} must be a non-negative number`);
        }
        const series = read(value);
        requireFourPoints(series, context);
        return tukeyScores(series, low, high, factor);
      };
    },
  },
  {
    name: 'seriesPeriodDetectFFT',
    arguments: [0, Infinity],
    result: (args, context) => {
      requireCount(args, context, 1);
      checkArguments(args, context, [SERIES]);
      return 'Float64';
    },
    prepare: (args, context) => {
      const read = seriesReader(args, context);
      return ([value]) => dominantPeriod(read(value));
    },
  },
];

const CENTROIDS_ERROR = 'must be a constant array of float arrays (the centroids) or a constant String (a dictionary name)';

function requireFinite(vector: readonly number[], label: string, context: FunctionContext): void {
  if (vector.every(Number.isFinite)) return;
  throw new ClickHouseError('INCORRECT_DATA', `${context.name}: ${label} must not contain non-finite values (NaN or Inf)`);
}

function readCentroids(value: unknown, context: FunctionContext): number[][] {
  const centroids = (value as readonly (readonly unknown[])[]).map((vector) => vector.map((element) => Math.fround(plainNumber(element))));
  if (centroids.length === 0) throw new ClickHouseError('BAD_ARGUMENTS', `${context.name}: centroids array is empty`);
  const dimensions = centroids[0]!.length;
  if (dimensions === 0) throw new ClickHouseError('BAD_ARGUMENTS', `${context.name}: centroids have zero dimension`);
  centroids.forEach((vector, index) => {
    if (vector.length !== dimensions) {
      throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH',
        `${context.name}: centroid ${index} has ${vector.length} dimensions, expected ${dimensions}`);
    }
    requireFinite(vector, `centroid ${index}`, context);
  });
  return centroids;
}

const ASSIGN_CENTROID: ScalarFunction = {
  name: 'assignCentroid',
  arguments: 2,
  constants: [1],
  result: (args, context) => {
    const isFloatArray = (type: DataType): boolean => isArrayDataType(type) && isFloat(arrayElementDataType(type));
    if (!isFloatArray(args[0]!.type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `First argument of ${context.name} must be an array of floats`);
    }
    const { type } = args[1]!;
    if (type !== 'String' && !(isArrayDataType(type) && isFloatArray(arrayElementDataType(type)))) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Second argument of ${context.name} ${CENTROIDS_ERROR}`);
    }
    return 'UInt32';
  },
  prepare: (args, context) => {
    if (args[1]!.type === 'String') {
      throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${context.name} does not support centroids from a dictionary`);
    }
    let centroids: number[][] | undefined;
    return ([value]) => {
      centroids ??= readCentroids(args[1]!.value, context);
      const vector = (value as readonly unknown[]).map((element) => Math.fround(plainNumber(element)));
      if (vector.length !== centroids[0]!.length) {
        throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH',
          `${context.name}: input vector has ${vector.length} dimensions but centroids have ${centroids[0]!.length}`);
      }
      requireFinite(vector, 'input vector', context);
      let nearest = 0;
      let smallest = Infinity;
      centroids.forEach((centroid, index) => {
        let distance = 0;
        for (let position = 0; position < vector.length; position++) {
          const difference = Math.fround(vector[position]! - centroid[position]!);
          distance = Math.fround(distance + difference * difference);
        }
        if (distance >= smallest) return;
        smallest = distance;
        nearest = index;
      });
      return nearest;
    };
  },
};

const DIVIDE_INTEGERS: ScalarFunction = {
  name: '__divideIntegers',
  arguments: 2,
  result: (args) => {
    const [dividend, divisor] = args.map(({ type }) => integerType(type));
    if (dividend === undefined || divisor === undefined) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'Exact integer division requires two integer arguments');
    }
    return `${dividend.signed || divisor.signed ? 'Int' : 'UInt'}${dividend.bits}` as DataType;
  },
  prepare: (_args, _context, result) => {
    const { signed, bits } = integerType(result)!;
    const limit = 1n << BigInt(signed ? bits - 1 : bits);
    return ([dividend, divisor]) => {
      const by = plainBigInt(divisor);
      if (by === 0n) throw new ClickHouseError('ILLEGAL_DIVISION', 'Division by zero');
      const quotient = plainBigInt(dividend) / by;
      if (quotient >= limit || quotient < (signed ? -limit : 0n)) {
        throw new ClickHouseError('ILLEGAL_DIVISION', 'Integer division result is out of range');
      }
      return integerValue(quotient, result);
    };
  },
};

export const STATISTICS_FUNCTIONS: readonly ScalarFunction[] = [
  ...POWER_FUNCTIONS, ...SERIES_FUNCTIONS, ASSIGN_CENTROID, DIVIDE_INTEGERS,
];

import { ClickHouseError } from '../../error-definitions.js';
import { fisherCdf, normalCdf, normalQuantile, studentQuantile, studentTail } from '../distributions.js';
import type { AggregateCall, AggregateDefinition, AggregateImplementation } from './registry.js';
import { secondSampleReader } from './sample-tests.js';
import {
  badArguments, floatReader, integerLayout, isNativeInteger, isNumberType, requireArguments, requirePlainCall, toNumber,
  wrongArgumentCount,
} from './support.js';
import type { AggregateFunctionParameter } from '../types.js';

/** The state of the tests: sums that ClickHouse stores as Float64 values. */
type Sums = Float64Array;

function sumFunctions(size: number): Pick<AggregateImplementation<Sums>, 'create' | 'merge' | 'write' | 'read'> {
  return {
    create: () => new Float64Array(size),
    merge: (state, other) => { for (let index = 0; index < size; index += 1) state[index]! += other[index]!; },
    write: (state, out) => { for (const sum of state) out.f64(sum); },
    read: (input) => {
      input.expect(size * 8);
      return Float64Array.from({ length: size }, () => input.f64());
    },
  };
}

function requireNumbers(call: AggregateCall): void {
  if (!call.types.every(isNumberType)) throw badArguments(`Aggregate function ${call.name} only supports numerical types`);
}

export function fieldTypeName(value: AggregateFunctionParameter): string {
  if (typeof value === 'number') return 'Float64';
  if (value === null) return 'Null';
  if (typeof value === 'bigint') return value < 0n ? 'Int64' : 'UInt64';
  if (typeof value === 'boolean') return 'Bool';
  if (typeof value === 'string' || value instanceof Uint8Array) return 'String';
  if (Array.isArray(value)) return 'Array';
  return typeof value === 'object' && 'width' in value ? `Decimal${value.width}` : 'Tuple';
}

/** ClickHouse reads some parameters without conversion: they have to be Float64 literals. */
export function float64Parameter(value: AggregateFunctionParameter): number {
  if (typeof value === 'number') return value;
  throw new ClickHouseError('BAD_GET', `Bad get: has ${fieldTypeName(value)}, requested Float64`);
}

function checkConfidence(call: AggregateCall, level: number): number {
  if (level > 0 && level < 1) return level;
  throw badArguments(`Confidence level parameter must be between 0 and 1 in aggregate function ${call.name}`);
}

function confidenceParameter(call: AggregateCall): number | undefined {
  if (call.parameters.length > 1) throw wrongArgumentCount(`Aggregate function ${call.name} requires zero or one parameter`);
  return call.parameters.length === 0 ? undefined : checkConfidence(call, float64Parameter(call.parameters[0]!));
}

const TEST_RESULT = 'Tuple(t_statistic Float64, p_value Float64)';
const INTERVAL_RESULT = 'Tuple(t_statistic Float64, p_value Float64, confidence_interval_low Float64, confidence_interval_high Float64)';

interface Estimate {
  readonly statistic: number;
  readonly freedom: number;
  /** The center and the standard error of the confidence interval. */
  readonly center: number;
  readonly error: number;
}

function testResult({ statistic, freedom, center, error }: Estimate, confidence: number | undefined): number[] {
  const result = [statistic, Math.min(1, 2 * studentTail(statistic, freedom))];
  if (confidence !== undefined) {
    const width = studentQuantile((1 - confidence) / 2, freedom) * error;
    result.push(center - width, center + width);
  }
  return result;
}

const spread = (count: number, sum: number, squares: number, mean: number): number => squares + count * mean * mean - 2 * mean * sum;

function studentEstimate([nx, ny, x1, y1, x2, y2]: readonly number[]): Estimate | undefined {
  if (!(nx! > 0 && ny! > 0 && nx! + ny! > 2)) return undefined;
  const meanX = x1! / nx!;
  const meanY = y1! / ny!;
  const freedom = nx! + ny! - 2;
  const spreadX = spread(nx!, x1!, x2!, meanX);
  const spreadY = spread(ny!, y1!, y2!, meanY);
  const variance = (spreadX + spreadY) / freedom;
  const result = estimate(meanX, meanY, Math.sqrt(variance * (1 / nx! + 1 / ny!)), freedom);
  // ClickHouse takes the error of the interval from the separate variances, like Welch's test.
  return result && { ...result, error: Math.sqrt(spreadX / (nx! - 1) / nx! + spreadY / (ny! - 1) / ny!) };
}

function welchEstimate([nx, ny, x1, y1, x2, y2]: readonly number[]): Estimate | undefined {
  if (!(nx! > 1 && ny! > 1)) return undefined;
  const meanX = x1! / nx!;
  const meanY = y1! / ny!;
  const varianceX = spread(nx!, x1!, x2!, meanX) / (nx! - 1);
  const varianceY = spread(ny!, y1!, y2!, meanY) / (ny! - 1);
  const total = varianceX / nx! + varianceY / ny!;
  const freedom = total * total /
    (varianceX * varianceX / (nx! * nx! * (nx! - 1)) + varianceY * varianceY / (ny! * ny! * (ny! - 1)));
  return estimate(meanX, meanY, Math.sqrt(total), freedom);
}

/** No estimate for samples whose spread is only a rounding error. */
function estimate(meanX: number, meanY: number, error: number, freedom: number): Estimate | undefined {
  if (error < 10 * Number.EPSILON * Math.max(Math.abs(meanX), Math.abs(meanY))) return undefined;
  const statistic = (meanX - meanY) / error;
  return Number.isFinite(statistic) ? { statistic, freedom, center: meanX - meanY, error } : undefined;
}

function twoSampleTest(name: string, compute: (state: readonly number[]) => Estimate | undefined): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<Sums> => {
      requireArguments(call, 2);
      const confidence = confidenceParameter(call);
      requireNumbers(call);
      const read = floatReader(call.types[0]!);
      const second = secondSampleReader(call.types[1]!);
      return {
        ...sumFunctions(6),
        resultType: confidence === undefined ? TEST_RESULT : INTERVAL_RESULT,
        add: (state, values) => {
          const offset = second(values[1]) ? 1 : 0;
          const value = read(values[0]);
          state[offset]! += 1;
          state[2 + offset]! += value;
          state[4 + offset]! += value * value;
        },
        finalize: (state) => {
          const result = compute([...state]);
          return result === undefined ? new Array<number>(confidence === undefined ? 2 : 4).fill(NaN) : testResult(result, confidence);
        },
      };
    },
  };
}

const studentTTestOneSample: AggregateDefinition = {
  name: 'studentTTestOneSample',
  resolve: (call): AggregateImplementation<Sums> => {
    const confidence = confidenceParameter(call);
    if (call.types.length !== 2) {
      throw badArguments(`Aggregate function ${call.name} requires two arguments: sample_data and population_mean`);
    }
    requireNumbers(call);
    const read = floatReader(call.types[0]!);
    const readMean = floatReader(call.types[1]!);
    return {
      ...sumFunctions(4),
      resultType: confidence === undefined ? TEST_RESULT : INTERVAL_RESULT,
      add: (state, values) => {
        const value = read(values[0]);
        if (state[0] === 0) state[3] = readMean(values[1]);
        state[0]! += 1;
        state[1]! += value;
        state[2]! += value * value;
      },
      // ClickHouse does not merge the population mean, so it is 0 after a merge into a new state.
      merge: (state, other) => {
        for (let index = 0; index < 3; index += 1) state[index]! += other[index]!;
      },
      finalize: ([count, sum, squares, population]) => {
        const size = confidence === undefined ? 2 : 4;
        if (!(count! > 1)) return new Array<number>(size).fill(NaN);
        const mean = sum! / count!;
        const variance = spread(count!, sum!, squares!, mean) / (count! - 1);
        const error = Math.sqrt(variance / count!);
        const result = estimate(mean, population!, error, count! - 1);
        return result === undefined ? new Array<number>(size).fill(NaN) : testResult({ ...result, center: mean }, confidence);
      },
    };
  },
};

const meanZTest: AggregateDefinition = {
  name: 'meanZTest',
  resolve: (call): AggregateImplementation<Sums> => {
    requireArguments(call, 2);
    if (call.parameters.length !== 3) throw wrongArgumentCount(`Aggregate function ${call.name} requires three parameter`);
    requireNumbers(call);
    const [varianceX, varianceY, confidence] = call.parameters.map(float64Parameter) as [number, number, number];
    if (![varianceX, varianceY, confidence].every(Number.isFinite)) {
      throw badArguments(`Aggregate function ${call.name} requires finite parameter values`);
    }
    if (varianceX < 0 || varianceY < 0) {
      throw badArguments(`Population variance parameters must be larger than or equal to zero in aggregate function ${call.name}`);
    }
    checkConfidence(call, confidence);
    const quantile = normalQuantile((1 - confidence) / 2);
    const read = floatReader(call.types[0]!);
    const second = secondSampleReader(call.types[1]!);
    return {
      ...sumFunctions(4),
      resultType: 'Tuple(z_statistic Float64, p_value Float64, confidence_interval_low Float64, confidence_interval_high Float64)',
      add: (state, values) => {
        const offset = second(values[1]) ? 1 : 0;
        state[offset]! += 1;
        state[2 + offset]! += read(values[0]);
      },
      finalize: ([nx, ny, x, y]) => {
        const difference = x! / nx! - y! / ny!;
        const error = Math.sqrt(varianceX / nx! + varianceY / ny!);
        const statistic = difference / error;
        if (!Number.isFinite(statistic)) return [NaN, 0, difference - quantile * error, difference + quantile * error];
        return [statistic, 2 * normalCdf(-Math.abs(statistic)), difference - quantile * error, difference + quantile * error];
      },
    };
  },
};

interface VarianceGroups {
  readonly sums: number[];
  readonly squares: number[];
  readonly counts: number[];
}

const MAX_GROUPS = 1_048_576;

const analysisOfVariance: AggregateDefinition = {
  name: 'analysisOfVariance',
  caseInsensitive: true,
  resolve: (call): AggregateImplementation<VarianceGroups> => {
    requirePlainCall(call, 2);
    if (!isNumberType(call.types[0]!)) throw badArguments(`Aggregate function ${call.name} only supports numerical argument types`);
    if (!isNativeInteger(call.types[1]!) || integerLayout(call.types[1]!)!.signed) {
      throw badArguments(`Second argument of aggregate function ${call.name} should be a native unsigned integer`);
    }
    const read = floatReader(call.types[0]!);
    const grow = ({ sums, squares, counts }: VarianceGroups, size: number): void => {
      if (size > MAX_GROUPS) {
        throw badArguments(`Too many groups for analysis of variance (should be no more than ${MAX_GROUPS}, got ${size})`);
      }
      while (sums.length < size) {
        sums.push(0);
        squares.push(0);
        counts.push(0);
      }
    };
    return {
      resultType: 'Tuple(f_statistic Float64, p_value Float64)',
      create: () => ({ sums: [], squares: [], counts: [] }),
      add: (state, values) => {
        const group = toNumber(values[1]);
        const value = read(values[0]);
        if (group >= state.sums.length) grow(state, group + 1);
        state.sums[group]! += value;
        state.squares[group]! += value * value;
        state.counts[group]! += 1;
      },
      merge: (state, other) => {
        grow(state, other.sums.length);
        for (let index = 0; index < other.sums.length; index += 1) {
          state.sums[index]! += other.sums[index]!;
          state.squares[index]! += other.squares[index]!;
          state.counts[index]! += other.counts[index]!;
        }
      },
      write: ({ sums, squares, counts }, out) => {
        for (const list of [sums, squares]) {
          out.varuint(list.length);
          for (const value of list) out.f64(value);
        }
        out.varuint(counts.length);
        for (const count of counts) out.u64(count);
      },
      read: (input) => {
        const list = (value: () => number): number[] => {
          const size = input.size();
          input.expect(size * 8);
          return Array.from({ length: size }, value);
        };
        return { sums: list(() => input.f64()), squares: list(() => input.f64()), counts: list(() => Number(input.u64())) };
      },
      finalize: varianceResult,
    };
  },
};

function varianceResult({ sums, squares, counts }: VarianceGroups): number[] {
  const groups = sums.length;
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (groups === 1) throw badArguments('There should be more than one group to calculate f-statistics');
  if (groups === total) throw badArguments('There is only one observation in each group');
  const empty = counts.indexOf(0);
  if (empty >= 0) throw badArguments(`There is no observations for group ${empty}`);
  const mean = sums.reduce((sum, value) => sum + value, 0) / total;
  let between = 0;
  let within = 0;
  for (let index = 0; index < groups; index += 1) {
    const count = counts[index]!;
    const groupMean = sums[index]! / count;
    between += count * (groupMean - mean) * (groupMean - mean);
    within += squares[index]! + count * groupMean * groupMean - 2 * groupMean * sums[index]!;
  }
  const statistic = between * (total - groups) / (within * (groups - 1));
  return Number.isFinite(statistic) ? [statistic, 1 - fisherCdf(statistic, groups - 1, total - groups)] : [NaN, NaN];
}

export const meanTestAggregates: readonly AggregateDefinition[] = [
  twoSampleTest('studentTTest', studentEstimate), twoSampleTest('welchTTest', welchEstimate), studentTTestOneSample, meanZTest, analysisOfVariance,
];

import { ClickHouseError } from '../../error-definitions.js';
import { exactExp, exactLog, normalCdf } from '../distributions.js';
import type { AggregateCall, AggregateDefinition, AggregateImplementation } from './registry.js';
import type { StateReader, StateWriter } from './stream.js';
import {
  floatReader, illegalArgument, isNumberType, requireArguments, requireNoParameters, wrongArgumentCount,
} from './support.js';
import type { DataType } from '../types.js';

/** Two samples that stay in the state, because the tests need the ranks of all values. */
interface Samples {
  x: number[];
  y: number[];
}

type SampleFunctions = Pick<AggregateImplementation<Samples>, 'create' | 'merge' | 'write' | 'read'>;

function append(target: number[], source: readonly number[]): void {
  for (const value of source) target.push(value);
}

const sampleState: SampleFunctions = {
  create: () => ({ x: [], y: [] }),
  merge: (state, other) => {
    append(state.x, other.x);
    append(state.y, other.y);
  },
  write: ({ x, y }: Samples, out: StateWriter) => {
    out.varuint(x.length);
    out.varuint(y.length);
    for (const value of x) out.f64(value);
    for (const value of y) out.f64(value);
  },
  read: (input: StateReader) => {
    const sizeX = input.size();
    const sizeY = input.size();
    input.expect((sizeX + sizeY) * 8);
    return { x: Array.from({ length: sizeX }, () => input.f64()), y: Array.from({ length: sizeY }, () => input.f64()) };
  },
};

function requireNumbers(call: AggregateCall): void {
  if (!call.types.every(isNumberType)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Aggregate function ${call.name} only supports numerical types`);
  }
}

/** Reads the sample index of a row: any number that is not 0 after truncation selects the second sample. */
export function secondSampleReader(type: DataType): (value: unknown) => boolean {
  if (type.includes('Decimal')) {
    const width = /Decimal(\d*)/.exec(type)![1] || '32';
    return () => { throw new ClickHouseError('NOT_IMPLEMENTED', `Method getUInt is not supported for Decimal${width}`); };
  }
  const read = floatReader(type);
  return (value) => Math.trunc(read(value)) !== 0;
}

function addSample(call: AggregateCall): (state: Samples, values: readonly unknown[]) => void {
  const read = floatReader(call.types[0]!);
  const second = secondSampleReader(call.types[1]!);
  return (state, values) => { (second(values[1]) ? state.y : state.x).push(read(values[0])); };
}

/** Average ranks, and the correction of the variance for ties. */
function ranks(values: readonly number[]): { readonly ranks: Float64Array; readonly correction: number } {
  const size = values.length;
  const order = Array.from({ length: size }, (_, index) => index).sort((a, b) => values[a]! - values[b]!);
  const result = new Float64Array(size);
  let ties = 0;
  for (let left = 0; left < size;) {
    let right = left + 1;
    while (right < size && values[order[left]!] === values[order[right]!]) right += 1;
    const equal = right - left;
    ties += equal ** 3 - equal;
    for (let index = left; index < right; index += 1) result[order[index]!] = (left + right + 1) / 2;
    left = right;
  }
  return { ranks: result, correction: 1 - ties / (size ** 3 - size) };
}

const rankCorr: AggregateDefinition = {
  name: 'rankCorr',
  resolve: (call): AggregateImplementation<Samples> => {
    requireArguments(call, 2);
    requireNoParameters(call);
    requireNumbers(call);
    const readX = floatReader(call.types[0]!);
    const readY = floatReader(call.types[1]!);
    return {
      ...sampleState,
      resultType: 'Float64',
      add: (state, values) => {
        state.x.push(readX(values[0]));
        state.y.push(readY(values[1]));
      },
      finalize: ({ x, y }) => {
        if (x.some(Number.isNaN) || y.some(Number.isNaN)) return NaN;
        const size = x.length;
        const ranksX = ranks(x).ranks;
        const ranksY = ranks(y).ranks;
        let sum = 0;
        for (let index = 0; index < size; index += 1) sum += (ranksX[index]! - ranksY[index]!) ** 2;
        return 1 - sum * 6 / (size * (size * size - 1));
      },
    };
  },
};

type Alternative = 'two-sided' | 'less' | 'greater';

function emptySamples(call: AggregateCall): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS', `Aggregate function ${call.name} require both samples to be non empty`);
}

function alternativeParameter(call: AggregateCall, order: string): Alternative {
  const value = call.parameters[0];
  if (value === undefined) return 'two-sided';
  if (typeof value !== 'string') throw illegalArgument(`Aggregate function ${call.name} require first parameter to be a String`);
  if (value === 'two-sided' || value === 'less' || value === 'greater') return value;
  throw new ClickHouseError('BAD_ARGUMENTS', `Unknown parameter in aggregate function ${call.name}. It must be one of: ${order}`);
}

const mannWhitneyUTest: AggregateDefinition = {
  name: 'mannWhitneyUTest',
  resolve: (call): AggregateImplementation<Samples> => {
    requireArguments(call, 2);
    requireNumbers(call);
    if (call.parameters.length > 2) {
      throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION', `Aggregate function ${call.name} require two parameter or less`);
    }
    const alternative = alternativeParameter(call, "'two-sided', 'less', 'greater'");
    const second = call.parameters[1];
    if (second !== undefined && typeof second !== 'boolean' && !(typeof second === 'bigint' && second >= 0n)) {
      throw illegalArgument(`Aggregate function ${call.name} require second parameter to be a UInt64`);
    }
    const continuity = second === undefined || second === true || typeof second === 'bigint' && second !== 0n;
    return {
      ...sampleState,
      resultType: 'Tuple(u_statistic Float64, p_value Float64)',
      add: addSample(call),
      finalize: ({ x, y }) => {
        if (x.length === 0 || y.length === 0) throw emptySamples(call);
        const values = [...x, ...y];
        if (values.some(Number.isNaN)) return [NaN, NaN];
        const { ranks: positions, correction } = ranks(values);
        const n1 = x.length;
        const n2 = y.length;
        let rankSum = 0;
        for (let index = 0; index < n1; index += 1) rankSum += positions[index]!;
        const u1 = n1 * n2 + n1 * (n1 + 1) / 2 - rankSum;
        const u2 = n1 * n2 - u1;
        const center = n1 * n2 / 2 + (continuity ? 0.5 : 0);
        const deviation = Math.sqrt(correction * n1 * n2 * (n1 + n2 + 1) / 12);
        const u = alternative === 'two-sided' ? Math.max(u1, u2) : alternative === 'less' ? u1 : u2;
        // All values are equal: the ranks say nothing.
        const z = deviation === 0 ? 0 : (u - center) / deviation;
        return [u2, alternative === 'two-sided' ? 2 - 2 * normalCdf(Math.abs(z)) : 1 - normalCdf(z)];
      },
    };
  },
};

const TOLERANCE = 1e-12;

/** The largest distances between the empirical distributions, above and below. */
function distances(x: readonly number[], y: readonly number[]): { readonly above: number; readonly below: number } {
  const stepX = 1 / x.length;
  const stepY = 1 / y.length;
  let above = 0;
  let below = Number.MAX_VALUE;
  let current = 0;
  let i = 0;
  let j = 0;
  const tieEnd = (values: readonly number[], from: number): number => {
    let end = from + 1;
    while (end < values.length && Math.abs(values[end]! - values[from]!) <= TOLERANCE) end += 1;
    return end;
  };
  while (i < x.length && j < y.length) {
    if (Math.abs(x[i]! - y[j]!) >= TOLERANCE) {
      if (x[i]! < y[j]!) {
        current += stepX;
        i += 1;
      } else {
        current -= stepY;
        j += 1;
      }
    } else {
      const endX = tieEnd(x, i);
      current += stepX * (endX - i);
      i = endX;
      const endY = tieEnd(y, j);
      current -= stepY * (endY - j);
      j = endY;
    }
    above = Math.max(above, current);
    below = Math.min(below, current);
  }
  current += stepX * (x.length - i) - stepY * (y.length - j);
  return { above: Math.max(above, current), below: Math.min(below, current) };
}

/** Schröer and Trenkler, "Exact and Randomization Distributions of Kolmogorov-Smirnov Tests", in Viehmann's stable form. */
function exactProbability(statistic: number, larger: number, smaller: number, twoSided: boolean): number {
  const limit = (0.5 + Math.floor(statistic * smaller * larger - 1e-7)) / (smaller * larger);
  const exceeds = twoSided
    ? (a: number, b: number): boolean => Math.abs(a - b) >= limit
    : (a: number, b: number): boolean => a - b >= limit;
  const row = new Float64Array(larger + 1);
  for (let j = 1; j <= larger; j += 1) row[j] = exceeds(0, j / larger) ? 1 : row[j - 1]!;
  for (let i = 1; i <= smaller; i += 1) {
    const position = i / smaller;
    if (exceeds(position, 0)) row[0] = 1;
    for (let j = 1; j <= larger; j += 1) {
      row[j] = exceeds(position, j / larger) ? 1 : i / (i + j) * row[j]! + j / (i + j) * row[j - 1]!;
    }
  }
  return row[larger]!;
}

function asymptoticProbability(statistic: number, larger: number, smaller: number, twoSided: boolean): number {
  const scaled = Math.sqrt(smaller * larger / (smaller + larger)) * statistic;
  if (!twoSided) {
    // Hodges, "The significance probability of the Smirnov two-sample test", equation 5.3.
    return exactExp(-2 * scaled * scaled -
      2 * scaled * (larger + 2 * smaller) / Math.sqrt(larger * smaller * (larger + smaller)) / 3);
  }
  // Durbin, "Distribution theory for tests based on the sample distribution function".
  if (scaled < 1) {
    const factor = -(Math.PI / 2 * (Math.PI / 4)) / (scaled * scaled);
    const logarithm = exactLog(scaled);
    const terms = Math.trunc(Math.sqrt(2 - exactLog(TOLERANCE)));
    let sum = 0;
    for (let k = 1; k < terms; k += 2) sum += exactExp(k * k * factor - logarithm);
    return 1 - sum / 0.398942280401432677939946059934;
  }
  const factor = -2 * scaled * scaled;
  let sign = -1;
  let previous = 0;
  let sum = 1;
  for (let k = 1; Math.abs(previous - sum) > TOLERANCE; k += 1) {
    previous = sum;
    sum += 2 * sign * exactExp(factor * k * k);
    sign = -sign;
  }
  return 1 - sum;
}

const MAX_EXACT_SIZE = 10_000;

function greatestDivisor(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

const kolmogorovSmirnovTest: AggregateDefinition = {
  name: 'kolmogorovSmirnovTest',
  caseInsensitive: true,
  resolve: (call): AggregateImplementation<Samples> => {
    requireArguments(call, 2);
    requireNumbers(call);
    if (call.parameters.length > 2) throw wrongArgumentCount(`Aggregate function ${call.name} require two parameter or less`);
    const alternative = alternativeParameter(call, "'two-sided', 'less', 'greater'");
    const method = call.parameters[1] ?? 'auto';
    if (typeof method !== 'string') throw illegalArgument(`Aggregate function ${call.name} require second parameter to be a String`);
    if (!['auto', 'exact', 'asymp', 'asymptotic'].includes(method)) {
      throw new ClickHouseError('BAD_ARGUMENTS',
        `Unknown method in aggregate function ${call.name}. It must be one of: 'auto', 'exact', 'asymp' (or 'asymptotic')`);
    }
    return {
      ...sampleState,
      resultType: 'Tuple(d_statistic Float64, p_value Float64)',
      add: addSample(call),
      finalize: (state) => {
        if (state.x.length === 0 || state.y.length === 0) throw emptySamples(call);
        const x = [...state.x].sort((a, b) => a - b);
        const y = [...state.y].sort((a, b) => a - b);
        const { above, below } = distances(x, y);
        const twoSided = alternative === 'two-sided';
        const statistic = twoSided ? Math.max(Math.abs(above), Math.abs(below)) : alternative === 'less' ? -below : above;
        const larger = Math.max(x.length, y.length);
        const smaller = Math.min(x.length, y.length);
        const divisor = greatestDivisor(larger, smaller);
        const exact = method === 'auto' ? larger <= MAX_EXACT_SIZE :
          method === 'exact' && larger / divisor < Math.trunc(0x7fff_ffff / (smaller / divisor));
        return [statistic, (exact ? exactProbability : asymptoticProbability)(statistic, larger, smaller, twoSided)];
      },
    };
  },
};

export const sampleTestAggregates: readonly AggregateDefinition[] = [rankCorr, mannWhitneyUTest, kolmogorovSmirnovTest];

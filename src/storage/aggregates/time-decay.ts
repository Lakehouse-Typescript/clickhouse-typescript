import { ClickHouseError } from '../../error-definitions.js';
import { exp, exp2 } from '../elementary.js';
import { timeReader } from './curves.js';
import { windowOnlyError, type AggregateCall, type AggregateDefinition, type AggregateImplementation } from './registry.js';
import { floatReader, illegalArgument, isNumberType, plainType, requireArguments, wrongArgumentCount } from './support.js';
import type { AggregateFunctionParameter, DataType } from '../types.js';

/** Converts a parameter like ClickHouse's FieldVisitorConvertToNumber<Float64>. */
function doubleParameter(value: AggregateFunctionParameter | undefined): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint' || typeof value === 'boolean') return Number(value);
  if (typeof value === 'object' && value !== null && 'decimal' in value) return Number(value.decimal);
  const type = value === null ? 'NULL' : typeof value === 'string' ? 'String' : Array.isArray(value) ? 'Array' : 'Tuple';
  throw new ClickHouseError('CANNOT_CONVERT_TYPE', `Cannot convert ${type} to double`);
}

interface Smoothed {
  value: number;
  time: number;
}

const exponentialMovingAverage: AggregateDefinition = {
  name: 'exponentialMovingAverage',
  resolve: (call): AggregateImplementation<Smoothed> => {
    if (call.parameters.length !== 1) {
      throw wrongArgumentCount(`Aggregate function ${call.name} requires exactly one parameter: half decay time`);
    }
    requireArguments(call, 2);
    for (const type of call.types) {
      if (!isNumberType(type)) {
        throw illegalArgument(`Both arguments for aggregate function ${call.name} must have numeric type, got ${type}`);
      }
    }
    const halfDecay = doubleParameter(call.parameters[0]);
    const readValue = floatReader(call.types[0]!);
    const readTime = floatReader(call.types[1]!);
    let knownStep = NaN;
    let knownScale = 0;
    const scale = (step: number): number => {
      if (step !== knownStep) {
        knownStep = step;
        knownScale = exp2(-step / halfDecay);
      }
      return knownScale;
    };
    const include = (state: Smoothed, value: number, time: number): void => {
      if (state.time > time) state.value += value * scale(state.time - time);
      else {
        state.value = value + state.value * scale(time - state.time);
        state.time = time;
      }
    };
    return {
      resultType: 'Float64',
      create: () => ({ value: 0, time: 0 }),
      add: (state, values) => { include(state, readValue(values[0]), readTime(values[1])); },
      merge: (state, other) => { include(state, other.value, other.time); },
      write: ({ value, time }, out) => {
        out.f64(value);
        out.f64(time);
      },
      read: (input) => ({ value: input.f64(), time: input.f64() }),
      finalize: ({ value }) => value / (1 / (1 - scale(1))),
    };
  },
};

type Rows = readonly (readonly unknown[])[];
type FrameFunction = (position: number, start: number, stop: number) => unknown;

/** A window function without a state: ClickHouse rejects every other use of these names. */
function windowFunction(name: string, overPartition: (rows: Rows) => FrameFunction): AggregateImplementation<undefined> {
  const fail = (): never => { throw windowOnlyError(name); };
  const resultType = 'Float64';
  return { resultType, create: () => undefined, add: fail, merge: fail, write: fail, read: fail, finalize: fail, overPartition };
}

function requireType(index: number, type: DataType, accepted: boolean, expected: string): void {
  if (accepted) return;
  throw new ClickHouseError('BAD_ARGUMENTS', `Argument ${index} must be ${expected}, '${type}' given`);
}

const isTimestamp = (type: DataType): boolean => /^DateTime(?:64)?(?:\(|$)/.test(type);

function decayLength(call: AggregateCall): number {
  if (call.parameters.length !== 1) throw wrongArgumentCount(`Function ${call.name} takes exactly one parameter`);
  return doubleParameter(call.parameters[0]);
}

function requireCount(call: AggregateCall, count: number, words: string): void {
  if (call.types.length !== count) throw wrongArgumentCount(`Function ${call.name} takes exactly ${words}`);
}

/** The columns of a decayed function as numbers. A function without a value column counts every row as 1. */
function decayed(
  name: string, hasValue: boolean, combine: (values: Float64Array, times: Float64Array, decay: number) => FrameFunction,
): AggregateDefinition {
  return {
    name,
    windowOnly: true,
    resolve: (call): AggregateImplementation<undefined> => {
      const decay = decayLength(call);
      requireCount(call, hasValue ? 2 : 1, hasValue ? 'two arguments' : 'one argument');
      const timeIndex = hasValue ? 1 : 0;
      const isNumber = (type: DataType): boolean => plainType(type) === type && isNumberType(type);
      if (hasValue) requireType(0, call.types[0]!, isNumber(call.types[0]!), 'a number');
      const timeType = call.types[timeIndex]!;
      requireType(timeIndex, timeType, isNumber(timeType) || isTimestamp(timeType), 'DateTime, DateTime64 or a number');
      const readValue = floatReader(call.types[0]!);
      const readTime = timeReader(timeType);
      return windowFunction(call.name, (rows) => combine(
        hasValue ? Float64Array.from(rows, (row) => readValue(row[0])) : new Float64Array(rows.length).fill(1),
        Float64Array.from(rows, (row) => readTime(row[timeIndex])), decay));
    },
  };
}

/** Σ value · exp((t − t_last) / decay) of a frame. A growing frame reuses the sum of the previous one. */
function decayedSum(values: Float64Array, times: Float64Array, decay: number): (start: number, stop: number) => number {
  let previousStart = 0;
  let previousStop = 0;
  let previousTime = 0;
  let previousSum = 0;
  return (start, stop) => {
    let sum = 0;
    if (start < stop) {
      const last = times[stop - 1]!;
      let from = start;
      if (previousStart <= start && start < previousStop && previousStop <= stop) {
        for (let index = previousStart; index < start; index += 1) sum -= exp((times[index]! - last) / decay) * values[index]!;
        sum += exp((previousTime - last) / decay) * previousSum;
        from = previousStop;
      }
      for (let index = from; index < stop; index += 1) sum += exp((times[index]! - last) / decay) * values[index]!;
      previousTime = last;
    }
    previousSum = sum;
    previousStart = start;
    previousStop = stop;
    return sum;
  };
}

const sumFrames = (values: Float64Array, times: Float64Array, decay: number): FrameFunction => {
  const sum = decayedSum(values, times, decay);
  return (_, start, stop) => sum(start, stop);
};

function averageFrames(values: Float64Array, times: Float64Array, decay: number): FrameFunction {
  const sum = decayedSum(values, times, decay);
  const count = decayedSum(new Float64Array(values.length).fill(1), times, decay);
  return (_, start, stop) => start < stop ? sum(start, stop) / count(start, stop) : NaN;
}

function maxFrames(values: Float64Array, times: Float64Array, decay: number): FrameFunction {
  return (_, start, stop) => {
    if (start >= stop) return NaN;
    let largest = -Infinity;
    const last = times[stop - 1]!;
    for (let index = start; index < stop; index += 1) largest = Math.max(largest, exp((times[index]! - last) / decay) * values[index]!);
    return largest;
  };
}

const INTERVAL_SECONDS: Readonly<Record<string, number>> = {
  Nanosecond: 1e-9, Microsecond: 1e-6, Millisecond: 1e-3, Second: 1, Minute: 60, Hour: 3600, Day: 86_400, Week: 604_800,
};

/** The engine keeps an interval as an object with its length and unit. */
const intervalLength = (value: unknown): number =>
  typeof value === 'object' && value !== null && 'offset' in value ? value.offset as number : Number(value);

const nonNegativeDerivative: AggregateDefinition = {
  name: 'nonNegativeDerivative',
  windowOnly: true,
  resolve: (call): AggregateImplementation<undefined> => {
    if (call.parameters.length > 0) throw new ClickHouseError('BAD_ARGUMENTS', `Function ${call.name} cannot be parameterized`);
    if (call.types.length !== 2 && call.types.length !== 3) throw wrongArgumentCount(`Function ${call.name} takes 2 or 3 arguments`);
    const [metricType, timeType, intervalType] = call.types as [DataType, DataType, DataType?];
    requireType(0, metricType, plainType(metricType) === metricType && isNumberType(metricType), 'a number');
    requireType(1, timeType, isTimestamp(timeType), 'DateTime or DateTime64');
    let unit = 1;
    if (intervalType !== undefined) {
      requireType(2, intervalType, intervalType.startsWith('Interval'), 'an INTERVAL');
      const seconds = INTERVAL_SECONDS[intervalType.slice(8)];
      if (seconds === undefined) throw illegalArgument(`The INTERVAL must be a week or shorter, '${intervalType}' given`);
      unit = seconds;
    }
    const readMetric = floatReader(metricType);
    const scale = /^DateTime64\((\d+)/.exec(timeType);
    const ticks = scale === null ? 1 : 10 ** Number(scale[1]);
    return windowFunction(call.name, (rows) => {
      const interval = intervalType === undefined || rows.length === 0 ? 1 : intervalLength(rows[0]![2]) * unit;
      return (position) => {
        if (position === 0) return 0;
        const previous = rows[position - 1]!;
        const current = rows[position]!;
        const elapsed = Number(current[1]) - Number(previous[1]);
        if (elapsed <= 0) return 0;
        const difference = readMetric(current[0]) - readMetric(previous[0]);
        const rate = scale === null ? difference / elapsed * interval : difference * ticks / elapsed * interval;
        return rate >= 0 ? rate : 0;
      };
    });
  },
};

export const timeDecayAggregates: readonly AggregateDefinition[] = [
  exponentialMovingAverage, decayed('exponentialTimeDecayedSum', true, sumFrames), decayed('exponentialTimeDecayedMax', true, maxFrames),
  decayed('exponentialTimeDecayedCount', false, sumFrames), decayed('exponentialTimeDecayedAvg', true, averageFrames), nonNegativeDerivative,
];

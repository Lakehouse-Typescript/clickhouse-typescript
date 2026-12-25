import { plainType, floatReader, illegalType, isNumericInput, requirePlainCall } from './support.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';

/** Count and power sums of the values: the state of the skewness and kurtosis functions. */
type Moments = [count: number, first: number, second: number, third: number, fourth: number];

function thirdMoment([count, first, second, third]: Moments, round: (value: number) => number): number {
  if (count === 0) return NaN;
  if (count === 1) return 0;
  const inner = round(round(3 * second) - round(round(round(2 * first) * first) / count));
  return round(round(third - round(round(inner * first) / count)) / count);
}

function fourthMoment([count, first, second, third, fourth]: Moments, round: (value: number) => number): number {
  if (count === 0) return NaN;
  if (count === 1) return 0;
  const innermost = round(round(6 * second) - round(round(round(3 * first) * first) / count));
  const inner = round(round(4 * third) - round(round(innermost * first) / count));
  return round(round(fourth - round(round(inner * first) / count)) / count);
}

function variance([count, first, second]: Moments, sample: boolean, round: (value: number) => number): number {
  if (count === 0 || sample && count <= 1) return NaN;
  if (count === 1) return 0;
  return Math.max(0, round(round(second - round(round(first * first) / count)) / (sample ? count - 1 : count)));
}

const identity = (value: number): number => value;

function shape(name: string, level: 3 | 4, sample: boolean): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<Moments> => {
      requirePlainCall(call, 1);
      const type = call.types[0]!;
      if (!isNumericInput(type)) throw illegalType(call, type);
      const single = plainType(type) === 'Float32';
      const round = single ? Math.fround : identity;
      const read = floatReader(type);
      return {
        resultType: single ? 'Float32' : 'Float64',
        create: () => [0, 0, 0, 0, 0],
        add: single ? (state, values) => {
          const value = values[0] as number;
          const square = Math.fround(value * value);
          const cube = Math.fround(square * value);
          state[0] += 1;
          state[1] = Math.fround(state[1] + value);
          state[2] = Math.fround(state[2] + square);
          state[3] = Math.fround(state[3] + cube);
          if (level === 4) state[4] = Math.fround(state[4] + Math.fround(cube * value));
        } : (state, values) => {
          const value = read(values[0]);
          const cube = value * value * value;
          state[0] += 1;
          state[1] += value;
          state[2] += value * value;
          state[3] += cube;
          if (level === 4) state[4] += cube * value;
        },
        merge: (state, other) => { for (let index = 0; index <= level; index += 1) state[index] = round(state[index]! + other[index]!); },
        write: (state, out) => {
          for (let index = 0; index <= level; index += 1) if (single) out.f32(state[index]!); else out.f64(state[index]!);
        },
        read: (input) => {
          const state: Moments = [0, 0, 0, 0, 0];
          for (let index = 0; index <= level; index += 1) state[index] = single ? input.f32() : input.f64();
          return state;
        },
        finalize: (state) => {
          const spread = variance(state, sample, round);
          if (!(spread > 0)) return NaN;
          return round(level === 3 ? thirdMoment(state, round) / Math.pow(spread, 1.5) : fourthMoment(state, round) / (spread * spread));
        },
      };
    },
  };
}

export const momentAggregates: readonly AggregateDefinition[] = [
  shape('skewPop', 3, false),
  shape('skewSamp', 3, true),
  shape('kurtPop', 4, false),
  shape('kurtSamp', 4, true),
];

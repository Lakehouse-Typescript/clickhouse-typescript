import { illegalTypes, isNativeInteger, plainType, requirePlainCall, defaultValueOf } from './support.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import type { DataType } from '../types.js';

/** Sums relative to the first point, which keeps large values exact. */
interface RegressionState {
  count: number;
  firstX: unknown;
  firstY: unknown;
  x: number;
  y: number;
  xx: number;
  yy: number;
  xy: number;
}

type Result = (state: RegressionState) => number;

const sumOfSquares = (count: number, sum: number, squares: number): number => Math.max(0, squares - sum * sum / count);
const products = (state: RegressionState): number => state.xy - state.x * state.y / state.count;
const slope: Result = (state) => {
  const spread = sumOfSquares(state.count, state.x, state.xx);
  return spread > 0 ? products(state) / spread : NaN;
};
const mean = (first: unknown, sum: number, count: number): number => Number(first) + sum / count;

const RESULTS: Readonly<Record<string, Result>> = {
  regr_slope: slope,
  regr_intercept: (state) => mean(state.firstY, state.y, state.count) - slope(state) * mean(state.firstX, state.x, state.count),
  regr_r2: (state) => {
    const xx = sumOfSquares(state.count, state.x, state.xx);
    const yy = sumOfSquares(state.count, state.y, state.yy);
    const xy = products(state);
    return xx > 0 ? yy > 0 ? xy * xy / (xx * yy) : 1 : NaN;
  },
  regr_avgx: (state) => mean(state.firstX, state.x, state.count),
  regr_avgy: (state) => mean(state.firstY, state.y, state.count),
  regr_sxx: (state) => sumOfSquares(state.count, state.x, state.xx),
  regr_syy: (state) => sumOfSquares(state.count, state.y, state.yy),
  regr_sxy: products,
};

/** The exact difference of two values of one column. */
function distance(value: unknown, origin: unknown): number {
  return typeof value === 'bigint' ? Number(value - (origin as bigint)) : Number(value) - Number(origin);
}

function isRegressionInput(type: DataType): boolean {
  return isNativeInteger(type) || /^Float(?:32|64)$/.test(plainType(type));
}

function checkCall(call: Parameters<AggregateDefinition['resolve']>[0]): void {
  requirePlainCall(call, 2);
  if (!call.types.every(isRegressionInput)) throw illegalTypes(call);
}

const functions: AggregateDefinition[] = Object.entries(RESULTS).map(([name, result]) => ({
  name,
  caseInsensitive: true,
  resolve: (call): AggregateImplementation<RegressionState> => {
    checkCall(call);
    const typeY = plainType(call.types[0]!);
    const typeX = plainType(call.types[1]!);
    const create = (): RegressionState => ({
      count: 0, firstX: defaultValueOf(typeX), firstY: defaultValueOf(typeY), x: 0, y: 0, xx: 0, yy: 0, xy: 0,
    });
    return {
      resultType: 'Float64',
      create,
      add: (state, values) => {
        if (state.count === 0) {
          state.firstY = values[0];
          state.firstX = values[1];
        }
        state.count += 1;
        const y = distance(values[0], state.firstY);
        const x = distance(values[1], state.firstX);
        state.x += x;
        state.y += y;
        state.xx += x * x;
        state.yy += y * y;
        state.xy += x * y;
      },
      merge: (state, other) => {
        if (other.count === 0) return;
        if (state.count === 0) {
          Object.assign(state, other);
          return;
        }
        const x = distance(other.firstX, state.firstX);
        const y = distance(other.firstY, state.firstY);
        state.xx += other.xx + 2 * x * other.x + other.count * x * x;
        state.yy += other.yy + 2 * y * other.y + other.count * y * y;
        state.xy += other.xy + x * other.y + y * other.x + other.count * x * y;
        state.x += other.x + other.count * x;
        state.y += other.y + other.count * y;
        state.count += other.count;
      },
      write: (state, out) => {
        out.u64(state.count);
        out.value(typeX, state.firstX);
        out.value(typeY, state.firstY);
        for (const sum of [state.x, state.y, state.xx, state.yy, state.xy]) out.f64(sum);
      },
      read: (input) => ({
        count: Number(input.u64()), firstX: input.value(typeX), firstY: input.value(typeY),
        x: input.f64(), y: input.f64(), xx: input.f64(), yy: input.f64(), xy: input.f64(),
      }),
      finalize: (state) => state.count === 0 ? NaN : result(state),
    };
  },
}));

const count: AggregateDefinition = {
  name: 'regr_count',
  caseInsensitive: true,
  onlyNull: 'zero',
  resolve: (call): AggregateImplementation<{ count: number }> => {
    checkCall(call);
    return {
      resultType: 'UInt64',
      create: () => ({ count: 0 }),
      add: (state) => { state.count += 1; },
      merge: (state, other) => { state.count += other.count; },
      write: (state, out) => { out.u64(state.count); },
      read: (input) => ({ count: Number(input.u64()) }),
      finalize: (state) => BigInt(state.count),
    };
  },
};

export const regressionAggregates: readonly AggregateDefinition[] = [...functions, count];

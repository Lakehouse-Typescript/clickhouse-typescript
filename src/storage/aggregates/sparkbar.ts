import { ClickHouseError } from '../../error-definitions.js';
import type { AggregateFunctionParameter, DataType } from '../types.js';
import { fieldTypeName } from './mean-tests.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { illegalArgument, integerLayout, isFloatType, plainType, requireArguments, wrongArgumentCount } from './support.js';
import { valueSetLayout } from './value-set.js';

type Numeric = number | bigint;

/** The heights by `x`, with the extremes that ClickHouse keeps next to them. */
interface Points {
  points: Map<Numeric, Numeric>;
  minX: Numeric;
  maxX: Numeric;
  minY: Numeric;
  maxY: Numeric;
}

/** The arithmetic of one column type. Integers stop at the largest value of their type. */
interface Limits {
  readonly lowest: Numeric;
  readonly highest: Numeric;
  add(left: Numeric, right: Numeric): Numeric;
}

function limits(type: DataType): Limits {
  if (isFloatType(type)) {
    const single = type === 'Float32';
    const highest = single ? 3.4028234663852886e38 : type === 'BFloat16' ? 3.3895313892515355e38 : Number.MAX_VALUE;
    const add = (left: Numeric, right: Numeric): number => (left as number) + (right as number);
    return { lowest: -highest, highest, add: single ? (left, right) => Math.fround(add(left, right)) : add };
  }
  const { signed, bits } = integerLayout(type)!;
  const size = 1n << BigInt(signed ? bits - 1 : bits);
  const convert = (value: bigint): Numeric => bits > 32 ? value : Number(value);
  const highest = convert(size - 1n);
  return {
    lowest: convert(signed ? -size : 0n), highest,
    add: (left, right) => {
      const sum = (left as number) + (right as number);
      return sum > highest ? highest : sum;
    },
  };
}

const least = (left: Numeric, right: Numeric): Numeric => right < left ? right : left;
const greatest = (left: Numeric, right: Numeric): Numeric => right > left ? right : left;

function unsignedParameter(value: AggregateFunctionParameter): bigint {
  if (typeof value === 'bigint' && value >= 0n) return value;
  if (typeof value === 'boolean') return value ? 1n : 0n;
  throw new ClickHouseError('BAD_GET', `Bad get: has ${fieldTypeName(value)}, requested UInt64`);
}

const BARS = [' ', '▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const LEVELS = 7;

const sparkbar: AggregateDefinition = {
  name: 'sparkbar',
  resolve: (call): AggregateImplementation<Points> => {
    const { parameters } = call;
    requireArguments(call, 2);
    if (parameters.length !== 1 && parameters.length !== 3) {
      throw wrongArgumentCount(`The number of params does not match for aggregate function '${call.name}', expected 1 or 3, got ${parameters.length}`);
    }
    const [typeX, typeY] = call.types.map((type) => plainType(type) === 'Bool' ? 'UInt8' : plainType(type)) as [DataType, DataType];
    const layoutX: DataType = typeX === 'Date' ? 'UInt16' : /^DateTime(?:\(|$)/.test(typeX) ? 'UInt32' : typeX;
    if (integerLayout(layoutX)?.signed !== false) {
      throw illegalArgument(`The first argument type must be UInt or Date or DateTime for aggregate function ${call.name}`);
    }
    if (integerLayout(typeY) === undefined && !isFloatType(typeY)) {
      throw illegalArgument(`The second argument type must be numeric for aggregate function ${call.name}`);
    }
    if (parameters.length === 3 && !parameters.slice(1).every((value) => typeof value === 'boolean' || typeof value === 'bigint' && value >= 0n)) {
      throw illegalArgument(`The second and third parameters are not the same type as the first arguments for aggregate function ${call.name}`);
    }
    const width = Number(unsignedParameter(parameters[0]!));
    if (!(width >= 2 && width <= 1024)) throw new ClickHouseError('BAD_ARGUMENTS', 'Parameter width must be in range [2, 1024]');
    let range: readonly [number, number] | undefined;
    if (parameters.length === 3) {
      range = [Number(parameters[1]), Number(parameters[2])];
      if (range[0] >= range[1]) throw new ClickHouseError('BAD_ARGUMENTS', 'Parameter `min_x` must be less than `max_x`');
    }
    const limitsX = limits(layoutX);
    const limitsY = limits(typeY);
    const zero: Numeric = typeof limitsY.highest === 'bigint' ? 0n : 0;
    const keys = valueSetLayout(layoutX);
    const ordered = ({ points }: Points): Numeric[] => keys.order(points.keys(), 256) as Numeric[];
    const insert = (points: Map<Numeric, Numeric>, x: Numeric, y: Numeric): Numeric => {
      if (!(y > 0)) return zero;
      const previous = points.get(x);
      const height = previous === undefined ? y : limitsY.add(previous, y);
      points.set(x, height);
      return height;
    };
    return {
      resultType: 'String',
      create: () => ({ points: new Map(), minX: limitsX.highest, maxX: limitsX.lowest, minY: limitsY.highest, maxY: limitsY.lowest }),
      add: (state, values) => {
        const x = values[0] as Numeric;
        const y = values[1] as Numeric;
        const height = insert(state.points, x, y);
        state.minX = least(state.minX, x);
        state.maxX = greatest(state.maxX, x);
        state.minY = least(state.minY, y);
        state.maxY = greatest(state.maxY, height);
      },
      merge: (state, other) => {
        if (other.points.size === 0) return;
        for (const [x, y] of other.points) state.maxY = greatest(state.maxY, insert(state.points, x, y));
        state.minX = least(state.minX, other.minX);
        state.maxX = greatest(state.maxX, other.maxX);
        state.minY = least(state.minY, other.minY);
        state.maxY = greatest(state.maxY, other.maxY);
      },
      write: (state, out) => {
        out.value(layoutX, state.minX);
        out.value(layoutX, state.maxX);
        out.value(typeY, state.minY);
        out.value(typeY, state.maxY);
        out.varuint(state.points.size);
        for (const x of ordered(state)) {
          out.value(layoutX, x);
          out.value(typeY, state.points.get(x));
        }
      },
      read: (input) => {
        const readX = (): Numeric => input.value(layoutX) as Numeric;
        const readY = (): Numeric => input.value(typeY) as Numeric;
        const state: Points = { minX: readX(), maxX: readX(), minY: readY(), maxY: readY(), points: new Map() };
        for (let left = input.size(); left > 0; left -= 1) state.points.set(readX(), readY());
        return state;
      },
      finalize: (state) => {
        if (state.points.size === 0) return '';
        const [from, to] = range ?? [state.minX, state.maxX];
        if (from >= to) return BARS[8];
        return isFloatType(typeY) ? drawFloats(state.points, ordered(state), from, to, width, typeY !== 'Float64')
          : drawIntegers(state.points, from, to, width, BigInt(limitsY.highest));
      },
    };
  },
};

/** The bucket of a point, or -1 outside of the range. */
function bucketOf(x: Numeric, from: Numeric, to: Numeric, width: number): number {
  if (x < from || x > to) return -1;
  const delta = Number(to) - Number(from) + 1;
  return Math.min(Math.trunc(width / delta * (Number(x) - Number(from))), width - 1);
}

function drawFloats(
  points: ReadonlyMap<Numeric, Numeric>, order: readonly Numeric[], from: Numeric, to: Numeric, width: number, single: boolean,
): string {
  const round = single ? Math.fround : (value: number): number => value;
  const heights = new Float64Array(width);
  const counts = new Float64Array(width);
  for (const x of order) {
    const bucket = bucketOf(x, from, to, width);
    if (bucket < 0) continue;
    heights[bucket] = round(heights[bucket]! + (points.get(x) as number));
    counts[bucket]! += 1;
  }
  let highest = 0;
  for (let index = 0; index < width; index += 1) {
    if (counts[index]! > 0) heights[index] = round(heights[index]! / counts[index]!);
    if (heights[index]! > highest) highest = heights[index]!;
  }
  if (highest === 0) return '';
  let text = '';
  for (const height of heights) {
    const level = height > 0 ? round(round(height / round(highest / LEVELS)) + 1) : 0;
    text += level < 1 || level > 8 ? ' ' : BARS[Math.trunc(level)];
  }
  return text;
}

function drawIntegers(points: ReadonlyMap<Numeric, Numeric>, from: Numeric, to: Numeric, width: number, limit: bigint): string {
  const heights = new Array<bigint>(width).fill(0n);
  const counts = new Array<bigint>(width).fill(0n);
  for (const [x, y] of points) {
    const bucket = bucketOf(x, from, to, width);
    if (bucket < 0) continue;
    const sum = heights[bucket]! + BigInt(y);
    if (sum > limit) heights[bucket] = limit;
    else {
      heights[bucket] = sum;
      counts[bucket]! += 1n;
    }
  }
  let highest = 0n;
  for (let index = 0; index < width; index += 1) {
    if (counts[index]! > 0n) heights[index]! /= counts[index]!;
    if (heights[index]! > highest) highest = heights[index]!;
  }
  if (highest === 0n) return '';
  let text = '';
  for (const height of heights) {
    const scaled = height * BigInt(LEVELS);
    const level = height === 0n ? 0n : (scaled > limit ? height / (highest / BigInt(LEVELS)) : scaled / highest) + 1n;
    text += level < 1n || level > 8n ? ' ' : BARS[Number(level)];
  }
  return text;
}

export const sparkbarAggregates: readonly AggregateDefinition[] = [sparkbar];

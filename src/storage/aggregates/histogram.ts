import { ClickHouseError } from '../../error-definitions.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { floatReader, illegalType, isNumericInput, requireArguments, wrongArgumentCount } from './support.js';
import { decimalTypeInfo } from '../decimal.js';
import { plainType } from './support.js';

// The algorithm follows AggregateFunctionHistogram of ClickHouse (Apache-2.0).
const MAX_BINS = 250;

interface HistogramState {
  low: number;
  high: number;
  size: number;
  readonly means: Float64Array;
  readonly weights: Float64Array;
}

/** Fuses the closest neighbors until `limit` points remain. */
function compress(state: HistogramState, limit: number): void {
  const { size, means, weights } = state;
  const order = Array.from({ length: size }, (_, index) => index).sort((a, b) => means[a]! - means[b]!);
  const sortedMeans = order.map((index) => means[index]!);
  const sortedWeights = order.map((index) => weights[index]!);
  if (size > limit) fuse(sortedMeans, sortedWeights, limit);
  state.size = sortedMeans.length;
  means.set(sortedMeans);
  weights.set(sortedWeights);
}

function fuse(means: number[], weights: number[], limit: number): void {
  const size = means.length;
  const next = Array.from({ length: size }, (_, index) => index + 1);
  const previous = Array.from({ length: size }, (_, index) => index - 1);
  const active = new Array<boolean>(size).fill(true);
  const queue = new PairQueue();
  const distance = (index: number): number => means[next[index]!]! - means[index]!;
  for (let index = 0; index + 1 < size; index += 1) queue.push(distance(index), index);
  let remaining = size;
  while (remaining > limit && queue.size > 0) {
    const [gap, left] = queue.pop();
    const right = next[left]!;
    if (!active[left] || right >= size || distance(left) !== gap) continue;
    combine(means, weights, left, right);
    active[right] = false;
    next[left] = next[right]!;
    if (next[left]! < size) {
      previous[next[left]!] = left;
      queue.push(distance(left), left);
    }
    if (previous[left]! >= 0) queue.push(distance(previous[left]!), previous[left]!);
    remaining -= 1;
  }
  let kept = 0;
  for (let index = 0; index < size; index += 1) {
    if (!active[index]) continue;
    means[kept] = means[index]!;
    weights[kept] = weights[index]!;
    kept += 1;
  }
  means.length = kept;
  weights.length = kept;
}

function combine(means: number[], weights: number[], left: number, right: number): void {
  const weight = weights[right]! + weights[left]!;
  means[left] = means[left]! + weights[right]! * (means[right]! - means[left]!) / weight;
  weights[left] = weight;
}

/** A binary heap with the smallest distance first and the smaller index first among equal distances. */
class PairQueue {
  private readonly items: [number, number][] = [];
  get size(): number { return this.items.length; }

  push(gap: number, index: number): void {
    const { items } = this;
    let at = items.length;
    const item: [number, number] = [gap, index];
    while (at > 0) {
      const parent = at - 1 >> 1;
      if (!PairQueue.less(item, items[parent]!)) break;
      items[at] = items[parent]!;
      at = parent;
    }
    items[at] = item;
  }

  pop(): [number, number] {
    const { items } = this;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length === 0) return top;
    let at = 0;
    for (;;) {
      let child = at * 2 + 1;
      if (child >= items.length) break;
      if (child + 1 < items.length && PairQueue.less(items[child + 1]!, items[child]!)) child += 1;
      if (!PairQueue.less(items[child]!, last)) break;
      items[at] = items[child]!;
      at = child;
    }
    items[at] = last;
    return top;
  }

  private static less(left: [number, number], right: [number, number]): boolean {
    return left[0] < right[0] || left[0] === right[0] && left[1] < right[1];
  }
}

/** Fuses points that differ only in the last digits. */
function uniquePoints(state: HistogramState): { means: number[]; weights: number[] } {
  const means = [...state.means.subarray(0, state.size)];
  const weights = [...state.weights.subarray(0, state.size)];
  let left = 0;
  for (let right = 1; right < means.length; right += 1) {
    const tolerance = 10 * (means[left]! + means[right]!) * Number.EPSILON;
    if (means[left]! + tolerance >= means[right]!) {
      combine(means, weights, left, right);
    } else {
      left += 1;
      means[left] = means[right]!;
      weights[left] = weights[right]!;
    }
  }
  means.length = weights.length = Math.min(left + 1, means.length);
  return { means, weights };
}

function add(state: HistogramState, mean: number, weight: number, bins: number): void {
  if (!Number.isFinite(mean)) {
    throw new ClickHouseError('INCORRECT_DATA', "Invalid value (inf or nan) for aggregation by 'histogram' function");
  }
  state.means[state.size] = mean;
  state.weights[state.size] = weight;
  state.size += 1;
  state.low = Math.min(state.low, mean);
  state.high = Math.max(state.high, mean);
  if (state.size >= bins * 2) compress(state, bins);
}

function result(state: HistogramState, bins: number): number[][] {
  if (state.size === 0) return [];
  compress(state, bins);
  const { means, weights } = uniquePoints(state);
  const heights = weights.map((weight) => weight / 2);
  const output: number[][] = [];
  let low = state.low;
  let carried = heights[0]!;
  // The mass between two points falls on a line between their weights. The boundary is in the middle.
  for (let index = 0; index + 1 < means.length; index += 1) {
    const middle = (weights[index]! + weights[index + 1]!) / 2;
    const boundary = (means[index]! + means[index + 1]!) / 2;
    output.push([low, boundary, carried + (weights[index]! + middle) / 4]);
    carried = (middle + weights[index + 1]!) / 4;
    low = boundary;
  }
  output.push([low, state.high, carried + heights[means.length - 1]!]);
  return output;
}

const histogram: AggregateDefinition = {
  name: 'histogram',
  resolve: (call): AggregateImplementation<HistogramState> => {
    if (call.parameters.length !== 1) throw wrongArgumentCount(`Function ${call.name} requires single parameter: bins count`);
    const parameter = call.parameters[0]!;
    if (typeof parameter !== 'bigint' || parameter < 0n) {
      throw new ClickHouseError('UNSUPPORTED_PARAMETER', 'Invalid type for bins count');
    }
    if (parameter === 0n) throw new ClickHouseError('BAD_ARGUMENTS', 'Bin count should be positive');
    if (parameter > BigInt(MAX_BINS)) {
      throw new ClickHouseError('PARAMETER_OUT_OF_BOUND', `Unsupported bins count. Should not be greater than ${MAX_BINS}`);
    }
    requireArguments(call, 1);
    const type = call.types[0]!;
    if (!isNumericInput(type) || decimalTypeInfo(plainType(type)) !== undefined) throw illegalType(call, type);
    const bins = Number(parameter);
    const read = floatReader(type);
    const create = (): HistogramState => ({
      low: Number.MAX_VALUE, high: -Number.MAX_VALUE, size: 0, means: new Float64Array(bins * 2 + 1), weights: new Float64Array(bins * 2 + 1),
    });
    return {
      resultType: 'Array(Tuple(Float64, Float64, Float64))',
      create,
      add: (state, values) => { add(state, read(values[0]), 1, bins); },
      merge: (state, other) => {
        state.low = Math.min(state.low, other.low);
        state.high = Math.max(state.high, other.high);
        for (let index = 0; index < other.size; index += 1) add(state, other.means[index]!, other.weights[index]!, bins);
      },
      write: (state, out) => {
        out.f64(state.low);
        out.f64(state.high);
        out.varuint(state.size);
        for (let index = 0; index < state.size; index += 1) {
          out.f64(state.means[index]!);
          out.f64(state.weights[index]!);
        }
      },
      read: (input) => {
        const state = create();
        state.low = input.f64();
        state.high = input.f64();
        state.size = input.size();
        if (state.size > bins * 2) throw new ClickHouseError('TOO_LARGE_ARRAY_SIZE', 'Too many bins');
        input.expect(state.size * 16);
        for (let index = 0; index < state.size; index += 1) {
          state.means[index] = input.f64();
          state.weights[index] = input.f64();
        }
        return state;
      },
      // A copy, because the state can get more rows afterwards.
      finalize: (state) => result({ ...state, means: state.means.slice(), weights: state.weights.slice() }, bins),
    };
  },
};

export const histogramAggregates: readonly AggregateDefinition[] = [histogram];

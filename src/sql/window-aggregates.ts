import { aggregateIntegerLayout, aggregateIntegerValue, wrapAggregateInteger } from '../storage/aggregate-sum.js';
import { addRange } from '../storage/float-total.js';
import type { DataType } from '../storage/types.js';
import type { Expression } from './ast.js';
import {
  aggregateArgument, aggregateComparison, averageOfTotal, type StreamingContext,
} from './streaming-aggregates.js';

/** The value of an aggregate function over the rows from `start` to `end` of a partition. Both are included. */
export type FrameAggregate = (start: number, end: number) => unknown;

/**
 * Calculates an aggregate function over frames that move through a partition. Every argument is evaluated once, and most
 * functions need the same time for a wide frame as for a narrow one. Returns undefined for a function without a short cut.
 */
export function createFrameAggregate(
  call: Extract<Expression, { kind: 'windowFunction' }>,
  context: StreamingContext,
  valuesOf: (expression: Expression) => readonly unknown[],
): FrameAggregate | undefined {
  const { name, arguments: args } = call;
  if (call.parameters !== undefined) return undefined;
  if (name === 'count' && (args.length === 0 || args.length === 1 && args[0]!.kind === 'star')) {
    return (start, end) => BigInt(Math.max(0, end - start + 1));
  }
  if (args.some((argument) => argument.kind === 'star' || argument.kind === 'literal' && argument.value === null)) return undefined;
  const types = args.map((argument) => context.typeOf(argument));
  const type = types[0];
  const info = aggregateArgument(type);
  if (type === undefined || info === undefined) return undefined;
  if (name === 'countif' || name === 'sumif' || name === 'avgif') {
    if (args.length !== 2 && !(name === 'countif' && args.length === 1)) return undefined;
    const condition = aggregateArgument(types.at(-1));
    if (condition?.plain !== 'UInt8' && condition?.plain !== 'Bool') return undefined;
    if (name !== 'countif' && info.kind !== 'integer' && info.kind !== 'wide') return undefined;
    // Evaluate the whole input before masking. A rejected row can still raise an
    // expression error and always occupies its original position in the frame.
    const values = valuesOf(args[0]!);
    const mask = args.length === 1 ? values : valuesOf(args[1]!);
    const selected = values.map((value, index) => mask[index] ? value : null);
    return name === 'countif' ? countFrames(selected) : integerFrames(selected, type, info.nullable, name === 'avgif');
  }
  if ((name === 'argmin' || name === 'argmax') && args.length === 2) {
    const by = aggregateArgument(types[1]);
    if (by === undefined || by.kind === 'id' || by.kind === 'other') return undefined;
    const values = valuesOf(args[0]!);
    const keys = valuesOf(args[1]!).map((key, index) => values[index] === null ? null : key);
    const wins = aggregateComparison(types[1]!, by.kind, name === 'argmin' ? 1 : -1, context);
    const empty = info.nullable || by.nullable ? null : context.defaultValue(type);
    const best = bestPosition(keys, wins);
    return (start, end) => {
      const position = best(start, end);
      return position === undefined ? empty : values[position];
    };
  }
  if (args.length !== 1) return undefined;
  switch (name) {
    case 'count': return countFrames(valuesOf(args[0]!));
    case 'min': case 'max': {
      if (info.kind === 'id' || info.kind === 'other') return undefined;
      const values = valuesOf(args[0]!);
      const best = bestPosition(values, aggregateComparison(type, info.kind, name === 'min' ? 1 : -1, context));
      const empty = info.nullable ? null : context.defaultValue(type);
      return (start, end) => {
        const position = best(start, end);
        return position === undefined ? empty : values[position];
      };
    }
    case 'sum': case 'avg':
      if (info.kind === 'float') return floatFrames(valuesOf(args[0]!), info.nullable, name === 'avg');
      return info.kind === 'integer' || info.kind === 'wide'
        ? integerFrames(valuesOf(args[0]!), type, info.nullable, name === 'avg') : undefined;
    default: return undefined;
  }
}

function countFrames(values: readonly unknown[]): FrameAggregate {
  const counts = countsBefore(values);
  return (start, end) => BigInt(start > end ? 0 : counts[end + 1]! - counts[start]!);
}

/** How many values stand before every position, without the NULL values. */
function countsBefore(values: readonly unknown[]): Uint32Array {
  const counts = new Uint32Array(values.length + 1);
  for (let index = 0; index < values.length; index += 1) counts[index + 1] = counts[index]! + (values[index] === null ? 0 : 1);
  return counts;
}

function integerFrames(values: readonly unknown[], type: DataType, nullable: boolean, average: boolean): FrameAggregate {
  const layout = aggregateIntegerLayout(type)!;
  const counts = countsBefore(values);
  const totals = totalsBefore(values);
  return (start, end) => {
    const count = start > end ? 0 : counts[end + 1]! - counts[start]!;
    if (count === 0) return average ? averageOfTotal(0n, 0, type, nullable) : nullable ? null : 0n;
    const total = wrapAggregateInteger(BigInt(totals[end + 1]!) - BigInt(totals[start]!), layout);
    return average ? averageOfTotal(total, count, type, nullable) : total;
  };
}

/** The total of the values before every position. The totals are plain numbers as long as all of them are exact. */
function totalsBefore(values: readonly unknown[]): Float64Array | readonly bigint[] {
  const totals = new Float64Array(values.length + 1);
  let total = 0;
  for (let index = 0; index < values.length; index += 1) {
    total += Number(values[index]);
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(Number(values[index]))) return exactTotalsBefore(values);
    totals[index + 1] = total;
  }
  return totals;
}

function exactTotalsBefore(values: readonly unknown[]): readonly bigint[] {
  let total = 0n;
  const totals = [total];
  for (const value of values) {
    if (value !== null) total += aggregateIntegerValue(value);
    totals.push(total);
  }
  return totals;
}

/**
 * Adds the values of every frame from its start, because taking a value out of a sum of floating point numbers gives another
 * last digit than ClickHouse. A frame that only grew goes on with the total of the frame before it.
 */
function floatFrames(values: readonly unknown[], nullable: boolean, average: boolean): FrameAggregate {
  const counts = countsBefore(values);
  const numbers = Float64Array.from(values, (value) => value === null ? 0 : Number(value));
  let first = 0;
  let next = 0;
  let total = 0;
  return (start, end) => {
    const count = start > end ? 0 : counts[end + 1]! - counts[start]!;
    if (count === 0) return nullable ? null : average ? NaN : 0;
    if (start !== first || end < next - 1) {
      first = next = start;
      total = 0;
    }
    if (next <= end) total = addRange(total, numbers, next, end + 1);
    next = end + 1;
    return average ? total / count : total;
  };
}

/** Finds the first position with the best value of a frame. Frames usually move forward only, and then every value is looked at once. */
function bestPosition(
  values: readonly unknown[], wins: (value: unknown, best: unknown) => boolean,
): (start: number, end: number) => number | undefined {
  // Positions that can still be the best of a later frame, from the best to the worst.
  let candidates: number[] = [];
  let front = 0;
  let next = 0;
  let previousStart = 0;
  return (start, end) => {
    if (start < previousStart || end < next - 1) {
      candidates = [];
      front = 0;
      next = start;
    }
    previousStart = start;
    if (next < start) next = start;
    for (; next <= end; next += 1) {
      const value = values[next];
      if (value === null) continue;
      while (candidates.length > front && wins(value, values[candidates.at(-1)!])) candidates.pop();
      candidates.push(next);
    }
    while (front < candidates.length && candidates[front]! < start) front += 1;
    if (front > 1_024 && front * 2 > candidates.length) {
      candidates = candidates.slice(front);
      front = 0;
    }
    return candidates[front];
  };
}

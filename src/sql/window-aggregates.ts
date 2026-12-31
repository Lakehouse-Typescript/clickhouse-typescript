import { createUniqExactKeyEncoder, isSkippedAggregateValue } from '../storage/aggregate-state.js';
import { aggregateIntegerLayout, aggregateIntegerValue, wrapAggregateInteger } from '../storage/aggregate-sum.js';
import { createFloatBitArray } from '../storage/float-bits.js';
import { addRange } from '../storage/float-total.js';
import type { DataType } from '../storage/types.js';
import type { Expression } from './ast.js';
import {
  aggregateArgument, aggregateComparison, averageOfTotal, type StreamingContext,
} from './streaming-aggregates.js';

/** The value of an aggregate function over the rows from `start` to `end` of a partition. Both are included. */
export type FrameAggregate = (start: number, end: number) => unknown;
type PartitionValues = (expression: Expression) => readonly unknown[];

const SELECTION_AGGREGATES = new Set(['min', 'max', 'argmin', 'argmax', 'any', 'anylast']);

/**
 * Calculates an aggregate function over frames that move through a partition. Every argument is evaluated once, and most
 * functions need the same time for a wide frame as for a narrow one. Returns undefined for a function without a short cut.
 */
export function createFrameAggregate(
  call: Extract<Expression, { kind: 'windowFunction' }>,
  context: StreamingContext,
  valuesOf: PartitionValues,
): FrameAggregate | undefined {
  const { name, arguments: args } = call;
  if (call.parameters !== undefined) { return undefined; }
  if (name === 'count' && (args.length === 0 || args.length === 1 && args[0]!.kind === 'star')) {
    return (start, end) => BigInt(Math.max(0, end - start + 1));
  }
  if (args.some((argument) => argument.kind === 'star' || argument.kind === 'literal' && argument.value === null)) {
    return undefined;
  }
  const condition = name.endsWith('if') ? args.at(-1) : undefined;
  const base = condition ? name.slice(0, -2) : name;
  const inputs = condition ? args.slice(0, -1) : args;
  if (condition) {
    const mask = aggregateArgument(context.typeOf(condition));
    if (mask?.plain !== 'UInt8' && mask?.plain !== 'Bool') { return undefined; }
  }
  if (inputs.length === 0) {
    if (base !== 'count' || !condition) { return undefined; }
    const mask = valuesOf(condition);
    return countFrames(mask, mask);
  }
  if (base === 'uniqexact') { return distinctFrames(inputs, condition, context, valuesOf); }
  if (SELECTION_AGGREGATES.has(base)) { return selectionFrames(base, inputs, condition, context, valuesOf); }
  if (inputs.length !== 1 || !['count', 'sum', 'avg'].includes(base)) { return undefined; }
  return numericFrames(base, inputs[0]!, condition, context, valuesOf);
}

function numericFrames(
  name: string, input: Expression, condition: Expression | undefined, context: StreamingContext, valuesOf: PartitionValues,
): FrameAggregate | undefined {
  const type = context.typeOf(input);
  const info = aggregateArgument(type);
  if (type === undefined || info === undefined) { return undefined; }
  if (name === 'count') { return countFrames(valuesOf(input), condition && valuesOf(condition)); }
  if (info.kind === 'float' && condition === undefined) {
    return floatFrames(valuesOf(input), info.nullable, name === 'avg');
  }
  if (info.kind !== 'integer' && info.kind !== 'wide') { return undefined; }
  // Evaluate inputs even on rejected rows, which can still raise expression errors.
  const values = valuesOf(input);
  const mask = condition && valuesOf(condition);
  const selected = mask ? values.map((value, index) => mask[index] ? value : null) : values;
  return integerFrames(selected, type, info.nullable, name === 'avg');
}

function selectionFrames(
  name: string, inputs: readonly Expression[], condition: Expression | undefined, context: StreamingContext, valuesOf: PartitionValues,
): FrameAggregate | undefined {
  const byKey = name === 'argmin' || name === 'argmax';
  if (inputs.length !== (byKey ? 2 : 1)) { return undefined; }
  const type = context.typeOf(inputs[0]!);
  const info = aggregateArgument(type);
  const keyType = byKey ? context.typeOf(inputs[1]!) : type;
  const keyInfo = byKey ? aggregateArgument(keyType) : info;
  if (!type || !info || !keyType || !keyInfo) { return undefined; }

  const byPosition = name === 'any' || name === 'anylast';
  if (!byPosition && (keyInfo.kind === 'id' || keyInfo.kind === 'other')) { return undefined; }
  // any keeps the first candidate, anyLast always replaces it. Strict comparisons retain the first equal key.
  const wins = byPosition ? () => name === 'anylast'
    : aggregateComparison(keyType, keyInfo.kind, name.endsWith('min') ? 1 : -1, context);
  const values = valuesOf(inputs[0]!);
  const keys = byKey ? valuesOf(inputs[1]!) : values;
  const mask = condition && valuesOf(condition);
  const empty = info.nullable || keyInfo.nullable ? null : context.defaultValue(type);
  const best = bestPosition(keys, wins, values, mask);
  return (start, end) => {
    const position = best(start, end);
    return position === undefined ? empty : values[position];
  };
}

/** Encode each contributing row once, using the same typed keys as a regular uniqExact aggregate. */
function distinctFrames(
  inputs: readonly Expression[], condition: Expression | undefined, context: StreamingContext, valuesOf: PartitionValues,
): FrameAggregate | undefined {
  const types = inputs.map((input) => context.typeOf(input));
  if (!types.every((type) => type !== undefined)) { return undefined; }
  const encode = createUniqExactKeyEncoder(types);
  if (encode === undefined) { return undefined; }
  const columns = inputs.map(valuesOf);
  const mask = condition && valuesOf(condition);
  const tuple = createFloatBitArray<unknown>();
  const keys = columns[0]!.map((_, index) => {
    if (mask && !mask[index]) { return undefined; }
    for (let column = 0; column < columns.length; column += 1) {
      const value = columns[column]![index];
      if (isSkippedAggregateValue(value, types[column])) { return undefined; }
      tuple[column] = value;
    }
    return encode(tuple);
  });

  // Evict a key only when its final occurrence leaves the frame.
  const counts = new Map<string, number>();
  let first = 0;
  let next = 0;
  return (start, end) => {
    if (start < first || end < next - 1 || start >= next) {
      counts.clear();
      first = next = start;
    }
    for (; first < start; first += 1) {
      const key = keys[first];
      if (key === undefined) { continue; }
      const count = counts.get(key)!;
      if (count === 1) { counts.delete(key); }
      else { counts.set(key, count - 1); }
    }
    for (; next <= end; next += 1) {
      const key = keys[next];
      if (key !== undefined) { counts.set(key, (counts.get(key) ?? 0) + 1); }
    }
    return BigInt(counts.size);
  };
}

function countFrames(values: readonly unknown[], mask?: readonly unknown[]): FrameAggregate {
  const counts = countsBefore(values, mask);
  return (start, end) => BigInt(start > end ? 0 : counts[end + 1]! - counts[start]!);
}

/** How many selected, non-NULL values precede each position. */
function countsBefore(values: readonly unknown[], mask?: readonly unknown[]): Uint32Array {
  const counts = new Uint32Array(values.length + 1);
  for (let index = 0; index < values.length; index += 1) {
    const selected = values[index] !== null && (!mask || mask[index]);
    counts[index + 1] = counts[index]! + (selected ? 1 : 0);
  }
  return counts;
}

function integerFrames(values: readonly unknown[], type: DataType, nullable: boolean, average: boolean): FrameAggregate {
  const layout = aggregateIntegerLayout(type)!;
  const counts = countsBefore(values);
  const totals = totalsBefore(values);
  return (start, end) => {
    const count = start > end ? 0 : counts[end + 1]! - counts[start]!;
    if (count === 0) {
      if (average) { return averageOfTotal(0n, 0, type, nullable); }
      return nullable ? null : 0n;
    }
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
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(Number(values[index]))) { return exactTotalsBefore(values); }
    totals[index + 1] = total;
  }
  return totals;
}

function exactTotalsBefore(values: readonly unknown[]): readonly bigint[] {
  let total = 0n;
  const totals = [total];
  for (const value of values) {
    if (value !== null) { total += aggregateIntegerValue(value); }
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
    if (count === 0) {
      if (nullable) { return null; }
      return average ? NaN : 0;
    }
    if (start !== first || end < next - 1) {
      first = next = start;
      total = 0;
    }
    if (next <= end) { total = addRange(total, numbers, next, end + 1); }
    next = end + 1;
    return average ? total / count : total;
  };
}

/** Finds the first position with the best value of a frame. Frames usually move forward only, and then every value is looked at once. */
function bestPosition(
  keys: readonly unknown[], wins: (value: unknown, best: unknown) => boolean,
  values: readonly unknown[], mask: readonly unknown[] | undefined,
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
    if (next < start) { next = start; }
    while (front < candidates.length && candidates[front]! < start) { front += 1; }
    for (; next <= end; next += 1) {
      const key = keys[next];
      if (key === null || values[next] === null || mask && !mask[next]) { continue; }
      while (candidates.length > front && wins(key, keys[candidates.at(-1)!])) { candidates.pop(); }
      candidates.push(next);
    }
    if (front > 1_024 && front * 2 > candidates.length) {
      candidates = candidates.slice(front);
      front = 0;
    }
    return candidates[front];
  };
}

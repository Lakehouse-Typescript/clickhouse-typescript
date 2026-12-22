import type { ColumnValue, TimeSeriesGridLayout } from './types.js';
import { floatBitsKey } from './float-bits.js';

export interface TimeSeriesGridSample { timestamp: number | bigint; value: number }
interface Bucket { index: bigint; samples: readonly TimeSeriesGridSample[] }
interface Summary {
  count: number;
  first: number;
  last: number;
  changes: number;
  extreme?: TimeSeriesGridSample;
  sum: number;
  compensation: number;
  mean: number;
  m2: number;
}

function empty(): Summary {
  return { count: 0, first: 0, last: 0, changes: 0, sum: 0, compensation: 0, mean: 0, m2: 0 };
}

function transition(previous: number, current: number, resets: boolean): boolean {
  if (resets) return current < previous;
  if (Number.isNaN(previous) && Number.isNaN(current)) return floatBitsKey(previous, 64) !== floatBitsKey(current, 64);
  return !Object.is(previous, current);
}

function extremeOf(left: TimeSeriesGridSample | undefined, right: TimeSeriesGridSample, maximum: boolean): TimeSeriesGridSample {
  if (left === undefined) return right;
  if (Number.isNaN(left.value)) return !Number.isNaN(right.value) || right.timestamp > left.timestamp ? right : left;
  if (Number.isNaN(right.value)) return left;
  if (right.value === left.value) return right.timestamp > left.timestamp ? right : left;
  return (maximum ? right.value > left.value : right.value < left.value) ? right : left;
}

function addCompensated(summary: Summary, value: number): void {
  const sum = summary.sum + value;
  if (!Number.isFinite(sum)) summary.compensation = 0;
  else if (Math.abs(summary.sum) >= Math.abs(value)) summary.compensation += (summary.sum - sum) + value;
  else summary.compensation += (value - sum) + summary.sum;
  summary.sum = sum;
}

function summarize(samples: readonly TimeSeriesGridSample[], operation: TimeSeriesGridLayout['operation']): Summary {
  const summary = empty();
  for (const sample of [...samples].sort((a, b) => a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0)) {
    if (operation === 'changes' || operation === 'resets') {
      if (summary.count === 0) summary.first = sample.value;
      else if (transition(summary.last, sample.value, operation === 'resets')) summary.changes++;
      summary.last = sample.value;
    } else if (operation === 'min' || operation === 'max' || operation === 'timestampofmin' || operation === 'timestampofmax') {
      summary.extreme = extremeOf(summary.extreme, sample, operation === 'max' || operation === 'timestampofmax');
    } else if (operation === 'sum' || operation === 'avg') {
      addCompensated(summary, sample.value);
    } else if (operation === 'stddev' || operation === 'stdvar') {
      const delta = sample.value - summary.mean;
      summary.mean += delta / (summary.count + 1);
      summary.m2 += delta * (sample.value - summary.mean);
    }
    summary.count++;
  }
  return summary;
}

function merge(target: Summary, source: Summary, operation: TimeSeriesGridLayout['operation']): void {
  if (source.count === 0) return;
  if (operation === 'sum' || operation === 'avg') {
    addCompensated(target, source.sum);
    target.compensation = Number.isFinite(target.sum) ? target.compensation + source.compensation : 0;
  } else if (operation === 'stddev' || operation === 'stdvar') {
    const total = target.count + source.count, delta = source.mean - target.mean;
    target.mean += delta * source.count / total;
    target.m2 += source.m2 + delta * delta * target.count * source.count / total;
  } else if (operation === 'changes' || operation === 'resets') {
    if (target.count === 0) target.first = source.first;
    else if (transition(target.last, source.first, operation === 'resets')) target.changes++;
    target.changes += source.changes;
    target.last = source.last;
  } else if (source.extreme !== undefined) {
    target.extreme = extremeOf(target.extreme, source.extreme, operation === 'max' || operation === 'timestampofmax');
  }
  target.count += source.count;
}

function unmerge(target: Summary, leaving: Summary, next: Summary | undefined, resets: boolean): void {
  target.count -= leaving.count;
  target.changes -= leaving.changes;
  if (next !== undefined) {
    if (transition(leaving.last, next.first, resets)) target.changes--;
    target.first = next.first;
  }
}

function result(summary: Summary, operation: TimeSeriesGridLayout['operation']): number | bigint | null {
  if (summary.count === 0) return null;
  switch (operation) {
    case 'count': return summary.count;
    case 'changes': case 'resets': return summary.changes;
    case 'min': case 'max': return summary.extreme!.value;
    case 'timestampofmin': case 'timestampofmax': return summary.extreme!.timestamp;
    case 'sum': return summary.sum + summary.compensation;
    case 'avg': return (summary.sum + summary.compensation) / summary.count;
    case 'stdvar': return summary.m2 / summary.count;
    case 'stddev': return Math.sqrt(summary.m2 / summary.count);
    default: throw new Error('Invalid time series statistic');
  }
}

interface StackEntry { single: Summary; combined: Summary }

export function timeSeriesGridStatisticValue(buckets: readonly Bucket[], layout: TimeSeriesGridLayout): ColumnValue {
  const { grid, operation } = layout;
  const summaries = buckets.map(({ index, samples }) => ({ index, summary: summarize(samples, operation) }));
  const ordered = operation === 'changes' || operation === 'resets';
  const variance = operation === 'stddev' || operation === 'stdvar';
  const sum = operation === 'sum' || operation === 'avg';
  const average = grid.bucketCount === 0n ? 0 : Number(grid.perWindow) * buckets.length / Number(grid.bucketCount);
  const twoStacks = !ordered && operation !== 'count' && (!variance && !sum ||
    (variance ? Math.floor(average) >= 4 || grid.perWindow >= 10n : Math.floor(average) >= 6 || grid.perWindow >= 18n));
  const back: StackEntry[] = [], front: StackEntry[] = [];
  let current = empty(), head = 0, tail = 0;
  const output: (number | bigint | null)[] = [];
  const push = (summary: Summary): void => {
    if (twoStacks) {
      const combined = { ...summary };
      if (back.length) merge(combined, back[back.length - 1]!.combined, operation);
      back.push({ single: summary, combined });
    } else if (ordered || operation === 'count') merge(current, summary, operation);
  };
  const pop = (): void => {
    if (twoStacks) {
      if (front.length === 0) {
        while (back.length !== 0) {
          const single = back.pop()!.single, combined = { ...single };
          if (front.length) merge(combined, front[front.length - 1]!.combined, operation);
          front.push({ single, combined });
        }
      }
      front.pop();
    } else if (ordered) {
      unmerge(current, summaries[head]!.summary, head + 1 < tail ? summaries[head + 1]!.summary : undefined, operation === 'resets');
    } else if (operation === 'count') current.count -= summaries[head]!.summary.count;
  };
  for (let point = 0; point < grid.size; point++) {
    const begin = BigInt(point) * grid.perStep;
    const lower = begin > grid.perWindow - grid.firstWindow ? begin - (grid.perWindow - grid.firstWindow) : 0n;
    const upper = begin + grid.firstWindow;
    while (tail < summaries.length && summaries[tail]!.index < upper) push(summaries[tail++]!.summary);
    while (head < tail && summaries[head]!.index < lower) { pop(); head++; }
    if (twoStacks) {
      current = empty();
      if (front.length) merge(current, front[front.length - 1]!.combined, operation);
      if (back.length) merge(current, back[back.length - 1]!.combined, operation);
    } else if (!ordered && operation !== 'count') {
      current = empty();
      for (let index = head; index < tail; index++) merge(current, summaries[index]!.summary, operation);
    }
    output.push(result(current, operation));
  }
  return output;
}

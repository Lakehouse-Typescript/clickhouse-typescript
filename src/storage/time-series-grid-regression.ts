import type { TimeSeriesGridSample } from './time-series-grid-statistics.js';
import type { ColumnValue, TimeSeriesGridLayout } from './types.js';

interface Moments { count: number; meanX: number; meanY: number; m2X: number; covariance: number }
interface Bucket { index: bigint; samples: readonly TimeSeriesGridSample[] }
interface StackEntry { single: Moments; combined: Moments }

function empty(): Moments { return { count: 0, meanX: 0, meanY: 0, m2X: 0, covariance: 0 }; }

function add(summary: Moments, x: number, y: number): void {
  summary.count++;
  const dx = x - summary.meanX;
  summary.meanX += dx / summary.count;
  summary.meanY += (y - summary.meanY) / summary.count;
  summary.m2X += dx * (x - summary.meanX);
  summary.covariance += dx * (y - summary.meanY);
}

function merge(target: Moments, source: Moments): void {
  if (source.count === 0) return;
  const a = target.count, b = source.count, total = a + b;
  const dx = source.meanX - target.meanX, dy = source.meanY - target.meanY;
  target.meanX += dx * b / total;
  target.meanY += dy * b / total;
  target.m2X += source.m2X + dx * dx * a * b / total;
  target.covariance += source.covariance + dx * dy * a * b / total;
  target.count += b;
}

export function timeSeriesGridRegressionValue(buckets: readonly Bucket[], layout: TimeSeriesGridLayout): ColumnValue {
  const { grid, operation, timestampScale } = layout;
  let base = grid.start / grid.multiplier;
  const signed = layout.timestampType.startsWith('DateTime64');
  const min = signed ? -(1n << 63n) : 0n;
  const max = signed ? (1n << 63n) - 1n : 0xffff_ffffn;
  if (base < min) base = min;
  if (base > max) base = max;
  const summaries = buckets.map(({ index, samples }) => {
    const summary = empty();
    for (const sample of [...samples].sort((a, b) => a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0)) {
      add(summary, Number(BigInt(sample.timestamp) - base), sample.value);
    }
    return { index, summary };
  });
  const average = grid.bucketCount === 0n ? 0 : Number(grid.perWindow) * buckets.length / Number(grid.bucketCount);
  const twoStacks = Math.floor(average) >= 4 || grid.perWindow >= 12n;
  const back: StackEntry[] = [], front: StackEntry[] = [];
  const output: ColumnValue[] = [];
  const ticksPerSecond = 10 ** timestampScale;
  let head = 0, tail = 0;
  for (let point = 0; point < grid.size; point++) {
    const begin = BigInt(point) * grid.perStep;
    const lower = begin > grid.perWindow - grid.firstWindow ? begin - (grid.perWindow - grid.firstWindow) : 0n;
    const upper = begin + grid.firstWindow;
    while (tail < summaries.length && summaries[tail]!.index < upper) {
      const single = summaries[tail++]!.summary;
      if (twoStacks) {
        const combined = back.length ? { ...back[back.length - 1]!.combined } : { ...single };
        if (back.length) merge(combined, single);
        back.push({ single, combined });
      }
    }
    while (head < tail && summaries[head]!.index < lower) {
      if (twoStacks) {
        if (front.length === 0) while (back.length) {
          const single = back.pop()!.single, combined = { ...single };
          if (front.length) merge(combined, front[front.length - 1]!.combined);
          front.push({ single, combined });
        }
        front.pop();
      }
      head++;
    }
    const current = empty();
    if (twoStacks) {
      if (front.length) merge(current, front[front.length - 1]!.combined);
      if (back.length) merge(current, back[back.length - 1]!.combined);
    } else for (let index = head; index < tail; index++) merge(current, summaries[index]!.summary);
    if (current.count < 2 || current.m2X === 0) {
      output.push(operation === 'linearregression' ? [null, null] : null);
      continue;
    }
    const slope = current.covariance / current.m2X;
    const slopePerSecond = slope * ticksPerSecond;
    if (operation === 'deriv') output.push(slopePerSecond);
    else {
      const gridX = Number(grid.start + BigInt(point) * grid.step - base * grid.multiplier) / Number(grid.multiplier);
      if (operation === 'predictlinear') {
        const intercept = current.meanY - slope * current.meanX;
        output.push(slope * (gridX + layout.predictionOffset * ticksPerSecond) + intercept);
      } else output.push([current.meanY + slope * (gridX - current.meanX), slopePerSecond]);
    }
  }
  return output;
}

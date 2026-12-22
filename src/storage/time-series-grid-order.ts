import type { TimeSeriesGridSample } from './time-series-grid-statistics.js';
import type { ColumnValue, TimeSeriesGridLayout } from './types.js';
import { floatBitsKey } from './float-bits.js';

interface Bucket { index: bigint; samples: readonly TimeSeriesGridSample[] }
const negativeZero = Symbol();

function valueKey(value: number): number | string | symbol {
  if (Object.is(value, -0)) return negativeZero;
  return Number.isNaN(value) ? 'nan:' + floatBitsKey(value, 64) : value;
}

class WindowValues {
  private readonly values: number[];
  private readonly ranks = new Map<number | string | symbol, number>();
  private readonly tree: Float64Array;
  count = 0;

  constructor(buckets: readonly Bucket[]) {
    const unique = new Map<number | string | symbol, number>();
    for (const bucket of buckets) for (const { value } of bucket.samples) unique.set(valueKey(value), value);
    this.values = [...unique.values()].sort((a, b) =>
      Number.isNaN(a) ? Number.isNaN(b) ? 0 : -1 : Number.isNaN(b) ? 1 : a < b ? -1 : a > b ? 1 : 0);
    this.values.forEach((value, index) => this.ranks.set(valueKey(value), index + 1));
    this.tree = new Float64Array(this.values.length + 1);
  }

  update(value: number, delta: number): void {
    this.count += delta;
    for (let index = this.ranks.get(valueKey(value))!; index < this.tree.length; index += index & -index) this.tree[index] = this.tree[index]! + delta;
  }

  at(rank: number): number {
    let index = 0;
    for (let step = 2 ** Math.floor(Math.log2(this.values.length)); step >= 1; step /= 2) {
      const next = index + step;
      if (next < this.tree.length && this.tree[next]! <= rank) { rank -= this.tree[next]!; index = next; }
    }
    return this.values[index]!;
  }

  quantile(phi: number): number | null {
    if (!this.count) return null;
    if (Number.isNaN(phi)) return NaN;
    if (phi < 0) return -Infinity;
    if (phi > 1) return Infinity;
    const rank = phi * (this.count - 1), lower = Math.floor(rank), upper = Math.ceil(rank);
    if (lower === upper) return this.at(lower);
    const weight = rank - lower;
    return this.at(lower) * (1 - weight) + this.at(upper) * weight;
  }

  private deviation(median: number, rank: number, withNext: boolean): [number, number] {
    const first = (begin: number): number => median - this.at(begin);
    const last = (begin: number): number => this.at(begin + rank) - median;
    let low = 0, high = this.count - rank - 1;
    while (low < high) {
      const middle = low + Math.floor((high - low) / 2);
      if (first(middle) <= last(middle)) high = middle;
      else low = middle + 1;
    }
    const at = Math.max(first(low), last(low));
    const before = low > 0 ? Math.max(first(low - 1), last(low - 1)) : Infinity;
    const smallest = Math.min(at, before);
    if (!withNext) return [smallest, 0];
    const begin = before < at ? low - 1 : low;
    return [smallest, Math.min(begin > 0 ? Math.abs(this.at(begin - 1) - median) : Infinity,
      begin + rank + 1 < this.count ? Math.abs(this.at(begin + rank + 1) - median) : Infinity)];
  }

  mad(): number | null {
    if (!this.count) return null;
    const median = this.quantile(0.5)!;
    if (!Number.isFinite(median) || Number.isNaN(this.at(0))) return NaN;
    const [lower, upper] = this.deviation(median, Math.floor((this.count - 1) / 2), this.count % 2 === 0);
    return this.count % 2 ? lower : lower * 0.5 + upper * 0.5;
  }
}

export function timeSeriesGridOrderValue(buckets: readonly Bucket[], layout: TimeSeriesGridLayout, phi: readonly number[]): ColumnValue {
  const { grid, operation } = layout;
  const window = new WindowValues(buckets), output: (number | null)[] = [];
  let head = 0, tail = 0;
  for (let point = 0; point < grid.size; point++) {
    const begin = BigInt(point) * grid.perStep;
    const lower = begin > grid.perWindow - grid.firstWindow ? begin - (grid.perWindow - grid.firstWindow) : 0n;
    const upper = begin + grid.firstWindow;
    while (tail < buckets.length && buckets[tail]!.index < upper) {
      for (const sample of buckets[tail++]!.samples) window.update(sample.value, 1);
    }
    while (head < tail && buckets[head]!.index < lower) {
      for (const sample of buckets[head++]!.samples) window.update(sample.value, -1);
    }
    output.push(operation === 'mad' ? window.mad() : window.quantile(phi.length === 1 ? phi[0]! : phi[point] ?? 0));
  }
  return output;
}

import { statisticNumber, varianceFloat32 } from './variance.js';
import type { DataType } from './types.js';

export interface BivariateAccumulator extends Record<string, unknown> {
  count: number | bigint;
  x: number;
  y: number;
  xy: number;
  x2: number;
  y2: number;
}

export function bivariateFloat32(types: readonly DataType[]): boolean {
  return types.length === 2 && types.every(varianceFloat32);
}

export function emptyBivariate(stable: boolean): BivariateAccumulator {
  return { count: stable ? 0n : 0, x: 0, y: 0, xy: 0, x2: 0, y2: 0 };
}

export function addBivariate(state: BivariateAccumulator, values: readonly unknown[], types: readonly DataType[], name: string): void {
  if (values.some((value) => value === null)) return;
  const x = statisticNumber(values[0], types[0]!);
  const y = statisticNumber(values[1], types[1]!);
  const corr = name.startsWith('corr');
  if (name.endsWith('stable')) {
    const count = BigInt.asUintN(64, (state.count as bigint) + 1n);
    const dx = x - state.x;
    const dy = y - state.y;
    const oldY = state.y;
    state.x += dx / Number(count);
    state.y += dy / Number(count);
    state.xy += (x - state.x) * (y - oldY);
    if (corr) {
      state.x2 += dx * (x - state.x);
      state.y2 += dy * (y - state.y);
    }
    state.count = count;
    return;
  }
  const round = bivariateFloat32(types) ? Math.fround : (n: number): number => n;
  state.count = round((state.count as number) + 1);
  state.x = round(state.x + x);
  state.y = round(state.y + y);
  state.xy = round(state.xy + round(x * y));
  if (corr) {
    state.x2 = round(state.x2 + round(x * x));
    state.y2 = round(state.y2 + round(y * y));
  }
}

export function mergeBivariate(
  left: BivariateAccumulator, right: BivariateAccumulator, types: readonly DataType[], name: string,
): BivariateAccumulator {
  if (!name.endsWith('stable')) {
    const round = bivariateFloat32(types) ? Math.fround : (n: number): number => n;
    return { count: round((left.count as number) + (right.count as number)),
      x: round(left.x + right.x), y: round(left.y + right.y), xy: round(left.xy + right.xy),
      x2: round(left.x2 + right.x2), y2: round(left.y2 + right.y2) };
  }
  const a = left.count as bigint;
  const b = right.count as bigint;
  if (b === 0n) return { ...left };
  if (a === 0n) return { ...right };
  const count = BigInt.asUintN(64, a + b);
  const factor = Number(a) * Number(b) / Number(count);
  const dx = left.x - right.x;
  const dy = left.y - right.y;
  const min = Math.min(Number(a), Number(b));
  const max = Math.max(Number(a), Number(b));
  const comparable = min > 10000 && 1 - min / max < 0.001;
  const mean = (l: number, r: number, delta: number): number => comparable
    ? (Number(b) * r + Number(a) * l) / Number(count) : r + delta * (Number(a) / Number(count));
  return { count, x: mean(left.x, right.x, dx), y: mean(left.y, right.y, dy),
    xy: left.xy + (right.xy + dx * dy * factor),
    x2: left.x2 + right.x2 + dx * dx * factor, y2: left.y2 + right.y2 + dy * dy * factor };
}

export function finalizeBivariate(state: BivariateAccumulator, types: readonly DataType[], name: string): number {
  const corr = name.startsWith('corr');
  const sample = name.includes('samp');
  if (name.endsWith('stable')) {
    const count = state.count as bigint;
    if (count < (corr || sample ? 2n : 1n)) return Infinity;
    return corr ? state.xy / Math.sqrt(state.x2 * state.y2) : state.xy / Number(sample ? count - 1n : count);
  }
  const round = bivariateFloat32(types) ? Math.fround : (n: number): number => n;
  const count = state.count as number;
  if (count === 0) return NaN;
  const product = round(state.x * state.y);
  if (!corr) return round(round(state.xy - round(product / count)) / (sample ? round(count - 1) : count));
  const numerator = round(round(count * state.xy) - product);
  const xVariance = round(round(count * state.x2) - round(state.x * state.x));
  const yVariance = round(round(count * state.y2) - round(state.y * state.y));
  return round(numerator / round(Math.sqrt(round(xVariance * yVariance))));
}

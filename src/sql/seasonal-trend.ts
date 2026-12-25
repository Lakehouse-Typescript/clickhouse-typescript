/**
 * STL, a decomposition into season, trend and rest through LOESS (Cleveland et al., 1990), as in the C++ library
 * stl-cpp (MIT or Unlicense). Values are single precision and sums of weights are double precision, as in the library.
 */
export interface SeasonalTrend {
  readonly seasonal: Float32Array;
  readonly trend: Float32Array;
  readonly remainder: Float32Array;
}

const round = Math.fround;

/** The fitted value at `x`, or `undefined` when all weights are zero. Positions count from 1. */
function estimate(
  y: Float32Array, count: number, length: number, linear: boolean, x: number, left: number, right: number, weights: Float32Array,
): number | undefined {
  const range = count - 1;
  let width = Math.max(round(x - left), round(right - x));
  if (length > count) width = round(width + Math.floor((length - count) / 2));
  const far = 0.999 * width;
  const near = 0.001 * width;
  let total = 0;
  for (let j = left; j <= right; j++) {
    weights[j - 1] = 0;
    const distance = Math.abs(round(j - x));
    if (distance > far) continue;
    if (distance <= near) weights[j - 1] = 1;
    else {
      const ratio = round(distance / width);
      const rest = 1 - ratio * ratio * ratio;
      weights[j - 1] = rest * rest * rest;
    }
    total += weights[j - 1]!;
  }
  if (total <= 0) return undefined;
  for (let j = left; j <= right; j++) weights[j - 1] = weights[j - 1]! / total;
  if (width > 0 && linear) {
    let center = 0;
    for (let j = left; j <= right; j++) center += round(weights[j - 1]! * j);
    let slope = x - center;
    let spread = 0;
    for (let j = left; j <= right; j++) spread += weights[j - 1]! * (j - center) * (j - center);
    if (Math.sqrt(spread) > 0.001 * range) {
      slope /= spread;
      for (let j = left; j <= right; j++) weights[j - 1] = weights[j - 1]! * (slope * (j - center) + 1);
    }
  }
  let result = 0;
  for (let j = left; j <= right; j++) result = round(result + round(weights[j - 1]! * y[j - 1]!));
  return result;
}

function smooth(
  y: Float32Array, count: number, length: number, linear: boolean, jump: number, target: Float32Array, weights: Float32Array,
): void {
  if (count < 2) {
    target[0] = y[0]!;
    return;
  }
  const step = Math.min(jump, count - 1);
  const half = (length + 1) >> 1;
  let left = 1;
  let right = length >= count ? count : length;
  const fit = (position: number): void => {
    target[position - 1] = estimate(y, count, length, linear, position, left, right, weights) ?? y[position - 1]!;
  };
  for (let i = 1; i <= count; i += step) {
    if (length < count && step === 1) {
      if (i > half && right !== count) {
        left++;
        right++;
      }
    } else if (length < count) {
      if (i < half) left = 1;
      else if (i >= count - half + 1) left = count - length + 1;
      else left = i - half + 1;
      right = left + length - 1;
    }
    fit(i);
  }
  if (step === 1) return;
  const interpolate = (from: number, to: number): void => {
    const delta = round(round(target[to - 1]! - target[from - 1]!) / (to - from));
    for (let j = from + 1; j < to; j++) target[j - 1] = target[from - 1]! + round(delta * (j - from));
  };
  for (let i = 1; i <= count - step; i += step) interpolate(i, i + step);
  const last = Math.floor((count - 1) / step) * step + 1;
  if (last !== count) {
    fit(count);
    if (last !== count - 1) interpolate(last, count);
  }
}

function movingAverage(source: Float32Array, count: number, length: number, target: Float32Array): void {
  let sum = 0;
  for (let index = 0; index < length; index++) sum += source[index]!;
  target[0] = sum / length;
  for (let index = 1; index <= count - length; index++) {
    sum = sum - source[index - 1]! + source[index + length - 1]!;
    target[index] = sum / length;
  }
}

function smoothSeasons(
  y: Float32Array, count: number, period: number, length: number, jump: number, target: Float32Array, weights: Float32Array,
): void {
  const values = new Float32Array(count);
  const smoothed = new Float32Array(count + 2);
  for (let j = 1; j <= period; j++) {
    const cycles = Math.floor((count - j) / period) + 1;
    for (let i = 0; i < cycles; i++) values[i] = y[i * period + j - 1]!;
    smooth(values, cycles, length, false, jump, smoothed.subarray(1), weights);
    smoothed[0] = estimate(values, cycles, length, false, 0, 1, Math.min(length, cycles), weights) ?? smoothed[1]!;
    smoothed[cycles + 1] = estimate(values, cycles, length, false, cycles + 1, Math.max(1, cycles - length + 1), cycles, weights) ??
      smoothed[cycles]!;
    for (let i = 0; i < cycles + 2; i++) target[i * period + j - 1] = smoothed[i]!;
  }
}

const odd = (value: number): number => value % 2 === 0 ? value + 1 : value;

export function decomposeSeasonalTrend(series: readonly number[], requestedPeriod: number): SeasonalTrend {
  const y = Float32Array.from(series);
  const count = y.length;
  const period = Math.max(requestedPeriod, 2);
  const seasonLength = odd(Math.max(requestedPeriod, 3));
  const trendLength = odd(Math.max(Math.ceil(1.5 * period / (1 - 1.5 / seasonLength)), 3));
  const filterLength = odd(period);
  const extended = count + 2 * period;
  const seasonal = new Float32Array(count);
  const trend = new Float32Array(count);
  const work = new Float32Array(extended);
  const seasons = new Float32Array(extended);
  const average = new Float32Array(extended);
  const weights = new Float32Array(extended);
  for (let round = 0; round < 2; round++) {
    for (let index = 0; index < count; index++) work[index] = y[index]! - trend[index]!;
    smoothSeasons(work, count, period, seasonLength, Math.ceil(seasonLength / 10), seasons, weights);
    movingAverage(seasons, extended, period, average);
    movingAverage(average, extended - period + 1, period, work);
    movingAverage(work, extended - 2 * period + 2, 3, average);
    smooth(average, count, filterLength, true, Math.ceil(filterLength / 10), work, weights);
    for (let index = 0; index < count; index++) seasonal[index] = seasons[period + index]! - work[index]!;
    for (let index = 0; index < count; index++) work[index] = y[index]! - seasonal[index]!;
    smooth(work, count, trendLength, true, Math.ceil(trendLength / 10), trend, weights);
  }
  return { seasonal, trend, remainder: y.map((value, index) => round(value - seasonal[index]!) - trend[index]!) };
}

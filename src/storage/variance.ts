import { decimalTypeInfo } from './decimal.js';
import { decimalToFloat64 } from './integer-to-float.js';
import { dateTime64PrecisionOf, isLowCardinalityDataType, lowCardinalityElementDataType, type DataType } from './types.js';

export interface VarianceAccumulator extends Record<string, unknown> {
  count: number | bigint;
  sum: number;
  sumSquares: number;
  mean: number;
  m2: number;
}

export function varianceFloat32(type: DataType): boolean {
  const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  return (scalar.startsWith('Nullable(') ? scalar.slice(9, -1) : scalar) === 'Float32';
}

export function emptyVariance(stable: boolean): VarianceAccumulator {
  return { count: stable ? 0n : 0, sum: 0, sumSquares: 0, mean: 0, m2: 0 };
}

export function statisticNumber(value: unknown, type: DataType): number {
  const scalar = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  const decimal = decimalTypeInfo(scalar);
  const scalarType = scalar.startsWith('Nullable(') ? scalar.slice(9, -1) as DataType : scalar;
  const precision = scalarType.startsWith('DateTime64') ? dateTime64PrecisionOf(scalarType) ?? 3 : undefined;
  const numeric = decimal !== undefined && typeof value === 'bigint'
    ? decimalToFloat64(value, decimal)
    : precision !== undefined && typeof value === 'bigint' ? Number(value) / 10 ** precision : Number(value);
  return varianceFloat32(type) ? Math.fround(numeric) : numeric;
}

export function addVariance(state: VarianceAccumulator, value: unknown, type: DataType, stable: boolean): void {
  const x = statisticNumber(value, type);
  if (stable) {
    const count = BigInt.asUintN(64, (state.count as bigint) + 1n);
    const delta = x - state.mean;
    state.mean += delta / Number(count);
    state.m2 += delta * (x - state.mean);
    state.count = count;
    return;
  }
  const round = varianceFloat32(type) ? Math.fround : (n: number): number => n;
  const input = round(x);
  state.count = round((state.count as number) + 1);
  state.sum = round(state.sum + input);
  state.sumSquares = round(state.sumSquares + round(input * input));
}

export function mergeVariance(left: VarianceAccumulator, right: VarianceAccumulator, stable: boolean, float32: boolean): VarianceAccumulator {
  if (!stable) {
    const round = float32 ? Math.fround : (n: number): number => n;
    return { ...left, count: round((left.count as number) + (right.count as number)),
      sum: round(left.sum + right.sum), sumSquares: round(left.sumSquares + right.sumSquares) };
  }
  const a = left.count as bigint;
  const b = right.count as bigint;
  if (b === 0n) return { ...left };
  if (a === 0n) return { ...right };
  const total = BigInt.asUintN(64, a + b);
  const factor = Number(a) * Number(b) / Number(total);
  const delta = left.mean - right.mean;
  const min = Math.min(Number(a), Number(b));
  const max = Math.max(Number(a), Number(b));
  const comparable = min > 10000 && 1 - min / max < 0.001;
  const mean = comparable ? (Number(b) * right.mean + Number(a) * left.mean) / Number(total)
    : right.mean + delta * (Number(a) / Number(total));
  return { ...left, count: total, mean, m2: left.m2 + (right.m2 + delta * delta * factor) };
}

export function finalizeVariance(state: VarianceAccumulator, name: string, float32: boolean): number {
  const stable = name.endsWith('stable');
  const sample = name.includes('samp');
  let result: number;
  if (stable) {
    const count = state.count as bigint;
    result = count < (sample ? 2n : 1n) ? Infinity : state.m2 / Number(sample ? count - 1n : count);
  } else {
    const round = float32 ? Math.fround : (n: number): number => n;
    const count = state.count as number;
    if (count < (sample ? 2 : 1)) return NaN;
    const numerator = round(state.sumSquares - round(round(state.sum * state.sum) / count));
    result = round(numerator / (sample ? round(count - 1) : count));
    // ClickHouse also turns NaN into zero here, so infinite values or NaN in the column give 0.
    if (!(result > 0)) result = 0;
  }
  if (name.startsWith('stddev')) result = Math.sqrt(result);
  return !stable && float32 ? Math.fround(result) : result;
}

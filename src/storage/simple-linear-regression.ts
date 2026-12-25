import { decimalTypeInfo } from './decimal.js';
import { decimalToFloat64 } from './integer-to-float.js';
import { isLowCardinalityDataType, lowCardinalityElementDataType, type DataType } from './types.js';

export interface SimpleLinearRegressionState extends Record<string, unknown> {
  count: bigint;
  x: number;
  y: number;
  xx: number;
  xy: number;
}

function regressionNumber(value: unknown, type: DataType): number {
  if (isLowCardinalityDataType(type)) return regressionNumber(value, lowCardinalityElementDataType(type));
  if (type.startsWith('Nullable(')) return regressionNumber(value, type.slice(9, -1) as DataType);
  const decimal = decimalTypeInfo(type);
  return decimal !== undefined && typeof value === 'bigint' ? decimalToFloat64(value, decimal) : Number(value);
}

export function emptySimpleLinearRegression(): SimpleLinearRegressionState {
  return { count: 0n, x: 0, y: 0, xx: 0, xy: 0 };
}

export function addSimpleLinearRegression(state: SimpleLinearRegressionState, values: readonly unknown[], types: readonly DataType[]): void {
  if (values.some((value) => value == null)) return;
  const x = regressionNumber(values[0], types[0]!);
  const y = regressionNumber(values[1], types[1]!);
  state.count = BigInt.asUintN(64, state.count + 1n);
  state.x += x;
  state.y += y;
  state.xx += x * x;
  state.xy += x * y;
}

export function mergeSimpleLinearRegression(
  left: SimpleLinearRegressionState, right: SimpleLinearRegressionState,
): SimpleLinearRegressionState {
  return { count: BigInt.asUintN(64, left.count + right.count), x: left.x + right.x, y: left.y + right.y,
    xx: left.xx + right.xx, xy: left.xy + right.xy };
}

export function simpleLinearRegressionValue(state: SimpleLinearRegressionState): readonly number[] {
  const count = Number(state.count);
  const divisor = state.xx * count - state.x * state.x;
  const slope = divisor === 0 ? NaN : (state.xy * count - state.x * state.y) / divisor;
  const intercept = count === 0 ? NaN : (state.y - slope * state.x) / count;
  return [slope, intercept];
}

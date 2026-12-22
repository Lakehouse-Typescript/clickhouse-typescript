import { decimalTypeInfo } from './decimal.js';
import { baseDataType, type ColumnValue, type DataType } from './types.js';

type Value = number | bigint | boolean;
type Entry = { value: unknown; weight: bigint };

function numeric(value: unknown): Value {
  if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') {
    throw new Error('Invalid interpolated weighted quantile value');
  }
  return value;
}

function dyadic(value: number): [bigint, bigint] {
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeDoubleLE(value);
  const bits = bytes.readBigUInt64LE(), exponent = Number((bits >> 52n) & 0x7ffn);
  const significand = (bits & 0x000f_ffff_ffff_ffffn) | (exponent === 0 ? 0n : 1n << 52n);
  return [significand, 1n << BigInt(exponent === 0 ? 1074 : 1075 - exponent)];
}

function interpolateInteger(lo: bigint, hi: bigint, numerator: number, denominator: number, width: number, signed: boolean): bigint {
  if (lo === hi || !(numerator > 0) || !(denominator > 0)) return lo;
  if (!(numerator < denominator)) return hi;
  const difference = hi - lo, maximum = signed ? (1n << BigInt(width - 1)) - 1n : (1n << BigInt(width)) - 1n;
  const minimum = signed ? -maximum - 1n : 0n;
  const exactFloat = width <= 54 || lo >= -(1n << 53n) && lo <= 1n << 53n && hi >= -(1n << 53n) && hi <= 1n << 53n;
  if (exactFloat && difference >= minimum && difference <= maximum) {
    return BigInt(Math.trunc(Number(lo) + Number(difference) / denominator * numerator));
  }
  const [a, b] = dyadic(numerator), [c, d] = dyadic(denominator);
  return (lo * b * c + difference * a * d) / (b * c);
}

export function interpolatedWeightedQuantileValues(
  entries: Iterable<Entry>, levels: readonly (number | bigint)[] | undefined, plural: boolean, type: DataType,
): ColumnValue {
  const base = baseDataType(type), decimal = decimalTypeInfo(type);
  const floating = base === 'Float32' || base === 'Float64';
  const width = decimal?.width ?? (base === 'Date' ? 16 : base === 'DateTime' ? 32 : base === 'DateTime64' ? 64
    : base === 'Bool' ? 8 : Number(/\d+/.exec(base)?.[0] ?? 64));
  const signed = decimal !== undefined || base.startsWith('Int') || base === 'DateTime64';
  const pairs = [...entries].map(({ value, weight }) => ({ value: numeric(value), weight: Number(weight) }));
  if (pairs.length === 0) {
    const zero = decimal !== undefined || base === 'DateTime64' || /^(?:U?Int(?:64|128|256))$/.test(base) ? 0n
      : base === 'Bool' ? false : 0;
    const empty = floating && !plural ? NaN : zero;
    return plural ? (levels ?? [0.5]).map(() => empty) : empty;
  }
  let total = 0;
  for (const pair of pairs) total += pair.weight;
  pairs.sort((a, b) => a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
  let accumulated = 0;
  const percentiles = pairs.map(({ weight }) => {
    accumulated += weight;
    return total === 0 ? weight : (accumulated - 0.5 * weight) / total;
  });
  const result = (levels ?? [0.5]).map((requested): ColumnValue => {
    const level = Number(requested), size = pairs.length;
    let index = 0;
    if (size >= 2) {
      if (level >= percentiles[size - 2]!) index = size - 2;
      else {
        let start = 0, end = size - 1;
        while (start <= end) {
          const mid = start + Math.floor((end - start) / 2);
          if (mid >= size - 1) break;
          if (level > percentiles[mid + 1]!) start = mid + 1;
          else { index = mid; end = mid - 1; }
        }
      }
    }
    const next = Math.min(index + 1, size - 1), lower = percentiles[index]!, upper = percentiles[next]!;
    let lo = pairs[index]!.value, hi = pairs[next]!.value;
    if (level < lower) hi = lo;
    if (level > upper) lo = hi;
    const denominator = upper - lower || 1, numerator = level - lower;
    if (floating) {
      const difference = base === 'Float32' ? Math.fround(Number(hi) - Number(lo)) : Number(hi) - Number(lo);
      const value = Number(lo) + difference / denominator * numerator;
      return base === 'Float32' ? Math.fround(value) : value;
    }
    const value = interpolateInteger(BigInt(lo), BigInt(hi), numerator, denominator, width, signed);
    if (base === 'Bool') return value !== 0n;
    return decimal !== undefined || base === 'DateTime64' || width > 32 ? value : Number(value);
  });
  return plural ? result : result[0]!;
}

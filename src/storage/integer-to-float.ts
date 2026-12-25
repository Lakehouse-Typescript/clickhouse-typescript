const LIMB_MASK = (1n << 64n) - 1n;

export function roundIntegerToPrecision(value: bigint, precision: number): bigint {
  if (value === 0n) return value;
  const shift = BigInt(value.toString(2).length - precision);
  if (shift <= 0n) return value;
  const high = value >> shift;
  const remainder = value - (high << shift);
  const half = 1n << (shift - 1n);
  const roundUp = remainder > half || remainder === half && (high & 1n) !== 0n;
  return (high + (roundUp ? 1n : 0n)) << shift;
}

function extendedInteger(magnitude: bigint): bigint {
  if (magnitude <= LIMB_MASK) return magnitude;
  // ClickHouse converts wide integers through an extended-precision accumulator.
  const limbs: bigint[] = [];
  for (let remaining = magnitude; remaining !== 0n; remaining >>= 64n) limbs.push(remaining & LIMB_MASK);
  let result = 0n;
  for (let index = limbs.length - 1; index >= 0; index -= 1) {
    const previous = result;
    result = roundIntegerToPrecision(result * LIMB_MASK, 64);
    result = roundIntegerToPrecision(result + previous, 64);
    result = roundIntegerToPrecision(result + limbs[index]!, 64);
  }
  return result;
}

export function wideIntegerToFloat64(value: bigint): number {
  const negative = value < 0n;
  const result = extendedInteger(negative ? -value : value);
  return Number(negative ? -result : result);
}

export function integerToFloat32(value: bigint, wide: boolean): number {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const result = roundIntegerToPrecision(wide ? extendedInteger(magnitude) : magnitude, 24);
  return Math.fround(Number(negative ? -result : result));
}

/** ClickHouse divides the stored integer by the scale, so the result is not always the nearest number to the decimal text. */
export function decimalToFloat64(value: bigint, decimal: { readonly width: number; readonly scale: number }): number {
  const integer = decimal.width >= 128 ? wideIntegerToFloat64(value) : Number(value);
  return integer / Number(10n ** BigInt(decimal.scale));
}

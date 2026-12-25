import { roundIntegerToPrecision } from '../storage/integer-to-float.js';

const LIMB_BITS = 64n;
const LIMB_MASK = (1n << LIMB_BITS) - 1n;
const SIGNED_LIMIT = 2 ** 63;

function roundedRatioFloor(numerator: bigint, denominator: bigint, precision: number): bigint {
  let exponent = numerator.toString(2).length - denominator.toString(2).length;
  if (exponent >= 0 ? numerator < denominator << BigInt(exponent) :
    numerator << BigInt(-exponent) < denominator) exponent -= 1;
  const shift = exponent - precision + 1;
  const scaledNumerator = shift < 0 ? numerator << BigInt(-shift) : numerator;
  const scaledDenominator = shift > 0 ? denominator << BigInt(shift) : denominator;
  let quotient = scaledNumerator / scaledDenominator;
  const remainder = scaledNumerator % scaledDenominator;
  if (remainder * 2n > scaledDenominator ||
      remainder * 2n === scaledDenominator && (quotient & 1n) !== 0n) quotient += 1n;
  return shift < 0 ? quotient >> BigInt(-shift) : quotient << BigInt(shift);
}

function doubleMultiplier(value: bigint): bigint {
  const high = value >> LIMB_BITS;
  const low = value & LIMB_MASK;
  return (high > LIMB_MASK ? doubleMultiplier(high) : high) * LIMB_MASK + low;
}

export function floatToWideInteger(value: number, source: 'Float32' | 'Float64' | 'BFloat16'): bigint {
  if (!Number.isFinite(value)) throw new Error('Cannot convert an infinite or NaN value to an integer');
  if (source === 'Float32') {
    // The native Float32 cast extends the sign of the original value into the upper limbs.
    const low = value < -SIGNED_LIMIT || value >= SIGNED_LIMIT
      ? 1n << 63n : BigInt.asUintN(64, BigInt(Math.trunc(value)));
    return value < 0 ? low - (1n << LIMB_BITS) : low;
  }
  if (source === 'BFloat16') {
    // BFloat16 is converted through an unsigned 64-bit value.
    if (value < -SIGNED_LIMIT || value >= 2 ** 64) return 1n << 63n;
    return BigInt.asUintN(64, BigInt(Math.trunc(value)));
  }
  if (value > -SIGNED_LIMIT && value < SIGNED_LIMIT) return BigInt(Math.trunc(value));
  // The native Float64 cast builds wide values with extended-precision arithmetic.
  const magnitude = BigInt(Math.abs(value));
  const alpha = roundedRatioFloor(magnitude, LIMB_MASK, 64);
  const high = alpha < LIMB_MASK ? alpha : doubleMultiplier(BigInt(Number(alpha)));
  const product = roundIntegerToPrecision(alpha * LIMB_MASK, 64);
  const remainder = BigInt.asUintN(64, magnitude - product);
  const result = high * LIMB_MASK + remainder;
  return value < 0 ? -result : result;
}

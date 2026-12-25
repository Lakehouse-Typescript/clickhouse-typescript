import { specialMath } from './special-math.js';

function squareRoot(value: bigint): bigint {
  let root = 1n << BigInt((value.toString(16).length * 4 + 1) >> 1);
  for (;;) {
    const next = (root + value / root) >> 1n;
    if (next >= root) return root;
    root = next;
  }
}

function inverseTangent(divisor: bigint, one: bigint): bigint {
  let power = one / divisor;
  let result = power;
  for (let index = 3n; power !== 0n; index += 2n) {
    power /= -(divisor * divisor);
    result += power / index;
  }
  return result;
}

/** The exact value of a double as a fixed-point number with `bits` binary digits after the point. */
function fixedPoint(value: number, bits: number): bigint {
  const words = new DataView(new ArrayBuffer(8));
  words.setFloat64(0, value);
  const raw = words.getBigUint64(0);
  const biased = Number((raw >> 52n) & 0x7ffn);
  const mantissa = (raw & 0xfffffffffffffn) | (biased === 0 ? 0n : 1n << 52n);
  const shift = bits + Math.max(biased, 1) - 1075;
  return shift >= 0 ? mantissa << BigInt(shift) : mantissa >> BigInt(-shift);
}

/** Corrects a solution of erfc(x) = z, for 0 < z < 1, that is already accurate to a few units in the last place. */
function refineErfcInverse(estimate: number, z: number): number {
  const exponent = estimate * estimate * 1.4426950408889634;
  const bits = 192 + Math.ceil(3 * exponent) + 60;
  const shift = BigInt(bits);
  const one = 1n << shift;
  const pi = 4n * (4n * inverseTangent(5n, one) - inverseTangent(239n, one));
  const scale = (2n * one * one) / squareRoot(pi << shift);
  const x = fixedPoint(estimate, bits);
  const square = (x * x) >> shift;
  let power = x;
  let erf = x;
  for (let index = 1n; power !== 0n; index++) {
    power = (-power * square >> shift) / index;
    if (power === -1n) break;
    erf += power / (2n * index + 1n);
  }
  const difference = one - ((erf * scale) >> shift) - fixedPoint(z, bits);
  const extra = Math.max(0, Math.ceil(exponent));
  const slope = 2 / Math.sqrt(Math.PI) * Math.exp(-estimate * estimate) * 2 ** extra;
  return estimate + Number(difference >> BigInt(bits - 192 - extra)) / 2 ** 192 / slope;
}

const inverses = new Map<number, number>();

/** The inverse of erfc for arguments between 0 and 2, rounded to the nearest double. */
export function erfcInverse(z: number): number {
  if (z > 1) return -erfcInverse(2 - z);
  if (z === 1) return 0;
  if (!(z > 0)) return z === 0 ? Infinity : NaN;
  const known = inverses.get(z);
  if (known !== undefined) return known;
  let x = z > 0.5 ? (1 - z) * 0.886 : 0.7;
  if (z < 0.1) {
    const logarithm = Math.sqrt(-Math.log(z));
    x = Math.sqrt(-Math.log(z * Math.sqrt(Math.PI) * logarithm));
  }
  for (let step = 0; step < 60; step++) {
    const slope = 2 / Math.sqrt(Math.PI) * Math.exp(-x * x);
    const difference = x < 0.5 ? (1 - z) - specialMath('erf', x) : specialMath('erfc', x) - z;
    const newton = difference / slope;
    // Halley's method: the second derivative is -2x times the first one.
    const change = newton / (1 - Math.min(0.5, Math.max(-1, x * newton)));
    x += change;
    if (Math.abs(change) <= Math.abs(x) * 1e-15) break;
  }
  const result = refineErfcInverse(x, z);
  if (inverses.size >= 1000) inverses.clear();
  inverses.set(z, result);
  return result;
}

/** The quantile of the standard normal distribution for a probability strictly between 0 and 1. */
export function normalQuantile(probability: number): number {
  return -erfcInverse(2 * probability) * Math.SQRT2;
}

export function normalProbability(value: number): number {
  return 0.5 * specialMath('erfc', -(value / Math.SQRT2));
}

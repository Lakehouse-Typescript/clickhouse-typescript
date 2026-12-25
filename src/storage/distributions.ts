import {
  add, divide, exponential, logarithm, logGamma, multiply, negate, subtract, WIDE_ONE, WIDE_ZERO, type Wide,
} from './double-double.js';

// ClickHouse uses Boost.Math, which computes in extended precision and rounds to a double at the end. These functions do
// the same with wide numbers. The steps that Boost runs on doubles stay on doubles here.

const wide = (value: number): Wide => [value, 0];
const TWO_BY_ROOT_PI: Wide = [1.1283791670955126, 1.533545961316588e-17];
const LIMIT = 100_000;

/** The regularized incomplete beta function I_x(a, b) and its complement. */
function incompleteBeta(a: number, b: number, x: number): { readonly value: Wide; readonly complement: Wide } {
  if (Number.isNaN(x + a + b)) return { value: wide(NaN), complement: wide(NaN) };
  if (x <= 0) return { value: WIDE_ZERO, complement: WIDE_ONE };
  if (x >= 1) return { value: WIDE_ONE, complement: WIDE_ZERO };
  const wideX = wide(x);
  const rest = subtract(WIDE_ONE, wideX);
  const front = exponential(subtract(
    add(add(multiply(wide(a), logarithm(wideX)), multiply(wide(b), logarithm(rest))), logGamma(add(wide(a), wide(b)))),
    add(logGamma(wide(a)), logGamma(wide(b))),
  ));
  if (x < (a + 1) / (a + b + 2)) {
    const value = divide(multiply(front, betaFraction(a, b, wideX)), wide(a));
    return { value, complement: subtract(WIDE_ONE, value) };
  }
  const complement = divide(multiply(front, betaFraction(b, a, rest)), wide(b));
  return { value: subtract(WIDE_ONE, complement), complement };
}

/** The continued fraction of the incomplete beta function, evaluated with Lentz's method. */
function betaFraction(a: number, b: number, x: Wide): Wide {
  const wideA = wide(a);
  const sum = add(wideA, wide(b));
  let c = WIDE_ONE;
  let d = divide(WIDE_ONE, subtract(WIDE_ONE, divide(multiply(sum, x), add(wideA, WIDE_ONE))));
  let fraction = d;
  for (let m = 1; m < LIMIT; m += 1) {
    const twice = add(wideA, wide(2 * m));
    const even = divide(multiply(multiply(wide(m), subtract(wide(b), wide(m))), x), multiply(subtract(twice, WIDE_ONE), twice));
    d = divide(WIDE_ONE, add(WIDE_ONE, multiply(even, d)));
    c = add(WIDE_ONE, divide(even, c));
    fraction = multiply(fraction, multiply(d, c));
    const odd = negate(divide(multiply(multiply(add(wideA, wide(m)), add(sum, wide(m))), x), multiply(twice, add(twice, WIDE_ONE))));
    d = divide(WIDE_ONE, add(WIDE_ONE, multiply(odd, d)));
    c = add(WIDE_ONE, divide(odd, c));
    const step = multiply(d, c);
    fraction = multiply(fraction, step);
    if (Math.abs(step[0] - 1 + step[1]) < 1e-28) break;
  }
  return fraction;
}

/** The probability of values above |t| in Student's distribution. */
export function studentTail(t: number, freedom: number): number {
  if (Number.isNaN(t) || !(freedom > 0)) return NaN;
  if (t === 0) return 0.5;
  if (!Number.isFinite(t)) return 0;
  const square = t * t;
  return (freedom > 2 * square
    ? incompleteBeta(0.5, freedom / 2, square / (freedom + square)).complement
    : incompleteBeta(freedom / 2, 0.5, freedom / (freedom + square)).value)[0] / 2;
}

/** The positive t that has the given probability above it. */
export function studentQuantile(tail: number, freedom: number): number {
  if (!(freedom > 0) || !(tail > 0 && tail <= 0.5)) return NaN;
  if (tail === 0.5) return 0;
  const logDensity = subtract(subtract(logGamma(wide((freedom + 1) / 2)), logGamma(wide(freedom / 2))),
    multiply(wide(0.5), add(logarithm(wide(freedom)), logarithm([Math.PI, 1.2246467991473532e-16]))));
  const above = (t: Wide): Wide => {
    const square = multiply(t, t);
    const total = add(wide(freedom), square);
    return freedom > 2 * square[0]
      ? wideHalf(incompleteBetaWide(0.5, freedom / 2, divide(square, total)).complement)
      : wideHalf(incompleteBetaWide(freedom / 2, 0.5, divide(wide(freedom), total)).value);
  };
  // Bisection on doubles finds a start close enough for Newton's method.
  let low = 0;
  let high = 1;
  while (studentTail(high, freedom) > tail) high *= 2;
  for (let index = 0; index < 20; index += 1) {
    const middle = (low + high) / 2;
    if (studentTail(middle, freedom) > tail) low = middle; else high = middle;
  }
  let t = wide((low + high) / 2);
  for (let index = 0; index < 8; index += 1) {
    const exponent = multiply(wide(-(freedom + 1) / 2), logarithm(add(WIDE_ONE, divide(multiply(t, t), wide(freedom)))));
    const step = divide(subtract(above(t), wide(tail)), exponential(add(logDensity, exponent)));
    t = add(t, step);
    if (Math.abs(step[0]) < Math.abs(t[0]) * 1e-20) break;
  }
  return t[0];
}

const wideHalf = (value: Wide): Wide => [value[0] / 2, value[1] / 2];

function incompleteBetaWide(a: number, b: number, x: Wide): { readonly value: Wide; readonly complement: Wide } {
  const base = incompleteBeta(a, b, x[0]);
  if (x[1] === 0 || !(x[0] > 0 && x[0] < 1)) return base;
  // The low half of x changes the integral by its density.
  const density = exponential(subtract(
    add(add(multiply(wide(a - 1), logarithm(wide(x[0]))), multiply(wide(b - 1), logarithm(subtract(WIDE_ONE, wide(x[0]))))),
      logGamma(add(wide(a), wide(b)))),
    add(logGamma(wide(a)), logGamma(wide(b))),
  ));
  const change = multiply(density, wide(x[1]));
  return { value: add(base.value, change), complement: subtract(base.complement, change) };
}

/** The cumulative Fisher F distribution. */
export function fisherCdf(f: number, numerator: number, denominator: number): number {
  if (Number.isNaN(f) || !(numerator > 0 && denominator > 0)) return NaN;
  if (f <= 0) return 0;
  if (!Number.isFinite(f)) return 1;
  const scaled = numerator * f;
  return (scaled > denominator
    ? incompleteBeta(denominator / 2, numerator / 2, denominator / (denominator + scaled)).complement
    : incompleteBeta(numerator / 2, denominator / 2, scaled / (denominator + scaled)).value)[0];
}

function complementaryError(x: Wide): Wide {
  if (x[0] < 0) return subtract(wide(2), complementaryError(negate(x)));
  const square = multiply(x, x);
  const front = multiply(TWO_BY_ROOT_PI, exponential(negate(square)));
  if (x[0] < 5) {
    let term = x;
    let sum = x;
    for (let index = 1; index < 400 && term[0] > sum[0] * 1e-34; index += 1) {
      term = divide(multiply(term, multiply(wide(2), square)), wide(2 * index + 1));
      sum = add(sum, term);
    }
    return subtract(WIDE_ONE, multiply(front, sum));
  }
  let fraction = x;
  for (let index = 100; index > 0; index -= 1) fraction = add(x, divide(wide(index / 2), fraction));
  return wideHalf(divide(front, fraction));
}

/** The cumulative standard normal distribution. */
export function normalCdf(z: number): number {
  if (Number.isNaN(z)) return NaN;
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  return complementaryError(wide(-(z / Math.SQRT2)))[0] / 2;
}

/** The z that has the given probability above it. */
export function normalQuantile(tail: number): number {
  const target = 2 * tail;
  if (!(target > 0 && target < 2)) return target === 0 ? Infinity : target === 2 ? -Infinity : NaN;
  let low = -27;
  let high = 27;
  for (let index = 0; index < 30; index += 1) {
    const middle = (low + high) / 2;
    if (complementaryError(wide(middle))[0] > target) low = middle; else high = middle;
  }
  let x = wide((low + high) / 2);
  for (let index = 0; index < 8; index += 1) {
    const density = multiply(TWO_BY_ROOT_PI, exponential(negate(multiply(x, x))));
    const step = divide(subtract(complementaryError(x), wide(target)), density);
    x = add(x, step);
    if (Math.abs(step[0]) <= Math.abs(x[0]) * 1e-20) break;
  }
  return x[0] * Math.SQRT2;
}

/** exp and log with correct rounding: the C library of ClickHouse differs from the JavaScript engine in the last digit. */
export function exactExp(value: number): number { return exponential(wide(value))[0]; }
export function exactLog(value: number): number { return value > 0 && Number.isFinite(value) ? logarithm(wide(value))[0] : Math.log(value); }

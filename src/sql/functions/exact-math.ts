/**
 * sin, cos, tan, asin, acos, atan, atan2, log and exp for Float64 with the results of LLVM libc, which ClickHouse links.
 *
 * The functions of a JavaScript engine can be off by one unit in the last place, so geometric results would differ.
 *
 * sin, cos and atan2 are correctly rounded in LLVM libc: they return the double that is nearest to the exact result.
 * Here they first compute a pair of doubles with about 65 correct bits. When that is too close to the middle of
 * two doubles to decide, they repeat the calculation with integers of several hundred bits.
 *
 * ClickHouse builds tan, asin, acos, atan, log and exp without the accurate second step, so their last bit depends on the
 * steps of the fast calculation. They follow LLVM libc (Apache-2.0 with LLVM exceptions) step by step.
 */

/** The error bound of the fast calculation, relative to the result. */
const ERROR = 3.8e-20;
const SPLITTER = 134_217_729;

/** Second results of the functions below. An array is faster than variables, which would box every number. */
const extra = new Float64Array(3);
const LOW = 0, REDUCED_HIGH = 1, REDUCED_LOW = 2;

/** Exact sum: returns the rounded sum and leaves the rounding error in `extra[LOW]`. */
function twoSum(a: number, b: number): number {
  const sum = a + b;
  const part = sum - a;
  extra[LOW] = a - (sum - part) + (b - part);
  return sum;
}

/** Exact product: returns the rounded product and leaves the rounding error in `extra[LOW]`. */
function twoProduct(a: number, b: number): number {
  const product = a * b;
  const scaledA = SPLITTER * a;
  const highA = scaledA - (scaledA - a);
  const lowA = a - highA;
  const scaledB = SPLITTER * b;
  const highB = scaledB - (scaledB - b);
  const lowB = b - highB;
  extra[LOW] = lowA * lowB - (product - highA * highB - lowA * highB - highA * lowB);
  return product;
}

// Integer calculations. A value v stands for v / 2^bits.

const PI_BITS = 1400;
let piDigits: bigint | undefined;

/** Pi scaled by 2^PI_BITS, from Machin's formula. */
function bigPi(): bigint {
  if (piDigits === undefined) {
    const guard = 32n;
    const one = 1n << (BigInt(PI_BITS) + guard);
    const arctanInverse = (value: bigint): bigint => {
      let power = one / value;
      let sum = power;
      for (let divisor = 3n, sign = -1n; power !== 0n; divisor += 2n, sign = -sign) {
        power /= value * value;
        sum += sign * (power / divisor);
      }
      return sum;
    };
    piDigits = (16n * arctanInverse(5n) - 4n * arctanInverse(239n)) >> guard;
  }
  return piDigits;
}

const bitView = new DataView(new ArrayBuffer(8));

/** Splits a finite double into an integer and a power of two. */
function decompose(value: number): readonly [mantissa: bigint, exponent: number] {
  bitView.setFloat64(0, value);
  const bits = bitView.getBigUint64(0);
  const exponent = Number(bits >> 52n & 0x7ffn);
  const fraction = bits & 0xf_ffff_ffff_ffffn;
  const mantissa = exponent === 0 ? fraction : fraction | 0x10_0000_0000_0000n;
  return [value < 0 ? -mantissa : mantissa, Math.max(exponent, 1) - 1075];
}

function toFixedPoint(value: number, bits: number): bigint {
  const [mantissa, exponent] = decompose(value);
  const shift = exponent + bits;
  return shift >= 0 ? mantissa << BigInt(shift) : mantissa >> BigInt(-shift);
}

/** The double nearest to value / 2^bits. */
function fromFixedPoint(value: bigint, bits: number): number {
  let digits = value, rest = bits;
  if (rest > 900) {
    // Drops digits that Number() could not hold, but keeps a sign that some of them were not zero.
    const shift = BigInt(rest - 900);
    digits = value >> shift;
    if (digits << shift !== value) digits |= 1n;
    rest = 900;
  }
  return Number(digits) * 2 ** -rest;
}

/** Sine and cosine of a fixed-point angle below one in magnitude. */
function bigSinCos(angle: bigint, bits: number): readonly [sin: bigint, cos: bigint] {
  const shift = BigInt(bits);
  const square = angle * angle >> shift;
  let sin = angle, cos = 1n << shift;
  let sinTerm = angle, cosTerm = cos;
  for (let n = 1n; sinTerm !== 0n && sinTerm !== -1n || cosTerm !== 0n && cosTerm !== -1n; n += 2n) {
    cosTerm = -(cosTerm * square >> shift) / (n * (n + 1n));
    sinTerm = -(sinTerm * square >> shift) / ((n + 1n) * (n + 2n));
    cos += cosTerm;
    sin += sinTerm;
  }
  return [sin, cos];
}

/** Sine and cosine of a double with a relative error far below 2^-120. */
function wideSinCos(value: number): readonly [sin: bigint, cos: bigint, bits: number] {
  const exponent = Math.max(0, -Math.floor(Math.log2(Math.abs(value))));
  const bits = 200 + exponent;
  const guard = 64;
  const pi = bigPi() >> BigInt(Math.max(0, PI_BITS - bits - guard));
  const scale = Math.min(PI_BITS, bits + guard);
  // For huge arguments the whole expansion of pi is needed.
  const working = Math.abs(value) > 2 ** 60 ? PI_BITS : scale;
  const divisor = working === scale ? pi : bigPi();
  const angle = toFixedPoint(value, working) * 2n;
  let quadrant = angle / divisor;
  if (angle - quadrant * divisor > divisor / 2n) quadrant += 1n;
  else if (angle - quadrant * divisor < -divisor / 2n) quadrant -= 1n;
  const reduced = (angle - quadrant * divisor) / 2n;
  const [sin, cos] = bigSinCos(working >= bits ? reduced >> BigInt(working - bits) : reduced << BigInt(bits - working), bits);
  switch (Number(((quadrant % 4n) + 4n) % 4n)) {
    case 0: return [sin, cos, bits];
    case 1: return [cos, -sin, bits];
    case 2: return [-sin, -cos, bits];
    default: return [-cos, sin, bits];
  }
}

/** The angle of the vector (x, y), both scaled by 2^bits, corrected from an approximation. */
function wideAngle(y: bigint, x: bigint, approximation: number, bits: number): number {
  const angle = toFixedPoint(approximation, bits);
  const shift = BigInt(bits);
  const quarter = bigPi() >> BigInt(PI_BITS - bits + 1);
  // Rotate the vector by the approximate angle. The rest of the angle is so small that two terms of the series suffice.
  let rest = angle, turns = 0;
  while (rest > quarter / 2n) { rest -= quarter; turns += 1; }
  while (rest < -quarter / 2n) { rest += quarter; turns -= 1; }
  let [sin, cos] = bigSinCos(rest, bits);
  for (; turns > 0; turns -= 1) [sin, cos] = [cos, -sin];
  for (; turns < 0; turns += 1) [sin, cos] = [-cos, sin];
  const tangent = ((y * cos - x * sin) << shift) / (x * cos + y * sin);
  return fromFixedPoint(angle + tangent - (((tangent * tangent >> shift) * tangent) >> shift) / 3n, bits);
}

function bigSquareRoot(value: bigint): bigint {
  if (value <= 0n) return 0n;
  let root = 1n << BigInt(value.toString(2).length + 1 >> 1);
  for (;;) {
    const next = root + value / root >> 1n;
    if (next >= root) return root;
    root = next;
  }
}

// Tables with 1/64 steps, as pairs of doubles.

const STEPS = 64;
const sinHigh = new Float64Array(STEPS + 1), sinLow = new Float64Array(STEPS + 1);
const cosHigh = new Float64Array(STEPS + 1), cosLow = new Float64Array(STEPS + 1);
const atanHigh = new Float64Array(STEPS + 1), atanLow = new Float64Array(STEPS + 1);
const TABLE_BITS = 200;

function store(high: Float64Array, lower: Float64Array, index: number, value: bigint): void {
  high[index] = fromFixedPoint(value, TABLE_BITS);
  lower[index] = fromFixedPoint(value - toFixedPoint(high[index]!, TABLE_BITS), TABLE_BITS);
}

const piParts = new Float64Array(2);

for (let index = 0; index <= STEPS; index += 1) {
  const angle = (BigInt(index) << BigInt(TABLE_BITS)) / BigInt(STEPS);
  const [sin, cos] = bigSinCos(angle, TABLE_BITS);
  store(sinHigh, sinLow, index, sin);
  store(cosHigh, cosLow, index, cos);
  // atan(t) = 2 atan(t / (1 + sqrt(1 + t^2))), applied until the series converges quickly.
  const one = 1n << BigInt(TABLE_BITS);
  let tangent = angle;
  for (let round = 0; round < 8; round += 1) {
    tangent = tangent * one / (one + bigSquareRoot(one * one + tangent * tangent));
  }
  const square = tangent * tangent / one;
  let sum = tangent, power = tangent;
  for (let divisor = 3n, sign = -1n; power !== 0n; divisor += 2n, sign = -sign) {
    power = power * square / one;
    sum += sign * (power / divisor);
  }
  store(atanHigh, atanLow, index, sum * 256n);
}
{
  const pi = bigPi() >> BigInt(PI_BITS - TABLE_BITS);
  piParts[0] = fromFixedPoint(pi, TABLE_BITS);
  piParts[1] = fromFixedPoint(pi - toFixedPoint(piParts[0], TABLE_BITS), TABLE_BITS);
}
const PI_HIGH = piParts[0]!, PI_LOW = piParts[1]!;

// Pi / 2 in pieces of 33 bits, so that the product with a quadrant number below 2^20 is exact.
const HALF_PI: readonly number[] = (() => {
  const parts: number[] = [];
  let rest = bigPi() >> 1n;
  for (let index = 0; index < 4; index += 1) {
    const shift = BigInt(rest.toString(2).length - 33);
    const part = index === 3 ? rest : rest >> shift << shift;
    parts.push(fromFixedPoint(part, PI_BITS));
    rest -= part;
  }
  return parts;
})();
const [HALF_PI_1, HALF_PI_2, HALF_PI_3, HALF_PI_4] = HALF_PI as [number, number, number, number];
const TWO_OVER_PI = 0.6366197723675814;
const REDUCTION_LIMIT = 1_000_000;

/** Reduces an angle to [-pi/4, pi/4] and returns the number of the quadrant. */
function reduceAngle(value: number): number {
  if (Math.abs(value) < 0.7853981633974483) {
    extra[REDUCED_HIGH] = value; extra[REDUCED_LOW] = 0;
    return 0;
  }
  const quadrant = Math.round(value * TWO_OVER_PI);
  let high = value - quadrant * HALF_PI_1;
  high = twoSum(high, -quadrant * HALF_PI_2);
  let tail = extra[LOW]!;
  high = twoSum(high, -quadrant * HALF_PI_3);
  tail += extra[LOW]! - quadrant * HALF_PI_4;
  const sum = high + tail;
  extra[REDUCED_HIGH] = sum; extra[REDUCED_LOW] = tail - (sum - high);
  return quadrant & 3;
}

/** Sine of the reduced angle; the correction goes to `extra[LOW]`. */
function reducedSin(high = extra[REDUCED_HIGH]!, tail = extra[REDUCED_LOW]!): number {
  if (high < 0) { const value = -reducedSin(-high, -tail); extra[LOW] = -extra[LOW]!; return value; }
  const index = Math.round(high * STEPS);
  const delta = high - index / STEPS;
  const square = delta * delta;
  // sin(d) = d + sinRest and cos(d) = 1 - cosRest
  const sinRest = tail + delta * square * (-1 / 6 + square * (1 / 120 - square * (1 / 5040)));
  if (index === 0) {
    const sum = delta + (sinRest - tail * square / 2);
    extra[LOW] = sinRest - tail * square / 2 - (sum - delta);
    return sum;
  }
  const cosRest = square * (0.5 - square * (1 / 24 - square * (1 / 720))) + delta * tail;
  const product = twoProduct(cosHigh[index]!, delta);
  const productLow = extra[LOW]!;
  const sum = twoSum(sinHigh[index]!, product);
  const rest = extra[LOW]! + productLow + sinLow[index]! + cosLow[index]! * delta +
    (cosHigh[index]! * sinRest - sinHigh[index]! * cosRest);
  const result = sum + rest;
  extra[LOW] = rest - (result - sum);
  return result;
}

/** Cosine of the reduced angle; the correction goes to `extra[LOW]`. */
function reducedCos(high = extra[REDUCED_HIGH]!, tail = extra[REDUCED_LOW]!): number {
  if (high < 0) { high = -high; tail = -tail; }
  const index = Math.round(high * STEPS);
  const delta = high - index / STEPS;
  const square = delta * delta;
  const sinRest = tail + delta * square * (-1 / 6 + square * (1 / 120 - square * (1 / 5040)));
  const cosRest = square * (0.5 - square * (1 / 24 - square * (1 / 720))) + delta * tail;
  const product = twoProduct(sinHigh[index]!, delta);
  const productLow = extra[LOW]!;
  const sum = twoSum(cosHigh[index]!, -product);
  const rest = extra[LOW]! - productLow + cosLow[index]! - sinLow[index]! * delta -
    (sinHigh[index]! * sinRest + cosHigh[index]! * cosRest);
  const result = sum + rest;
  extra[LOW] = rest - (result - sum);
  return result;
}

/** Whether every value within the error bound rounds to the same double. */
function isCertain(high: number, tail: number): boolean {
  const error = Math.abs(high) * ERROR;
  return high + (tail - error) === high + (tail + error);
}

export function sin(value: number): number {
  if (!Number.isFinite(value)) return NaN;
  const magnitude = Math.abs(value);
  if (magnitude < 2 ** -26) return magnitude < 2 ** -1000 ? value : value - value * 2 ** -54;
  if (magnitude < REDUCTION_LIMIT) {
    const quadrant = reduceAngle(value);
    const high = quadrant & 1 ? reducedCos() : reducedSin();
    const tail = extra[LOW]!;
    if (isCertain(high, tail)) return quadrant & 2 ? -(high + tail) : high + tail;
  }
  const [result, , bits] = wideSinCos(value);
  return fromFixedPoint(result, bits);
}

export function cos(value: number): number {
  if (!Number.isFinite(value)) return NaN;
  const magnitude = Math.abs(value);
  if (magnitude < 2 ** -27) return 1;
  if (magnitude < REDUCTION_LIMIT) {
    const quadrant = reduceAngle(value);
    const high = quadrant & 1 ? reducedSin() : reducedCos();
    const tail = extra[LOW]!;
    if (isCertain(high, tail)) return quadrant === 1 || quadrant === 2 ? -(high + tail) : high + tail;
  }
  const [, result, bits] = wideSinCos(value);
  return fromFixedPoint(result, bits);
}

/** The angle in [0, pi/4] of a vector with 0 <= y <= x, given as pairs of doubles; the correction goes to `extra[LOW]`. */
function octantAngle(y: number, yLow: number, x: number, xLow: number): number {
  const quotient = y / x;
  const index = Math.round(quotient * STEPS);
  let numerator = y, numeratorLow = yLow, denominator = x, denominatorLow = xLow;
  if (index > 0) {
    const step = index / STEPS;
    // step has 7 bits, so the products are exact unless the operand uses all of its bits.
    const productX = twoProduct(step, x), productXLow = extra[LOW]!;
    numerator = twoSum(y, -productX);
    numeratorLow = extra[LOW]! - productXLow + (yLow - step * xLow);
    const productY = twoProduct(step, y), productYLow = extra[LOW]!;
    denominator = twoSum(x, productY);
    denominatorLow = extra[LOW]! + productYLow + (xLow + step * yLow);
  }
  const ratio = numerator / denominator;
  const product = twoProduct(ratio, denominator);
  const ratioLow = (numerator - product - extra[LOW]! + numeratorLow - ratio * denominatorLow) / denominator;
  const square = ratio * ratio;
  const series = ratio * square * (-1 / 3 + square * (1 / 5 + square * (-1 / 7 + square * (1 / 9))));
  const sum = twoSum(atanHigh[index]!, ratio);
  const rest = extra[LOW]! + (atanLow[index]! + (ratioLow * (1 - square) + series));
  const result = sum + rest;
  extra[LOW] = rest - (result - sum);
  return result;
}

/** The angle of a vector given as pairs of doubles with y >= 0; the correction goes to `extra[LOW]`. */
function vectorAngle(y: number, yLow: number, x: number, xLow: number): number {
  const absolute = Math.abs(x);
  const absoluteLow = x < 0 ? -xLow : xLow;
  const steep = y > absolute;
  const angle = steep ? octantAngle(absolute, absoluteLow, y, yLow) : octantAngle(y, yLow, absolute, absoluteLow);
  const angleLow = extra[LOW]!;
  if (!steep && x > 0) return angle;
  const offset = steep ? PI_HIGH / 2 : PI_HIGH;
  const offsetLow = steep ? PI_LOW / 2 : PI_LOW;
  const sign = steep && x < 0 ? 1 : -1;
  const sum = twoSum(offset, sign * angle);
  const rest = extra[LOW]! + offsetLow + sign * angleLow;
  const result = sum + rest;
  extra[LOW] = rest - (result - sum);
  return result;
}

export function atan2(y: number, x: number): number {
  if (y === 0 || x === 0 || !Number.isFinite(x) || !Number.isFinite(y)) return Math.atan2(y, x);
  let height = Math.abs(y), width = x;
  const largest = Math.max(height, Math.abs(x)), smallest = Math.min(height, Math.abs(x));
  if (largest > 2 ** 900 || smallest < 2 ** -900 || smallest / largest < 2 ** -200) {
    if (smallest / largest < 2 ** -60) return Math.atan2(y, x);
    const scale = largest > 2 ** 900 ? 2 ** -500 : 2 ** 500;
    height *= scale; width *= scale;
  }
  const angle = vectorAngle(height, 0, width, 0);
  const result = isCertain(angle, extra[LOW]!) ? angle + extra[LOW]! : (() => {
    const [mantissaY, exponentY] = decompose(height);
    const [mantissaX, exponentX] = decompose(width);
    const base = Math.min(exponentY, exponentX);
    return wideAngle(mantissaY << BigInt(exponentY - base), mantissaX << BigInt(exponentX - base), angle, 300);
  })();
  return y < 0 ? -result : result;
}

// Fused multiply-add, which these functions use for almost every step.

const oddDouble = new Float64Array(1);
const oddWords = new Int32Array(oddDouble.buffer);

/** a * b + c with a single rounding, for operands far from the limits of the exponent. */
function fusedMultiplyAdd(a: number, b: number, c: number): number {
  const product = a * b;
  const scaledA = SPLITTER * a, scaledB = SPLITTER * b;
  const highA = scaledA - (scaledA - a), highB = scaledB - (scaledB - b);
  const lowA = a - highA, lowB = b - highB;
  const productLow = lowA * lowB - (product - highA * highB - lowA * highB - highA * lowB);
  const sum = product + c;
  const sumPart = sum - product;
  const sumLow = product - (sum - sumPart) + (c - sumPart);
  const tail = sumLow + productLow;
  const result = sum + tail;
  // The last addition rounds a second time, which only matters when the tail looks like the middle of two doubles.
  const rest = tail - (result - sum);
  return result + rest * 1.0000000001 === result ? result : roundOnce(sum, sumLow, productLow);
}

/** high + (a + b), where the inner sum is rounded to an odd last bit, so that the outer one rounds correctly. */
function roundOnce(high: number, a: number, b: number): number {
  const tail = twoSum(a, b), rest = extra[LOW]!;
  oddDouble[0] = tail;
  if (rest !== 0 && (oddWords[0]! & 1) === 0) {
    if (rest > 0 === tail > 0) oddWords[0]! |= 1;
    else {
      if (oddWords[0] === 0) oddWords[1]! -= 1;
      oddWords[0]! -= 1;
    }
  }
  return high + oddDouble[0];
}

function roundHalfEven(value: number): number {
  const rounded = Math.round(value);
  return rounded - value === 0.5 && rounded % 2 !== 0 ? rounded - 1 : rounded;
}

// sin(k * pi / 128) as pairs of doubles.
const CIRCLE_STEPS = 256;
const circleHigh = new Float64Array(CIRCLE_STEPS), circleLow = new Float64Array(CIRCLE_STEPS);
for (let index = 1; index <= CIRCLE_STEPS / 4; index += 1) {
  const angle = (bigPi() >> BigInt(PI_BITS - TABLE_BITS)) * BigInt(index) / 128n;
  store(circleHigh, circleLow, index, index === 64 ? 1n << BigInt(TABLE_BITS) : bigSinCos(angle, TABLE_BITS)[0]);
  for (const [other, sign] of [[128 - index, 1], [128 + index, -1], [(256 - index) % 256, -1]] as const) {
    circleHigh[other] = sign * circleHigh[index]!;
    circleLow[other] = sign * circleLow[index]!;
  }
}

export function tan(value: number): number {
  const magnitude = Math.abs(value);
  if (!(magnitude < 2 ** 16)) {
    if (!Number.isFinite(value)) return NaN;
    const [sine, cosine, bits] = wideSinCos(value);
    return fromFixedPoint((sine << BigInt(bits)) / cosine, bits);
  }
  if (magnitude < 2 ** -27) return value === 0 ? value : fusedMultiplyAdd(value, 2 ** -54, value);
  let step = 0, high = value, tail = 0;
  if (magnitude >= 2 ** -7) {
    step = roundHalfEven(value * 40.74366543152521);
    const reduced = fusedMultiplyAdd(step, -0.024543692605220713, value);
    high = fusedMultiplyAdd(step, -9.495469541099947e-13, reduced);
    tail = fusedMultiplyAdd(step, -9.495469541099947e-13, reduced - high);
    tail = fusedMultiplyAdd(step, -3.159791013743673e-23, tail);
  }
  const square = high * high;
  const outer = fusedMultiplyAdd(0.021869488536155203, square, 0.05396825396825397);
  const inner = fusedMultiplyAdd(0.13333333333333333, square, 0.3333333333333333);
  const slope = fusedMultiplyAdd(fusedMultiplyAdd(0.6666666666666666, square, 1), square, 1);
  const cube = high * square;
  tail = fusedMultiplyAdd(cube, fusedMultiplyAdd(outer, square * square, inner), tail * slope);
  const tangent = high + tail;
  const tangentLow = tail - (tangent - high);
  // tan(a + b) = (sin(a) + cos(a) tan(b)) / (cos(a) - sin(a) tan(b))
  const sinIndex = step + 128 & 255, cosIndex = step + 64 & 255;
  const sine = circleHigh[sinIndex]!, cosine = circleHigh[cosIndex]!;
  const sineLow = circleLow[sinIndex]!, cosineLow = circleLow[cosIndex]!;
  const productCos = twoProduct(cosine, tangent), errorCos = extra[LOW]!;
  const productSin = twoProduct(sine, tangent), errorSin = extra[LOW]!;
  const restCos = fusedMultiplyAdd(cosine, tangentLow, fusedMultiplyAdd(tangent, cosineLow, errorCos));
  const restSin = fusedMultiplyAdd(sine, tangentLow, fusedMultiplyAdd(tangent, sineLow, errorSin));
  const numerator = twoSum(productCos, -sine), numeratorLow = extra[LOW]!;
  const denominator = twoSum(productSin, cosine), denominatorLow = extra[LOW]!;
  return (numerator + (restCos - sineLow + numeratorLow)) / (denominator + (restSin + cosineLow + denominatorLow));
}

/** atan(ratio + ratioLow) - (ratio + stepAngle) for a small ratio. */
function atanTail(ratio: number, ratioLow: number): number {
  const square = ratio * ratio;
  const first = fusedMultiplyAdd(0.2, square, -0.3333333333333333);
  const second = fusedMultiplyAdd(0.1111111111111111, square, -0.14285714285714285);
  const cube = ratio * square, fourth = square * square;
  const series = fusedMultiplyAdd(second, fourth, first);
  return fusedMultiplyAdd(cube, series, fusedMultiplyAdd(ratioLow, fourth - square, ratioLow));
}

export function atan(value: number): number {
  const magnitude = Math.abs(value);
  if (magnitude < 2 ** -26 || Number.isNaN(value)) return value;
  if (magnitude >= 2 ** 53) return value < 0 ? -PI_HIGH / 2 : PI_HIGH / 2;
  if (magnitude < 1) {
    const index = roundHalfEven(magnitude * STEPS), step = index / STEPS;
    const difference = magnitude - step;
    const denominator = fusedMultiplyAdd(magnitude, step, 1);
    const product = twoProduct(magnitude, step);
    const denominatorLow = extra[LOW]! + (product + (1 - denominator));
    const inverse = 1 / denominator;
    const ratio = difference * inverse;
    const rest = fusedMultiplyAdd(-ratio, denominator, difference) + fusedMultiplyAdd(-ratio, denominatorLow, 0);
    const result = ratio + (atanTail(ratio, inverse * rest) + atanLow[index]!) + atanHigh[index]!;
    return value < 0 ? -result : result;
  }
  // atan(x) = pi/2 - atan(1/x)
  const index = roundHalfEven(1 / magnitude * STEPS), step = index / STEPS;
  const denominator = magnitude + step;
  const denominatorLow = step + (magnitude - denominator);
  const numerator = fusedMultiplyAdd(-magnitude, step, 1);
  const product = twoProduct(magnitude, step);
  const numeratorLow = 1 - numerator - product - extra[LOW]!;
  const inverse = 1 / denominator;
  const ratio = numerator * inverse;
  const rest = fusedMultiplyAdd(-ratio, denominator, numerator) + fusedMultiplyAdd(-ratio, denominatorLow, numeratorLow);
  const tail = atanTail(ratio, inverse * rest) + atanLow[index]! - PI_LOW / 2;
  const result = atanHigh[index]! - PI_HIGH / 2 + (ratio + tail);
  return value < 0 ? result : -result;
}

/** asin(sqrt(square)) / sqrt(square) for a square of at most 1/4. */
function asinRatio(square: number): number {
  const first = fusedMultiplyAdd(0.16666666666684057, square, 1);
  const second = fusedMultiplyAdd(0.04464286021566353, square, 0.07499999996087349);
  const third = fusedMultiplyAdd(0.022374891916650343, square, 0.030381824085445538);
  const fourth = fusedMultiplyAdd(0.014323689262483102, square, 0.017313925288091232);
  const fifth = fusedMultiplyAdd(0.018270868566586534, square, 0.009374920907974909);
  const sixth = fusedMultiplyAdd(0.0315405398056207, square, -0.011731504999346118);
  const power4 = square * square, power8 = power4 * power4;
  const low = fusedMultiplyAdd(second, power4, first);
  const middle = fusedMultiplyAdd(fourth, power4, third);
  const high = fusedMultiplyAdd(sixth, power4, fifth);
  return fusedMultiplyAdd(fusedMultiplyAdd(high, power8, middle), power8, low);
}

export function asin(value: number): number {
  const magnitude = Math.abs(value);
  if (magnitude < 2 ** -26) return value;
  if (magnitude < 0.5) return value * asinRatio(value * value);
  if (!(magnitude < 1)) return magnitude === 1 ? value * (PI_HIGH / 2) : NaN;
  const square = 0.5 - 0.5 * magnitude;
  const result = fusedMultiplyAdd(asinRatio(square), Math.sqrt(square) * -2, PI_HIGH / 2);
  return value < 0 ? -result : result;
}

export function acos(value: number): number {
  const magnitude = Math.abs(value);
  if (magnitude < 2 ** -55) return PI_HIGH / 2;
  if (magnitude < 0.5) return fusedMultiplyAdd(-value, asinRatio(value * value), PI_LOW / 2) + PI_HIGH / 2;
  if (!(magnitude < 1)) return value === 1 ? 0 : value === -1 ? PI_HIGH : NaN;
  const square = 0.5 - 0.5 * magnitude;
  const ratio = asinRatio(square), root = Math.sqrt(square);
  return value < 0 ? PI_HIGH + fusedMultiplyAdd(ratio, -2 * root, PI_LOW) : fusedMultiplyAdd(ratio, 2 * root, 0);
}

/** The value to the power of 1.5, from a square root with twice the usual precision. */
export function powerThreeHalves(value: number): number {
  const root = Math.sqrt(value);
  const square = twoProduct(root, root);
  const rootLow = (value - square - extra[LOW]!) / (2 * root);
  const product = twoProduct(value, root);
  return product + (extra[LOW]! + value * rootLow);
}

const sumDouble = new Float64Array(1);
const sumWords = new Int32Array(sumDouble.buffer);

/** A sum in the 80-bit format of the x87 unit, which C++ uses for long double: it rounds every step to 64 bits. */
export class ExtendedSum {
  #high = 0;
  #low = 0;

  add(value: number): this {
    return this.#add(value, 0);
  }

  addSum(other: ExtendedSum): this {
    return this.#add(other.#high, other.#low);
  }

  toNumber(): number {
    return this.#high + this.#low;
  }

  #add(high: number, low: number): this {
    const sum = twoSum(this.#high, high);
    const rest = extra[LOW]! + (this.#low + low);
    const total = sum + rest;
    let tail = rest - (total - sum);
    if (Number.isFinite(total) && total !== 0) {
      sumDouble[0] = total;
      let exponent = (sumWords[1]! >>> 20 & 0x7ff) - 1023;
      if (tail !== 0 && tail > 0 !== total > 0 && (sumWords[1]! & 0xf_ffff) === 0 && sumWords[0] === 0) exponent -= 1;
      const magic = 1.5 * 2 ** (exponent - 63 + 52);
      tail = tail + magic - magic;
    }
    this.#high = total;
    this.#low = tail;
    return this;
  }
}

// 256 times the inverse of 1 + index / 128, rounded.
const LOG_INVERSES = Uint16Array.of(
  256, 254, 252, 250, 248, 246, 244, 242, 240, 239, 237, 235, 234, 232, 230, 229, 227, 226, 224, 223, 221, 220, 218, 217, 215,
  214, 212, 211, 210, 208, 207, 206, 204, 203, 202, 201, 200, 198, 197, 196, 195, 194, 192, 191, 190, 189, 188, 187, 186, 185,
  184, 183, 182, 181, 180, 179, 178, 177, 176, 175, 174, 173, 172, 171, 170, 170, 169, 168, 167, 166, 165, 165, 164, 163, 162,
  161, 160, 160, 159, 158, 157, 157, 156, 155, 154, 154, 153, 152, 152, 151, 150, 150, 149, 148, 148, 147, 146, 146, 145, 144,
  144, 143, 142, 142, 141, 141, 140, 139, 139, 138, 138, 137, 136, 136, 135, 135, 134, 134, 133, 133, 132, 132, 131, 131, 130,
  130, 129, 128,
);

interface ExponentialTables {
  /** -log(LOG_INVERSES[index] / 256); the high part is a multiple of 2^-43. */
  readonly logHigh: Float64Array;
  readonly logLow: Float64Array;
  /** 2^(index / 64), then 2^(index / 4096). */
  readonly powerHigh: Float64Array;
  readonly powerLow: Float64Array;
}

let exponentialTables: ExponentialTables | undefined;

function createExponentialTables(): ExponentialTables {
  const logHigh = new Float64Array(128), logLow = new Float64Array(128);
  const shift = BigInt(TABLE_BITS), one = 1n << shift;
  // The last interval counts as the first one of the next power of two.
  for (let index = 0; index < 127; index += 1) {
    const inverse = BigInt(LOG_INVERSES[index]!);
    const ratio = (256n - inverse << shift) / (256n + inverse), square = ratio * ratio >> shift;
    let sum = 0n;
    for (let power = ratio, divisor = 1n; power !== 0n; power = power * square >> shift, divisor += 2n) sum += power / divisor;
    const rounding = BigInt(TABLE_BITS - 43);
    const high = (2n * sum + (1n << rounding - 1n) >> rounding) << rounding;
    logHigh[index] = fromFixedPoint(high, TABLE_BITS);
    logLow[index] = fromFixedPoint(2n * sum - high, TABLE_BITS);
  }
  const powerHigh = new Float64Array(128), powerLow = new Float64Array(128);
  let root = 2n * one;
  for (let bit = 0; bit < 12; bit += 1) {
    root = bigSquareRoot(root << shift);
    if (bit !== 5 && bit !== 11) continue;
    let power = one;
    for (let index = 0; index < 64; index += 1) {
      store(powerHigh, powerLow, (bit === 5 ? 0 : 64) + index, power);
      power = power * root >> shift;
    }
  }
  return { logHigh, logLow, powerHigh, powerLow };
}

export function log(value: number): number {
  if (value === 1) return 0;
  if (value === 0) return -Infinity;
  if (!(value > 0)) return NaN;
  if (value === Infinity) return value;
  exponentialTables ??= createExponentialTables();
  const { logHigh, logLow } = exponentialTables;
  const isSmall = value < 2 ** -1022;
  sumDouble[0] = isSmall ? value * 2 ** 52 : value;
  const word = sumWords[1]!;
  const index = word >>> 13 & 127;
  const exponent = (word + 0x2000 >>> 20) - (isSmall ? 1075 : 1023);
  sumWords[1] = word & 0xf_ffff | 0x3ff0_0000;
  const rest = fusedMultiplyAdd(LOG_INVERSES[index]! / 256, sumDouble[0], -1);
  const high = fusedMultiplyAdd(exponent, 0.6931471805598903, logHigh[index]!);
  const low = fusedMultiplyAdd(exponent, 5.497923018708371e-14, logLow[index]!);
  const sum = rest + high;
  const tail = low + (rest - (sum - high));
  const square = rest * rest;
  const first = fusedMultiplyAdd(0.3333333333331809, rest, -0.49999999999999994);
  const second = fusedMultiplyAdd(0.20000003128645172, rest, -0.2500000000337281);
  const third = fusedMultiplyAdd(0.14141878713807074, rest, -0.16666611106179713);
  const series = fusedMultiplyAdd(fusedMultiplyAdd(third, square, second), square, first);
  return sum + fusedMultiplyAdd(series, square, tail);
}

/** Without the special steps for results below 2^-1022. */
export function exp(value: number): number {
  if (value > 709.782712893384) return Infinity;
  if (value < -745.1332191019411) return 0;
  if (Math.abs(value) <= 2 ** -53) return 1 + value;
  exponentialTables ??= createExponentialTables();
  const { powerHigh, powerLow } = exponentialTables;
  const steps = Math.floor((fusedMultiplyAdd(value, 1.4426950408889634, 3145728.0001220703) - 3145728) * 4096);
  const first = steps >> 6 & 63, second = 64 + (steps & 63);
  const high1 = powerHigh[first]!, high2 = powerHigh[second]!;
  const power = twoProduct(high1, high2);
  const powerTail = fusedMultiplyAdd(high2, powerLow[first]!, fusedMultiplyAdd(high1, powerLow[second]!, extra[LOW]!));
  const rest = fusedMultiplyAdd(steps, 1.0256140314162804e-14, fusedMultiplyAdd(steps, -0.00016922538588914904, value));
  const start = fusedMultiplyAdd(0.5, rest, 1);
  const series = fusedMultiplyAdd(fusedMultiplyAdd(0.041666666666666664, rest, 0.16666666666666666), rest * rest, start);
  return (power + fusedMultiplyAdd(series, rest * power, powerTail)) * 2 ** (steps >> 12);
}

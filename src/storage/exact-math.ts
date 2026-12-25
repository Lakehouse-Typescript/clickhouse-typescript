// Correctly rounded functions for Float64. The versions in Math can be off by one unit in the last place, and they differ
// from the library of ClickHouse. The code computes in "double-double": an unevaluated sum of two numbers with about 106
// bits (T. J. Dekker 1971, D. E. Knuth). Arguments near the limits of the Float64 range are not supported.

type Double = readonly [high: number, low: number];

const SPLITTER = 2 ** 27 + 1;

function exactSum(left: number, right: number): Double {
  const sum = left + right;
  const part = sum - left;
  return [sum, (left - (sum - part)) + (right - part)];
}

function exactProduct(left: number, right: number): Double {
  const product = left * right;
  const scaledLeft = SPLITTER * left;
  const leftHigh = scaledLeft - (scaledLeft - left);
  const leftLow = left - leftHigh;
  const scaledRight = SPLITTER * right;
  const rightHigh = scaledRight - (scaledRight - right);
  const rightLow = right - rightHigh;
  return [product, ((leftHigh * rightHigh - product) + leftHigh * rightLow + leftLow * rightHigh) + leftLow * rightLow];
}

function add(left: Double, right: Double): Double {
  const [high, error] = exactSum(left[0], right[0]);
  const [low, rest] = exactSum(left[1], right[1]);
  const [sum, carry] = exactSum(high, error + low);
  return exactSum(sum, carry + rest);
}

function multiply(left: Double, right: Double): Double {
  const [high, error] = exactProduct(left[0], right[0]);
  return exactSum(high, error + (left[0] * right[1] + left[1] * right[0]));
}

function divide(left: Double, divisor: number): Double {
  const quotient = left[0] / divisor;
  const [high, error] = exactProduct(quotient, divisor);
  return exactSum(quotient, ((left[0] - high) - error + left[1]) / divisor);
}

const negate = (value: Double): Double => [-value[0], -value[1]];

/** 1 / n! */
const INVERSE_FACTORIALS: readonly Double[] = (() => {
  const result: Double[] = [[1, 0]];
  for (let n = 1; n < 28; n += 1) result.push(divide(result[n - 1]!, n));
  return result;
})();

const doubleView = new Float64Array(1);
const wordView = new BigInt64Array(doubleView.buffer);

/** left * right + addend with one rounding (S. Boldo and G. Melquiond, "Emulation of a FMA and correctly rounded sums"). */
export function fusedMultiplyAdd(left: number, right: number, addend: number): number {
  const plain = left * right + addend;
  if (!Number.isFinite(plain)) return plain;
  const [product, productError] = exactProduct(left, right);
  const [small, smallError] = exactSum(addend, productError);
  const [sum, sumError] = exactSum(product, small);
  // Rounding to an odd mantissa keeps the information that the final addition needs.
  const [rest, restError] = exactSum(smallError, sumError);
  if (restError === 0) return sum + rest;
  doubleView[0] = rest;
  if ((wordView[0]! & 1n) === 0n) wordView[0]! += restError > 0 === rest > 0 ? 1n : -1n;
  return sum + doubleView[0];
}

export function exactCubeRoot(value: number): number {
  const root = Math.cbrt(value);
  if (root === 0 || !Number.isFinite(root)) return root;
  const [square, squareError] = exactProduct(root, root);
  const [cube, cubeError] = exactProduct(square, root);
  return root + ((value - cube) - cubeError - squareError * root) / (3 * square);
}

// Pi / 2 in three parts.
const HALF_PI: Double = [1.5707963267948966, 6.123233995736766e-17];
const HALF_PI_REST = -1.4973849048591833e-33;

/** The sine and cosine of an angle of up to about 10^9. */
function circle(angle: Double): readonly [sine: Double, cosine: Double] {
  const quadrant = Math.round(angle[0] / HALF_PI[0]);
  const reduced = add(add(angle, negate(exactProduct(quadrant, HALF_PI[0]))),
    add(negate(exactProduct(quadrant, HALF_PI[1])), [-quadrant * HALF_PI_REST, 0]));
  const square = negate(multiply(reduced, reduced));
  let sine = INVERSE_FACTORIALS[27]!;
  let cosine = INVERSE_FACTORIALS[26]!;
  for (let n = 24; n >= 0; n -= 2) {
    sine = add(multiply(sine, square), INVERSE_FACTORIALS[n + 1]!);
    cosine = add(multiply(cosine, square), INVERSE_FACTORIALS[n]!);
  }
  sine = multiply(sine, reduced);
  switch ((quadrant % 4 + 4) % 4) {
    case 0: return [sine, cosine];
    case 1: return [cosine, negate(sine)];
    case 2: return [negate(sine), negate(cosine)];
    default: return [negate(cosine), sine];
  }
}

export function exactSineCosine(angle: number): readonly [sine: number, cosine: number] {
  if (!(Math.abs(angle) < 1e9)) return [Math.sin(angle), Math.cos(angle)];
  if (angle === 0) return [angle, 1];
  const [sine, cosine] = circle([angle, 0]);
  return [sine[0], cosine[0]];
}

export function exactArcTangent(y: number, x: number): number {
  const estimate = Math.atan2(y, x);
  if (!Number.isFinite(estimate) || x === 0 || y === 0) return estimate;
  const [sine, cosine] = circle([estimate, 0]);
  const difference = add(multiply(cosine, [y, 0]), negate(multiply(sine, [x, 0])))[0];
  return estimate + difference / (x * cosine[0] + y * sine[0]);
}

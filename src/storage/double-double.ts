/** A number with about 32 significant digits: the unevaluated sum of two doubles. */
export type Wide = readonly [high: number, low: number];

export const WIDE_ZERO: Wide = [0, 0];
export const WIDE_ONE: Wide = [1, 0];
const LN2: Wide = [0.6931471805599453, 2.3190468138462996e-17];
const HALF_LN_2PI: Wide = [0.9189385332046728, -3.878294158067242e-17];
const SPLITTER = 134_217_729;

function fastSum(a: number, b: number): Wide {
  const sum = a + b;
  return [sum, b - (sum - a)];
}

export function wideSum(a: number, b: number): Wide {
  const sum = a + b;
  const part = sum - a;
  return [sum, a - (sum - part) + (b - part)];
}

export function wideProduct(a: number, b: number): Wide {
  const product = a * b;
  const scaledA = SPLITTER * a;
  const highA = scaledA - (scaledA - a);
  const lowA = a - highA;
  const scaledB = SPLITTER * b;
  const highB = scaledB - (scaledB - b);
  const lowB = b - highB;
  return [product, highA * highB - product + highA * lowB + lowA * highB + lowA * lowB];
}

export function add(a: Wide, b: Wide): Wide {
  const [high, low] = wideSum(a[0], b[0]);
  const [middle, rest] = wideSum(a[1], b[1]);
  const [first, second] = fastSum(high, low + middle);
  return fastSum(first, second + rest);
}

export function negate(a: Wide): Wide { return [-a[0], -a[1]]; }
export function subtract(a: Wide, b: Wide): Wide { return add(a, negate(b)); }

export function multiply(a: Wide, b: Wide): Wide {
  const [high, low] = wideProduct(a[0], b[0]);
  return fastSum(high, low + (a[0] * b[1] + a[1] * b[0]));
}

export function divide(a: Wide, b: Wide): Wide {
  const first = a[0] / b[0];
  let rest = subtract(a, multiply(b, [first, 0]));
  const second = rest[0] / b[0];
  rest = subtract(rest, multiply(b, [second, 0]));
  return add(fastSum(first, second), [rest[0] / b[0], 0]);
}

export function squareRoot(a: Wide): Wide {
  if (a[0] <= 0) return a[0] === 0 ? WIDE_ZERO : [NaN, 0];
  const root = Math.sqrt(a[0]);
  const rest = subtract(a, wideProduct(root, root));
  return fastSum(root, rest[0] / (2 * root));
}

export function exponential(a: Wide): Wide {
  if (a[0] < -745 || a[0] > 709) return [Math.exp(a[0]), 0];
  const power = Math.round(a[0] / LN2[0]);
  const reduced = subtract(a, multiply(LN2, [power, 0]));
  const step: Wide = [reduced[0] / 512, reduced[1] / 512];
  // exp(x) - 1 for a tiny x, squared back nine times without losing the small part.
  let term = step;
  let sum = step;
  for (let index = 2; index < 9; index += 1) {
    term = divide(multiply(term, step), [index, 0]);
    sum = add(sum, term);
  }
  for (let index = 0; index < 9; index += 1) sum = add([sum[0] * 2, sum[1] * 2], multiply(sum, sum));
  const result = add(sum, WIDE_ONE);
  // Two factors, because 2 ** power alone can leave the range of a double.
  const half = 2 ** Math.trunc(power / 2);
  const other = 2 ** (power - Math.trunc(power / 2));
  return [result[0] * half * other, result[1] * half * other];
}

export function logarithm(a: Wide): Wide {
  if (!(a[0] > 0)) return [Math.log(a[0]), 0];
  const guess: Wide = [Math.log(a[0]), 0];
  // One Newton step for exp(y) = a doubles the correct digits.
  const improved = add(guess, subtract(multiply(a, exponential(negate(guess))), WIDE_ONE));
  return add(improved, subtract(multiply(a, exponential(negate(improved))), WIDE_ONE));
}

const STIRLING: readonly Wide[] = ([
  [1, 6], [-1, 30], [1, 42], [-1, 30], [5, 66], [-691, 2730], [7, 6], [-3617, 510], [43_867, 798], [-174_611, 330],
  [854_513, 138], [-236_364_091, 2730], [8_553_103, 6], [-23_749_461_029, 870], [8_615_841_276_005, 14_322],
] as const).map(([numerator, denominator], index) => divide([numerator, 0], [denominator * (2 * index + 2) * (2 * index + 1), 0]));

/** The logarithm of the gamma function for positive arguments, by Stirling's series. */
export function logGamma(a: Wide): Wide {
  let shifted = a;
  let factor = WIDE_ONE;
  while (shifted[0] < 24) {
    factor = multiply(factor, shifted);
    shifted = add(shifted, WIDE_ONE);
  }
  const inverse = divide(WIDE_ONE, shifted);
  const square = multiply(inverse, inverse);
  let series = WIDE_ZERO;
  for (let index = STIRLING.length - 1; index >= 0; index -= 1) series = add(multiply(series, square), STIRLING[index]!);
  const main = subtract(multiply(subtract(shifted, [0.5, 0]), logarithm(shifted)), shifted);
  const total = add(add(main, HALF_LN_2PI), multiply(series, inverse));
  return factor[0] === 1 && factor[1] === 0 ? total : subtract(total, logarithm(factor));
}

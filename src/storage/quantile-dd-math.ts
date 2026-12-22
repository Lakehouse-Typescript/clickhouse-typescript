// The sketch's logarithmic bins depend on rounding at integer boundaries.
// Evaluate the logarithm with guard bits when a value is close to a boundary.
const bits = new DataView(new ArrayBuffer(8));
const precision = 160n;
const unit = 1n << precision;
const scale = 2 ** Number(precision);
const fraction = (1n << 52n) - 1n;

function logSeries(mantissa: bigint): bigint {
  const z = (mantissa - unit) * unit / (mantissa + unit);
  const square = z * z / unit;
  let term = z, sum = z;
  for (let divisor = 3n; term !== 0n; divisor += 2n) {
    term = term * square / unit;
    sum += term / divisor;
  }
  return sum * 2n;
}

const ln2 = logSeries(unit * 2n);

export function quantileDDLog(value: number): number {
  if (!(value > 0) || !Number.isFinite(value)) return Math.log(value);
  if (value === 1) return 0;
  bits.setFloat64(0, value);
  const encoded = bits.getBigUint64(0);
  const rawExponent = Number((encoded >> 52n) & 2047n);
  let mantissa = encoded & fraction;
  let exponent: number;
  if (rawExponent === 0) {
    exponent = -1022;
    while (mantissa < (1n << 52n)) {
      mantissa <<= 1n;
      exponent--;
    }
  } else {
    mantissa |= 1n << 52n;
    exponent = rawExponent - 1023;
  }
  let normalized = mantissa << (precision - 52n);
  if (mantissa * mantissa > (2n << 104n)) {
    normalized >>= 1n;
    exponent++;
  }
  return Number(BigInt(exponent) * ln2 + logSeries(normalized)) / scale;
}

type Pair = readonly [number, number];

function sum(left: Pair, right: Pair): Pair {
  const value = left[0] + right[0];
  const part = value - left[0];
  const error = (left[0] - (value - part)) + (right[0] - part) + left[1] + right[1];
  const high = value + error;
  return [high, error - (high - value)];
}

function product(left: number, right: number): Pair {
  const value = left * right;
  const a = 134217729 * left, b = 134217729 * right;
  const ah = a - (a - left), al = left - ah;
  const bh = b - (b - right), bl = right - bh;
  return [value, ((ah * bh - value) + ah * bl + al * bh) + al * bl];
}

function multiply(left: Pair, right: Pair): Pair {
  return sum(product(left[0], right[0]), [
    left[0] * right[1] + left[1] * right[0], left[1] * right[1],
  ]);
}

function divideByNumber(value: Pair, divisor: number): Pair {
  const quotient = value[0] / divisor;
  const scaled = product(quotient, divisor);
  const error = ((value[0] - scaled[0]) - scaled[1] + value[1]) / divisor;
  return sum([quotient, 0], [error, 0]);
}

export function quantileDDExp(value: number): number {
  if (!Number.isFinite(value) || value < -708 || value > 709) return Math.exp(value);
  if (Math.abs(value) < 2 ** -53) return 1 + value;
  const exponent = Math.round(value / Math.LN2);
  const scaled = product(exponent, Math.LN2);
  const reduced = sum(sum([value, 0], [-scaled[0], -scaled[1]]), [-exponent * 2.3190468138462996e-17, 0]);
  let term: Pair = [1, 0], result: Pair = [1, 0];
  for (let i = 1; i <= 27; i++) {
    term = divideByNumber(multiply(term, reduced), i);
    result = sum(result, term);
  }
  return (result[0] + result[1]) * 2 ** exponent;
}

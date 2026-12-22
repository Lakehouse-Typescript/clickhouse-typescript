const exponentView = new DataView(new ArrayBuffer(8));

function binaryExponent(value: number): number {
  exponentView.setFloat64(0, value);
  const exponent = (exponentView.getUint32(0) >>> 20) & 0x7ff;
  return exponent === 0 ? binaryExponent(value * 2 ** 52) - 52 : exponent - 1023;
}

export function hypotFloat64(left: number, right: number): number {
  let a = Math.abs(left);
  let b = Math.abs(right);
  if (a === Infinity || b === Infinity) return Infinity;
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  if (a < b) [a, b] = [b, a];
  if (b === 0) return a;

  const exponent = binaryExponent(a);
  if (exponent - binaryExponent(b) >= 28) return a;
  const scale = 2 ** exponent;
  a /= scale;
  b /= scale;

  // Refine the square root using Borges' correction from https://arxiv.org/abs/1904.09481.
  const initial = Math.sqrt(a * a + b * b);
  let correction: number;
  if (initial <= 2 * b) {
    const delta = initial - b;
    correction = a * (2 * delta - a) + (delta - 2 * (a - b)) * delta;
  } else {
    const delta = initial - a;
    correction = 2 * delta * (a - 2 * b) + ((4 * delta - b) * b + delta * delta);
  }
  return (initial - correction / (2 * initial)) * scale;
}

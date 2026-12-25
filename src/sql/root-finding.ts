/**
 * Root finders that take the same steps as boost::math::tools::newton_raphson_iterate and toms748_solve (the method of
 * Alefeld, Potra and Shi, ACM Transactions on Mathematical Software, algorithm 748). The last digits of a root depend
 * on where the iteration stops.
 */
const EPSILON = 2 ** -52;
const DIGITS = 49;

type Real = (x: number) => number;

/** Newton's method inside a range. Returns `undefined` when boost would report an evaluation error. */
export function newtonRoot(
  f: Real, derivative: Real, start: number, lower: number, upper: number, iterations: number,
): number | undefined {
  const factor = 2 ** (1 - DIGITS);
  let min = lower;
  let max = upper;
  let result = start;
  let atMin = 0;
  let atMax = 0;
  let delta = Number.MAX_VALUE;
  let previous = Number.MAX_VALUE;
  let remaining = iterations;
  do {
    const older = previous;
    previous = delta;
    const value = f(result);
    const slope = derivative(result);
    remaining--;
    if (value === 0) break;
    if (slope === 0) return undefined;
    delta = value / slope;
    if (Math.abs(delta * 2) > Math.abs(older)) {
      // The steps do not shrink fast enough, so bisect.
      const shift = delta > 0 ? (result - min) / 2 : (result - max) / 2;
      delta = result !== 0 && Math.abs(shift) > Math.abs(result) ? Math.sign(delta) * Math.abs(result) : shift;
      previous = 3 * delta;
    }
    const guess = result;
    result -= delta;
    if (result <= min || result >= max) {
      delta = 0.5 * (guess - (result <= min ? min : max));
      result = guess - delta;
      if (result === min || result === max) break;
    }
    if (delta > 0) {
      max = guess;
      atMax = value;
    } else {
      min = guess;
      atMin = value;
    }
    if (atMax * atMin > 0) return undefined;
  } while (remaining > 0 && Math.abs(result * factor) < Math.abs(delta));
  return result;
}

function safeDivide(numerator: number, denominator: number, fallback: number): number {
  return Math.abs(denominator) < 1 && Math.abs(denominator * Number.MAX_VALUE) <= Math.abs(numerator) ? fallback : numerator / denominator;
}

function secantStep(a: number, b: number, fa: number, fb: number): number {
  const c = a - (fa / (fb - fa)) * (b - a);
  return c <= a + Math.abs(a) * EPSILON * 5 || c >= b - Math.abs(b) * EPSILON * 5 ? (a + b) / 2 : c;
}

function quadraticStep(a: number, b: number, d: number, fa: number, fb: number, fd: number, steps: number): number {
  const slope = safeDivide(fb - fa, b - a, Number.MAX_VALUE);
  const next = safeDivide(fd - fb, d - b, Number.MAX_VALUE);
  const curvature = safeDivide(next - slope, d - a, 0);
  if (curvature === 0) return secantStep(a, b, fa, fb);
  let c = Math.sign(curvature) * Math.sign(fa) > 0 ? a : b;
  for (let step = 0; step < steps; step++) {
    c -= safeDivide(fa + (slope + curvature * (c - b)) * (c - a), slope + curvature * (2 * c - a - b), 1 + c - a);
  }
  return c <= a || c >= b ? secantStep(a, b, fa, fb) : c;
}

function cubicStep(
  a: number, b: number, d: number, e: number, fa: number, fb: number, fd: number, fe: number,
): number {
  const q11 = (d - e) * fd / (fe - fd);
  const q21 = (b - d) * fb / (fd - fb);
  const q31 = (a - b) * fa / (fb - fa);
  const d21 = (b - d) * fd / (fd - fb);
  const d31 = (a - b) * fb / (fb - fa);
  const q22 = (d21 - q11) * fb / (fe - fb);
  const q32 = (d31 - q21) * fa / (fd - fa);
  const d32 = (d31 - q21) * fd / (fd - fa);
  const q33 = (d32 - q22) * fa / (fe - fa);
  const c = q31 + q32 + q33 + a;
  return c <= a || c >= b ? quadraticStep(a, b, d, fa, fb, fd, 3) : c;
}

/** The lower end of the final bracket, or NaN when the function has the same sign at both ends. */
export function bracketedRoot(f: Real, lower: number, upper: number, iterations: number): number {
  const tolerance = Math.max(2 ** (1 - DIGITS), 4 * EPSILON);
  let a = lower;
  let b = upper;
  let fa = f(a);
  let fb = f(b);
  if (fa === 0) return a;
  if (fb === 0) return b;
  if (Number.isNaN(fa * fb) || Math.sign(fa) === Math.sign(fb)) return NaN;
  let d = 0;
  let fd = 1e5;
  let e = 1e5;
  let fe = 1e5;
  let remaining = iterations;
  const bracket = (estimate: number): boolean => {
    let c = estimate;
    if (b - a < 4 * EPSILON * a) c = a + (b - a) / 2;
    else if (c <= a + Math.abs(a) * 2 * EPSILON) c = a + Math.abs(a) * 2 * EPSILON;
    else if (c >= b - Math.abs(b) * 2 * EPSILON) c = b - Math.abs(b) * 2 * EPSILON;
    const fc = f(c);
    if (fc === 0) {
      a = c;
      fa = 0;
      d = 0;
      fd = 0;
    } else if (Math.sign(fa) * Math.sign(fc) < 0) {
      d = b;
      fd = fb;
      b = c;
      fb = fc;
    } else {
      d = a;
      fd = fa;
      a = c;
      fa = fc;
    }
    remaining--;
    return remaining === 0 || fa === 0 || Math.abs(a - b) <= tolerance * Math.min(Math.abs(a), Math.abs(b));
  };
  const remember = (): void => {
    e = d;
    fe = fd;
  };
  const interpolate = (steps: number): number => {
    const tooClose = [fa - fb, fa - fd, fa - fe, fb - fd, fb - fe, fd - fe].some((difference) => Math.abs(difference) < 2 ** -1017);
    return tooClose ? quadraticStep(a, b, d, fa, fb, fd, steps) : cubicStep(a, b, d, e, fa, fb, fd, fe);
  };
  if (bracket(secantStep(a, b, fa, fb))) return a;
  const second = quadraticStep(a, b, d, fa, fb, fd, 2);
  remember();
  if (bracket(second)) return a;
  for (;;) {
    const width = b - a;
    const third = interpolate(2);
    remember();
    if (bracket(third) || bracket(interpolate(3))) return a;
    const [u, fu] = Math.abs(fa) < Math.abs(fb) ? [a, fa] : [b, fb];
    let c = u - 2 * (fu / (fb - fa)) * (b - a);
    if (Math.abs(c - u) > (b - a) / 2) c = a + (b - a) / 2;
    remember();
    if (bracket(c)) return a;
    if (b - a < 0.5 * width) continue;
    remember();
    if (bracket(a + (b - a) / 2)) return a;
  }
}

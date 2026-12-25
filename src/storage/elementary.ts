import { exponential, multiply, type Wide } from './double-double.js';

/**
 * exp and exp2 with the results of the C library that ClickHouse links. JavaScript engines round the last digit differently.
 * The algorithm and the polynomials come from the ARM optimized routines (exp.c, exp2.c; MIT license), which musl uses as well.
 */
const TABLE_SIZE = 128;
const SCALE = new Float64Array(TABLE_SIZE);
const TAIL = new Float64Array(TABLE_SIZE);
let prepared = false;

/** 2^(i/128) as a double, and the relative error of that double. */
function prepare(): void {
  const ln2: Wide = [0.6931471805599453, 2.3190468138462996e-17];
  for (let index = 0; index < TABLE_SIZE; index += 1) {
    const [high, low] = exponential(multiply(ln2, [index / TABLE_SIZE, 0]));
    SCALE[index] = high;
    TAIL[index] = low / high;
  }
  prepared = true;
}

function scaled(tmp: number, steps: number): number {
  const index = steps & (TABLE_SIZE - 1);
  const power = (steps - index) / TABLE_SIZE;
  const scale = SCALE[index]!;
  if (power > -1000 && power < 1000) {
    const factor = 2 ** power;
    return scale * factor + scale * factor * tmp;
  }
  // The result may be subnormal or overflow: apply the power in two steps.
  const half = Math.trunc(power / 2);
  return (scale + scale * tmp) * 2 ** half * 2 ** (power - half);
}

const STEPS_PER_UNIT = 1.4426950408889634 * TABLE_SIZE;
const STEP_HIGH = -0.005415212348111709;
const STEP_LOW = -1.2864023111638344e-14;

export function exp(x: number): number {
  if (!(Math.abs(x) < 745.2)) return x > 0 ? Infinity : x < 0 ? 0 : NaN;
  if (Math.abs(x) < 5.551115123125783e-17) return 1 + x;
  if (!prepared) prepare();
  const steps = roundEven(STEPS_PER_UNIT * x);
  const r = x + steps * STEP_HIGH + steps * STEP_LOW;
  const square = r * r;
  return scaled(TAIL[steps & (TABLE_SIZE - 1)]! + r + square * (0.49999999999996786 + r * 0.16666666666665886) +
    square * square * (0.0416666808410674 + r * 0.008333335853059549), steps);
}

export function exp2(x: number): number {
  if (!(Math.abs(x) < 1075)) return x >= 1024 ? Infinity : x < 0 ? 0 : NaN;
  if (!prepared) prepare();
  const steps = roundEven(x * TABLE_SIZE);
  const r = x - steps / TABLE_SIZE;
  const square = r * r;
  return scaled(TAIL[steps & (TABLE_SIZE - 1)]! + r * 0.6931471805599453 + square * (0.24022650695909065 + r * 0.0555041086686087) +
    square * square * (0.009618131975721055 + r * 0.0013332074570119598), steps);
}

const SHIFT = 6755399441055744;

/** Rounds to an integer, halves to even, like the addition of a large number. */
function roundEven(value: number): number {
  return value + SHIFT - SHIFT;
}

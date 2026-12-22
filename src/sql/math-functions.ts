import { quietFloatNaN } from '../storage/float-bits.js';
import { fastMath } from './fast-math.js';
import { roundedCubeRoot } from './precise-math.js';
import { specialMath } from './special-math.js';

const negativeNaN = Buffer.from('000000000000f8ff', 'hex').readDoubleLE();

const unary: Readonly<Record<string, (value: number) => number>> = {
  acos: Math.acos,
  acosh: Math.acosh,
  asin: Math.asin,
  asinh: Math.asinh,
  atan: Math.atan,
  atanh: Math.atanh,
  cbrt: roundedCubeRoot,
  cos: Math.cos,
  cosh: Math.cosh,
  degrees: (value) => value * (180 / Math.PI),
  exp: Math.exp,
  exp10: (value) => 10 ** value,
  exp2: (value) => 2 ** value,
  ln: Math.log,
  log: Math.log,
  log10: Math.log10,
  log1p: Math.log1p,
  log2: Math.log2,
  radians: (value) => value * (Math.PI / 180),
  sin: Math.sin,
  sigmoid: (value) => 1 / (1 + Math.exp(-value)),
  sinh: Math.sinh,
  sqrt: Math.sqrt,
  tan: Math.tan,
  tanh: Math.tanh,
};

const extendedNames: Readonly<Record<string, string>> = {
  erf: 'erf',
  erfc: 'erfc',
  lgamma: 'lgamma',
  tgamma: 'tgamma',
  sigmoid: 'sigmoid',
  intexp2: 'intExp2',
  intexp10: 'intExp10',
  isprime: 'isPrime',
  isprobableprime: 'isProbablePrime',
};

export function validateExtendedMathName(name: string, originalName?: string): void {
  const canonical = extendedNames[name];
  if (canonical !== undefined && (originalName ?? name) !== canonical) throw new Error('Unknown function ' + (originalName ?? name));
}

export function mathFunctionArity(name: string): number | undefined {
  if (Object.hasOwn(extendedNames, name)) return 1;
  if (name === 'e' || name === 'pi') return 0;
  if (Object.hasOwn(unary, name)) return 1;
  if (name === 'atan2' || name === 'pow' || name === 'power') return 2;
  return undefined;
}

export function mathFunctionValue(name: string, left: number, right?: number, single = false): number {
  if (name === 'erf' || name === 'erfc' || name === 'lgamma' || name === 'tgamma') return specialMath(name, left);
  if (['exp', 'ln', 'log', 'sigmoid', 'tanh'].includes(name)) return fastMath(name, left, single);
  if (name === 'atan2') {
    return Number.isNaN(left) || Number.isNaN(right) ? NaN : Math.atan2(left, right!);
  }
  if (name === 'pow' || name === 'power') {
    const exponent = right!;
    if (left === 1 || exponent === 0 || left === -1 && !Number.isFinite(exponent) && !Number.isNaN(exponent)) return 1;
    if (Number.isNaN(exponent)) return quietFloatNaN(exponent);
    if (Number.isNaN(left)) return quietFloatNaN(left);
    const result = Math.pow(left, exponent);
    return Number.isNaN(result) ? negativeNaN : result;
  }
  if (name === 'tanh' && Number.isNaN(left)) return -1;
  if (Number.isNaN(left)) {
    if (['cos', 'exp10', 'log1p', 'sin', 'tan'].includes(name)) return NaN;
    return quietFloatNaN(left);
  }
  const result = unary[name]!(left);
  if (!Number.isNaN(result)) return result;
  return ['acosh', 'atanh', 'ln', 'log', 'sqrt'].includes(name) ? negativeNaN : NaN;
}

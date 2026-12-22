// The polynomial coefficients and range reduction come from FastOps.
// Copyright (c) 2019 YANDEX LLC. See LICENSE.fastops.
const bits = new DataView(new ArrayBuffer(8));
const negativeNaN = Buffer.from('000000000000f8ff', 'hex').readDoubleLE();

type BinaryFloat = { significand: bigint; exponent: number };

function binaryFloat(value: number): BinaryFloat {
  bits.setFloat64(0, value, true);
  const raw = bits.getBigUint64(0, true);
  const exponent = Number((raw >> 52n) & 0x7ffn);
  const fraction = raw & 0x000f_ffff_ffff_ffffn;
  const magnitude = exponent === 0 ? fraction : fraction | 0x0010_0000_0000_0000n;
  return { significand: raw >> 63n ? -magnitude : magnitude, exponent: exponent === 0 ? -1074 : exponent - 1075 };
}

function exactFusedMultiplyAdd(a: number, b: number, c: number, single: boolean): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) return a * b + c;
  if (a === 0 || b === 0) return single ? Math.fround(a * b + c) : a * b + c;
  const left = binaryFloat(a);
  const right = binaryFloat(b);
  const addend = binaryFloat(c);
  const product = left.significand * right.significand;
  const productExponent = left.exponent + right.exponent;
  const exponent = addend.significand === 0n ? productExponent : Math.min(productExponent, addend.exponent);
  let sum = (product << BigInt(productExponent - exponent)) +
    (addend.significand << BigInt(addend.significand === 0n ? 0 : addend.exponent - exponent));
  if (sum === 0n) return 0;
  const negative = sum < 0n;
  if (negative) sum = -sum;
  const precision = single ? 24 : 53;
  const minimum = single ? -149 : -1074;
  const maximum = single ? 127 : 1023;
  const top = exponent + sum.toString(2).length - 1;
  if (top > maximum) return negative ? -Infinity : Infinity;
  const unit = Math.max(minimum, top - precision + 1);
  const shift = unit - exponent;
  if (shift > 0) {
    const count = BigInt(shift);
    const whole = sum >> count;
    const remainder = sum - (whole << count);
    const half = 1n << (count - 1n);
    sum = whole + (remainder > half || remainder === half && (whole & 1n) !== 0n ? 1n : 0n);
  } else if (shift < 0) {
    sum <<= BigInt(-shift);
  }
  let result = Number(sum) * 2 ** unit;
  if (single) result = Math.fround(result);
  return negative ? -result : result;
}

function fusedMultiplyAdd(a: number, b: number, c: number, single: boolean): number {
  if (single) return exactFusedMultiplyAdd(a, b, c, true);
  if (a === 0 || b === 0) return a * b + c;
  const product = a * b;
  const sum = product + c;
  if (!Number.isFinite(sum) || Math.abs(a) > 2 ** 996 || Math.abs(b) > 2 ** 996 ||
      Math.abs(product) < 2 ** -900 || Math.abs(sum) < Math.abs(product) * 2 ** -40) {
    return exactFusedMultiplyAdd(a, b, c, false);
  }
  const splitA = 134217729 * a;
  const highA = splitA - (splitA - a);
  const lowA = a - highA;
  const splitB = 134217729 * b;
  const highB = splitB - (splitB - b);
  const lowB = b - highB;
  const productError = ((highA * highB - product) + highA * lowB + lowA * highB) + lowA * lowB;
  const virtual = sum - product;
  const sumError = (product - (sum - virtual)) + (c - virtual);
  const correction = productError + sumError;
  const result = sum + correction;
  const used = result - sum;
  const remainder = (sum - (result - used)) + (correction - used);
  if (remainder !== 0) {
    bits.setFloat64(0, result, true);
    const exponent = (bits.getUint32(4, true) >>> 20) & 0x7ff;
    const half = 2 ** (exponent - 1076);
    if (Math.abs(remainder) === half || Math.abs(remainder) === half / 2) {
      return exactFusedMultiplyAdd(a, b, c, false);
    }
  }
  return result;
}

const powerCoefficients = [
  -0.3068528195372368372826179618775428072217,
  -0.06662630929237755210810414038195547289735,
  -1.112223817301083258745885554952494883219e-2,
  -0.001503903566909095368304539146883327192756,
  -0.0001711643253068146019790027094116097062,
  -0.000016062185238544544804436646886213942,
  -0.000001863870613873008492165005750904675,
];
const singlePowerCoefficients = [
  -0.30685296759934594808484260566970438175,
  -0.06662345431318903025772700509142501507,
  -0.0111393018373399714178383321097761446,
  -0.001461237960055165634948236381176861,
  -0.000217150254939797588452636320101579,
];
const approximatePowerCoefficients = [
  -0.30696787918033944919014059922134723908,
  -0.065588116243247810171479524411908,
  -1.355574723481491770403079319055785445381e-2,
];
const logCoefficients = [
  0.3274040414833276642293935648031820904,
  -0.24604261088172151174798709510196282835,
  0.19717056511718560728331025633225383858,
  -0.1644082698894967400206460916197286271,
  0.14089176364079285350734605719845418689,
  -1.273228141550318878611668315296447653434e-1,
  0.120527596391238575194579986732368264,
  -0.07664829052466830813429918673700833639,
];
const singleLogCoefficients = [
  0.32740460885441862715787367172769551264,
  -0.24600773188561835039308055413644484941,
  0.19696931807332111571375044875660986349,
  -0.16677443309736935303085650860850868482,
  0.15105767657375347494477326427668630288,
  -0.10175522582416989352011213835032773677,
];

function polynomial(x: number, square: number, coefficients: readonly number[], single: boolean): number {
  const round = single ? Math.fround : (value: number): number => value;
  const fma = (a: number, b: number, c: number): number => fusedMultiplyAdd(round(a), b, round(c), single);
  const c = coefficients;
  if (c.length === 3) return fma(c[2]!, square, fma(c[1]!, x, c[0]!));
  if (c.length === 5) {
    const low = fma(c[2]!, x, c[1]!);
    const high = fma(c[4]!, x, c[3]!);
    return fma(fma(high, square, low), x, c[0]!);
  }
  const low = fma(c[1]!, x, c[0]!);
  const middle = fma(c[3]!, x, c[2]!);
  const high = fma(c[5]!, x, c[4]!);
  if (c.length === 7) {
    const upper = fma(c[6]!, x, c[5]!);
    const square4 = round(square * square);
    return fma(fma(upper, x, c[4]!), square4, fma(middle, square, low));
  }
  if (c.length === 6) return fma(fma(high, square, middle), square, low);
  const upper = fma(c[7]!, x, c[6]!);
  const square4 = round(square * square);
  return fma(fma(upper, square, high), square4, fma(middle, square, low));
}

function powerOfTwo(value: number, single: boolean, exact: boolean): number {
  const round = single ? Math.fround : (number: number): number => number;
  const maximum = single ? 128 : 1024;
  const minimum = exact ? single ? -150 : -1075 : single ? -127 : -1023;
  if (Number.isNaN(value)) {
    if (exact) return value;
    value = maximum;
  }
  const clamped = Math.max(minimum, Math.min(maximum, value));
  const whole = Math.floor(clamped);
  const fraction = round(clamped - whole);
  const square = round(fraction * fraction);
  const coefficients = exact ? single ? singlePowerCoefficients : powerCoefficients : approximatePowerCoefficients;
  const p = polynomial(fraction, square, coefficients, single);
  const result = round(fusedMultiplyAdd(p, round(fraction - square), fraction, single) + 1);
  const normalExponent = single ? -126 : -1022;
  if (whole < normalExponent) {
    return round(round(result * 2 ** normalExponent) * 2 ** (whole - normalExponent));
  }
  return round(result * 2 ** whole);
}

function fastLog(value: number, single: boolean): number {
  if (Number.isNaN(value) || value === Infinity) return value;
  if (value === 0) return -Infinity;
  if (value < 0) return negativeNaN;
  const round = single ? Math.fround : (number: number): number => number;
  const mantissaBits = single ? 23 : 52;
  const bias = single ? 127 : 1023;
  const minimum = single ? 2 ** -126 : 2 ** -1022;
  let adjusted = value;
  let exponent = 0;
  if (value < minimum) {
    adjusted = round(value * 2 ** mantissaBits);
    exponent -= mantissaBits;
  }
  let fraction: number;
  if (single) {
    bits.setFloat32(0, adjusted, true);
    const raw = bits.getUint32(0, true);
    exponent += (raw >>> 23) - bias;
    bits.setUint32(0, (raw & 0x007f_ffff) | 0x3f00_0000, true);
    fraction = bits.getFloat32(0, true);
  } else {
    bits.setFloat64(0, adjusted, true);
    const raw = bits.getBigUint64(0, true);
    exponent += Number(raw >> 52n) - bias;
    bits.setBigUint64(0, (raw & 0x000f_ffff_ffff_ffffn) | 0x3fe0_0000_0000_0000n, true);
    fraction = bits.getFloat64(0, true);
  }
  if (fraction > round(Math.SQRT1_2)) exponent += 1;
  else fraction = round(fraction * 2);
  const x = round(fraction - 1);
  const square = round(x * x);
  const p = polynomial(x, square, single ? singleLogCoefficients : logCoefficients, single);
  const l = fusedMultiplyAdd(fraction, round(-0.1213203435596425732), square, single);
  let result = fusedMultiplyAdd(p, l, -round(x * round(0.49012907173427359586)), single);
  result = round(result - round(-1.0397207708399179641));
  return fusedMultiplyAdd(result, x, round(exponent * round(Math.LN2)), single);
}

export function fastMath(name: string, value: number, single: boolean): number {
  const round = single ? Math.fround : (number: number): number => number;
  if (name === 'log' || name === 'ln') return fastLog(value, single);
  if (name === 'exp') return powerOfTwo(round(value * round(Math.LOG2E)), single, true);
  if (name === 'sigmoid') {
    const exponential = powerOfTwo(round(value * round(-Math.LOG2E)), single, false);
    return round(1 / round(1 + exponential));
  }
  const exponential = powerOfTwo(round(value * round(-2 * Math.LOG2E)), single, false);
  return round(round(2 / round(exponential + 1)) - 1);
}

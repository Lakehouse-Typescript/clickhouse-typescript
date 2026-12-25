/**
 * Forward transform of real input with the same order of floating-point operations as pocketfft (Copyright Max-Planck-
 * Society, BSD-3-Clause), because rounding noise decides which frequency is the strongest one in a constant series.
 * The Bluestein variant, which pocketfft uses for lengths with a prime factor above about 200, is not reproduced.
 */
type Twiddle = readonly [real: number, imaginary: number];

const POINT = 128n;
/** π with 128 binary digits after the point. */
const PI = 0x3243f6a8885a308d313198a2e03707344n;

/** Sine and cosine of an angle up to π / 4, rounded to the nearest double. V8's own functions are less accurate. */
function sineAndCosine(angle: number): readonly [sine: number, cosine: number] {
  const x = BigInt(Math.round(angle * 2 ** 100)) << (POINT - 100n);
  let term = 1n << POINT;
  let sine = 0n;
  let cosine = term;
  for (let index = 1n; term !== 0n; index++) {
    term = (term * x >> POINT) / index;
    if (index % 4n === 1n) sine += term;
    else if (index % 4n === 2n) cosine -= term;
    else if (index % 4n === 3n) sine -= term;
    else cosine += term;
  }
  return [Number(sine) / 2 ** 128, Number(cosine) / 2 ** 128];
}

const sin = (angle: number): number => sineAndCosine(angle)[0];
const cos = (angle: number): number => sineAndCosine(angle)[1];

function rootOfUnity(step: number, length: number, angle: number): Twiddle {
  let x = step * 8;
  if (x < 4 * length) {
    if (x < 2 * length) {
      if (x < length) return [cos(x * angle), sin(x * angle)];
      return [sin((2 * length - x) * angle), cos((2 * length - x) * angle)];
    }
    x -= 2 * length;
    if (x < length) return [-sin(x * angle), cos(x * angle)];
    return [-cos((2 * length - x) * angle), sin((2 * length - x) * angle)];
  }
  x = 8 * length - x;
  if (x < 2 * length) {
    if (x < length) return [cos(x * angle), -sin(x * angle)];
    return [sin((2 * length - x) * angle), -cos((2 * length - x) * angle)];
  }
  x -= 2 * length;
  if (x < length) return [-sin(x * angle), -cos(x * angle)];
  return [-cos((2 * length - x) * angle), -sin((2 * length - x) * angle)];
}

function rootsOfUnity(length: number): (index: number) => Twiddle {
  const angle = Number(PI / BigInt(4 * length)) / 2 ** 128;
  const count = Math.floor((length + 2) / 2);
  let shift = 1;
  while (2 ** shift * 2 ** shift < count) shift++;
  const size = 2 ** shift;
  const fine = Array.from({ length: size }, (_, index): Twiddle => index === 0 ? [1, 0] : rootOfUnity(index, length, angle));
  const coarse = Array.from({ length: Math.floor((count + size - 1) / size) },
    (_, index): Twiddle => index === 0 ? [1, 0] : rootOfUnity(index * size, length, angle));
  const value = (index: number): Twiddle => {
    const a = fine[index % size]!;
    const b = coarse[Math.floor(index / size)]!;
    return [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  };
  return (index) => {
    if (2 * index <= length) return value(index);
    const [real, imaginary] = value(length - index);
    return [real, -imaginary];
  };
}

interface Factor {
  readonly size: number;
  readonly twiddles: Float64Array;
  /** Cosines and sines of the multiples of one turn divided by `size`. */
  readonly circle: Float64Array;
}

function factorSizes(length: number): number[] {
  const sizes: number[] = [];
  let rest = length;
  while (rest % 4 === 0) {
    sizes.push(4);
    rest /= 4;
  }
  if (rest % 2 === 0) {
    rest /= 2;
    sizes.push(2);
    [sizes[0], sizes[sizes.length - 1]] = [sizes.at(-1)!, sizes[0]!];
  }
  for (let divisor = 3; divisor * divisor <= rest; divisor += 2) {
    while (rest % divisor === 0) {
      sizes.push(divisor);
      rest /= divisor;
    }
  }
  if (rest > 1) sizes.push(rest);
  return sizes;
}

function prepareFactors(length: number): Factor[] {
  const root = rootsOfUnity(length);
  const sizes = factorSizes(length);
  let stride = 1;
  return sizes.map((size, position) => {
    const inner = length / (stride * size);
    const twiddles = new Float64Array(position < sizes.length - 1 ? (size - 1) * (inner - 1) : 0);
    if (twiddles.length > 0) {
      for (let j = 1; j < size; j++) {
        for (let i = 1; i <= (inner - 1) >> 1; i++) {
          const [real, imaginary] = root(j * stride * i);
          twiddles[(j - 1) * (inner - 1) + 2 * i - 2] = real;
          twiddles[(j - 1) * (inner - 1) + 2 * i - 1] = imaginary;
        }
      }
    }
    const circle = new Float64Array(size > 5 ? 2 * size : 0);
    if (size > 5) {
      circle[0] = 1;
      for (let i = 2, end = 2 * size - 2; i <= end; i += 2, end -= 2) {
        const [real, imaginary] = root(i / 2 * (length / size));
        circle[i] = real;
        circle[i + 1] = imaginary;
        circle[end] = real;
        circle[end + 1] = -imaginary;
      }
    }
    stride *= size;
    return { size, twiddles, circle };
  });
}

type Pass = (inner: number, count: number, source: Float64Array, target: Float64Array, factor: Factor) => void;

const pass2: Pass = (inner, count, cc, ch, { twiddles: wa }) => {
  const c = (a: number, b: number, d: number): number => cc[a + inner * (b + count * d)]!;
  const h = (a: number, b: number, d: number): number => a + inner * (b + 2 * d);
  for (let k = 0; k < count; k++) {
    ch[h(0, 0, k)] = c(0, k, 0) + c(0, k, 1);
    ch[h(inner - 1, 1, k)] = c(0, k, 0) - c(0, k, 1);
  }
  if (inner % 2 === 0) {
    for (let k = 0; k < count; k++) {
      ch[h(0, 1, k)] = -c(inner - 1, k, 1);
      ch[h(inner - 1, 0, k)] = c(inner - 1, k, 0);
    }
  }
  for (let k = 0; k < count; k++) {
    for (let i = 2; i < inner; i += 2) {
      const ic = inner - i;
      const tr = wa[i - 2]! * c(i - 1, k, 1) + wa[i - 1]! * c(i, k, 1);
      const ti = wa[i - 2]! * c(i, k, 1) - wa[i - 1]! * c(i - 1, k, 1);
      ch[h(i - 1, 0, k)] = c(i - 1, k, 0) + tr;
      ch[h(ic - 1, 1, k)] = c(i - 1, k, 0) - tr;
      ch[h(i, 0, k)] = ti + c(i, k, 0);
      ch[h(ic, 1, k)] = ti - c(i, k, 0);
    }
  }
};

const pass3: Pass = (inner, count, cc, ch, { twiddles: wa }) => {
  const taur = -0.5;
  const taui = 0.8660254037844386;
  const c = (a: number, b: number, d: number): number => cc[a + inner * (b + count * d)]!;
  const h = (a: number, b: number, d: number): number => a + inner * (b + 3 * d);
  for (let k = 0; k < count; k++) {
    const cr2 = c(0, k, 1) + c(0, k, 2);
    ch[h(0, 0, k)] = c(0, k, 0) + cr2;
    ch[h(0, 2, k)] = taui * (c(0, k, 2) - c(0, k, 1));
    ch[h(inner - 1, 1, k)] = c(0, k, 0) + taur * cr2;
  }
  const second = inner - 1;
  for (let k = 0; k < count; k++) {
    for (let i = 2; i < inner; i += 2) {
      const ic = inner - i;
      const dr2 = wa[i - 2]! * c(i - 1, k, 1) + wa[i - 1]! * c(i, k, 1);
      const di2 = wa[i - 2]! * c(i, k, 1) - wa[i - 1]! * c(i - 1, k, 1);
      const dr3 = wa[second + i - 2]! * c(i - 1, k, 2) + wa[second + i - 1]! * c(i, k, 2);
      const di3 = wa[second + i - 2]! * c(i, k, 2) - wa[second + i - 1]! * c(i - 1, k, 2);
      const cr2 = dr2 + dr3;
      const ci2 = di2 + di3;
      ch[h(i - 1, 0, k)] = c(i - 1, k, 0) + cr2;
      ch[h(i, 0, k)] = c(i, k, 0) + ci2;
      const tr2 = c(i - 1, k, 0) + taur * cr2;
      const ti2 = c(i, k, 0) + taur * ci2;
      const tr3 = taui * (di2 - di3);
      const ti3 = taui * (dr3 - dr2);
      ch[h(i - 1, 2, k)] = tr2 + tr3;
      ch[h(ic - 1, 1, k)] = tr2 - tr3;
      ch[h(i, 2, k)] = ti3 + ti2;
      ch[h(ic, 1, k)] = ti3 - ti2;
    }
  }
};

const pass4: Pass = (inner, count, cc, ch, { twiddles: wa }) => {
  const c = (a: number, b: number, d: number): number => cc[a + inner * (b + count * d)]!;
  const h = (a: number, b: number, d: number): number => a + inner * (b + 4 * d);
  for (let k = 0; k < count; k++) {
    const tr1 = c(0, k, 3) + c(0, k, 1);
    ch[h(0, 2, k)] = c(0, k, 3) - c(0, k, 1);
    const tr2 = c(0, k, 0) + c(0, k, 2);
    ch[h(inner - 1, 1, k)] = c(0, k, 0) - c(0, k, 2);
    ch[h(0, 0, k)] = tr2 + tr1;
    ch[h(inner - 1, 3, k)] = tr2 - tr1;
  }
  if (inner % 2 === 0) {
    for (let k = 0; k < count; k++) {
      const ti1 = -Math.SQRT1_2 * (c(inner - 1, k, 1) + c(inner - 1, k, 3));
      const tr1 = Math.SQRT1_2 * (c(inner - 1, k, 1) - c(inner - 1, k, 3));
      ch[h(inner - 1, 0, k)] = c(inner - 1, k, 0) + tr1;
      ch[h(inner - 1, 2, k)] = c(inner - 1, k, 0) - tr1;
      ch[h(0, 3, k)] = ti1 + c(inner - 1, k, 2);
      ch[h(0, 1, k)] = ti1 - c(inner - 1, k, 2);
    }
  }
  const second = inner - 1;
  const third = 2 * second;
  for (let k = 0; k < count; k++) {
    for (let i = 2; i < inner; i += 2) {
      const ic = inner - i;
      const cr2 = wa[i - 2]! * c(i - 1, k, 1) + wa[i - 1]! * c(i, k, 1);
      const ci2 = wa[i - 2]! * c(i, k, 1) - wa[i - 1]! * c(i - 1, k, 1);
      const cr3 = wa[second + i - 2]! * c(i - 1, k, 2) + wa[second + i - 1]! * c(i, k, 2);
      const ci3 = wa[second + i - 2]! * c(i, k, 2) - wa[second + i - 1]! * c(i - 1, k, 2);
      const cr4 = wa[third + i - 2]! * c(i - 1, k, 3) + wa[third + i - 1]! * c(i, k, 3);
      const ci4 = wa[third + i - 2]! * c(i, k, 3) - wa[third + i - 1]! * c(i - 1, k, 3);
      const tr1 = cr4 + cr2;
      const tr4 = cr4 - cr2;
      const ti1 = ci2 + ci4;
      const ti4 = ci2 - ci4;
      const tr2 = c(i - 1, k, 0) + cr3;
      const tr3 = c(i - 1, k, 0) - cr3;
      const ti2 = c(i, k, 0) + ci3;
      const ti3 = c(i, k, 0) - ci3;
      ch[h(i - 1, 0, k)] = tr2 + tr1;
      ch[h(ic - 1, 3, k)] = tr2 - tr1;
      ch[h(i, 0, k)] = ti1 + ti2;
      ch[h(ic, 3, k)] = ti1 - ti2;
      ch[h(i - 1, 2, k)] = tr3 + ti4;
      ch[h(ic - 1, 1, k)] = tr3 - ti4;
      ch[h(i, 2, k)] = tr4 + ti3;
      ch[h(ic, 1, k)] = tr4 - ti3;
    }
  }
};

const pass5: Pass = (inner, count, cc, ch, { twiddles: wa }) => {
  const tr11 = 0.30901699437494745;
  const ti11 = 0.9510565162951535;
  const tr12 = -0.8090169943749475;
  const ti12 = 0.5877852522924731;
  const c = (a: number, b: number, d: number): number => cc[a + inner * (b + count * d)]!;
  const h = (a: number, b: number, d: number): number => a + inner * (b + 5 * d);
  for (let k = 0; k < count; k++) {
    const cr2 = c(0, k, 4) + c(0, k, 1);
    const ci5 = c(0, k, 4) - c(0, k, 1);
    const cr3 = c(0, k, 3) + c(0, k, 2);
    const ci4 = c(0, k, 3) - c(0, k, 2);
    ch[h(0, 0, k)] = c(0, k, 0) + cr2 + cr3;
    ch[h(inner - 1, 1, k)] = c(0, k, 0) + tr11 * cr2 + tr12 * cr3;
    ch[h(0, 2, k)] = ti11 * ci5 + ti12 * ci4;
    ch[h(inner - 1, 3, k)] = c(0, k, 0) + tr12 * cr2 + tr11 * cr3;
    ch[h(0, 4, k)] = ti12 * ci5 - ti11 * ci4;
  }
  const real = (i: number, k: number, j: number): number => {
    const start = (j - 1) * (inner - 1);
    return wa[start + i - 2]! * c(i - 1, k, j) + wa[start + i - 1]! * c(i, k, j);
  };
  const imaginary = (i: number, k: number, j: number): number => {
    const start = (j - 1) * (inner - 1);
    return wa[start + i - 2]! * c(i, k, j) - wa[start + i - 1]! * c(i - 1, k, j);
  };
  for (let k = 0; k < count; k++) {
    for (let i = 2; i < inner; i += 2) {
      const ic = inner - i;
      const dr2 = real(i, k, 1);
      const di2 = imaginary(i, k, 1);
      const dr3 = real(i, k, 2);
      const di3 = imaginary(i, k, 2);
      const dr4 = real(i, k, 3);
      const di4 = imaginary(i, k, 3);
      const dr5 = real(i, k, 4);
      const di5 = imaginary(i, k, 4);
      const cr2 = dr5 + dr2;
      const ci5 = dr5 - dr2;
      const ci2 = di2 + di5;
      const cr5 = di2 - di5;
      const cr3 = dr4 + dr3;
      const ci4 = dr4 - dr3;
      const ci3 = di3 + di4;
      const cr4 = di3 - di4;
      const first = c(i - 1, k, 0);
      const second = c(i, k, 0);
      ch[h(i - 1, 0, k)] = first + cr2 + cr3;
      ch[h(i, 0, k)] = second + ci2 + ci3;
      const tr2 = first + tr11 * cr2 + tr12 * cr3;
      const ti2 = second + tr11 * ci2 + tr12 * ci3;
      const tr3 = first + tr12 * cr2 + tr11 * cr3;
      const ti3 = second + tr12 * ci2 + tr11 * ci3;
      const tr5 = cr5 * ti11 + cr4 * ti12;
      const tr4 = cr5 * ti12 - cr4 * ti11;
      const ti5 = ci5 * ti11 + ci4 * ti12;
      const ti4 = ci5 * ti12 - ci4 * ti11;
      ch[h(i - 1, 2, k)] = tr2 + tr5;
      ch[h(ic - 1, 1, k)] = tr2 - tr5;
      ch[h(i, 2, k)] = ti5 + ti2;
      ch[h(ic, 1, k)] = ti5 - ti2;
      ch[h(i - 1, 4, k)] = tr3 + tr4;
      ch[h(ic - 1, 3, k)] = tr3 - tr4;
      ch[h(i, 4, k)] = ti4 + ti3;
      ch[h(ic, 3, k)] = ti4 - ti3;
    }
  }
};

/** Any other factor. The result replaces the source. */
const passAny: Pass = (inner, count, cc, ch, { size, twiddles: wa, circle }) => {
  const half = (size + 1) >> 1;
  const block = inner * count;
  const at = (a: number, b: number, d: number): number => a + inner * (b + count * d);
  const out = (a: number, b: number, d: number): number => a + inner * (b + size * d);
  for (let j = 1, jc = size - 1; j < half && inner > 1; j++, jc--) {
    for (let k = 0; k < count; k++) {
      let first = (j - 1) * (inner - 1);
      let second = (jc - 1) * (inner - 1);
      for (let i = 1; i <= inner - 2; i += 2, first += 2, second += 2) {
        const t1 = cc[at(i, k, j)]!;
        const t2 = cc[at(i + 1, k, j)]!;
        const t3 = cc[at(i, k, jc)]!;
        const t4 = cc[at(i + 1, k, jc)]!;
        const x1 = wa[first]! * t1 + wa[first + 1]! * t2;
        const x2 = wa[first]! * t2 - wa[first + 1]! * t1;
        const x3 = wa[second]! * t3 + wa[second + 1]! * t4;
        const x4 = wa[second]! * t4 - wa[second + 1]! * t3;
        cc[at(i, k, j)] = x3 + x1;
        cc[at(i + 1, k, jc)] = x3 - x1;
        cc[at(i + 1, k, j)] = x2 + x4;
        cc[at(i, k, jc)] = x2 - x4;
      }
    }
  }
  for (let j = 1, jc = size - 1; j < half; j++, jc--) {
    for (let k = 0; k < count; k++) {
      const a = cc[at(0, k, jc)]!;
      const b = cc[at(0, k, j)]!;
      cc[at(0, k, jc)] = a - b;
      cc[at(0, k, j)] = b + a;
    }
  }
  for (let l = 1, lc = size - 1; l < half; l++, lc--) {
    for (let ik = 0; ik < block; ik++) {
      ch[ik + block * l] = cc[ik]! + circle[2 * l]! * cc[ik + block]! + circle[4 * l]! * cc[ik + block * 2]!;
      ch[ik + block * lc] = circle[2 * l + 1]! * cc[ik + block * (size - 1)]! + circle[4 * l + 1]! * cc[ik + block * (size - 2)]!;
    }
    let angle = 2 * l;
    const next = (): number => {
      angle += l;
      if (angle >= size) angle -= size;
      return angle;
    };
    for (let j = 3, jc = size - 3; j < half;) {
      const step = j < half - 3 ? 4 : j < half - 1 ? 2 : 1;
      const angles = Array.from({ length: step }, next);
      for (let ik = 0; ik < block; ik++) {
        let real = circle[2 * angles[0]!]! * cc[ik + block * j]!;
        let imaginary = circle[2 * angles[0]! + 1]! * cc[ik + block * jc]!;
        for (let index = 1; index < step; index++) {
          real += circle[2 * angles[index]!]! * cc[ik + block * (j + index)]!;
          imaginary += circle[2 * angles[index]! + 1]! * cc[ik + block * (jc - index)]!;
        }
        ch[ik + block * l]! += real;
        ch[ik + block * lc]! += imaginary;
      }
      j += step;
      jc -= step;
    }
  }
  for (let ik = 0; ik < block; ik++) ch[ik] = cc[ik]!;
  for (let j = 1; j < half; j++) for (let ik = 0; ik < block; ik++) ch[ik]! += cc[ik + block * j]!;
  for (let k = 0; k < count; k++) for (let i = 0; i < inner; i++) cc[out(i, 0, k)] = ch[at(i, k, 0)]!;
  for (let j = 1; j < half; j++) {
    for (let k = 0; k < count; k++) {
      cc[out(inner - 1, 2 * j - 1, k)] = ch[at(0, k, j)]!;
      cc[out(0, 2 * j, k)] = ch[at(0, k, size - j)]!;
    }
  }
  for (let j = 1; j < half; j++) {
    const jc = size - j;
    for (let k = 0; k < count; k++) {
      for (let i = 1, ic = inner - 3; i <= inner - 2; i += 2, ic -= 2) {
        cc[out(i, 2 * j, k)] = ch[at(i, k, j)]! + ch[at(i, k, jc)]!;
        cc[out(ic, 2 * j - 1, k)] = ch[at(i, k, j)]! - ch[at(i, k, jc)]!;
        cc[out(i + 1, 2 * j, k)] = ch[at(i + 1, k, j)]! + ch[at(i + 1, k, jc)]!;
        cc[out(ic + 1, 2 * j - 1, k)] = ch[at(i + 1, k, jc)]! - ch[at(i + 1, k, j)]!;
      }
    }
  }
};

const PASSES: Readonly<Record<number, Pass>> = { 2: pass2, 3: pass3, 4: pass4, 5: pass5 };

let latest: { readonly length: number; readonly factors: readonly Factor[] } | undefined;

/** Magnitudes of the frequencies 1 … length / 2. */
export function realSpectrum(series: readonly number[]): Float64Array {
  const length = series.length;
  if (latest?.length !== length) latest = { length, factors: prepareFactors(length) };
  let source = Float64Array.from(series);
  let target = new Float64Array(length);
  let count = length;
  for (const factor of latest.factors.toReversed()) {
    const inner = length / count;
    count /= factor.size;
    const pass = PASSES[factor.size];
    if (pass === undefined) passAny(inner, count, source, target, factor);
    else {
      pass(inner, count, source, target, factor);
      [source, target] = [target, source];
    }
  }
  return Float64Array.from({ length: length >> 1 }, (_, index) =>
    Math.hypot(source[2 * index + 1]!, source[2 * index + 2] ?? 0));
}

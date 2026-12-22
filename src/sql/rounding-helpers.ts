type RoundingNumber = number | bigint | boolean;

const ages = [1, 18, 25, 35, 45, 55] as const;
const ageResults = [17, 18, 25, 35, 45, 55] as const;
const durations = [1, 10, 30, 60, 120, 180, 240, 300, 600, 1200, 1800, 3600, 7200, 18000, 36000] as const;
const floatBits = new DataView(new ArrayBuffer(8));

function numberValue(value: unknown): number | bigint {
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'number' || typeof value === 'bigint') return value;
  throw new Error('Expected a numeric rounding value');
}

export function roundAgeOrDuration(value: unknown, duration: boolean): number {
  const number = numberValue(value);
  const bounds = duration ? durations : ages;
  for (let index = bounds.length - 1; index >= 0; index -= 1) {
    const bound = bounds[index]!;
    if (!(number < bound)) {
      return duration ? bound : ageResults[index]!;
    }
  }
  return 0;
}

export function roundToPowerOfTwo(value: unknown, type: string): number | bigint {
  const number = numberValue(value);
  if (type === 'Float32' || type === 'Float64') {
    if (typeof number !== 'number') throw new Error('Expected a floating point rounding value');
    if (type === 'Float32') {
      floatBits.setFloat32(0, number, true);
      floatBits.setUint32(0, floatBits.getUint32(0, true) & 0xff800000, true);
      return floatBits.getFloat32(0, true);
    }
    floatBits.setFloat64(0, number, true);
    floatBits.setBigUint64(0, floatBits.getBigUint64(0, true) & 0xfff0000000000000n, true);
    return floatBits.getFloat64(0, true);
  }
  const integer = BigInt(number);
  const result = integer <= 0n ? 0n : 1n << BigInt(integer.toString(2).length - 1);
  return typeof number === 'bigint' ? result : Number(result);
}

export function prepareRoundDownBoundaries(values: readonly unknown[]): readonly RoundingNumber[] {
  if (values.length === 0) throw new Error('Empty array is illegal for roundDown boundaries');
  const numbers = values.filter((value): value is RoundingNumber =>
    typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
    .filter((value) => typeof value !== 'number' || !Number.isNaN(value));
  const compare = (left: RoundingNumber, right: RoundingNumber): number => {
    const a = numberValue(left);
    const b = numberValue(right);
    return a < b ? -1 : a > b ? 1 : 0;
  };
  numbers.sort(compare);
  return numbers.filter((value, index) => index === 0 || compare(value, numbers[index - 1]!) !== 0);
}

export function roundDownToBoundary(value: unknown, boundaries: readonly RoundingNumber[]): unknown {
  const number = numberValue(value);
  if (boundaries.length === 0) return NaN;
  if (typeof number === 'number' && Number.isNaN(number)) return value;
  let lower = 0;
  let upper = boundaries.length;
  while (lower < upper) {
    const middle = lower + Math.floor((upper - lower) / 2);
    if (number < numberValue(boundaries[middle])) upper = middle;
    else lower = middle + 1;
  }
  return boundaries[Math.max(0, lower - 1)];
}

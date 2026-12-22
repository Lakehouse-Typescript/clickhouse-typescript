const negativeNaN = Buffer.from('000000000000f8ff', 'hex').readDoubleLE();

export function parseFloatText(value: string): number | undefined {
  if (/^[+-]?nan$/i.test(value)) return value.startsWith('-') ? negativeNaN : NaN;
  if (/^[+-]?inf(?:inity)?$/i.test(value)) return value.startsWith('-') ? -Infinity : Infinity;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return undefined;
  return Number(value);
}

const float32Bits = new DataView(new ArrayBuffer(4));

export function formatFloatText(value: number, width: 32 | 64 = 64): string {
  if (width === 32) value = Math.fround(value);
  if (Number.isNaN(value)) return 'nan';
  if (value === Infinity) return 'inf';
  if (value === -Infinity) return '-inf';
  if (Object.is(value, -0)) return '-0';
  if (width === 64 || value === 0) return String(value).replace('e+', 'e');

  const absolute = Math.abs(value);
  float32Bits.setFloat32(0, absolute, true);
  const bits = float32Bits.getUint32(0, true);
  const exponent = (bits >>> 23) & 255;
  const mantissa = BigInt((bits & 0x7fffff) | (exponent === 0 ? 0 : 0x800000));
  const shift = exponent === 0 ? -149 : exponent - 150;
  const numerator = mantissa << BigInt(Math.max(0, shift));
  const denominator = 1n << BigInt(Math.max(0, -shift));
  const decimalExponent = Number(absolute.toExponential().split('e')[1]);
  for (let precision = 1; precision <= 9; precision += 1) {
    const scale = precision - 1 - decimalExponent;
    const power = 10n ** BigInt(Math.abs(scale));
    const scaled = scale >= 0 ? numerator * power : numerator;
    const divisor = scale >= 0 ? denominator : denominator * power;
    let rounded = scaled / divisor;
    const remainder = scaled % divisor;
    if (remainder * 2n > divisor || remainder * 2n === divisor && rounded % 2n !== 0n) rounded += 1n;
    for (const digits of [rounded, rounded - 1n, rounded + 1n]) {
      const candidate = Number(`${digits}e${-scale}`);
      if (Math.fround(candidate) === absolute) {
        return (value < 0 ? '-' : '') + String(candidate).replace('e+', 'e');
      }
    }
  }
  return String(value).replace('e+', 'e');
}

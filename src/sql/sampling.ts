import type { SampleClause } from './ast.js';

interface Ratio {
  readonly numerator: bigint;
  readonly denominator: bigint;
}

export interface SamplingRange {
  readonly lower: bigint;
  readonly upper: bigint;
  readonly factor: number;
}

function decimalRatio(text: string): Ratio {
  const match = /^(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null || (match[1] === '' && (match[2] ?? '') === '')) throw new Error('Invalid sample ratio');
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? 0) - fraction.length;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000 || text.length > 1000) {
    throw new Error('Sample ratio is out of range');
  }
  const digits = BigInt((match[1] ?? '') + fraction || '0');
  return exponent < 0
    ? { numerator: digits, denominator: 10n ** BigInt(-exponent) }
    : { numerator: digits * 10n ** BigInt(exponent), denominator: 1n };
}

function parseRatio(text: string): Ratio {
  const [left, right] = text.split('/');
  const numerator = decimalRatio(left ?? '');
  if (right === undefined) return numerator;
  const denominator = decimalRatio(right);
  if (denominator.numerator === 0n) throw new Error('Sample ratio denominator must be positive');
  return {
    numerator: numerator.numerator * denominator.denominator,
    denominator: numerator.denominator * denominator.numerator,
  };
}

function ratioNumber(numerator: bigint, denominator: bigint): number {
  const direct = Number(numerator) / Number(denominator);
  if (Number.isFinite(direct)) return direct;
  const left = numerator.toString();
  const right = denominator.toString();
  const leftDigits = Math.min(16, left.length);
  const rightDigits = Math.min(16, right.length);
  return Number(left.slice(0, leftDigits)) / Number(right.slice(0, rightDigits)) *
    10 ** (left.length - leftDigits - right.length + rightDigits);
}

export function samplingNeedsRowCount(clause: SampleClause): boolean {
  return [clause.size, clause.offset ?? '0'].some((text) => {
    const ratio = parseRatio(text);
    return ratio.numerator > ratio.denominator;
  });
}

export function resolveSamplingRange(clause: SampleClause, bits: number, rows: bigint): SamplingRange | undefined {
  const absolute = (ratio: Ratio): Ratio => ratio.numerator > ratio.denominator
    ? { numerator: ratio.numerator / ratio.denominator, denominator: rows > 0n ? rows : 1n }
    : ratio;
  const rawSize = parseRatio(clause.size);
  const rawOffset = parseRatio(clause.offset ?? '0');
  const size = absolute(rawSize);
  const offset = absolute(rawOffset);
  if (rawSize.numerator === 0n || size.numerator >= size.denominator) {
    if (rawOffset.numerator !== 0n) throw new Error('Sampling offset is incorrect because no sampling');
    return undefined;
  }
  const domain = 1n << BigInt(bits);
  const lower = offset.numerator * domain / offset.denominator;
  const upper = (offset.numerator * size.denominator + size.numerator * offset.denominator) * domain /
    (offset.denominator * size.denominator);
  return {
    lower: lower > domain ? domain : lower,
    upper: upper > domain ? domain : upper,
    factor: ratioNumber(size.denominator, size.numerator),
  };
}

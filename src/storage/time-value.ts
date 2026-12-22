import { decimalToScaledInteger } from './decimal.js';

const MAX_TIME_SECONDS = 3_599_999n;

function clampTimeTicks(ticks: bigint, precision: number): bigint {
  const scale = 10n ** BigInt(precision);
  const limit = MAX_TIME_SECONDS * scale + scale - 1n;
  return ticks < -limit ? -limit : ticks > limit ? limit : ticks;
}

export function time64PrecisionOf(type: string): number | undefined {
  const scalar = type.startsWith('Nullable(') && type.endsWith(')') ? type.slice(9, -1) : type;
  const match = /^Time64\(([0-9])\)$/.exec(scalar);
  return match === null ? undefined : Number(match[1]);
}

export function normalizeTimeSeconds(value: unknown, precision = 0): bigint {
  return clampTimeTicks(decimalToScaledInteger(value, precision, 153, 'Time'), precision);
}

export function normalizeTimeFloat(value: number, precision: number, float32 = false): bigint {
  if (!Number.isFinite(value)) throw new Error('Time requires a finite number');
  const scale = 10 ** precision;
  const bounded = Math.max(-3_600_000, Math.min(3_600_000, value));
  const ticks = float32 ? Math.fround(Math.fround(bounded) * Math.fround(scale)) : bounded * scale;
  return clampTimeTicks(BigInt(Math.trunc(ticks)), precision);
}

export function parseTimeText(text: string, precision?: number): bigint {
  const match = /^(-)?(?:(?:(\d{1,3}):(\d{2})|(\d{1,2})):(\d{2})|(\d{1,2}))(?:\.(\d*))?$/.exec(text);
  if (match === null || precision === undefined && match[7] !== undefined) {
    throw new Error('Cannot parse ' + JSON.stringify(text) + ' as Time');
  }
  const hours = BigInt(match[2] ?? 0);
  const minutes = BigInt(match[3] ?? match[4] ?? 0);
  const seconds = BigInt(match[5] ?? match[6] ?? 0);
  const whole = hours * 3600n + minutes * 60n + seconds;
  const scale = 10n ** BigInt(precision ?? 0);
  const fraction = precision === undefined ? 0n : BigInt((match[7] ?? '').slice(0, precision).padEnd(precision, '0') || '0');
  const ticks = (whole > MAX_TIME_SECONDS ? MAX_TIME_SECONDS : whole) * scale + fraction;
  return match[1] === '-' ? -ticks : ticks;
}

export function formatTimeValue(value: number | bigint, precision = 0): string {
  const ticks = BigInt(value);
  const magnitude = ticks < 0n ? -ticks : ticks;
  const scale = 10n ** BigInt(precision);
  const seconds = magnitude / scale;
  const hours = (seconds / 3600n).toString().padStart(2, '0');
  const minutes = (seconds / 60n % 60n).toString().padStart(2, '0');
  const remainder = (seconds % 60n).toString().padStart(2, '0');
  const fraction = precision === 0 ? '' : '.' + (magnitude % scale).toString().padStart(precision, '0');
  return (ticks < 0n ? '-' : '') + hours + ':' + minutes + ':' + remainder + fraction;
}

export function rescaleTimeValue(value: bigint, from: number, to: number): bigint {
  const scaled = to >= from ? value * 10n ** BigInt(to - from) : value / 10n ** BigInt(from - to);
  return clampTimeTicks(scaled, to);
}

export function limitTimeArithmetic(value: bigint, precision: number): bigint {
  const scale = 10n ** BigInt(precision);
  const whole = value / scale;
  const bounded = whole < -MAX_TIME_SECONDS ? -MAX_TIME_SECONDS : whole > MAX_TIME_SECONDS ? MAX_TIME_SECONDS : whole;
  return bounded * scale + value % scale;
}

export function divideRoundHalfToEven(total: bigint, count: bigint): bigint {
  if (count <= 0n) throw new Error('The divisor must be positive');
  let quotient = total / count;
  const remainder = total % count;
  const magnitude = remainder < 0n ? -remainder : remainder;
  if (magnitude * 2n > count || magnitude * 2n === count && quotient % 2n !== 0n) {
    quotient += total < 0n ? -1n : 1n;
  }
  return quotient;
}

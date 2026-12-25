import { ClickHouseError } from '../error-definitions.js';
import type { DecimalTypeInfo } from '../storage/decimal.js';
import { floatToWideInteger } from './float-to-wide-integer.js';

export type FloatTypeName = 'Float32' | 'Float64' | 'BFloat16';

function overflow(detail = ''): ClickHouseError {
  return new ClickHouseError('DECIMAL_OVERFLOW', `Decimal convert overflow${detail}`);
}

/** A float is scaled as a float and then cut off, so 0.29 with two digits is 0.28. */
export function floatToDecimal(value: number, source: FloatTypeName, target: DecimalTypeInfo): bigint {
  if (!Number.isFinite(value)) throw overflow('. Cannot convert infinity or NaN to decimal');
  const multiplier = Number(10n ** BigInt(target.scale));
  const scaled = source === 'Float64' ? value * multiplier : Math.fround(value * Math.fround(multiplier));
  const limit = 2 ** (target.width - 1);
  if (scaled <= -limit || scaled >= limit) throw overflow('. Float is out of Decimal range');
  return target.width >= 128 ? floatToWideInteger(scaled, source) : BigInt(Math.trunc(scaled));
}

/** Only the size of the integer that holds the Decimal is a limit here, not its number of digits. */
export function integerToDecimal(value: bigint, target: DecimalTypeInfo): bigint {
  const scaled = value * 10n ** BigInt(target.scale);
  if (BigInt.asIntN(target.width, scaled) !== scaled) throw overflow();
  return scaled;
}

export function decimalToDecimal(value: bigint, sourceScale: number, target: DecimalTypeInfo): bigint {
  const difference = target.scale - sourceScale;
  const scaled = difference >= 0 ? value * 10n ** BigInt(difference) : value / 10n ** BigInt(-difference);
  if (BigInt.asIntN(target.width, scaled) === scaled) return scaled;
  const limit = 1n << BigInt(target.width - 1);
  throw overflow(`: ${scaled} is not in range (${-limit}, ${limit - 1n})`);
}

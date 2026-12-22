import { clickHouseDateTimeFromParts, effectiveTimeZone } from '../storage/types.js';
import { textBytes } from '../storage/text-tokenizer.js';

const scale = 1_000_000n;
const min = -(1n << 63n);
const max = (1n << 63n) - 1n;

function digit(character: string | undefined): boolean {
  return character !== undefined && character >= '0' && character <= '9';
}

function fractionAt(value: string, position: number): bigint {
  if (value[position] !== '.') return 0n;
  let end = position + 1;
  while (end < position + 7 && digit(value[end])) end++;
  return BigInt(value.slice(position + 1, end).padEnd(6, '0'));
}

function bytePair(value: string, offset: number): number {
  return ((value.charCodeAt(offset) - 48) * 10 + value.charCodeAt(offset + 1) - 48) & 255;
}

function dateParts(value: string, zone: string): { readonly whole: bigint; readonly position: number } {
  const year = ((value.charCodeAt(0) - 48) * 1000 + (value.charCodeAt(1) - 48) * 100 +
    (value.charCodeAt(2) - 48) * 10 + value.charCodeAt(3) - 48) & 65535;
  const signedYear = Number(BigInt.asIntN(16, BigInt(year)));
  const month = bytePair(value, 5);
  const day = bytePair(value, 8);
  const hasTime = value[10] === ' ' || value[10] === 'T';
  if (hasTime && value.length < 19) throw new Error('Cannot parse DateTime time component');
  const hour = hasTime ? bytePair(value, 11) : 0;
  const minute = hasTime ? bytePair(value, 14) : 0;
  const second = hasTime ? bytePair(value, 17) : 0;
  let seconds = 0;
  if (year !== 0) {
    const valid = month >= 1 && month <= 12 && day >= 1 && day <= 31;
    const y = valid && signedYear >= 0 ? Math.min(signedYear, 9999) : 1900;
    seconds = clickHouseDateTimeFromParts(y, valid ? month : 1, valid ? day : 1, hour, minute, second, zone);
  }
  return { whole: BigInt(seconds), position: hasTime ? 19 : 10 };
}

function timestampDate(value: string, zone: string): bigint {
  if (value.length === 0) return 0n;
  const negative = value[0] === '-';
  let whole: bigint;
  let position: number;
  if (value.length >= 19 && !digit(value[4])) {
    ({ whole, position } = dateParts(value, zone));
  } else if (value.length < 19 && !negative && /^\d{4}[^0-9]/.test(value)) {
    if (value.length < 10) throw new Error('Cannot parse DateTime');
    ({ whole, position } = dateParts(value, zone));
  } else {
    position = negative || value[0] === '+' && value.length >= 19 ? 1 : 0;
    const start = position;
    while (digit(value[position]) && (value.length >= 19 || position - start < 19)) position++;
    if (position === start && start > 0 && value[0] === '+') throw new Error('Cannot parse DateTime');
    whole = position === start ? 0n : BigInt(value.slice(start, position)) * (negative ? -1n : 1n);
    if (whole < min || whole > max) throw new Error('DateTime overflow');
    if (!negative && value.length < 19 && position - start <= 4 && value[position] !== '.') {
      throw new Error('Cannot parse DateTime');
    }
  }
  if (value[position] !== '.' && whole >= 253_402_300_800n) return whole;
  const fraction = fractionAt(value, position);
  const ticks = whole * scale + (negative && whole < 0n ? -fraction : fraction);
  if (ticks < min || ticks > max) throw new Error('DateTime64 overflow');
  return ticks;
}

function timestampTime(value: string): bigint {
  if (value.length === 0) throw new Error('Cannot read time after end of input');
  let position = value[0] === '-' || value[0] === '+' ? 1 : 0;
  const start = position;
  while (digit(value[position])) position++;
  if (start !== 0 && start === position) throw new Error('Cannot parse time');
  const magnitude = start === position ? 0n : BigInt(value.slice(start, position));
  const hours = Number(BigInt.asIntN(16, value[0] === '-' ? -magnitude : magnitude));
  if (value.length - position < 6) return 0n;
  const minute = Number(BigInt.asIntN(16, BigInt((value.charCodeAt(position + 1) - 48) * 10 + value.charCodeAt(position + 2) - 48)));
  const second = Number(BigInt.asIntN(16, BigInt((value.charCodeAt(position + 4) - 48) * 10 + value.charCodeAt(position + 5) - 48)));
  const whole = BigInt(hours * 3600 + (minute * 60 + second) * (hours < 0 ? -1 : 1));
  const fraction = fractionAt(value, position + 6);
  return whole * scale + (whole < 0n ? -fraction : fraction);
}

export function evaluateTimestamp(date: unknown, time?: unknown): bigint {
  const bytes = (value: unknown): string => textBytes(value).toString('latin1');
  const ticks = timestampDate(bytes(date), effectiveTimeZone() ?? 'UTC');
  return time === undefined ? ticks : BigInt.asIntN(64, ticks + timestampTime(bytes(time)));
}

import type { ErrorName } from '../error-codes.js';
import { ClickHouseError } from '../error-definitions.js';

const sizeUnits = [' B', ' KiB', ' MiB', ' GiB', ' TiB', ' PiB', ' EiB', ' ZiB', ' YiB'];
const decimalUnits = [' B', ' KB', ' MB', ' GB', ' TB', ' PB', ' EB', ' ZB', ' YB'];
const quantityUnits = [
  '', ' thousand', ' million', ' billion', ' trillion', ' quadrillion', ' quintillion', ' sextillion',
  ' septillion', ' octillion', ' nonillion', ' decillion', ' undecillion', ' duodecillion',
  ' tredecillion', ' quattuordecillion', ' quindecillion', ' sexdecillion', ' septendecillion',
  ' octodecillion', ' novemdecillion', ' vigintillion',
];

export function isReadableFunction(name: string): boolean {
  return [
    'formatreadablesize', 'format_bytes', 'formatreadabledecimalsize', 'formatreadablequantity', 'formatreadabletimedelta',
    'parsereadablesize', 'parsereadablesizeornull', 'parsereadablesizeorzero', 'parsetimedelta',
    'parseiso8601duration',
  ].includes(name);
}

function fixedFloat(value: number, precision: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf';
  const negative = value < 0 || Object.is(value, -0);
  const magnitude = Math.abs(value);
  if (magnitude >= 1e60) return (negative ? '-' : '') + String(magnitude).replace('e+', 'e');
  const bytes = Buffer.allocUnsafe(8);
  bytes.writeDoubleLE(magnitude);
  const bits = bytes.readBigUInt64LE();
  const exponent = Number((bits >> 52n) & 2047n);
  const mantissa = (bits & ((1n << 52n) - 1n)) | (exponent === 0 ? 0n : 1n << 52n);
  const power = exponent === 0 ? -1074 : exponent - 1075;
  let scaled = mantissa * 10n ** BigInt(precision);
  if (power >= 0) scaled <<= BigInt(power);
  else {
    const denominator = 1n << BigInt(-power);
    const remainder = scaled % denominator;
    scaled /= denominator;
    if (remainder * 2n >= denominator) scaled++;
  }
  const digits = scaled.toString().padStart(precision + 1, '0');
  const result = precision === 0 ? digits : digits.slice(0, -precision) + '.' + digits.slice(-precision);
  return (negative ? '-' : '') + result;
}

export function formatReadableNumber(name: string, value: number, precision: number): string {
  if (name === 'format_bytes') name = 'formatreadablesize';
  const units = name === 'formatreadablequantity' ? quantityUnits :
    name === 'formatreadabledecimalsize' ? decimalUnits : sizeUnits;
  const divisor = name === 'formatreadablesize' ? 1024 : 1000;
  let unit = 0;
  while (unit + 1 < units.length && Math.abs(value) >= divisor) {
    value /= divisor;
    unit++;
  }
  return fixedFloat(value, precision) + units[unit]!;
}

const sizeFactors = new Map<string, number>([['b', 1]]);
for (const [index, prefix] of ['k', 'm', 'g', 't', 'p', 'e'].entries()) {
  sizeFactors.set(prefix + 'b', 1000 ** (index + 1));
  sizeFactors.set(prefix + 'ib', 1024 ** (index + 1));
}

const sizeError = (name: ErrorName, message: string): ClickHouseError =>
  new ClickHouseError(name, `Invalid expression for function parseReadableSize - ${message}`);

export function parseReadableSize(value: string): bigint {
  if (/^[\t\n\v\f\r ]/.test(value)) throw sizeError('CANNOT_PARSE_INPUT_ASSERTION_FAILED', `Leading whitespace is not allowed ("${value}")`);
  const number = /^[+-]?(?:\d+(?:\.\d*)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|inf(?:inity)?|nan)/i.exec(value)?.[0];
  if (number === undefined) throw sizeError('CANNOT_PARSE_NUMBER', `Unable to parse readable size numeric component ("${value}")`);
  const base = /[a-df-z]/i.test(number) ? Number.NaN : Number(number);
  if (!Number.isFinite(base)) throw sizeError('BAD_ARGUMENTS', `Invalid numeric component: ${/nan/i.test(number) ? 'nan' : 'inf'}`);
  if (base < 0) throw sizeError('BAD_ARGUMENTS', `Negative sizes are not allowed (${base})`);
  const [, unit, rest] = /^[\t\n\v\f\r ]*([^\t\n\v\f\r ]*)([\s\S]*)$/.exec(value.slice(number.length))!;
  const factor = sizeFactors.get(unit!.toLowerCase());
  if (factor === undefined) throw sizeError('CANNOT_PARSE_TEXT', `Unknown readable size unit ("${unit!.toLowerCase()}")`);
  if (rest !== '') throw sizeError('UNEXPECTED_DATA_AFTER_PARSED_VALUE', `Found trailing characters after readable size string ("${value}")`);
  const bytes = Math.ceil(base * factor);
  if (!(bytes < 2 ** 64)) throw sizeError('BAD_ARGUMENTS', `Result is too big for output type ("${bytes}")`);
  return BigInt(bytes);
}

const timeFactors = new Map<string, number>();
for (const [factor, names] of [
  [365 * 86400, 'years year yr y'], [30.5 * 86400, 'months month mo'],
  [7 * 86400, 'weeks week w'], [86400, 'days day d'], [3600, 'hours hour hr h'],
  [60, 'minutes minute min m'], [1, 'seconds second sec s'],
  [1e-3, 'milliseconds millisecond millisec ms'], [1e-6, 'microseconds microsecond microsec μs µs us'],
  [1e-9, 'nanoseconds nanosecond nanosec ns'],
] as const) {
  for (const name of names.split(' ')) timeFactors.set(name, factor);
}

export function parseTimeDelta(value: string): number {
  const input = value.replace(/[. ]+$/, '');
  if (!/[A-Za-z]$/.test(input)) throw new Error('Invalid time delta');
  let position = 0;
  let result = 0;
  while (input[position] === ' ') position++;
  while (position < input.length) {
    const number = /^\d+(?:\.\d+)?/.exec(input.slice(position));
    if (number === null) throw new Error('Invalid time delta number');
    position += number[0].length;
    while (input[position] === ' ') position++;
    const unit = /^[^\d;+:,\- ]+/.exec(input.slice(position));
    const factor = unit === null ? undefined : timeFactors.get(unit[0]);
    if (factor === undefined || unit === null) throw new Error('Invalid time delta unit');
    result += Number(number[0]) * factor;
    position += unit[0].length;
    while (input[position] === ' ') position++;
    if (position < input.length && ';-+,:'.includes(input[position]!)) position++;
    while (input[position] === ' ') position++;
  }
  return result;
}

export function parseISO8601Duration(value: string): number {
  if (!value.startsWith('P')) throw new Error('Invalid ISO 8601 duration');
  let position = 1;
  let time = false;
  let dateRank = 0;
  let timeRank = 0;
  let components = 0;
  let timeComponents = 0;
  let result = 0;
  while (position < value.length) {
    if (value[position] === 'T') {
      if (time) throw new Error('Repeated ISO 8601 time separator');
      time = true;
      position++;
      continue;
    }
    const number = /^\d+(?:\.\d+)?/.exec(value.slice(position));
    if (number === null) throw new Error('Invalid ISO 8601 duration number');
    const amount = Number(number[0]);
    position += number[0].length;
    const unit = value[position++];
    const ranks: Readonly<Record<string, readonly [number, number]>> = time
      ? { H: [1, 3600], M: [2, 60], S: [3, 1] }
      : { W: [1, 7 * 86400], D: [2, 86400] };
    const entry = unit === undefined ? undefined : ranks[unit];
    if (entry === undefined || !Number.isFinite(amount) || entry[0] <= (time ? timeRank : dateRank)) {
      throw new Error('Invalid ISO 8601 duration unit');
    }
    if (time) { timeRank = entry[0]; timeComponents++; }
    else dateRank = entry[0];
    result += unit === 'W' ? amount * 7 * 24 * 3600 :
      unit === 'D' ? amount * 24 * 3600 : amount * entry[1];
    components++;
  }
  if (components === 0 || time && timeComponents === 0 || !Number.isFinite(result)) {
    throw new Error('Invalid ISO 8601 duration');
  }
  return result;
}

const timeUnits = [
  ['years', 365 * 86400, 0], ['months', 30.5 * 86400, 0], ['days', 86400, 0], ['hours', 3600, 0],
  ['minutes', 60, 0], ['seconds', 1, 0], ['milliseconds', 1, 3], ['microseconds', 1, 6], ['nanoseconds', 1, 9],
] as const;

export function readableTimeUnit(unit: string): number {
  return timeUnits.findIndex(([name]) => name === unit);
}

export function formatReadableTimeDelta(value: number, maximum: number, minimum: number): string {
  if (!Number.isFinite(value)) return fixedFloat(value, 0);
  const negative = value < 0;
  if (negative) value = -value;
  let whole = Math.floor(value);
  const fractionText = fixedFloat(Object.is(value, -0) ? -0 : value - whole, 9);
  let fraction = fractionText.slice(2);
  const parts: string[] = [];
  for (let index = maximum; index <= minimum; index++) {
    const [unit, multiplier, scale] = timeUnits[index]!;
    const isMinimum = index === minimum;
    const singular = unit.slice(0, -1);
    if (whole + 1 === whole) {
      const count = Math.floor(whole * 10 ** scale / multiplier);
      parts.push(String(count).replace('e+', 'e') + ' ' + unit);
      whole = 0;
      continue;
    }
    let count: bigint;
    if (scale === 0) {
      const n = Math.floor(whole / multiplier);
      if (n === 0 && (multiplier !== 1 || parts.length > 0)) continue;
      whole -= n * multiplier;
      count = BigInt(n);
    } else {
      count = BigInt(whole) * 10n ** BigInt(scale);
      whole = 0;
      for (let digit = 0; digit < scale; digit++) {
        count += BigInt(fraction.charCodeAt(digit) - 48) * 10n ** BigInt(scale - digit - 1);
      }
      count = BigInt.asUintN(64, count);
      fraction = '0'.repeat(scale) + fraction.slice(scale);
      if (count === 0n && (!isMinimum || parts.length > 0)) continue;
    }
    let separator = '';
    if (parts.length > 0) {
      let last = isMinimum;
      if (!last && whole < 1) {
        if (minimum < 5) throw new Error('Time delta unit range exceeds the reference formatter');
        const digits = (minimum - 5) * 3;
        last = fraction.slice(0, digits) === '0'.repeat(digits);
      }
      separator = last ? ' and ' : ', ';
    }
    parts.push(separator + count.toString() + ' ' + singular + (count === 1n ? '' : 's'));
  }
  return (negative ? '-' : '') + parts.join('');
}

import { ClickHouseError } from '../error-definitions.js';
import type { DateTime64Precision } from './types.js';
import { parseBestEffortDateTime, type DateTimeParsingOperations } from './best-effort-date-time.js';

export type DateTimeInputMode = 'basic' | 'best_effort' | 'best_effort_us';

export function parseDateTimeStringWithOperations(
  input: string, precision: DateTime64Precision | undefined, mode: DateTimeInputMode,
  timeZone: string, operations: DateTimeParsingOperations, fixedString = false,
): number | bigint {
  if (mode !== 'basic') {
    return parseBestEffortDateTime(input, precision, mode === 'best_effort_us', timeZone, operations, fixedString);
  }
  const value = fixedString ? input.replace(/\0+$/, '') : input;
  const fail = (): never => { throw new Error('Cannot parse DateTime ' + JSON.stringify(value)); };
  const failAfter = (parsed: string): never => {
    throw new ClickHouseError('CANNOT_PARSE_TEXT', `Cannot parse string '${value}' as ${precision === undefined ? 'DateTime' : `DateTime64(${precision})`}: ` +
      `syntax error at position ${parsed.length} (parsed just '${parsed}')`);
  };
  const scale = precision === undefined ? 1n : 10n ** BigInt(precision);
  if (value === '' && precision !== undefined) return 0n;

  let seconds: bigint;
  let fraction = 0n;
  const date = /^(\d{4})([^0-9])(\d{2})([\s\S])(\d{2})/.exec(value);
  if (date !== null) {
    let position = 10;
    let hour = 0;
    let minute = 0;
    let second = 0;
    if (value[position] === ' ' || value[position] === 'T') {
      const time = /^(\d{2})([\s\S])(\d{2})([\s\S])(\d{2})/.exec(value.slice(position + 1));
      if (time === null) return fail();
      hour = Number(time[1]);
      minute = Number(time[3]);
      second = Number(time[5]);
      position += 9;
    }
    const year = Number(date[1]);
    const month = Number(date[3]);
    const day = Number(date[5]);
    const validParts = month >= 1 && month <= 12 && day >= 1 && day <= 31;
    const whole = year === 0 ? 0 : operations.fromParts(
      validParts ? year : 1900, validParts ? month : 1, validParts ? day : 1,
      hour, minute, second, timeZone,
    );
    seconds = BigInt(whole);
    const tail = value.slice(position);
    if (tail !== '') {
      const digits = precision === undefined ? '' : /^\.\d*/.exec(tail)?.[0] ?? '';
      if (precision === undefined || digits !== tail) return failAfter(value.slice(0, position) + digits);
      fraction = BigInt((tail.slice(1) + '0'.repeat(precision)).slice(0, precision) || '0');
    }
    if (precision === undefined) return Number(seconds < 0n ? 0n : seconds > 4_294_967_295n ? 4_294_967_295n : seconds);
  } else {
    const number = /^(-?)(\d{1,19})(?:\.(\d*))?$/.exec(value);
    const prefix = number === null ? /^\d{5,19}/.exec(value)?.[0] : undefined;
    if (prefix !== undefined) return failAfter(prefix);
    if (number === null || number[1] === '-' && precision === undefined ||
        number[1] === '' && number[2]!.length < 5 ||
        number[3] !== undefined && precision === undefined) return fail();
    const magnitude = BigInt(number[2]!);
    seconds = number[1] === '-' ? -magnitude : magnitude;
    if (seconds < -(1n << 63n) || seconds > (1n << 63n) - 1n) return fail();
    if (precision === undefined) return Number(seconds > 4_294_967_295n ? 4_294_967_295n : seconds);
    if (number[3] === undefined && seconds >= 253_402_300_800n) return seconds;
    fraction = BigInt(((number[3] ?? '') + '0'.repeat(precision)).slice(0, precision) || '0');
    const ticks = seconds * scale + (seconds < 0n ? -fraction : fraction);
    if (ticks < -(1n << 63n) || ticks > (1n << 63n) - 1n) return fail();
    return ticks;
  }
  const whole = seconds * scale;
  const ticks = whole + fraction;
  if (whole < -(1n << 63n) || whole > (1n << 63n) - 1n ||
      ticks < -(1n << 63n) || ticks > (1n << 63n) - 1n) return fail();
  return ticks;
}

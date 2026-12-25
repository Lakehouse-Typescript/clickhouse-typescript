import { ClickHouseError } from '../error-definitions.js';
import {
  dateToDayNumber32,
  clickHouseTimeZoneOffsetAt,
} from '../storage/types.js';
import { calendarFormatParts, monthNames, weekdayNames, type CalendarFormatPart } from './calendar-format.js';
import { expressionSetting } from './expression-settings.js';

export function validateCalendarParseFormat(parts: readonly CalendarFormatPart[]): void {
  if (parts.some((part) => typeof part !== 'string' && part.code === 'Q')) {
    throw new Error('Quarter is not supported in a date parsing format');
  }
}

function dayAtYearStart(year: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);
  return date.getTime() / 86400000;
}

function isoWeekStart(year: number): number {
  const januaryFourth = dayAtYearStart(year) + 3;
  return januaryFourth - ((januaryFourth + 3) % 7 + 7) % 7;
}

export function parseCalendar(
  input: string,
  parts: readonly CalendarFormatPart[],
  zone: string,
  precise: boolean,
): number | bigint {
  let position = 0;
  let year = 1970;
  let month = 1;
  let day = 1;
  let week = 1;
  let weekday = 1;
  let ordinal = 1;
  const dateState: { mode: 'calendar' | 'week' | 'ordinal' } = { mode: 'calendar' };
  let hasYear = false;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let microsecond = 0;
  let halfDay = false;
  let am = true;
  let offset: number | undefined;
  const minYear = precise ? 0 : 1970;
  const maxYear = precise ? 9999 : 2106;
  const fail = (): never => { throw new ClickHouseError('CANNOT_PARSE_DATETIME', `Unable to parse ${input}`); };
  const literal = (text: string): void => {
    if (!input.startsWith(text, position)) fail();
    position += text.length;
  };
  const number = (width: number, variable = false): number => {
    const start = position;
    while (position < input.length && position - start < width && /[0-9]/.test(input[position]!)) position++;
    if (position === start || !variable && position - start !== width) fail();
    return Number(input.slice(start, position));
  };
  const canBeShort = (): boolean => expressionSetting('parsedatetime_parse_without_leading_zeros') !== false;
  const range = (value: number, min: number, max: number): number => {
    if (value < min || value > max) fail();
    return value;
  };
  const setYear = (value: number): void => {
    year = range(value, minYear, maxYear);
    hasYear = true;
  };
  const ensureYear = (): void => {
    if (!hasYear) {
      year = 2000;
      hasYear = true;
    }
  };
  const setMonth = (value: number): void => {
    month = range(value, 1, 12);
    dateState.mode = 'calendar';
    ensureYear();
  };
  const setDay = (value: number): void => {
    day = range(value, 1, 31);
    dateState.mode = 'calendar';
    ensureYear();
  };
  const setWeekday = (value: number): void => {
    weekday = range(value, 1, 7);
    dateState.mode = 'week';
    ensureYear();
  };
  const setHour = (value: number, clock: boolean): void => {
    hour = clock ? range(value, 1, 12) % 12 : range(value, 0, 23);
    halfDay = clock;
  };
  const setYear2 = (value: number): void => setYear(value >= 70 ? 1900 + value : 2000 + value);
  const readName = (names: readonly string[], abbreviated: boolean): number => {
    const remaining = input.slice(position).toLowerCase();
    const index = names.findIndex((name) => remaining.startsWith((abbreviated ? name.slice(0, 3) : name).toLowerCase()));
    if (index < 0) return fail();
    position += abbreviated ? 3 : names[index]!.length;
    return index;
  };
  const readAmPm = (): void => {
    const text = input.slice(position, position + 2).toLowerCase();
    if (text !== 'am' && text !== 'pm') fail();
    am = text === 'am';
    position += 2;
  };
  const composites: Readonly<Record<string, string>> = {
    F: '%Y-%m-%d', r: '%h:%i %p', R: '%H:%i', T: '%H:%i:%s',
  };
  function consume(fragment: readonly CalendarFormatPart[]): void {
    for (const part of fragment) {
      if (typeof part === 'string') {
        literal(part);
        continue;
      }
      const code = part.code;
      const composite = composites[code];
      if (composite !== undefined) {
        consume(calendarFormatParts(composite));
        continue;
      }
      switch (code) {
        case '%': literal('%'); break;
        case 'n': literal('\n'); break;
        case 't': literal('\t'); break;
        case 'a': case 'W': setWeekday((readName(weekdayNames, code === 'a') + 6) % 7 + 1); break;
        case 'M':
          if (expressionSetting('formatdatetime_parsedatetime_m_is_month_name') === false) minute = range(number(2), 0, 59);
          else setMonth(readName(monthNames, false) + 1);
          break;
        case 'b': setMonth(readName(monthNames, true) + 1); break;
        case 'c': setMonth(number(2, canBeShort())); break;
        case 'm': setMonth(number(2)); break;
        case 'C': year = number(2) * 100; hasYear = true; break;
        case 'd': setDay(number(2)); break;
        case 'e':
          if (expressionSetting('parsedatetime_e_requires_space_padding') === true && input.length - position < 2) fail();
          while (input[position] === ' ') position++;
          setDay(number(2, true));
          break;
        case 'D': {
          const americanMonth = number(2);
          literal('/');
          const americanDay = number(2);
          literal('/');
          const americanYear = number(2);
          setMonth(americanMonth);
          setDay(americanDay);
          setYear(2000 + americanYear);
          break;
        }
        case 'Y': case 'G': setYear(number(4)); break;
        case 'y': case 'g': setYear2(number(2)); break;
        case 'j':
          ordinal = range(number(3), 1, 366);
          dateState.mode = 'ordinal';
          ensureYear();
          break;
        case 'V':
          week = range(number(2), 1, 53);
          dateState.mode = 'week';
          ensureYear();
          break;
        case 'u': setWeekday(number(1)); break;
        case 'w': {
          const value = number(1);
          setWeekday(value === 0 ? 7 : value);
          break;
        }
        case 'h': case 'I': setHour(number(2), true); break;
        case 'l': setHour(number(2, canBeShort()), true); break;
        case 'H': setHour(number(2), false); break;
        case 'k': setHour(number(2, canBeShort()), false); break;
        case 'i': minute = range(number(2), 0, 59); break;
        case 's': case 'S': second = range(number(2), 0, 59); break;
        case 'p': readAmPm(); break;
        case 'f': {
          const start = position;
          const value = number(6, true);
          microsecond = value * 10 ** (6 - (position - start));
          break;
        }
        case 'z': {
          const sign = input[position++];
          if (sign !== '+' && sign !== '-') fail();
          offset = (sign === '+' ? 1 : -1) * (number(2) * 3600 + number(2) * 60);
          break;
        }
        default: throw new Error('Unsupported date parsing field %' + code);
      }
    }
  }
  consume(parts);
  if (position !== input.length) fail();
  range(year, minYear, maxYear);
  let dayNumber: number;
  if (dateState.mode === 'week') {
    dayNumber = isoWeekStart(year) + (week - 1) * 7 + weekday - 1;
  } else if (dateState.mode === 'ordinal') {
    const start = dayAtYearStart(year);
    range(ordinal, 1, dayAtYearStart(year + 1) - start);
    dayNumber = start + ordinal - 1;
  } else {
    try {
      dayNumber = dateToDayNumber32(
        String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0'),
      );
    } catch {
      return fail();
    }
  }
  const hourOfDay = hour + (halfDay && !am ? 12 : 0);
  const wallSeconds = dayNumber * 86400 + hourOfDay * 3600 + minute * 60 + second;
  // ClickHouse resolves the offset at the parsed wall time interpreted as UTC.
  const seconds = BigInt(wallSeconds - (offset ?? clickHouseTimeZoneOffsetAt(wallSeconds, zone)));
  if (precise) return seconds * 1000000n + BigInt(microsecond);
  if (seconds < 0n) return fail();
  return Number(BigInt.asUintN(32, seconds));
}

import type { WindowIntervalUnit } from './ast.js';

/** Date parts as ClickHouse names them in functions such as toIntervalDay. */
export type DatePart = 'Nanosecond' | 'Microsecond' | 'Millisecond' | 'Second' | 'Minute' | 'Hour' | 'Day' | 'Week' |
  'Month' | 'Quarter' | 'Year';

const SPELLINGS: Readonly<Record<DatePart, readonly string[]>> = {
  Nanosecond: ['NS'],
  Microsecond: ['MCS'],
  Millisecond: ['MS'],
  Second: ['SS', 'S'],
  Minute: ['MI', 'N'],
  Hour: ['HH', 'H'],
  Day: ['DD', 'D'],
  Week: ['WK', 'WW'],
  Month: ['MM', 'M'],
  Quarter: ['QQ', 'Q'],
  Year: ['YYYY', 'YY'],
};

const DATE_PARTS: ReadonlyMap<string, DatePart> = new Map(Object.entries(SPELLINGS).flatMap(([part, short]) => {
  const name = part.toUpperCase();
  return [name, `${name}S`, `SQL_TSI_${name}`, ...short].map((spelling) => [spelling, part as DatePart] as const);
}));

export function datePart(word: string): DatePart | undefined {
  return DATE_PARTS.get(word.toUpperCase());
}

export function windowIntervalUnit(part: DatePart): WindowIntervalUnit | undefined {
  return part === 'Nanosecond' || part === 'Microsecond' || part === 'Millisecond'
    ? undefined : part.toUpperCase() as WindowIntervalUnit;
}

const COMPOUND_PARTS: readonly DatePart[] = ['Year', 'Month', 'Day', 'Hour', 'Minute', 'Second'];

/** Splits the text of INTERVAL '1 02:03' DAY TO MINUTE into its parts. */
export function compoundInterval(text: string, from: DatePart, to: DatePart): readonly (readonly [DatePart, number])[] | undefined {
  const first = COMPOUND_PARTS.indexOf(from);
  const last = COMPOUND_PARTS.indexOf(to);
  if (first < 0 || last <= first || (from === 'Year' || from === 'Month') !== (to === 'Year' || to === 'Month')) return undefined;
  const parts = COMPOUND_PARTS.slice(first, last + 1);
  const separators = parts.slice(1).map((part) => part === 'Month' ? '-' : part === 'Hour' ? '\\s+' : ':');
  const match = new RegExp(`^\\s*(-?)(\\d+)${separators.map((separator) => `${separator}(\\d+)`).join('')}\\s*$`).exec(text);
  if (match === null) return undefined;
  const sign = match[1] === '-' ? -1 : 1;
  return parts.map((part, index) => [part, sign * Number(match[index + 2])] as const);
}

/** Splits the text of INTERVAL '1 day 2 hours' into its parts. */
export function intervalText(text: string): readonly (readonly [DatePart, number])[] | undefined {
  const words = text.trim().split(/\s+/);
  if (words.length < 2 || words.length % 2 !== 0) return undefined;
  const parts: (readonly [DatePart, number])[] = [];
  for (let index = 0; index < words.length; index += 2) {
    const part = datePart(words[index + 1]!);
    if (part === undefined || !/^[+-]?\d+$/.test(words[index]!)) return undefined;
    parts.push([part, Number(words[index])]);
  }
  return parts;
}

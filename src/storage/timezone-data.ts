import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

interface TimeZoneData {
  readonly cycle: number;
  readonly cycleLength: number;
  readonly zones: Readonly<Record<string, number>>;
  readonly tables: readonly (readonly number[])[];
}

let data: TimeZoneData | undefined;

function timeZoneData(): TimeZoneData {
  if (data === undefined) {
    const compressed = readFileSync(new URL('./timezones.json.br', import.meta.url));
    data = JSON.parse(brotliDecompressSync(compressed).toString('utf8')) as TimeZoneData;
  }
  return data;
}

export function hasTimeZoneData(timeZone: string): boolean {
  return Object.hasOwn(timeZoneData().zones, timeZone);
}

export function timeZoneNames(): readonly string[] {
  return Object.keys(timeZoneData().zones).sort();
}

export function bundledTimeZoneOffsetAt(seconds: number, timeZone: string): number | undefined {
  const { zones, tables, cycle, cycleLength } = timeZoneData();
  if (!Object.hasOwn(zones, timeZone)) return undefined;
  const table = tables[zones[timeZone]!]!;
  const instant = seconds >= cycle ? cycle + (seconds - cycle) % cycleLength : seconds;
  let low = 0;
  let high = (table.length - 1) / 2;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (table[middle * 2 - 1]! <= instant) low = middle;
    else high = middle - 1;
  }
  return table[low * 2]!;
}

// The calendar lookup table uses transitions in the years before the recurring cycle.
export function bundledTimeZoneTransitionAfter(seconds: number, timeZone: string): {
  readonly at: number;
  readonly before: number;
  readonly after: number;
} | undefined {
  const { zones, tables } = timeZoneData();
  if (!Object.hasOwn(zones, timeZone)) return undefined;
  const table = tables[zones[timeZone]!]!;
  let low = 0;
  let high = (table.length - 1) / 2;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (table[middle * 2 + 1]! <= seconds) low = middle + 1;
    else high = middle;
  }
  if (low * 2 + 1 >= table.length) return undefined;
  return { at: table[low * 2 + 1]!, before: table[low * 2]!, after: table[low * 2 + 2]! };
}

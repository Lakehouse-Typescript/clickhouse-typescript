import { ClickHouseError } from '../error-definitions.js';
import type { RefreshInterval, ViewRefresh } from '../storage/view-refresh.js';
import { quoteName } from './definition-text.js';
import type { StatementCursor } from './statement-cursor.js';
import { datePart, type DatePart } from './syntax-units.js';

const SECOND = 1000;
const DAY = 86_400;
/** Periods without months are counted from a Monday, so that weeks start on Mondays. */
const FIRST_MONDAY = -3 * DAY;
const SECONDS: Partial<Record<DatePart, number>> = { Second: 1, Minute: 60, Hour: 3600, Day: DAY, Week: 7 * DAY };
const MONTHS: Partial<Record<DatePart, number>> = { Month: 1, Quarter: 3, Year: 12 };

const NO_INTERVAL: RefreshInterval = { months: 0, seconds: 0 };

/** The settings of a refresh with their defaults. */
const REFRESH_SETTINGS: Readonly<Record<string, bigint>> = {
  refresh_retries: 2n, refresh_retry_initial_backoff_ms: 100n, refresh_retry_max_backoff_ms: 60_000n, all_replicas: 0n,
};

const bad = (message: string) => new ClickHouseError('BAD_ARGUMENTS', message);
const syntax = (message: string) => new ClickHouseError('SYNTAX_ERROR', message);

/** The names in DEPENDS ON do not have their databases yet. */
export type RefreshClause = Omit<ViewRefresh, 'dependsOn'> & {
  readonly dependsOn?: readonly { readonly database?: string; readonly name: string }[];
};

function parseInterval(cursor: StatementCursor): RefreshInterval {
  if (cursor.peek().kind !== 'number') throw cursor.error('Expected one of: time interval, number');
  const parts = new Set<DatePart>();
  let { months, seconds } = NO_INTERVAL;
  while (cursor.peek().kind === 'number') {
    const count = cursor.number();
    if (!Number.isSafeInteger(count)) throw syntax('Time interval must be an integer.');
    const part = datePart(cursor.peek().text);
    if (part === undefined) throw cursor.error('Expected an interval unit');
    cursor.identifier();
    if (parts.has(part)) throw syntax(`Time interval contains multiple ${part} components.`);
    parts.add(part);
    if (SECONDS[part] === undefined && MONTHS[part] === undefined) throw bad('Sub-second intervals are not supported here.');
    months += count * (MONTHS[part] ?? 0);
    seconds += count * (SECONDS[part] ?? 0);
  }
  if (months > 1e6 || seconds > 1e11) throw bad('Interval is too long.');
  return { months, seconds };
}

const shortestSeconds = ({ months, seconds }: RefreshInterval) => (Math.floor(months / 12) * 365 + months % 12 * 28) * DAY + seconds;
const longestSeconds = ({ months, seconds }: RefreshInterval) => (Math.floor(months / 12) * 366 + months % 12 * 31) * DAY + seconds;

/** Reads what follows the word REFRESH. */
export function parseRefresh(cursor: StatementCursor): RefreshClause {
  const kind = cursor.word('EVERY') ? 'EVERY' : cursor.word('AFTER') ? 'AFTER' : 'DEPENDS';
  const period = kind === 'DEPENDS' ? NO_INTERVAL : parseInterval(cursor);
  if (kind !== 'DEPENDS' && period.months === 0 && period.seconds === 0) throw bad('Interval must be positive.');
  if (kind === 'EVERY' && period.months > 0 && period.seconds > 0) {
    throw bad("Interval shouldn't contain both calendar units and clock units (e.g. months and days).");
  }
  const offset = kind === 'EVERY' && cursor.word('OFFSET') ? parseInterval(cursor) : undefined;
  if (offset !== undefined && longestSeconds(offset) >= shortestSeconds(period)) throw bad('OFFSET must be less than the period.');
  const randomize = kind !== 'DEPENDS' && cursor.words('RANDOMIZE', 'FOR') ? parseInterval(cursor) : undefined;
  const dependsOn: { database?: string; name: string }[] = [];
  if (kind === 'DEPENDS') {
    cursor.expectWord('DEPENDS');
    cursor.expectWord('ON');
    dependsOn.push(cursor.qualifiedName());
  } else if (cursor.words('DEPENDS', 'ON')) dependsOn.push(cursor.qualifiedName());
  if (dependsOn.length > 0) while (cursor.symbol(',')) dependsOn.push(cursor.qualifiedName());
  const settings = cursor.word('SETTINGS') ? parseSettings(cursor) : [];
  const append = cursor.word('APPEND');
  if (append && cursor.word('INCREMENTAL')) throw new ClickHouseError('NOT_IMPLEMENTED', 'Incremental refreshes are not supported');
  return {
    kind, period,
    ...(offset === undefined ? {} : { offset }), ...(randomize === undefined ? {} : { randomize }),
    ...(dependsOn.length === 0 ? {} : { dependsOn }), ...(settings.length === 0 ? {} : { settings }), ...(append ? { append } : {}),
  };
}

function parseSettings(cursor: StatementCursor): { readonly name: string; readonly value: string }[] {
  const settings: { name: string; value: string }[] = [];
  do {
    const name = cursor.identifier();
    if (!cursor.operator('=')) throw cursor.error('Expected =');
    const start = cursor.peek().position;
    cursor.expression();
    const value = cursor.text(start).trim();
    if (REFRESH_SETTINGS[name] === undefined) throw new ClickHouseError('UNKNOWN_SETTING', `Unknown setting '${name}'.`);
    const isFlag = name === 'all_replicas';
    if (!(isFlag ? /^(?:0|1|true|false)$/i : name === 'refresh_retries' ? /^-?\s*\d+$/ : /^\d+$/).test(value)) {
      throw new ClickHouseError(isFlag ? 'CANNOT_PARSE_BOOL' : 'CANNOT_PARSE_INPUT_ASSERTION_FAILED',
        `Cannot parse input: ${value}: while setting '${name}' to value ${value}.`);
    }
    settings.push({ name, value });
  } while (cursor.symbol(','));
  return settings;
}

/** The names with the database of the statement. */
export function resolvedRefresh({ dependsOn, ...refresh }: RefreshClause, database: string): ViewRefresh {
  return dependsOn === undefined ? refresh : { ...refresh, dependsOn: dependsOn.map((table) => ({ database: table.database ?? database, name: table.name })) };
}

export function refreshSetting(refresh: ViewRefresh, name: string): number {
  const text = refresh.settings?.findLast((setting) => setting.name === name)?.value;
  return Number(text === undefined ? REFRESH_SETTINGS[name]! : text.replace(/\s+/g, ''));
}

function intervalText({ months, seconds }: RefreshInterval): string {
  const parts: string[] = [];
  let rest = months;
  for (const [unit, size] of [['YEAR', 12], ['MONTH', 1]] as const) {
    if (rest >= size) parts.push(`${Math.floor(rest / size)} ${unit}`);
    rest %= size;
  }
  rest = seconds;
  for (const [unit, size] of [['WEEK', 7 * DAY], ['DAY', DAY], ['HOUR', 3600], ['MINUTE', 60], ['SECOND', 1]] as const) {
    if (rest >= size) parts.push(`${Math.floor(rest / size)} ${unit}`);
    rest %= size;
  }
  return parts.length === 0 ? '0 SECOND' : parts.join(' ');
}

/** The clause as SHOW CREATE TABLE prints it. */
export function refreshText(refresh: ViewRefresh): string {
  const { kind, period, offset, randomize, dependsOn, settings, append } = refresh;
  return ['REFRESH', ...(kind === 'DEPENDS' ? [] : [`${kind} ${intervalText(period)}`]),
    ...(offset === undefined ? [] : [`OFFSET ${intervalText(offset)}`]),
    ...(randomize === undefined ? [] : [`RANDOMIZE FOR ${intervalText(randomize)}`]),
    ...(dependsOn === undefined ? [] : [`DEPENDS ON ${dependsOn.map((table) => `${quoteName(table.database)}.${quoteName(table.name)}`).join(', ')}`]),
    ...(settings === undefined ? [] : [`SETTINGS ${settings.map(({ name, value }) => `${name} = ${value}`).join(', ')}`]),
    ...(append === true ? ['APPEND'] : [])].join(' ');
}

/** Adds an interval to a time in milliseconds. A day that the month does not have becomes its last day. */
export function addInterval(time: number, { months, seconds }: RefreshInterval): number {
  if (months === 0) return time + seconds * SECOND;
  const date = new Date(time);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  date.setUTCDate(Math.min(day, new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate()));
  return date.getTime() + seconds * SECOND;
}

/** The time of a slot of EVERY by its number. The slots depend only on the clock and not on when the view was created. */
function slotTime({ period, offset }: ViewRefresh, index: number): number {
  const start = period.months > 0 ? Date.UTC(1970, index * period.months, 1) : (FIRST_MONDAY + index * period.seconds) * SECOND;
  return addInterval(start, offset ?? NO_INTERVAL);
}

function slotNumber(refresh: ViewRefresh, time: number): number {
  const { period } = refresh;
  const date = new Date(time);
  let index = period.months > 0 ? Math.floor(((date.getUTCFullYear() - 1970) * 12 + date.getUTCMonth()) / period.months) :
    Math.floor((time / SECOND - FIRST_MONDAY) / period.seconds);
  while (slotTime(refresh, index) > time) index -= 1;
  return index;
}

/** The last slot of EVERY that is not after a time. */
export function currentSlot(refresh: ViewRefresh, time: number): number {
  return slotTime(refresh, slotNumber(refresh, time));
}

export function nextSlot(refresh: ViewRefresh, time: number): number {
  return slotTime(refresh, slotNumber(refresh, time) + 1);
}

/** A random part of RANDOMIZE FOR, between minus and plus half of it. */
export function randomShift({ randomize }: ViewRefresh): number {
  if (randomize === undefined) return 0;
  return Math.round((Math.random() - 0.5) * (addInterval(0, randomize) - 0) / SECOND) * SECOND;
}

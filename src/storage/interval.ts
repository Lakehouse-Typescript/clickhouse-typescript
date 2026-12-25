import { ClickHouseError } from '../error-definitions.js';

export const INTERVAL_KINDS = [
  'Nanosecond', 'Microsecond', 'Millisecond', 'Second', 'Minute', 'Hour', 'Day', 'Week', 'Month', 'Quarter', 'Year',
] as const;

export type IntervalKind = (typeof INTERVAL_KINDS)[number];
export type IntervalDataType = `Interval${IntervalKind}`;

const TYPES: ReadonlyMap<string, IntervalKind> = new Map(INTERVAL_KINDS.map((kind) => [`Interval${kind}`, kind]));
/** How many units of the previous kind each kind has. ClickHouse counts four weeks for a month when it converts. */
const STEPS = [1n, 1000n, 1000n, 1000n, 60n, 60n, 24n, 7n, 4n, 3n, 4n];

export function isIntervalDataType(type: string): type is IntervalDataType {
  return type.startsWith('Interval') && TYPES.has(type);
}

/** The kind of an interval type without wrappers. */
export function intervalKindOf(type: string | undefined): IntervalKind | undefined {
  return type === undefined ? undefined : TYPES.get(type);
}

/** Finds a kind by its singular name, in any letter case. */
export function intervalKindNamed(name: string): IntervalKind | undefined {
  const lower = name.toLowerCase();
  return INTERVAL_KINDS.find((kind) => kind.toLowerCase() === lower);
}

export function convertInterval(value: bigint, from: IntervalKind, to: IntervalKind): bigint {
  const source = INTERVAL_KINDS.indexOf(from);
  const target = INTERVAL_KINDS.indexOf(to);
  const factor = STEPS.slice(Math.min(source, target) + 1, Math.max(source, target) + 1).reduce((product, step) => product * step, 1n);
  return source < target ? value / factor : BigInt.asIntN(64, value * factor);
}

/** The finer of two kinds. Months and longer kinds have no common kind with weeks and shorter ones. */
export function commonIntervalType(left: IntervalKind, right: IntervalKind): IntervalDataType {
  const [a, b] = [INTERVAL_KINDS.indexOf(left), INTERVAL_KINDS.indexOf(right)];
  const month = INTERVAL_KINDS.indexOf('Month');
  if (a >= month !== b >= month) {
    throw new ClickHouseError('NO_COMMON_TYPE', `Cannot compare intervals Interval${left} and Interval${right} because the ` +
      'number of days in a month is not fixed');
  }
  return `Interval${a < b ? left : right}`;
}

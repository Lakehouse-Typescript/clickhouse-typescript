import { readFileSync } from 'node:fs';
import { ClickHouseError } from '../error-definitions.js';
import type { DataType } from '../storage/types.js';

/** How a function treats its arguments, whatever it calculates. */
export interface FunctionTraits {
  /** For 0 to 8 arguments: 0 when the function takes that many, otherwise the code of the error. */
  readonly counts: readonly number[] | undefined;
  /** Any argument that can only be NULL makes the result NULL. */
  readonly nulls: boolean;
  /** The wrong numbers of arguments with which such an argument still makes the result NULL. */
  readonly nullsBeforeCount: readonly number[];
  /** A lambda that the function does not take is noticed before the number of arguments. */
  readonly lambdasBeforeCount: boolean;
  /** The result has LowCardinality if the only argument that is not constant has it. */
  readonly lowCardinality: boolean;
  /** The type of a call with a Dynamic argument, if the function only knows plain types itself. */
  readonly onDynamic: DataType | undefined;
}

interface RecordedTraits {
  readonly counts: Readonly<Record<string, readonly string[]>>;
  readonly nulls: readonly string[];
  readonly nullsBeforeCount: Readonly<Record<string, readonly string[]>>;
  readonly lambdasBeforeCount: readonly string[];
  readonly lowCardinality: readonly string[];
  readonly dynamic: Readonly<Record<string, readonly string[]>>;
}

const COUNT_ERRORS = {
  34: 'TOO_MANY_ARGUMENTS_FOR_FUNCTION', 35: 'TOO_FEW_ARGUMENTS_FOR_FUNCTION', 42: 'NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 62: 'SYNTAX_ERROR',
} as const;

let traits: ReadonlyMap<string, FunctionTraits> | undefined;

/** Reads the table that scripts/record-function-traits.mjs writes. Aggregate functions are not in it. */
export function functionTraits(name: string): FunctionTraits | undefined {
  if (traits === undefined) {
    const recorded = JSON.parse(readFileSync(new URL('./function-traits.json', import.meta.url), 'utf8')) as RecordedTraits;
    const lower = (names: readonly string[]): string[] => names.map((item) => item.toLowerCase());
    const nulls = new Set(lower(recorded.nulls));
    const lambdasBeforeCount = new Set(lower(recorded.lambdasBeforeCount));
    const lowCardinality = new Set(lower(recorded.lowCardinality));
    const numbers = (groups: Readonly<Record<string, readonly string[]>>): Map<string, readonly number[]> =>
      new Map(Object.entries(groups).flatMap(([key, names]) => {
        const list = key.split(' ').map(Number);
        return lower(names).map((item) => [item, list] as const);
      }));
    const counts = numbers(recorded.counts);
    const nullsBeforeCount = numbers(recorded.nullsBeforeCount);
    const dynamic = new Map(Object.entries(recorded.dynamic).flatMap(([type, names]) =>
      lower(names).map((item) => [item, type as DataType] as const)));
    // It only takes numbers, so the recording, which passes text, does not see its type.
    dynamic.set('not', 'Nullable(UInt8)');
    traits = new Map([...new Set([...counts.keys(), ...nulls, ...lowCardinality, ...dynamic.keys()])].map((item) =>
      [item, {
        counts: counts.get(item), nulls: nulls.has(item), nullsBeforeCount: nullsBeforeCount.get(item) ?? [],
        lambdasBeforeCount: lambdasBeforeCount.has(item),
        lowCardinality: lowCardinality.has(item), onDynamic: dynamic.get(item),
      }]));
  }
  return traits.get(name);
}

/** The largest number of arguments that was recorded. */
const MOST_RECORDED = 8;
/** The recorded number that stands for a number of arguments. Some functions take pairs, so odd and even numbers stay apart. */
const recordedCount = (count: number): number => count <= MOST_RECORDED ? count : MOST_RECORDED - (count - MOST_RECORDED) % 2;

/** Whether NULL as an argument matters more than the wrong number of arguments. */
export const nullComesBeforeCount = ({ nullsBeforeCount }: FunctionTraits, count: number): boolean =>
  nullsBeforeCount.length > 0 && nullsBeforeCount.includes(recordedCount(count));

/** Whether a NULL argument alone decides the result of a call with this many arguments. */
export function nullDecides(traits: FunctionTraits | undefined, count: number): boolean {
  return traits !== undefined && traits.nulls && (nullComesBeforeCount(traits, count) || argumentCountError(traits, count, '') === undefined);
}

/** The error for a call with a number of arguments that the function does not take. */
export function argumentCountError({ counts }: FunctionTraits, count: number, name: string): ClickHouseError | undefined {
  const code = counts?.[recordedCount(count)];
  if (counts === undefined || code === undefined || code === 0) return undefined;
  const accepted = counts.flatMap((item, index) => item === 0 ? [index] : []);
  const open = counts.at(-1) === 0 || counts.at(-2) === 0;
  const least = accepted[0]!;
  const expected = open ? `at least ${least}` : accepted.length === 1 ? String(least)
    : `${accepted.slice(0, -1).join(', ')} or ${accepted.at(-1)}`;
  return new ClickHouseError(COUNT_ERRORS[code as keyof typeof COUNT_ERRORS],
    `Number of arguments for function ${name} doesn't match: passed ${count}, should be ${expected}`);
}

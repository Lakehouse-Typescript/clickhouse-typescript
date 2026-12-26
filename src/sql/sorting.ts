import type { QueryControl } from './query-control.js';

export type KeyComparator = (left: unknown, right: unknown) => number;

interface Entry<Row> {
  readonly row: Row;
  readonly keys: readonly unknown[];
}

const RUN_LENGTH = 2_048;

/**
 * Sorts rows by their keys and keeps the order of equal rows. Other queries get their turn in between. With `keep`,
 * the runs use O(keep + RUN_LENGTH) space even for an arbitrarily long input.
 */
export async function sortByKeys<Row>(
  rows: readonly Row[],
  keysOf: (row: Row) => readonly unknown[],
  comparators: readonly KeyComparator[],
  keep: number | undefined,
  control: QueryControl,
): Promise<Row[]> {
  const compare = (left: Entry<Row>, right: Entry<Row>): number => {
    for (let index = 0; index < comparators.length; index += 1) {
      const result = comparators[index]!(left.keys[index], right.keys[index]);
      if (result !== 0) return result;
    }
    return 0;
  };
  const limit = keep ?? rows.length;
  if (limit <= 0) return [];
  const append = (first: Entry<Row>[], second: Entry<Row>[]): Entry<Row>[] => {
    if (first.length >= limit) return first;
    return first.concat(first.length + second.length <= limit ? second : second.slice(0, limit - first.length));
  };
  const merge = async (left: Entry<Row>[], right: Entry<Row>[]): Promise<Entry<Row>[]> => {
    // Runs from an ordered scan often do not overlap. Only reverse them on a strict
    // inequality, since a tie at the boundary must keep the older row first.
    if (compare(left[left.length - 1]!, right[0]!) <= 0) return append(left, right);
    if (compare(right[right.length - 1]!, left[0]!) < 0) return append(right, left);
    const merged = new Array<Entry<Row>>(Math.min(limit, left.length + right.length));
    let first = 0;
    let second = 0;
    for (let index = 0; index < merged.length; index += 1) {
      const takeLeft = second >= right.length || first < left.length && compare(left[first]!, right[second]!) <= 0;
      merged[index] = takeLeft ? left[first++]! : right[second++]!;
      if (control.tick()) await control.pause();
    }
    return merged;
  };

  const runs: Entry<Row>[][] = [];
  let run: Entry<Row>[] = [];
  let best: Entry<Row>[] = [];
  const finishRun = async (): Promise<void> => {
    if (run.length === 0) return;
    run.sort(compare);
    // Combine equal-sized runs first. Merging every small run directly into a large
    // LIMIT would copy the entire prefix again for every RUN_LENGTH input rows.
    while (runs.at(-1)?.length === run.length) run = await merge(runs.pop()!, run);
    // With only a few runs, update the cutoff immediately to prune more incoming rows.
    if (run.length < limit && limit > 4 * RUN_LENGTH) runs.push(run);
    else {
      if (run.length > limit) run.length = limit;
      best = best.length === 0 ? run : await merge(best, run);
    }
    run = [];
  };
  for (const row of rows) {
    const entry = { row, keys: keysOf(row) };
    // A later row that is not smaller than the last one that is kept can never get into the result.
    if (keep === undefined || best.length < limit || compare(entry, best[limit - 1]!) < 0) run.push(entry);
    if (run.length >= RUN_LENGTH) await finishRun();
    if (control.tick()) await control.pause();
  }
  await finishRun();
  // The oldest run must stay on the left so equal keys retain input order.
  let tail = runs.pop();
  if (tail !== undefined) {
    while (runs.length > 0) tail = await merge(runs.pop()!, tail);
    best = best.length === 0 ? tail : await merge(best, tail);
  }
  return best.map((entry) => entry.row);
}

import type { QueryControl } from './query-control.js';

export type KeyComparator = (left: unknown, right: unknown) => number;

interface Entry<Row> {
  readonly row: Row;
  readonly keys: readonly unknown[];
}

const RUN_LENGTH = 2_048;

/**
 * Sorts rows by their keys and keeps the order of equal rows. Other queries get their turn in between. With `keep` only the
 * first rows of the result are returned, which needs no memory for the others.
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
  const merge = async (left: readonly Entry<Row>[], right: readonly Entry<Row>[]): Promise<Entry<Row>[]> => {
    const merged: Entry<Row>[] = [];
    let first = 0;
    let second = 0;
    while (merged.length < limit && (first < left.length || second < right.length)) {
      const takeLeft = second >= right.length || first < left.length && compare(left[first]!, right[second]!) <= 0;
      merged.push(takeLeft ? left[first++]! : right[second++]!);
      if (control.tick()) await control.pause();
    }
    return merged;
  };

  let runs: Entry<Row>[][] = [];
  let run: Entry<Row>[] = [];
  let best: Entry<Row>[] = [];
  const finishRun = async (): Promise<void> => {
    if (run.length === 0) return;
    run.sort(compare);
    if (keep === undefined) runs.push(run);
    else best = await merge(best, run);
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
  if (keep !== undefined) return best.map((entry) => entry.row);
  while (runs.length > 1) {
    const next: Entry<Row>[][] = [];
    for (let index = 0; index < runs.length; index += 2) {
      const second = runs[index + 1];
      next.push(second === undefined ? runs[index]! : await merge(runs[index]!, second));
    }
    runs = next;
  }
  return (runs[0] ?? []).map((entry) => entry.row);
}

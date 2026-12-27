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
  if (keep !== undefined && keep <= 0) return [];
  const sorter = createKeySorter(keysOf, comparators, keep ?? rows.length, control);
  for (const row of rows) {
    const pending = sorter.add(row);
    if (pending) await pending;
    if (control.tick()) await control.pause();
  }
  return sorter.finish();
}

/** Feed rows in scan order. Await a full run before adding more rows. The scan handles its own query ticks. */
export function createKeySorter<Row>(
  keysOf: (row: Row) => readonly unknown[],
  comparators: readonly KeyComparator[],
  limit: number,
  control: QueryControl,
  keyNames?: readonly string[],
) {
  const compareKeys = (left: readonly unknown[], right: readonly unknown[]): number => {
    for (let index = 0; index < comparators.length; index += 1) {
      const result = comparators[index]!(left[index], right[index]);
      if (result !== 0) return result;
    }
    return 0;
  };
  const compare = (left: Entry<Row>, right: Entry<Row>): number => compareKeys(left.keys, right.keys);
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
  let count = 0;
  const accepts = (keys: readonly unknown[]): boolean => {
    count++;
    // At the cutoff an earlier row always wins a tie.
    return limit > 0 && (best.length < limit || compareKeys(keys, best[limit - 1]!.keys) < 0);
  };
  const appendRow = (row: Row, keys: readonly unknown[]): void | Promise<void> => {
    run.push({ row, keys });
    if (run.length >= RUN_LENGTH) return finishRun();
  };
  const add = (row: Row): void | Promise<void> => {
    const keys = keysOf(row);
    if (accepts(keys)) return appendRow(row, keys);
  };
  // Compare plain ORDER BY columns before constructing a source row. Never retain a whole block for a winning row.
  const bindColumns = (columns: ReadonlyMap<string, readonly unknown[]>, rowAt: (index: number) => Row) => {
    if (!keyNames) return undefined;
    const inputs: (readonly unknown[])[] = [];
    for (const name of keyNames) {
      const column = columns.get(name);
      if (!column) return undefined;
      inputs.push(column);
    }
    let keys: unknown[] = [];
    return (index: number): void | Promise<void> => {
      for (let i = 0; i < inputs.length; i++) keys[i] = inputs[i]![index];
      if (!accepts(keys)) return;
      const retained = keys;
      keys = [];
      return appendRow(rowAt(index), retained);
    };
  };
  const finish = async (): Promise<Row[]> => {
    await finishRun();
    // The oldest run must stay on the left so equal keys retain input order.
    let tail = runs.pop();
    if (tail !== undefined) {
      while (runs.length > 0) tail = await merge(runs.pop()!, tail);
      best = best.length === 0 ? tail : await merge(best, tail);
    }
    return best.map((entry) => entry.row);
  };
  return { add, bindColumns, finish, get count() { return count; } };
}

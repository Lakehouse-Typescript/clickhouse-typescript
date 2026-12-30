import { isDynamicValue } from '../../storage/types.js';

/** Whether a value is NULL, also inside of Dynamic or Variant. */
export const isMissingValue = (value: unknown): boolean => value === null || value === undefined || isDynamicValue(value) && value.value === null;

export function missingValueRank(value: unknown): number {
  if (isMissingValue(value)) return 2;
  return typeof value === 'number' && Number.isNaN(value) ? 1 : 0;
}

// Floyd–Rivest selection adapted from miniselect by Danila Kutenin.
// Distributed under Boost Software License 1.0. See LICENSE.miniselect.md.
export function partialArraySortIndexes(
  length: number,
  limit: number,
  compare: (left: number, right: number) => number,
): number[] {
  const indexes = Array.from({ length }, (_, index) => index);
  const order = (left: number, right: number): number => compare(indexes[left]!, indexes[right]!);
  const swap = (left: number, right: number): void => {
    [indexes[left], indexes[right]] = [indexes[right]!, indexes[left]!];
  };
  const select = (start: number, end: number, target: number): void => {
    let left = start;
    let right = end;
    while (right > left) {
      if (right - left > 600) {
        const size = right - left + 1;
        const rank = target - left + 1;
        const log = Math.log(size);
        const sample = 0.5 * Math.exp(2 * log / 3);
        let deviation = 0.5 * Math.sqrt(log * sample * (size - sample) / size);
        if (rank < Math.floor(size / 2)) deviation = -deviation;
        select(Math.max(left, Math.trunc(target - rank * sample / size + deviation)),
          Math.min(right, Math.trunc(target + (size - rank) * sample / size + deviation)), target);
      }
      let i = left;
      let j = right;
      swap(left, target);
      const reversed = order(left, right) < 0;
      if (reversed) swap(left, right);
      const pivot = reversed ? left : right;
      while (i < j) {
        swap(i, j);
        i += 1;
        j -= 1;
        while (i <= right && order(i, pivot) < 0) i += 1;
        while (j >= left && order(pivot, j) < 0) j -= 1;
      }
      if (reversed) swap(left, j);
      else { j += 1; swap(right, j); }
      if (j <= target) left = j + 1;
      if (target <= j) right = j - 1;
    }
  };
  if (limit <= 0 || limit >= length) return indexes.sort(compare);
  select(0, length - 1, limit - 1);
  return [...indexes.slice(0, limit).sort(compare), ...indexes.slice(limit)];
}

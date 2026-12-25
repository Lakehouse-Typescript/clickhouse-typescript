/**
 * Floyd-Rivest selection with the same element order as the library that ClickHouse uses, so equal elements end up in
 * the same places. Based on miniselect (https://github.com/danlark1/miniselect), Boost Software License 1.0.
 */
export function selectNth<T>(items: T[], nth: number, less: (left: T, right: T) => boolean): void {
  selectBetween(items, 0, items.length - 1, nth, less);
}

/** Moves the first `count` elements of the order to the front, sorted. The rest stays behind them in any order. */
export function partialSort<T>(items: T[], count: number, less: (left: T, right: T) => boolean): void {
  const middle = Math.min(count, items.length);
  if (middle === 0) return;
  selectBetween(items, 0, items.length - 1, middle - 1, less);
  const front = items.slice(0, middle).sort((left, right) => less(left, right) ? -1 : less(right, left) ? 1 : 0);
  for (let index = 0; index < middle; index += 1) items[index] = front[index]!;
}

function selectBetween<T>(items: T[], from: number, to: number, nth: number, less: (left: T, right: T) => boolean): void {
  let left = from;
  let right = to;
  const swap = (i: number, j: number): void => {
    const item = items[i]!;
    items[i] = items[j]!;
    items[j] = item;
  };
  while (right > left) {
    if (right - left > 600) {
      const size = right - left + 1;
      const rank = nth - left + 1;
      const logarithm = Math.log(size);
      const sample = 0.5 * Math.exp(2 * logarithm / 3);
      const deviation = 0.5 * Math.sqrt(logarithm * sample * (size - sample) / size) * (rank < Math.trunc(size / 2) ? -1 : 1);
      selectBetween(items, Math.max(left, Math.trunc(nth - rank * sample / size + deviation)),
        Math.min(right, Math.trunc(nth + (size - rank) * sample / size + deviation)), nth, less);
    }
    let i = left;
    let j = right;
    swap(left, nth);
    const pivot = items[left]!;
    const swapped = less(pivot, items[right]!);
    if (swapped) swap(left, right);
    while (i < j) {
      swap(i, j);
      i += 1;
      j -= 1;
      while (less(items[i]!, pivot)) i += 1;
      while (less(pivot, items[j]!)) j -= 1;
    }
    if (swapped) {
      swap(left, j);
    } else {
      j += 1;
      swap(right, j);
    }
    if (j <= nth) left = j + 1;
    if (nth <= j) right = j - 1;
  }
}

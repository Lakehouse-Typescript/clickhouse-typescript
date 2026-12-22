// ClickHouse uses ipnsort for timestamp ordering. Its move-based partition also
// determines the order of equal timestamps. Based on ipnsort by Lukas Bergdoll
// and Orson Peters, available under Apache-2.0.
export function sortSequenceEvents<T>(values: T[], timestamp: (value: T) => bigint): void {
  const less = (a: T, b: T): boolean => timestamp(a) < timestamp(b);
  const swap = (a: number, b: number): void => {
    const value = values[a]!;
    values[a] = values[b]!;
    values[b] = value;
  };
  const insertion = (begin: number, end: number): void => {
    for (let i = begin + 1; i < end; i++) {
      const value = values[i]!;
      let j = i;
      while (j > begin && less(value, values[j - 1]!)) {
        values[j] = values[j - 1]!;
        j--;
      }
      values[j] = value;
    }
  };
  const median = (a: number, b: number, c: number): number => {
    const x = less(values[a]!, values[b]!);
    const y = less(values[a]!, values[c]!);
    if (x !== y) return a;
    return less(values[b]!, values[c]!) !== x ? c : b;
  };
  const medianRecursive = (a: number, b: number, c: number, length: number): number => {
    if (length >= 8) {
      const eighth = Math.floor(length / 8);
      a = medianRecursive(a, a + 4 * eighth, a + 7 * eighth, eighth);
      b = medianRecursive(b, b + 4 * eighth, b + 7 * eighth, eighth);
      c = medianRecursive(c, c + 4 * eighth, c + 7 * eighth, eighth);
    }
    return median(a, b, c);
  };
  const pivotAt = (begin: number, length: number): number => {
    const eighth = Math.floor(length / 8);
    const a = begin, b = begin + 4 * eighth, c = begin + 7 * eighth;
    return length < 64 ? median(a, b, c) : medianRecursive(a, b, c, eighth);
  };
  const partition = (begin: number, end: number, pivot: number, includeEqual: boolean): number => {
    swap(begin, pivot);
    const value = values[begin]!;
    const before = (item: T): boolean => includeEqual ? !less(value, item) : less(item, value);
    let left = begin + 1, right = end;
    let gap: T | undefined;
    let gapPosition = -1;
    while (true) {
      while (left < right && before(values[left]!)) left++;
      do { right--; } while (left < right && !before(values[right]!));
      if (left >= right) break;
      if (gapPosition < 0) gap = values[left]!;
      else values[gapPosition] = values[left]!;
      gapPosition = right;
      values[left] = values[right]!;
      left++;
    }
    if (gapPosition >= 0) values[gapPosition] = gap!;
    const position = left - 1;
    swap(begin, position);
    return position;
  };
  const heap = (begin: number, end: number): void => {
    const sift = (length: number, node: number): void => {
      while (true) {
        let child = 2 * node + 1;
        if (child >= length) return;
        if (child + 1 < length && less(values[begin + child]!, values[begin + child + 1]!)) child++;
        if (!less(values[begin + node]!, values[begin + child]!)) return;
        swap(begin + node, begin + child);
        node = child;
      }
    };
    const length = end - begin;
    for (let i = length + Math.floor(length / 2) - 1; i >= 0; i--) {
      if (i >= length) sift(length, i - length);
      else { swap(begin, begin + i); sift(i, 0); }
    }
  };
  const quicksort = (start: number, end: number, ancestor: T | undefined, limit: number): void => {
    let begin = start;
    while (true) {
      const length = end - begin;
      if (length <= 16) { insertion(begin, end); return; }
      if (limit === 0) { heap(begin, end); return; }
      limit--;
      const pivot = pivotAt(begin, length);
      if (ancestor !== undefined && !less(ancestor, values[pivot]!)) {
        begin = partition(begin, end, pivot, true) + 1;
        ancestor = undefined;
        continue;
      }
      const position = partition(begin, end, pivot, false);
      const nextAncestor = values[position]!;
      quicksort(begin, position, ancestor, limit);
      begin = position + 1;
      ancestor = nextAncestor;
    }
  };
  const length = values.length;
  if (length <= 20) { insertion(0, length); return; }
  const descending = less(values[1]!, values[0]!);
  let run = 2;
  while (run < length && less(values[run]!, values[run - 1]!) === descending) run++;
  if (run === length) {
    if (descending) values.reverse();
    return;
  }
  quicksort(0, length, undefined, 2 * Math.floor(Math.log2(length)));
}

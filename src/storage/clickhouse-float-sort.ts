import { createFloatBitArray, writeFloat32LE } from './float-bits.js';

// Adapted from ipnsort by Lukas Bergdoll and Orson Peters, licensed under Apache-2.0.
// ClickHouse uses this comparison sort for short floating-point samples.
const SORT_9: readonly (readonly [number, number])[] = [
  [0, 3], [1, 7], [2, 5], [4, 8], [0, 7], [2, 4],
  [3, 8], [5, 6], [0, 2], [1, 3], [4, 5], [7, 8],
  [1, 4], [3, 6], [5, 7], [0, 1], [2, 4], [3, 5],
  [6, 8], [2, 3], [4, 5], [6, 7], [1, 2], [3, 4], [5, 6],
];
const SORT_13: readonly (readonly [number, number])[] = [
  [0, 12], [1, 10], [2, 9], [3, 7], [5, 11], [6, 8],
  [1, 6], [2, 3], [4, 11], [7, 9], [8, 10], [0, 4],
  [1, 2], [3, 6], [7, 8], [9, 10], [11, 12], [4, 6],
  [5, 9], [8, 11], [10, 12], [0, 5], [3, 8], [4, 7],
  [6, 11], [9, 10], [0, 1], [2, 5], [6, 9], [7, 8],
  [10, 11], [1, 3], [2, 4], [5, 6], [9, 10], [1, 2],
  [3, 4], [5, 7], [6, 8], [2, 3], [4, 5], [6, 7],
  [8, 9], [3, 4], [5, 6],
];

function swap(values: number[], a: number, b: number): void {
  const value = values[a]!;
  values[a] = values[b]!;
  values[b] = value;
}

function insertionSort(values: number[], start: number, length: number, offset = 1): void {
  for (let i = start + offset; i < start + length; i++) {
    const value = values[i]!;
    let j = i;
    while (j > start && value < values[j - 1]!) {
      values[j] = values[j - 1]!;
      j--;
    }
    values[j] = value;
  }
}

function sortRegion(values: number[], start: number, length: number): void {
  const network = length >= 13 ? SORT_13 : length >= 9 ? SORT_9 : undefined;
  if (network !== undefined) {
    for (const [a, b] of network) if (values[start + b]! < values[start + a]!) swap(values, start + a, start + b);
  }
  insertionSort(values, start, length, network === SORT_13 ? 13 : network === SORT_9 ? 9 : 1);
}

function smallSort(values: number[], start: number, length: number): void {
  if (length < 18) {
    sortRegion(values, start, length);
    return;
  }
  const middle = Math.floor(length / 2);
  sortRegion(values, start, middle);
  sortRegion(values, start + middle, length - middle);
  const scratch = createFloatBitArray<number>();
  let left = 0, right = middle, leftEnd = middle - 1, rightEnd = length - 1;
  let low = 0, high = length - 1;
  for (let i = 0; i < middle; i++) {
    const takeLeft = !(values[start + right]! < values[start + left]!);
    scratch[low++] = takeLeft ? values[start + left++]! : values[start + right++]!;
    const takeRight = !(values[start + rightEnd]! < values[start + leftEnd]!);
    scratch[high--] = takeRight ? values[start + rightEnd--]! : values[start + leftEnd--]!;
  }
  if (length % 2 !== 0) scratch[low] = left <= leftEnd ? values[start + left]! : values[start + right]!;
  for (let i = 0; i < length; i++) values[start + i] = scratch[i]!;
}

function median3(values: number[], a: number, b: number, c: number): number {
  const x = values[a]! < values[b]!, y = values[a]! < values[c]!;
  if (x !== y) return a;
  return (values[b]! < values[c]!) !== x ? c : b;
}

function median3Recursive(values: number[], a: number, b: number, c: number, length: number): number {
  if (length * 8 >= 64) {
    const step = Math.floor(length / 8);
    a = median3Recursive(values, a, a + step * 4, a + step * 7, step);
    b = median3Recursive(values, b, b + step * 4, b + step * 7, step);
    c = median3Recursive(values, c, c + step * 4, c + step * 7, step);
  }
  return median3(values, a, b, c);
}

function partition(values: number[], start: number, length: number, pivotIndex: number, equal: boolean): number {
  swap(values, start, pivotIndex);
  const pivot = values[start]!, base = start + 1, gapValue = values[base]!;
  const less = (value: number): boolean => equal ? !(pivot < value) : value < pivot;
  let gap = base, count = 0;
  for (let right = base + 1; right < start + length; right++) {
    const value = values[right]!, isLess = less(value), left = base + count;
    values[gap] = values[left]!;
    values[left] = value;
    gap = right;
    if (isLess) count++;
  }
  const left = base + count;
  values[gap] = values[left]!;
  values[left] = gapValue;
  if (less(gapValue)) count++;
  swap(values, start, start + count);
  return count;
}

function heapSort(values: number[], start: number, length: number): void {
  for (let i = length + Math.floor(length / 2) - 1; i >= 0; i--) {
    let node: number, end: number;
    if (i >= length) {
      node = i - length;
      end = length;
    } else {
      swap(values, start, start + i);
      node = 0;
      end = i;
    }
    while (true) {
      let child = node * 2 + 1;
      if (child >= end) break;
      if (child + 1 < end && values[start + child]! < values[start + child + 1]!) child++;
      if (!(values[start + node]! < values[start + child]!)) break;
      swap(values, start + node, start + child);
      node = child;
    }
  }
}

function quickSort(values: number[], start: number, length: number, ancestor: number | undefined, limit: number): void {
  while (length > 32) {
    if (limit-- === 0) {
      heapSort(values, start, length);
      return;
    }
    const step = Math.floor(length / 8);
    const pivotIndex = length < 64
      ? median3(values, start, start + step * 4, start + step * 7)
      : median3Recursive(values, start, start + step * 4, start + step * 7, step);
    if (ancestor !== undefined && !(ancestor < values[pivotIndex]!)) {
      const count = partition(values, start, length, pivotIndex, true);
      start += count + 1;
      length -= count + 1;
      ancestor = undefined;
      continue;
    }
    const count = partition(values, start, length, pivotIndex, false);
    const pivot = values[start + count]!;
    quickSort(values, start, count, ancestor, limit);
    start += count + 1;
    length -= count + 1;
    ancestor = pivot;
  }
  smallSort(values, start, length);
}

function comparisonSort(values: number[]): void {
  const length = values.length;
  if (length <= 20) {
    insertionSort(values, 0, length);
    return;
  }
  const descending = values[1]! < values[0]!;
  let run = 2;
  while (run < length && (values[run]! < values[run - 1]!) === descending) run++;
  if (run === length) {
    if (descending) values.reverse();
    return;
  }
  quickSort(values, 0, length, undefined, 2 * Math.floor(Math.log2(length)));
}

export function sortClickHouseFloats(values: number[], width: 32 | 64): void {
  if (values.length < 256) {
    comparisonSort(values);
    return;
  }
  // The radix sort orders IEEE bits, placing negative zero before positive zero.
  const bytes = Buffer.allocUnsafe(width / 8);
  const sign = 1n << BigInt(width - 1), mask = (sign << 1n) - 1n;
  const keyed = values.map((value) => {
    if (width === 32) writeFloat32LE(bytes, value);
    else bytes.writeDoubleLE(value);
    const bits = width === 32 ? BigInt(bytes.readUInt32LE()) : bytes.readBigUInt64LE();
    return { value, key: (bits & sign) !== 0n ? (~bits & mask) : (bits | sign) };
  });
  keyed.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (let i = 0; i < keyed.length; i++) values[i] = keyed[i]!.value;
}

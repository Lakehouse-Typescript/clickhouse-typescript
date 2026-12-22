import { LETTER_RANGES, LOWER_CASE_RANGES, NUMBER_RANGES, UPPER_CASE_RANGES } from './clickhouse-simple-case-data.js';

type CaseRange = readonly [number, number, number, number];

function mapPoint(point: number, ranges: readonly CaseRange[]): number {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const [first, last, step, delta] = ranges[middle]!;
    if (point < first) high = middle;
    else if (point > last) low = middle + 1;
    else return (point - first) % step === 0 ? point + delta : point;
  }
  return point;
}

export function simpleLowerPoint(point: number): number {
  return mapPoint(point, LOWER_CASE_RANGES);
}

export function simpleUpperPoint(point: number): number {
  return mapPoint(point, UPPER_CASE_RANGES);
}

function inCategory(point: number, ranges: readonly (readonly [number, number])[]): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const [first, last] = ranges[middle]!;
    if (point < first) high = middle;
    else if (point > last) low = middle + 1;
    else return true;
  }
  return false;
}

export function isReferenceLetter(point: number): boolean {
  return inCategory(point, LETTER_RANGES);
}

export function isReferenceNumber(point: number): boolean {
  return inCategory(point, NUMBER_RANGES);
}

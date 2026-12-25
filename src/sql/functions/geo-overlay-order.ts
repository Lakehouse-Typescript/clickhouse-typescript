import type { OverlayRing } from './geo-overlay.js';

// The order in which Boost.Geometry (BSL-1.0) finds the common points of two areas. It cuts the rings into monotonic
// sections and compares pairs of sections, for many of them with a recursive partition of the plane.

const MAX_EDGES = 10;
const MAX_UNDIVIDED = 16;
const MAX_LEVEL = 100;

type Box = readonly [minX: number, minY: number, maxX: number, maxY: number];
type Section = { readonly number: number; readonly ring: object; readonly start: number; end: number; box: Box };
type EdgeOfRing = { readonly ring: object; readonly index: number };

function sectionsOf<V>(rings: readonly OverlayRing<V>[]): Section[] {
  const sections: Section[] = [];
  for (const ring of rings) {
    let direction = '';
    for (let index = 1; index < ring.points.length; index += 1) {
      const [fromX, fromY] = ring.points[index - 1]!, [toX, toY] = ring.points[index]!;
      const box: Box = [Math.min(fromX, toX), Math.min(fromY, toY), Math.max(fromX, toX), Math.max(fromY, toY)];
      const next = `${Math.sign(toX - fromX)} ${Math.sign(toY - fromY)}`;
      const last = sections[sections.length - 1];
      if (last?.ring === ring && next === direction && last.end - last.start <= MAX_EDGES) {
        last.end = index;
        last.box = joined(last.box, box);
      } else {
        sections.push({ number: sections.length, ring, start: index - 1, end: index, box });
      }
      direction = next;
    }
  }
  return sections;
}

const joined = (a: Box, b: Box): Box =>
  [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

const overlaps = (a: Box, b: Box): boolean => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

/** Prepares a function that returns the position of a pair of edges in the order of the comparisons. */
export function meetingOrder<V>(
  areas: readonly [readonly OverlayRing<V>[], readonly OverlayRing<V>[]],
): (a: EdgeOfRing, b: EdgeOfRing) => number {
  const [first, second] = areas.map(sectionsOf) as [Section[], Section[]];
  const positions = new Map<number, number>();
  const visit = (a: Section, b: Section): void => {
    const pair = a.number * second.length + b.number;
    if (overlaps(a.box, b.box) && !positions.has(pair)) positions.set(pair, positions.size);
  };
  visitPairs(first, second, visit);
  const find = (sections: readonly Section[], { ring, index }: EdgeOfRing): Section =>
    sections.find((section) => section.ring === ring && index >= section.start && index < section.end)!;
  return (a, b) => {
    const sectionA = find(first, a), sectionB = find(second, b);
    const position = positions.get(sectionA.number * second.length + sectionB.number) ?? positions.size;
    const size = MAX_EDGES + 2;
    return (position * size + a.index - sectionA.start) * size + b.index - sectionB.start;
  };
}

type Visit = (a: Section, b: Section) => void;

function visitAll(first: readonly Section[], second: readonly Section[], visit: Visit): void {
  for (const a of first) for (const b of second) visit(a, b);
}

const boxOf = (sections: readonly Section[]): Box =>
  sections.reduce((box, section) => joined(box, section.box), [Infinity, Infinity, -Infinity, -Infinity] as Box);

function visitPairs(first: readonly Section[], second: readonly Section[], visit: Visit): void {
  if (first.length > MAX_UNDIVIDED && second.length > MAX_UNDIVIDED) divide(boxOf([...first, ...second]), first, second, 0, visit);
  else visitAll(first, second, visit);
}

/** Splits the box in the middle, alternately by x and y, and compares the sections of the halves with each other. */
function divide(box: Box, first: readonly Section[], second: readonly Section[], level: number, visit: Visit): void {
  const axis = level % 2;
  const middle = (box[axis]! + box[axis + 2]!) / 2;
  const lowerBox = box.map((value, index) => index === axis + 2 ? middle : value) as unknown as Box;
  const upperBox = box.map((value, index) => index === axis ? middle : value) as unknown as Box;
  const split = (sections: readonly Section[]): Record<'lower' | 'upper' | 'exceeding', Section[]> => {
    const parts = { lower: [] as Section[], upper: [] as Section[], exceeding: [] as Section[] };
    for (const section of sections) {
      const inLower = overlaps(section.box, lowerBox), inUpper = overlaps(section.box, upperBox);
      if (inLower && inUpper) parts.exceeding.push(section);
      else if (inLower) parts.lower.push(section);
      else if (inUpper) parts.upper.push(section);
    }
    return parts;
  };
  const a = split(first), b = split(second);
  const canDivide = (...lists: (readonly Section[])[]): boolean =>
    level < MAX_LEVEL && lists.every((list) => list.length >= MAX_UNDIVIDED);
  const compare = (part: Box, left: readonly Section[], right: readonly Section[], isDivided: boolean): void => {
    if (isDivided) divide(part, left, right, level + 1, visit);
    else visitAll(left, right, visit);
  };
  if (a.exceeding.length > 0) {
    compare(boxOf([...a.exceeding, ...b.exceeding]), a.exceeding, b.exceeding, canDivide(a.exceeding, b.exceeding));
    const isDivided = canDivide(b.lower, b.upper, a.exceeding);
    compare(boxOf(a.exceeding), a.exceeding, b.lower, isDivided);
    compare(boxOf(a.exceeding), a.exceeding, b.upper, isDivided);
  }
  if (b.exceeding.length > 0) {
    const isDivided = canDivide(a.lower, a.upper, b.exceeding);
    compare(boxOf(b.exceeding), a.lower, b.exceeding, isDivided);
    compare(boxOf(b.exceeding), a.upper, b.exceeding, isDivided);
  }
  compare(lowerBox, a.lower, b.lower, canDivide(a.lower, b.lower));
  compare(upperBox, a.upper, b.upper, canDivide(a.upper, b.upper));
}

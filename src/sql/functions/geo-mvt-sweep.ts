/**
 * Intersection of polygons with a box in tile coordinates by a sweep from the bottom to the top.
 *
 * Follows mapbox/wagyu (Boost Software License 1.0), see geo-mvt-rings.ts. The fill rule of the polygons is even-odd.
 */

import { ClickHouseError } from '../../error-definitions.js';
import {
  almostEqual,
  atPoint,
  edgeXAt,
  isHorizontal,
  roundAway,
  roundUp,
  type Bound,
  type PixelEdge,
  type PixelPoint,
  RingStore,
} from './geo-mvt-rings.js';

interface LocalMinimum {
  readonly left: Bound;
  readonly right: Bound;
  readonly y: number;
  readonly hasHorizontal: boolean;
}

interface Crossing {
  readonly first: Bound;
  readonly second: Bound;
  readonly x: number;
  readonly y: number;
}

type Bounds = (Bound | null)[];

/** Whether a * b = c * d for integers whose products can exceed 53 bits. */
function sameProduct(a: number, b: number, c: number, d: number): boolean {
  const left = a * b;
  const right = c * d;
  if (Math.abs(left) <= Number.MAX_SAFE_INTEGER && Math.abs(right) <= Number.MAX_SAFE_INTEGER) return left === right;
  return Math.abs(left - right) <= 1e-9 * Math.abs(left) && BigInt(a) * BigInt(b) === BigInt(c) * BigInt(d);
}

function areCollinear(first: PixelPoint, second: PixelPoint, third: PixelPoint): boolean {
  return sameProduct(first.y - second.y, second.x - third.x, first.x - second.x, second.y - third.y);
}

function haveSameSlope(first: PixelEdge, second: PixelEdge): boolean {
  return sameProduct(
    first.topY - first.bottomY,
    second.topX - second.bottomX,
    first.topX - first.bottomX,
    second.topY - second.bottomY,
  );
}

function createEdge(from: PixelPoint, to: PixelPoint): PixelEdge {
  const [bottom, top] = from.y >= to.y ? [from, to] : [to, from];
  const height = top.y - bottom.y;
  return {
    bottomX: bottom.x,
    bottomY: bottom.y,
    topX: top.x,
    topY: top.y,
    slope: height === 0 ? Infinity : (top.x - bottom.x) / height,
  };
}

function isBetween(point: PixelPoint, start: PixelPoint, end: PixelPoint): boolean {
  if (start.x !== end.x) return point.x !== start.x && point.x !== end.x && point.x > start.x === point.x < end.x;
  return point.y !== start.y && point.y !== end.y && point.y > start.y === point.y < end.y;
}

/** Drops the first corner; the ring then begins with the last one. */
function startAtLast(corners: PixelPoint[]): void {
  corners[0] = corners.pop()!;
}

/** The edges of a ring without repeated points, straight corners and spikes. */
function ringEdges(points: readonly PixelPoint[]): PixelEdge[] {
  const distinct = points.filter((point, index) => index === 0 || !atPoint(point, points[index - 1]!));
  while (distinct.length > 1 && atPoint(distinct[0]!, distinct.at(-1)!)) {
    distinct.pop();
  }
  while (distinct.length > 2 && areCollinear(distinct.at(-1)!, distinct[0]!, distinct[1]!)) {
    startAtLast(distinct);
    if (atPoint(distinct[0]!, distinct[1]!)) distinct.shift();
  }
  const corners: PixelPoint[] = [];
  for (const point of distinct) {
    corners.push(point);
    while (corners.length > 2 && areCollinear(corners.at(-3)!, corners.at(-2)!, corners.at(-1)!)) {
      corners.splice(-2, 1);
      if (atPoint(corners.at(-2)!, corners.at(-1)!)) corners.pop();
    }
  }
  while (corners.length > 2) {
    const first = corners[0]!;
    const second = corners[1]!;
    const last = corners.at(-1)!;
    if (atPoint(first, last) || areCollinear(corners.at(-2)!, last, first)) {
      corners.pop();
    } else if (!areCollinear(last, first, second)) {
      break;
    } else if (isBetween(second, first, last)) {
      corners.shift();
    } else {
      startAtLast(corners);
    }
  }
  return corners.length < 3
    ? []
    : corners.map((corner, index) => createEdge(corner, corners[(index + 1) % corners.length]!));
}

function reverseHorizontal(edge: PixelEdge): void {
  [edge.bottomX, edge.topX] = [edge.topX, edge.bottomX];
}

/** Rotates the edges so that they begin at a local maximum. */
function startAtMaximum(edges: PixelEdge[]): PixelEdge[] {
  let previous = edges.at(-1)!;
  let risesBeforeHorizontal = false;
  for (const [index, edge] of edges.entries()) {
    const horizontal = isHorizontal(edge);
    const previousHorizontal = isHorizontal(previous);
    if (!horizontal && !previousHorizontal && edge.topX === previous.topX && edge.topY === previous.topY) {
      return [...edges.slice(index), ...edges.slice(0, index)];
    }
    if (!horizontal && previousHorizontal) {
      if (
        risesBeforeHorizontal &&
        edge.topY === previous.topY &&
        (edge.topX === previous.bottomX || edge.topX === previous.topX)
      ) {
        return [...edges.slice(index), ...edges.slice(0, index)];
      }
      risesBeforeHorizontal = false;
    } else if (!previousHorizontal && horizontal) {
      risesBeforeHorizontal = previous.topY === edge.topY;
    }
    previous = edge;
  }
  return edges;
}

/** The number of edges until the direction changes; `falling` walks to a minimum, otherwise to a maximum. */
function boundLength(edges: readonly PixelEdge[], from: number, falling: boolean): number {
  const joint = (edge: PixelEdge): [number, number] => (falling ? [edge.bottomX, edge.bottomY] : [edge.topX, edge.topY]);
  let endsBeforeHorizontal = false;
  let index = from + 1;
  for (; index < edges.length; index++) {
    const edge = edges[index - 1]!;
    const next = edges[index]!;
    const [x, y] = joint(edge);
    const [nextX, nextY] = joint(next);
    if (!isHorizontal(edge) && !isHorizontal(next)) {
      if (x === nextX && y === nextY) break;
    } else if (isHorizontal(edge) && !isHorizontal(next)) {
      if (endsBeforeHorizontal && nextY === edge.topY && (nextX === edge.topX || nextX === edge.bottomX)) break;
    } else if (!endsBeforeHorizontal && !isHorizontal(edge) && isHorizontal(next)) {
      endsBeforeHorizontal = y === next.topY && (x === next.topX || x === next.bottomX);
    }
  }
  return index - from;
}

function createBound(edges: PixelEdge[], isClip: boolean): Bound {
  return {
    edges,
    current: 0,
    currentX: 0,
    position: 0,
    lastPoint: { x: 0, y: 0 },
    ring: null,
    maximum: null,
    isClip,
    isLeft: false,
    insideOther: 0,
  };
}

function connectHorizontals(edges: PixelEdge[]): void {
  if (edges.length > 1 && isHorizontal(edges[0]!) && edges[1]!.bottomX !== edges[0]!.topX) reverseHorizontal(edges[0]!);
  for (let index = 1; index < edges.length; index++) {
    if (isHorizontal(edges[index]!) && edges[index - 1]!.topX !== edges[index]!.bottomX) reverseHorizontal(edges[index]!);
  }
}

/** Horizontal edges at a minimum always belong to the right bound. */
function moveHorizontals(from: Bound, to: Bound): void {
  const count = from.edges.findIndex((edge) => !isHorizontal(edge));
  if (count > 0) {
    const moved = from.edges.splice(0, count).reverse();
    moved.forEach(reverseHorizontal);
    to.edges.unshift(...moved);
  }
}

function firstSloped(bound: Bound): PixelEdge {
  return bound.edges.find((edge) => !isHorizontal(edge))!;
}

function addRing(points: readonly PixelPoint[], isClip: boolean, minima: LocalMinimum[]): void {
  const cleaned = ringEdges(points);
  if (cleaned.length === 0) return;
  const edges = startAtMaximum(cleaned);
  let firstFalling: Bound | null = null;
  let lastRising: Bound | null = null;
  for (let index = 0; index < edges.length; ) {
    const fallingLength = boundLength(edges, index, true);
    const falling = createBound(edges.slice(index, index + fallingLength).reverse(), isClip);
    index += fallingLength;
    const risingLength = boundLength(edges, index, false);
    const rising = createBound(edges.slice(index, index + risingLength), isClip);
    index += risingLength;
    connectHorizontals(falling.edges);
    connectHorizontals(rising.edges);
    const hasHorizontal = isHorizontal(falling.edges[0]!) || isHorizontal(rising.edges[0]!);
    if (hasHorizontal) {
      if (firstSloped(rising).bottomX > firstSloped(falling).bottomX) {
        moveHorizontals(falling, rising);
      } else {
        moveHorizontals(rising, falling);
      }
    }
    // The slope is negative towards the right, because y falls on the way up.
    const fallingIsLeft = hasHorizontal
      ? !isHorizontal(falling.edges[0]!)
      : firstSloped(rising).slope <= firstSloped(falling).slope;
    const [left, right] = fallingIsLeft ? [falling, rising] : [rising, falling];
    minima.push({ left, right, y: left.edges[0]!.bottomY, hasHorizontal });
    if (lastRising === null) {
      firstFalling = falling;
    } else {
      falling.maximum = lastRising;
      lastRising.maximum = falling;
    }
    lastRising = rising;
  }
  lastRising!.maximum = firstFalling;
  firstFalling!.maximum = lastRising;
}

/** The rows that the sweep line stops at. */
class ScanRows {
  private readonly rows: number[] = [];

  insert(y: number): void {
    const rows = this.rows;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (rows[middle]! < y) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    if (rows[low] !== y) rows.splice(low, 0, y);
  }

  next(): number | undefined {
    return this.rows.pop();
  }
}

function currentEdge(bound: Bound): PixelEdge {
  return bound.edges[bound.current]!;
}

function hasNextEdge(bound: Bound): boolean {
  return bound.current + 1 < bound.edges.length;
}

function endOf(edge: PixelEdge): PixelPoint {
  return { x: edge.topX, y: edge.topY };
}

function advance(bound: Bound, rows: ScanRows): void {
  bound.current++;
  const edge = bound.edges[bound.current];
  if (edge !== undefined) {
    bound.currentX = edge.bottomX;
    if (!isHorizontal(edge)) rows.insert(edge.topY);
  }
}

function moveBoundsTo(bounds: Bounds, y: number): void {
  bounds.forEach((bound, index) => {
    bound!.position = index;
    bound!.currentX = edgeXAt(currentEdge(bound!), y);
  });
}

/** Sorts the bounds by their current x; every exchange is a crossing below the current row. */
function sortBounds(bounds: Bounds, onCrossing: (crossing: Crossing) => void): void {
  for (let changed = true; changed; ) {
    changed = false;
    for (let index = 1; index < bounds.length; index++) {
      const first = bounds[index - 1]!;
      const second = bounds[index]!;
      if (first.currentX > second.currentX && !haveSameSlope(currentEdge(first), currentEdge(second))) {
        onCrossing(crossingOf(first, second));
        bounds[index - 1] = second;
        bounds[index] = first;
        changed = true;
      }
    }
  }
}

function crossingOf(first: Bound, second: Bound): Crossing {
  const edge1 = currentEdge(first);
  const edge2 = currentEdge(second);
  const width1 = edge1.topX - edge1.bottomX;
  const height1 = edge1.topY - edge1.bottomY;
  const width2 = edge2.topX - edge2.bottomX;
  const height2 = edge2.topY - edge2.bottomY;
  const offsetX = edge1.bottomX - edge2.bottomX;
  const offsetY = edge1.bottomY - edge2.bottomY;
  const divisor = -width2 * height1 + width1 * height2;
  const part2 = (-height1 * offsetX + width1 * offsetY) / divisor;
  const part1 = (width2 * offsetY - height2 * offsetX) / divisor;
  if (!(part1 >= 0 && part1 <= 1 && part2 >= 0 && part2 <= 1)) {
    throw new ClickHouseError('STD_EXCEPTION', 'Trying to find intersection of lines that do not intersect');
  }
  return { first, second, x: edge1.bottomX + part1 * width1, y: edge1.bottomY + part1 * height1 };
}

/** Whether `added` belongs to the left of `bound`. */
function isLeftOf(added: Bound, bound: Bound): boolean {
  if (!almostEqual(added.currentX, bound.currentX)) return added.currentX < bound.currentX;
  const edge = currentEdge(added);
  const other = currentEdge(bound);
  if (edge.topY > other.topY) {
    const x = edgeXAt(other, edge.topY);
    return !almostEqual(edge.topX, x) && edge.topX < x;
  }
  const x = edgeXAt(edge, other.topY);
  return !almostEqual(other.topX, x) && other.topX > x;
}

function insertMinimum(minimum: LocalMinimum, bounds: Bounds, rows: ScanRows): number {
  for (const bound of [minimum.left, minimum.right]) {
    bound.current = 0;
    bound.currentX = bound.edges[0]!.bottomX;
    bound.ring = null;
    bound.isLeft = bound === minimum.left;
  }
  const found = bounds.findIndex((bound) => isLeftOf(minimum.left, bound!));
  const index = found < 0 ? bounds.length : found;
  bounds.splice(index, 0, minimum.left, minimum.right);
  for (const bound of [minimum.left, minimum.right]) {
    if (!isHorizontal(currentEdge(bound))) rows.insert(currentEdge(bound).topY);
  }
  return index;
}

function sortedMinima(minima: readonly LocalMinimum[]): LocalMinimum[] {
  return [...minima].sort((left, right) => right.y - left.y || Number(right.hasHorizontal) - Number(left.hasHorizontal));
}

function rowsOf(minima: readonly LocalMinimum[]): ScanRows {
  const rows = new ScanRows();
  for (const minimum of minima) {
    rows.insert(minimum.y);
  }
  return rows;
}

/** Collects the ends of all edges and the rounded crossings; the rings later run through all of them. */
function findHotPixels(minima: readonly LocalMinimum[], store: RingStore): void {
  const bounds: Bounds = [];
  const rows = rowsOf(minima);
  const pixels = store.hotPixels;
  let next = 0;
  for (let y = rows.next(); y !== undefined; y = rows.next()) {
    moveBoundsTo(bounds, y);
    sortBounds(bounds, (crossing) => pixels.push({ x: roundUp(crossing.x), y: roundUp(crossing.y) }));
    for (; next < minima.length && minima[next]!.y === y; next++) {
      const { left } = minima[next]!;
      pixels.push({ x: left.edges[0]!.bottomX, y });
      insertMinimum(minima[next]!, bounds, rows);
    }
    for (let index = 0; index < bounds.length; index++) {
      const bound = bounds[index]!;
      if (bound === null) continue;
      let position = index;
      for (let edge = bound.edges[bound.current]; edge !== undefined && edge.topY === y; edge = bound.edges[bound.current]) {
        pixels.push(endOf(edge));
        if (isHorizontal(edge)) position = passHorizontal(bounds, position, y, pixels);
        advance(bound, rows);
      }
      if (bound.current === bound.edges.length) bounds[position] = null;
      if (position > index) index--;
    }
    removeFinished(bounds);
  }
  store.sortHotPixels();
}

/** Moves the bound at `position` past the bounds that its horizontal edge crosses, and returns its new position. */
function passHorizontal(bounds: Bounds, position: number, y: number, pixels: PixelPoint[]): number {
  const bound = bounds[position]!;
  const edge = currentEdge(bound);
  const step = edge.bottomX < edge.topX ? 1 : -1;
  bound.currentX = edge.topX;
  for (let next = position + step; next >= 0 && next < bounds.length; next += step) {
    const other = bounds[next]!;
    if (other !== null) {
      if (step > 0 ? other.currentX >= bound.currentX : other.currentX <= bound.currentX) break;
      const crossed = other.edges[other.current];
      if (crossed !== undefined && crossed.topY !== y && crossed.bottomY !== y) {
        pixels.push({ x: roundAway(other.currentX), y });
      }
    }
    bounds[next] = bound;
    bounds[position] = other;
    position = next;
  }
  return position;
}

function removeFinished(bounds: Bounds): void {
  let count = 0;
  for (const bound of bounds) {
    if (bound !== null) bounds[count++] = bound;
  }
  bounds.length = count;
}

class PolygonSweep {
  private readonly bounds: Bounds = [];
  private readonly rows: ScanRows;
  private next = 0;

  constructor(
    private readonly minima: readonly LocalMinimum[],
    private readonly store: RingStore,
  ) {
    this.rows = rowsOf(minima);
  }

  run(): void {
    for (let y = this.rows.next(); y !== undefined; y = this.rows.next()) {
      this.processCrossings(y);
      this.store.moveToRow(y);
      this.processTops(y);
      this.insertMinima(y, false);
    }
  }

  /** `first` lies to the left of `second` below the point and to its right above. */
  private crossBounds(first: Bound, second: Bound, point: PixelPoint): void {
    const { bounds, store } = this;
    const firstOpen = first.ring !== null;
    const secondOpen = second.ring !== null;
    if (first.isClip !== second.isClip) {
      first.insideOther = 1 - first.insideOther;
      second.insideOther = 1 - second.insideOther;
    }
    if (firstOpen && secondOpen) {
      if (first.isClip !== second.isClip) {
        store.addMaximum(first, second, bounds, point);
        return;
      }
      store.addPoint(first, bounds, point);
      store.addPoint(second, bounds, point);
    } else if (firstOpen) {
      store.addPoint(first, bounds, point);
      second.lastPoint = point;
    } else if (secondOpen) {
      first.lastPoint = point;
      store.addPoint(second, bounds, point);
    } else {
      if (first.isClip !== second.isClip || (first.insideOther > 0 && second.insideOther > 0)) {
        store.addMinimum(first, second, bounds, point);
      }
      return;
    }
    [first.isLeft, second.isLeft] = [second.isLeft, first.isLeft];
    [first.ring, second.ring] = [second.ring, first.ring];
  }

  private processCrossings(y: number): void {
    const { bounds } = this;
    moveBoundsTo(bounds, y);
    const before = [...bounds];
    const crossings: Crossing[] = [];
    sortBounds(bounds, (crossing) => crossings.push(crossing));
    if (crossings.length === 0) return;
    bounds.splice(0, bounds.length, ...before);
    const inside = ({ first, second }: Crossing): number => first.insideOther + second.insideOther;
    crossings.sort((left, right) => (almostEqual(left.y, right.y) ? inside(right) - inside(left) : right.y - left.y));
    for (let index = 0; index < crossings.length; index++) {
      let position = this.neighbours(crossings[index]!);
      for (let later = index + 1; position < 0; later++) {
        if (later === crossings.length) {
          throw new ClickHouseError('STD_EXCEPTION', 'Could not properly correct intersection order.');
        }
        position = this.neighbours(crossings[later]!);
        if (position >= 0) [crossings[index], crossings[later]] = [crossings[later]!, crossings[index]!];
      }
      const { first, second, x, y: crossingY } = crossings[index]!;
      this.crossBounds(first, second, { x: roundUp(x), y: roundUp(crossingY) });
      [bounds[position], bounds[position + 1]] = [bounds[position + 1]!, bounds[position]!];
    }
  }

  /** The position of the two bounds when they are next to each other, or -1. */
  private neighbours({ first, second }: Crossing): number {
    const position = this.bounds.findIndex((bound) => bound === first || bound === second);
    const other = this.bounds[position + 1];
    return other === first || other === second ? position : -1;
  }

  private processTops(y: number): void {
    const { bounds, store, rows } = this;
    for (let index = 0; index < bounds.length; index++) {
      const bound = bounds[index]!;
      if (bound === null) continue;
      const edge = currentEdge(bound);
      if (edge.topY === y && !hasNextEdge(bound)) {
        const pair = bound.maximum!;
        const position = bounds.indexOf(pair);
        const pairEdge = pair.edges[pair.current];
        if (position >= 0 && !hasNextEdge(pair) && pairEdge !== undefined && pairEdge.topY === y && !isHorizontal(pairEdge)) {
          index = this.processMaximum(index, position) - 1;
          continue;
        }
      }
      if (edge.topY === y && hasNextEdge(bound) && isHorizontal(bound.edges[bound.current + 1]!)) {
        if (bound.ring !== null) store.addHotPixels(bound, endOf(edge));
        advance(bound, rows);
        if (bound.ring !== null) {
          store.addToRing(bound, { x: currentEdge(bound).bottomX, y: currentEdge(bound).bottomY });
        }
      } else {
        bound.currentX = edgeXAt(edge, y);
      }
    }
    removeFinished(bounds);
    this.insertMinima(y, true);
    for (let index = 0; index < bounds.length; ) {
      const bound = bounds[index]!;
      index = bound !== null && isHorizontal(currentEdge(bound)) ? this.processHorizontal(index, y) : index + 1;
    }
    removeFinished(bounds);
    for (const bound of bounds) {
      const edge = currentEdge(bound!);
      if (edge.topY === y && hasNextEdge(bound!)) {
        if (bound!.ring !== null) store.addToRing(bound!, endOf(edge));
        advance(bound!, rows);
      }
    }
  }

  /** Closes two bounds that end in the same point, and returns the position where to go on. */
  private processMaximum(index: number, pairPosition: number): number {
    const { bounds, store } = this;
    const bound = bounds[index]!;
    const pair = bounds[pairPosition]!;
    const point = endOf(currentEdge(bound));
    let position = index;
    for (let next = index + 1; next < pairPosition; next++) {
      const other = bounds[next]!;
      if (other !== null) {
        this.crossBounds(bound, other, point);
        bounds[position] = other;
        bounds[next] = bound;
        position = next;
      }
    }
    if (bound.ring !== null && pair.ring !== null) {
      store.addMaximum(bound, pair, bounds, point);
    } else if (bound.ring !== null || pair.ring !== null) {
      throw new ClickHouseError('STD_EXCEPTION', 'DoMaxima error');
    }
    bounds[position] = null;
    bounds[pairPosition] = null;
    return index;
  }

  private processHorizontal(index: number, y: number): number {
    const { bounds, store } = this;
    const bound = bounds[index]!;
    const edge = currentEdge(bound);
    const step = edge.bottomX < edge.topX ? 1 : -1;
    // Coordinates along the direction of the edge.
    const along = (x: number): number => x * step;
    const end = along(edge.topX);
    const pair = hasNextEdge(bound) ? null : bound.maximum;
    const pixels = this.rowPixels(y);
    if (step < 0) pixels.reverse();
    let pixel = pixels.findIndex(({ x }) => along(x) >= along(edge.bottomX));
    if (pixel < 0) pixel = pixels.length;
    let position = index;
    for (let next = index + step; next >= 0 && next < bounds.length; next += step) {
      const other = bounds[next]!;
      if (other === null) continue;
      const x = roundAway(other.currentX);
      for (; pixel < pixels.length && along(pixels[pixel]!.x) < along(x) && along(pixels[pixel]!.x) < end; pixel++) {
        if (bound.ring !== null) store.addToRing(bound, pixels[pixel]!);
      }
      if (along(other.currentX) > end && !almostEqual(other.currentX, edge.topX)) break;
      if (bound.ring !== null) {
        store.addToRing(bound, { x, y });
      }
      if (other === pair) {
        if (bound.ring !== null) store.addMaximum(bound, pair, bounds, endOf(edge));
        bounds[next] = null;
        bounds[position] = null;
        return position === index || step < 0 ? index + 1 : index;
      }
      if (step > 0) {
        this.crossBounds(bound, other, { x, y });
      } else {
        this.crossBounds(other, bound, { x, y });
      }
      bounds[position] = other;
      bounds[next] = bound;
      position = next;
    }
    if (bound.ring !== null) {
      for (; pixel < pixels.length && along(pixels[pixel]!.x) < end; pixel++) {
        store.addToRing(bound, pixels[pixel]!);
      }
      store.addToRing(bound, endOf(edge));
    }
    if (hasNextEdge(bound)) {
      advance(bound, this.rows);
    } else {
      bounds[position] = null;
    }
    return position === index || step < 0 ? index + 1 : index;
  }

  private rowPixels(y: number): PixelPoint[] {
    const { hotPixels, currentHotPixel } = this.store;
    let end = currentHotPixel;
    while (end < hotPixels.length && hotPixels[end]!.y === y) {
      end++;
    }
    return hotPixels.slice(currentHotPixel, end);
  }

  private insertMinima(y: number, onlyHorizontal: boolean): void {
    const { bounds, minima, store } = this;
    for (; this.next < minima.length; this.next++) {
      const minimum = minima[this.next]!;
      if (minimum.y !== y || (onlyHorizontal && !minimum.hasHorizontal)) break;
      const index = insertMinimum(minimum, bounds, this.rows);
      const { left, right } = minimum;
      left.insideOther = 0;
      // The bounds of the same kind cancel out; the others decide whether the new bound is inside of them.
      for (let other = 0; other < index; other++) {
        if (bounds[other]!.isClip !== left.isClip) left.insideOther = 1 - left.insideOther;
      }
      right.insideOther = left.insideOther;
      if (left.insideOther !== 0) {
        store.addMinimum(left, right, bounds, { x: left.edges[0]!.bottomX, y });
      }
    }
  }
}

/** The parts of the polygons inside of the box as rings that can still touch themselves and each other. */
export function sweepPolygons(rings: readonly (readonly PixelPoint[])[], box: readonly PixelPoint[]): RingStore {
  const minima: LocalMinimum[] = [];
  for (const ring of rings) {
    addRing(ring, false, minima);
  }
  addRing(box, true, minima);
  const store = new RingStore();
  const sorted = sortedMinima(minima);
  findHotPixels(sorted, store);
  new PolygonSweep(sorted, store).run();
  return store;
}

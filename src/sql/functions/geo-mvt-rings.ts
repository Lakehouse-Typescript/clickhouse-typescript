/**
 * Rings that the sweep over tile coordinates builds: circular lists of integer points with a tree of holes.
 *
 * The algorithm is the one of mapbox/wagyu (Vatti clipping with snapped intersections, based on Angus Johnson's
 * Clipper; both under the Boost Software License 1.0, see LICENSE.third-party.md), which the reference server uses for polygons in tiles.
 * All coordinates are integers below 2^31 and y grows downwards.
 */

export interface PixelPoint {
  readonly x: number;
  readonly y: number;
}

export interface RingPoint extends PixelPoint {
  ring: PixelRing | null;
  next: RingPoint;
  previous: RingPoint;
}

interface PixelBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PixelRing {
  readonly index: number;
  points: RingPoint | null;
  bottomPoint: RingPoint | null;
  parent: PixelRing | null;
  children: (PixelRing | null)[];
  /** Signed: positive for outer rings, negative for holes. */
  area: number;
  size: number;
  box: PixelBox;
  corrected: boolean;
}

/** One side of a polygon between a local minimum (largest y) and a local maximum. */
export interface Bound {
  edges: PixelEdge[];
  /** Index of the edge that the sweep line crosses. */
  current: number;
  currentX: number;
  position: number;
  lastPoint: PixelPoint;
  ring: PixelRing | null;
  maximum: Bound | null;
  readonly isClip: boolean;
  isLeft: boolean;
  /** 1 when the bound lies inside of the polygons of the other kind (box or not), otherwise 0. */
  insideOther: number;
}

export interface PixelEdge {
  bottomX: number;
  bottomY: number;
  topX: number;
  topY: number;
  /** Change of x per y; infinite for horizontal edges. */
  slope: number;
}

const FLOAT = new Float64Array(2);
const BITS = new BigInt64Array(FLOAT.buffer);

/** Equal within four units in the last place. */
export function almostEqual(left: number, right: number): boolean {
  if (left === right) return true;
  if (!(Math.abs(left - right) <= 1e-14 * Math.abs(left)) || left < 0 !== right < 0) return false;
  FLOAT[0] = left;
  FLOAT[1] = right;
  const distance = BITS[0]! - BITS[1]!;
  return distance <= 4n && distance >= -4n;
}

export function atLeast(left: number, right: number): boolean {
  return left > right || almostEqual(left, right);
}

export function atPoint(left: PixelPoint, right: PixelPoint): boolean {
  return left.x === right.x && left.y === right.y;
}

export function edgeXAt(edge: PixelEdge, y: number): number {
  return y === edge.topY ? edge.topX : edge.bottomX + edge.slope * (y - edge.bottomY);
}

export function isHorizontal(edge: PixelEdge): boolean {
  return edge.bottomY === edge.topY;
}

/** Rounds to the nearest integer; a value that is almost in the middle goes down. */
function roundDown(value: number): number {
  const floor = Math.floor(value);
  return (almostEqual(floor + 0.5, value) ? floor : Math.round(value)) + 0;
}

/** Rounds to the nearest integer; a value that is almost in the middle goes up. */
export function roundUp(value: number): number {
  const floor = Math.floor(value);
  return (almostEqual(floor + 0.5, value) ? floor + 1 : Math.round(value)) + 0;
}

/** Halves are rounded away from zero. */
export function roundAway(value: number): number {
  const magnitude = Math.abs(value);
  const whole = Math.floor(magnitude);
  const rounded = magnitude - whole >= 0.5 ? whole + 1 : whole;
  return value < 0 ? 0 - rounded : rounded;
}

/** The smallest x of the pixels that the edge touches in the row y. */
function edgeMinimumX(edge: PixelEdge, y: number): number {
  if (isHorizontal(edge)) return Math.min(edge.bottomX, edge.topX);
  if (edge.slope > 0) return y === edge.topY ? edge.topX : roundDown(edge.bottomX + edge.slope * (y - edge.bottomY - 0.5));
  return y === edge.bottomY
    ? edge.bottomX
    : roundDown(edge.bottomX + edge.slope * (y - edge.bottomY + 0.5));
}

function edgeMaximumX(edge: PixelEdge, y: number): number {
  if (isHorizontal(edge)) return Math.max(edge.bottomX, edge.topX);
  if (edge.slope < 0) return y === edge.topY ? edge.topX : roundUp(edge.bottomX + edge.slope * (y - edge.bottomY - 0.5));
  return y === edge.bottomY
    ? edge.bottomX
    : roundUp(edge.bottomX + edge.slope * (y - edge.bottomY + 0.5));
}

export function signedArea(start: RingPoint): number {
  let area = 0;
  let point = start;
  do {
    area += (point.previous.x + point.x) * (point.previous.y - point.y);
    point = point.next;
  } while (point !== start);
  return area * 0.5;
}

export function isHole(ring: PixelRing): boolean {
  return !(ring.area > 0);
}

export function updateRing(ring: PixelRing): void {
  const start = ring.points;
  if (start === null) return;
  const box = { left: start.x, top: start.y, right: start.x, bottom: start.y };
  let size = 0;
  let point = start;
  do {
    size++;
    box.left = Math.min(box.left, point.x);
    box.right = Math.max(box.right, point.x);
    box.top = Math.min(box.top, point.y);
    box.bottom = Math.max(box.bottom, point.y);
    point = point.next;
  } while (point !== start);
  ring.size = size;
  ring.box = box;
  ring.area = signedArea(start);
}

/** Makes every point of the list refer to the ring. */
export function claimPoints(ring: PixelRing): void {
  const start = ring.points!;
  let point = start;
  do {
    point.ring = ring;
    point = point.next;
  } while (point !== start);
}

export function reversePoints(start: RingPoint): void {
  let point = start;
  do {
    const next = point.next;
    point.next = point.previous;
    point.previous = next;
    point = next;
  } while (point !== start);
}

export function ringDepth(ring: PixelRing | null): number {
  let depth = 0;
  for (let parent = ring?.parent ?? null; parent !== null; parent = parent.parent) {
    depth++;
  }
  return depth;
}

function slope(from: PixelPoint, to: PixelPoint): number {
  return from.y === to.y ? Infinity : (to.x - from.x) / (to.y - from.y);
}

function steepness(point: RingPoint): [number, number] {
  let previous = point.previous;
  while (atPoint(previous, point) && previous !== point) {
    previous = previous.previous;
  }
  let next = point.next;
  while (atPoint(next, point) && next !== point) {
    next = next.next;
  }
  return [Math.abs(slope(point, previous)), Math.abs(slope(point, next))];
}

function firstIsBottom(first: RingPoint, second: RingPoint): boolean {
  const [previous1, next1] = steepness(first);
  const [previous2, next2] = steepness(second);
  if (
    almostEqual(Math.max(previous1, next1), Math.max(previous2, next2)) &&
    almostEqual(Math.min(previous1, next1), Math.min(previous2, next2))
  ) {
    return signedArea(first) > 0;
  }
  return (
    (atLeast(previous1, previous2) && atLeast(previous1, next2)) || (atLeast(next1, previous2) && atLeast(next1, next2))
  );
}

function bottomPointOf(start: RingPoint): RingPoint {
  let lowest = start;
  let repeated: RingPoint | null = null;
  let point = start.next;
  while (point !== lowest) {
    if (point.y > lowest.y) {
      lowest = point;
      repeated = null;
    } else if (point.y === lowest.y && point.x <= lowest.x) {
      if (point.x < lowest.x) {
        repeated = null;
        lowest = point;
      } else if (point.next !== lowest && point.previous !== lowest) {
        repeated = point;
      }
    }
    point = point.next;
  }
  if (repeated !== null) {
    while (repeated !== point) {
      if (!firstIsBottom(point, repeated)) lowest = repeated;
      repeated = repeated.next;
      while (!atPoint(repeated, lowest)) {
        repeated = repeated.next;
      }
    }
  }
  return lowest;
}

function lowerRing(first: PixelRing, second: PixelRing): PixelRing {
  first.bottomPoint ??= bottomPointOf(first.points!);
  second.bottomPoint ??= bottomPointOf(second.points!);
  const point1 = first.bottomPoint;
  const point2 = second.bottomPoint;
  if (point1.y !== point2.y) return point1.y > point2.y ? first : second;
  if (point1.x !== point2.x) return point1.x < point2.x ? first : second;
  if (point1.next === point1) return second;
  if (point2.next === point2) return first;
  return firstIsBottom(point1, point2) ? first : second;
}

function isBelow(ring: PixelRing, ancestor: PixelRing): boolean {
  for (let parent = ring.parent; parent !== null; parent = parent.parent) {
    if (parent === ancestor) return true;
  }
  return false;
}

function comparePixels(left: PixelPoint, right: PixelPoint): number {
  return left.y === right.y ? left.x - right.x : right.y - left.y;
}

/** All rings of one polygon operation, with the pixels where edges end or cross. */
export class RingStore {
  readonly rings: PixelRing[] = [];
  readonly points: RingPoint[] = [];
  /** The rings without a parent; a slot of a removed ring is reused. */
  readonly children: (PixelRing | null)[] = [];
  /** Sorted from the bottom to the top, then from left to right. */
  hotPixels: PixelPoint[] = [];
  currentHotPixel = 0;

  sortHotPixels(): void {
    this.hotPixels.sort(comparePixels);
    this.hotPixels = this.hotPixels.filter((pixel, index, all) => index === 0 || !atPoint(pixel, all[index - 1]!));
  }

  moveToRow(y: number): void {
    while (this.currentHotPixel < this.hotPixels.length && this.hotPixels[this.currentHotPixel]!.y > y) {
      this.currentHotPixel++;
    }
  }

  createRing(): PixelRing {
    const ring: PixelRing = {
      index: this.rings.length,
      points: null,
      bottomPoint: null,
      parent: null,
      children: [],
      area: 0,
      size: 0,
      box: { left: 0, top: 0, right: 0, bottom: 0 },
      corrected: false,
    };
    this.rings.push(ring);
    return ring;
  }

  childrenOf(ring: PixelRing | null): (PixelRing | null)[] {
    return ring === null ? this.children : ring.children;
  }

  assignChild(ring: PixelRing, parent: PixelRing | null): void {
    const children = this.childrenOf(parent);
    const slot = children.indexOf(null);
    if (slot < 0) {
      children.push(ring);
    } else {
      children[slot] = ring;
    }
    ring.parent = parent;
  }

  detachChild(ring: PixelRing): void {
    const children = this.childrenOf(ring.parent);
    const slot = children.indexOf(ring);
    if (slot >= 0) children[slot] = null;
  }

  reassignChild(ring: PixelRing, parent: PixelRing | null): void {
    this.detachChild(ring);
    this.assignChild(ring, parent);
  }

  /** Forgets a ring, but not the rings inside of it. */
  removeRing(ring: PixelRing): void {
    this.detachChild(ring);
    ring.points = null;
    ring.bottomPoint = null;
    ring.children = [];
    ring.corrected = false;
    ring.area = 0;
    ring.size = 0;
  }

  removeRingAndPoints(ring: PixelRing): void {
    const start = ring.points;
    this.removeRing(ring);
    let point = start;
    while (point !== null) {
      point.ring = null;
      point = point.next === start ? null : point.next;
    }
  }

  /** The rings inside of `removed` move to `ring`. */
  replaceRing(ring: PixelRing | null, removed: PixelRing): void {
    for (const child of removed.children) {
      if (child !== null) this.assignChild(child, ring);
    }
    this.detachChild(removed);
    removed.points = null;
    removed.children = [];
    removed.area = 0;
    removed.size = 0;
  }

  /** Adds a point to the open end of the ring that belongs to the bound. */
  private extend(bound: Bound, pixel: PixelPoint): void {
    const ring = bound.ring!;
    const front = ring.points!;
    if (atPoint(pixel, bound.isLeft ? front : front.previous)) return;
    const point: RingPoint = { x: pixel.x, y: pixel.y, ring, next: front, previous: front.previous };
    front.previous.next = point;
    front.previous = point;
    this.points.push(point);
    if (bound.isLeft) ring.points = point;
  }

  /** Adds the pixels that the current edge of the bound passes on its way to `end`. */
  addHotPixels(bound: Bound, end: PixelPoint): void {
    const start = bound.lastPoint;
    if (atPoint(end, start)) return;
    const pixels = this.hotPixels;
    const edge = bound.edges[bound.current]!;
    let index = this.currentHotPixel;
    while (index > 0 && (index === pixels.length || pixels[index]!.y <= start.y)) {
      index--;
    }
    const toTheLeft = start.x > end.x;
    while (index < pixels.length) {
      const y = pixels[index]!.y;
      if (y > start.y) {
        index++;
        continue;
      }
      if (y < end.y) break;
      const first = index;
      while (index < pixels.length && pixels[index]!.y === y) {
        index++;
      }
      const minimum = Math.max(edgeMinimumX(edge, y), toTheLeft ? end.x : start.x);
      const maximum = Math.min(edgeMaximumX(edge, y), toTheLeft ? start.x : end.x);
      for (let step = 0; step < index - first; step++) {
        const pixel = pixels[toTheLeft ? index - 1 - step : first + step]!;
        if (toTheLeft ? pixel.x < minimum : pixel.x > maximum) break;
        if (pixel.x >= minimum && pixel.x <= maximum && (y !== end.y || pixel.x !== end.x)) this.extend(bound, pixel);
      }
    }
    bound.lastPoint = end;
  }

  private startRing(bound: Bound, bounds: readonly (Bound | null)[], pixel: PixelPoint): void {
    const ring = this.createRing();
    const point = { x: pixel.x, y: pixel.y, ring } as RingPoint;
    point.next = point;
    point.previous = point;
    this.points.push(point);
    ring.points = point;
    bound.ring = ring;
    bound.lastPoint = pixel;
    // The nearest ring to the left with an odd number of bounds contains the new one.
    let container: Bound | null = null;
    for (let index = bounds.indexOf(bound) - 1; index >= 0; index--) {
      const other = bounds[index]!;
      if (other !== null && other.ring !== null) {
        if (container === null) {
          container = other;
        } else if (container.ring === other.ring) {
          container = null;
        }
      }
    }
    ring.parent = container === null ? null : container.ring;
    this.childrenOf(ring.parent).push(ring);
  }

  addToRing(bound: Bound, pixel: PixelPoint): void {
    this.addHotPixels(bound, pixel);
    this.extend(bound, pixel);
  }

  addPoint(bound: Bound, bounds: readonly (Bound | null)[], pixel: PixelPoint): void {
    if (bound.ring === null) {
      this.startRing(bound, bounds, pixel);
    } else {
      this.addToRing(bound, pixel);
    }
  }

  addMinimum(first: Bound, second: Bound, bounds: readonly (Bound | null)[], pixel: PixelPoint): void {
    const secondEdge = second.edges[second.current]!;
    const firstIsLeft = isHorizontal(secondEdge) || first.edges[first.current]!.slope > secondEdge.slope;
    const left = firstIsLeft ? first : second;
    const right = firstIsLeft ? second : first;
    this.addPoint(left, bounds, pixel);
    right.lastPoint = pixel;
    right.ring = left.ring;
    left.isLeft = true;
    right.isLeft = false;
  }

  addMaximum(first: Bound, second: Bound, bounds: readonly (Bound | null)[], pixel: PixelPoint): void {
    this.addHotPixels(second, pixel);
    this.addPoint(first, bounds, pixel);
    if (first.ring === second.ring) {
      first.ring = null;
      second.ring = null;
    } else if (first.ring!.index < second.ring!.index) {
      this.joinRings(first, second, bounds);
    } else {
      this.joinRings(second, first, bounds);
    }
  }

  /** Connects two open rings that meet at a local maximum. */
  private joinRings(first: Bound, second: Bound, bounds: readonly (Bound | null)[]): void {
    const ring1 = first.ring!;
    const ring2 = second.ring!;
    const keepFirst = !isBelow(ring1, ring2) && (isBelow(ring2, ring1) || lowerRing(ring1, ring2) === ring1);
    const kept = keepFirst ? first : second;
    const removed = keepFirst ? second : first;
    const keptRing = kept.ring!;
    const removedRing = removed.ring!;
    const left1 = keptRing.points!;
    const right1 = left1.previous;
    const left2 = removedRing.points!;
    const right2 = left2.previous;
    if (kept.isLeft === removed.isLeft) {
      reversePoints(left2);
      left2.next = left1;
      left1.previous = left2;
      right1.next = right2;
      right2.previous = right1;
      if (kept.isLeft) keptRing.points = right2;
    } else {
      right2.next = left1;
      left1.previous = right2;
      left2.previous = right1;
      right1.next = left2;
      if (kept.isLeft) keptRing.points = left2;
    }
    keptRing.bottomPoint = null;
    removedRing.bottomPoint = null;
    const sameKind = ringDepth(keptRing) % 2 === ringDepth(removedRing) % 2;
    this.replaceRing(sameKind ? keptRing : keptRing.parent, removedRing);
    claimPoints(keptRing);
    kept.ring = null;
    removed.ring = null;
    for (const bound of bounds) {
      if (bound !== null && bound.ring === removedRing) {
        bound.ring = keptRing;
        bound.isLeft = kept.isLeft;
        break;
      }
    }
  }
}

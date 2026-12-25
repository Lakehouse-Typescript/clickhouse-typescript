/**
 * Repairs the rings of a polygon sweep: shared edges are removed, rings are split where they touch themselves,
 * every hole gets its outer ring, and chains of rings that enclose an area are joined.
 *
 * Follows mapbox/wagyu (Boost Software License 1.0), see geo-mvt-rings.ts.
 */

import { ClickHouseError } from '../../error-definitions.js';
import {
  almostEqual,
  atLeast,
  atPoint,
  claimPoints,
  isHole,
  reversePoints,
  ringDepth,
  signedArea,
  updateRing,
  type PixelPoint,
  type PixelRing,
  type RingPoint,
  type RingStore,
} from './geo-mvt-rings.js';

/** A point of one ring and the point of another ring in the same place. */
interface Contact {
  readonly own: RingPoint;
  readonly other: RingPoint;
}

type Contacts = Map<PixelRing, Contact[]>;

type Side = 'inside' | 'outside' | 'on';

function isZero(area: number): boolean {
  return almostEqual(area, 0);
}

/** Calls the function for every run of points in the same place; the points must be sorted. */
function forRepeatedPoints(points: readonly RingPoint[], visit: (repeated: readonly RingPoint[]) => void): void {
  for (let start = 0; start < points.length; ) {
    let end = start + 1;
    while (end < points.length && atPoint(points[start]!, points[end]!)) {
      end++;
    }
    if (end - start > 1) visit(points.slice(start, end));
    start = end;
  }
}

function correctOrientations(store: RingStore): void {
  for (const ring of store.rings) {
    if (ring.points === null) continue;
    updateRing(ring);
    if (ring.size < 3) {
      store.removeRingAndPoints(ring);
    } else if ((ringDepth(ring) % 2 === 1) !== isHole(ring)) {
      reversePoints(ring.points);
      updateRing(ring);
    }
  }
}

/** Splits a ring that visits a place twice; returns the smaller part as a new ring. */
function splitRing(first: RingPoint, second: RingPoint, store: RingStore): PixelRing | null {
  const ring = first.ring;
  if (ring === null || ring !== second.ring) return null;
  const beforeFirst = first.previous;
  const beforeSecond = second.previous;
  first.previous = beforeSecond;
  beforeSecond.next = first;
  second.previous = beforeFirst;
  beforeFirst.next = second;
  const firstIsLarger = Math.abs(signedArea(first)) > Math.abs(signedArea(second));
  const created = store.createRing();
  ring.points = firstIsLarger ? first : second;
  created.points = firstIsLarger ? second : first;
  updateRing(ring);
  updateRing(created);
  claimPoints(created);
  return created;
}

/** Two stretches of rings that run along each other in opposite directions. */
interface SharedPath {
  readonly start1: RingPoint;
  readonly end1: RingPoint;
  readonly start2: RingPoint;
  readonly end2: RingPoint;
}

type Direction = 'next' | 'previous';
type Reach = readonly [start: RingPoint, end: RingPoint];

/** Walks over points in the same place until it meets the other end or comes back to its origin. */
function skipUntil(start: RingPoint, direction: Direction, other: RingPoint, origin: RingPoint): RingPoint {
  let point = start;
  while (point !== other && atPoint(point[direction], start)) {
    point = point[direction];
    if (point === origin) break;
  }
  return point;
}

function lastRepeated(point: RingPoint, direction: Direction, limit: RingPoint): RingPoint {
  let last = point;
  while (last !== limit && atPoint(last[direction], last)) {
    last = last[direction];
  }
  return last;
}

/** Follows one ring backwards and the other one forwards as long as they stay together. */
function commonReach(backwards: RingPoint, forwards: RingPoint, known: Reach | null): Reach {
  let back = backwards;
  let ahead = forwards;
  let reach: Reach | undefined;
  for (let isFirst = true; reach === undefined; isFirst = false) {
    back = skipUntil(back, 'previous', ahead, backwards);
    ahead = back === ahead ? ahead : skipUntil(ahead, 'next', back, forwards);
    if (back === ahead) {
      reach = [back, ahead];
    } else if (!isFirst && (back === backwards || ahead === forwards)) {
      reach = [back.next, ahead.previous];
    } else if (!isFirst && known !== null && (back === known[1] || ahead === known[0])) {
      reach = [back, ahead];
    } else {
      back = back.previous;
      ahead = ahead.next;
      if (!atPoint(back, ahead)) reach = [back.next, ahead.previous];
    }
  }
  return backwards.ring === forwards.ring
    ? reach
    : [lastRepeated(reach[0], 'next', backwards), lastRepeated(reach[1], 'previous', forwards)];
}

function sharedPath(first: RingPoint, second: RingPoint): SharedPath {
  const [start1, end2] = commonReach(first, second, null);
  const [start2, end1] = commonReach(second, first, [start1, end2]);
  return { start1, end1, start2, end2 };
}

function dropPoints(start: RingPoint, end: RingPoint): void {
  let point = start;
  do {
    point.ring = null;
    point = point.next;
  } while (point !== end);
}

function connect(from: RingPoint, to: RingPoint): void {
  from.next = to;
  to.previous = from;
}

/** Removes the shared path; what remains are no, one or two lists of points. */
function removeSharedPath({ start1, end1, start2, end2 }: SharedPath): RingPoint[] {
  const spikeAtStart = start1 === end2;
  const spikeAtEnd = start2 === end1;
  if (spikeAtStart && spikeAtEnd) {
    dropPoints(start1, start1);
    return [];
  }
  const before1 = start1.previous;
  const before2 = start2.previous;
  if (spikeAtStart) {
    dropPoints(start2, end1);
    connect(before2, end1);
    return [end1];
  }
  if (spikeAtEnd) {
    dropPoints(start1, end2);
    connect(before1, end2);
    return [end2];
  }
  dropPoints(start1, end1);
  dropPoints(start2, end2);
  if (start1 === end1 && start2 === end2) return [];
  if (start1 === end1) {
    connect(before2, end2);
    return [end2];
  }
  if (start2 === end2) {
    connect(before1, end1);
    return [end1];
  }
  connect(before1, end2);
  connect(before2, end1);
  return [end1, end2];
}

/** Removes the neighbour of a point in the same place from the ring. */
function dropRepeated(kept: RingPoint, dropped: RingPoint): void {
  if (kept.next === dropped) {
    connect(kept, dropped.next);
  } else {
    connect(dropped.previous, kept);
  }
  dropped.ring = null;
  const ring = kept.ring!;
  if (ring.points === dropped) ring.points = kept;
}

/** Removes repeated points around both points; false when there is nothing left to do for this pair. */
function dropRepeatedPoints(first: RingPoint, second: RingPoint, store: RingStore): boolean {
  if (first.ring === second.ring && (first.next === second || second.next === first)) {
    dropRepeated(first, second);
    return false;
  }
  for (const point of [first, second]) {
    if (point.ring === null) return false;
    while (point.next !== point && atPoint(point.next, point)) {
      dropRepeated(point, point.next);
    }
    while (point.previous !== point && atPoint(point.previous, point)) {
      dropRepeated(point, point.previous);
    }
    if (point.next === point) {
      store.removeRingAndPoints(point.ring);
      return false;
    }
  }
  return first.ring !== null;
}

/** Whether something changed: then the first point has to be compared with all others again. */
function removeSharedEdges(first: RingPoint, second: RingPoint, store: RingStore): boolean {
  if (!dropRepeatedPoints(first, second, store)) return true;
  const ring = first.ring!;
  const other = second.ring!;
  if (!atPoint(first.next, second.previous) && !atPoint(second.next, first.previous)) {
    return splitRing(first, second, store) !== null;
  }
  const firstIsLarger = Math.abs(ring.area) > Math.abs(other.area);
  const [rest, more] = removeSharedPath(sharedPath(first, second));
  if (ring === other) {
    if (rest === undefined) {
      store.removeRing(ring);
      return true;
    }
    if (more !== undefined) {
      const created = store.createRing();
      created.points = more;
      updateRing(created);
      claimPoints(created);
    }
    ring.points = rest;
    updateRing(ring);
    return true;
  }
  if (rest === undefined) {
    store.removeRing(ring);
    store.removeRing(other);
    return true;
  }
  const merged = firstIsLarger ? ring : other;
  merged.points = rest;
  claimPoints(merged);
  updateRing(merged);
  if (merged.size < 3) store.removeRingAndPoints(merged);
  store.removeRing(firstIsLarger ? other : ring);
  return true;
}

function correctSharedEdges(store: RingStore): void {
  forRepeatedPoints(store.points, (repeated) => {
    for (const first of repeated) {
      for (let index = 0; index < repeated.length && first.ring !== null; ) {
        const second = repeated[index]!;
        const changed = second.ring !== null && second !== first && removeSharedEdges(first, second, store);
        index = changed ? 0 : index + 1;
      }
    }
  });
}

function sortedRings(store: RingStore, order: 1 | -1): PixelRing[] {
  return store.rings
    .filter(({ points }) => points !== null)
    .sort((left, right) => order * (Math.abs(left.area) - Math.abs(right.area)));
}

/** Whether the point lies inside of the ring (crossings of a ray to the right). */
function sideOfRing(point: PixelPoint, start: RingPoint): Side {
  const { x, y } = point;
  let inside = false;
  let corner = start;
  do {
    const next = corner.next;
    const cornerAbove = corner.y < y;
    if (almostEqual(next.y, y)) {
      if (almostEqual(next.x, x) || (almostEqual(corner.y, y) && next.x > x === corner.x < x)) return 'on';
    }
    if (cornerAbove !== next.y < y) {
      const startsRight = atLeast(corner.x, x);
      if (startsRight && next.x > x) {
        inside = !inside;
      } else if (startsRight || next.x > x) {
        const turn = (corner.x - x) * (next.y - y) - (next.x - x) * (corner.y - y);
        if (isZero(turn)) return 'on';
        if (turn > 0 === next.y > corner.y) inside = !inside;
      }
    }
    corner = next;
  } while (corner !== start);
  return inside ? 'inside' : 'outside';
}

/** For rings that share all their points: tests the centre of a corner that belongs to the first ring. */
function sideOfCorner(start: RingPoint, other: RingPoint): Side {
  const { area } = start.ring!;
  let point = start;
  do {
    const { previous, next } = point;
    const turn = (point.x - previous.x) * (next.y - point.y) - (point.y - previous.y) * (next.x - point.x);
    if (turn < 0 ? area > 0 : turn > 0 && area < 0) {
      const centre = { x: (previous.x + point.x + next.x) / 3, y: (previous.y + point.y + next.y) / 3 };
      if (sideOfRing(centre, start) === 'inside') return sideOfRing(centre, other);
    }
    point = next;
  } while (point !== start);
  throw new ClickHouseError('STD_EXCEPTION', 'Could not find a point within the polygon to test');
}

function isInside(ring: PixelRing, container: PixelRing): boolean {
  const { box } = ring;
  const outer = container.box;
  if (box.left < outer.left || box.right > outer.right || box.top < outer.top || box.bottom > outer.bottom) return false;
  if (Math.abs(container.area) < Math.abs(ring.area)) return false;
  const start = ring.points!.next;
  const outerStart = container.points!.next;
  let point = start;
  do {
    const side = sideOfRing(point, outerStart);
    if (side !== 'on') return side === 'inside';
    point = point.next;
  } while (point !== start);
  return sideOfCorner(start, outerStart) === 'inside';
}

function moveChildren(ring: PixelRing, from: PixelRing | null, created: readonly PixelRing[], store: RingStore): void {
  for (const child of [...store.childrenOf(from)]) {
    if (child !== null && child !== ring && !created.includes(child) && isInside(child, ring)) {
      store.reassignChild(child, ring);
    }
  }
}

function placeInTree(ring: PixelRing, container: PixelRing, store: RingStore): boolean {
  for (const child of container.children) {
    if (child !== null && placeInTree(ring, child, store)) return true;
  }
  if (isHole(ring) !== isHole(container) && isInside(ring, container)) {
    store.assignChild(ring, container);
    return true;
  }
  return false;
}

function assignParents(original: PixelRing, parts: readonly PixelRing[], store: RingStore): void {
  const created = parts.filter((ring) => {
    if (isZero(ring.area)) {
      store.removeRingAndPoints(ring);
      return false;
    }
    return true;
  });
  created.sort((left, right) => Math.abs(right.area) - Math.abs(left.area));
  for (const [index, ring] of created.entries()) {
    const sameKind = isHole(ring) === isHole(original);
    let placed = false;
    if (created.length > 1) {
      for (const earlier of created.slice(0, index)) {
        if (!placed && earlier.parent === original.parent && isHole(earlier) === isHole(original)) {
          placed = placeInTree(ring, earlier, store);
        }
      }
      if (!placed && sameKind) {
        for (const child of [...original.children]) {
          if (!placed && child !== null && created.includes(child)) placed = placeInTree(ring, child, store);
        }
      }
    }
    if (placed) {
      moveChildren(ring, original, created, store);
    } else if (sameKind) {
      store.assignChild(ring, original.parent);
      moveChildren(ring, original, created, store);
    } else {
      store.assignChild(ring, original);
      moveChildren(ring, original.parent, created, store);
    }
  }
}

function comparePoints(left: PixelPoint, right: PixelPoint): number {
  return left.y === right.y ? left.x - right.x : right.y - left.y;
}

function correctSelfContacts(store: RingStore, withTree: boolean): boolean {
  let changed = false;
  for (const ring of sortedRings(store, 1)) {
    if (ring.points === null || ring.corrected) continue;
    const points: RingPoint[] = [];
    let point = ring.points;
    do {
      points.push(point);
      point = point.next;
    } while (point !== ring.points);
    points.sort(comparePoints);
    const created: PixelRing[] = [];
    forRepeatedPoints(points, (repeated) => {
      for (const [index, first] of repeated.entries()) {
        for (const second of repeated.slice(index + 1)) {
          const part = splitRing(first, second, store);
          if (part !== null) created.push(part);
        }
      }
    });
    if (created.length > 0) {
      if (withTree) assignParents(ring, created, store);
      changed = true;
    }
    ring.corrected = true;
  }
  return changed;
}

function correctTree(store: RingStore): void {
  const rings = sortedRings(store, -1);
  for (const [index, ring] of rings.entries()) {
    if (ring.size < 3 || isZero(ring.area)) {
      store.removeRingAndPoints(ring);
      continue;
    }
    ring.corrected = true;
    let parent: PixelRing | null = null;
    for (let other = index - 1; other >= 0 && parent === null; other--) {
      const candidate = rings[other]!;
      if (candidate.points !== null && isHole(candidate) !== isHole(ring) && isInside(ring, candidate)) parent = candidate;
    }
    if (parent === null && isHole(ring)) {
      throw new ClickHouseError('STD_EXCEPTION', 'Could not properly place hole to a parent.');
    }
    store.reassignChild(ring, parent);
  }
}

function contactsOf(contacts: Contacts, ring: PixelRing): Contact[] {
  let list = contacts.get(ring);
  if (list === undefined) {
    list = [];
    contacts.set(ring, list);
  }
  return list;
}

function isAround(parent: PixelRing | null, ring: PixelRing): boolean {
  return parent === ring || parent === ring.parent;
}

/** The contacts that lead from `ring` back to `origin` without passing the same place twice in a row. */
function findChain(
  contacts: Contacts,
  parent: PixelRing | null,
  origin: PixelRing,
  ring: PixelRing,
  visited: Set<PixelRing>,
  startPoint: PixelPoint,
  previousPoint: PixelPoint,
): Contact[] | null {
  const list = contactsOf(contacts, ring).filter(
    ({ own, other }) => own.ring === ring && other.ring !== null && (isHole(own.ring) || isHole(other.ring)),
  );
  contacts.set(ring, list);
  for (const contact of list) {
    const { other } = contact;
    if (other.ring === origin && isAround(parent, origin) && !atPoint(previousPoint, other) && !atPoint(startPoint, other)) {
      return [contact];
    }
  }
  visited.add(ring);
  for (const contact of list) {
    const next = contact.other.ring;
    if (
      next === null ||
      visited.has(next) ||
      !isAround(parent, next) ||
      isZero(next.area) ||
      atPoint(previousPoint, contact.other)
    ) {
      continue;
    }
    const rest = findChain(contacts, parent, origin, next, visited, startPoint, contact.other);
    if (rest !== null) return [contact, ...rest];
  }
  return null;
}

function swapNext(first: RingPoint, second: RingPoint): void {
  const afterFirst = first.next;
  const afterSecond = second.next;
  connect(first, afterSecond);
  connect(second, afterFirst);
}

function joinContact(contacts: Contacts, first: RingPoint, second: RingPoint, store: RingStore): void {
  const ring1 = first.ring!;
  const ring2 = second.ring!;
  if (ring1 === ring2 || (!isHole(ring1) && !isHole(ring2))) return;
  const firstIsOrigin = !isHole(ring1) || isHole(ring2);
  let origin = firstIsOrigin ? ring1 : ring2;
  const search = firstIsOrigin ? ring2 : ring1;
  let originPoint = firstIsOrigin ? first : second;
  let searchPoint = firstIsOrigin ? second : first;
  const parent = isHole(origin) ? origin.parent : origin;
  if (parent !== search.parent) return;
  const known = contactsOf(contacts, search).filter(({ own, other }) => own.ring !== null && other.ring !== null);
  contacts.set(search, known);
  let chain: Contact[] | null = null;
  const direct = known.find(({ other }) => other.ring === origin && !atPoint(originPoint, other));
  if (direct !== undefined) {
    chain = [direct];
  } else {
    const visited = new Set([search]);
    for (const contact of known) {
      const next = contact.other.ring!;
      if (next === search || atPoint(searchPoint, contact.other) || !isAround(parent, next) || isZero(next.area)) continue;
      const rest = findChain(contacts, parent, origin, next, visited, searchPoint, contact.other);
      if (rest !== null) {
        chain = [contact, ...rest];
        break;
      }
    }
  }
  if (chain === null) {
    contactsOf(contacts, origin).push({ own: originPoint, other: searchPoint });
    contactsOf(contacts, search).push({ own: searchPoint, other: originPoint });
    return;
  }
  // When the chain of holes runs through the outer ring, that one stays.
  const outer = parent === origin ? -1 : chain.findIndex(({ own }) => own.ring === parent);
  if (outer >= 0) {
    const { own, other } = chain[outer]!;
    chain[outer] = { own: originPoint, other: searchPoint };
    origin = parent!;
    originPoint = own;
    searchPoint = other;
  }
  const chained = chain.map(({ own }) => own.ring!);
  const originIsHole = isHole(origin);
  swapNext(originPoint, searchPoint);
  for (const { own, other } of chain) {
    swapNext(own, other);
  }
  const created = store.createRing();
  origin.corrected = false;
  const keepsFirst = originIsHole && signedArea(originPoint) < 0;
  origin.points = keepsFirst ? originPoint : searchPoint;
  created.points = keepsFirst ? searchPoint : originPoint;
  updateRing(origin);
  updateRing(created);
  claimPoints(origin);
  claimPoints(created);
  origin.bottomPoint = null;
  for (const ring of chained) {
    ring.bottomPoint = null;
    store.replaceRing(originIsHole ? origin : origin.parent, ring);
  }
  if (originIsHole) {
    store.assignChild(created, origin);
    moveChildren(created, parent, [], store);
  } else {
    store.assignChild(created, origin.parent);
    moveChildren(created, origin, [], store);
  }
  const moved: Contact[] = [];
  for (const ring of chained) {
    moved.push(...contactsOf(contacts, ring));
    contacts.delete(ring);
  }
  const remaining = contactsOf(contacts, origin);
  moved.push(...remaining.filter(({ own }) => own.ring !== origin));
  contacts.set(origin, remaining.filter(({ own, other }) => own.ring === origin && other.ring !== null && other.ring !== origin));
  for (const contact of moved) {
    const own = contact.own.ring;
    const other = contact.other.ring;
    if (own !== null && other !== null && own !== other && (isHole(own) || isHole(other))) {
      contactsOf(contacts, own).push(contact);
    }
  }
}

function correctChains(store: RingStore): void {
  const contacts: Contacts = new Map();
  forRepeatedPoints(store.points, (repeated) => {
    for (const [index, first] of repeated.entries()) {
      for (const second of repeated.slice(index + 1)) {
        if (first.ring !== null && second.ring !== null) joinContact(contacts, first, second, store);
      }
    }
  });
}

export function correctTopology(store: RingStore): void {
  store.points.sort((left, right) => comparePoints(left, right) || ringDepth(right.ring) - ringDepth(left.ring));
  correctOrientations(store);
  correctSharedEdges(store);
  correctSelfContacts(store, false);
  correctTree(store);
  do {
    correctChains(store);
  } while (correctSelfContacts(store, true));
}

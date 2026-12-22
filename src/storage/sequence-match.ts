import { sortSequenceEvents } from './sequence-sort.js';

export interface SequenceEvent {
  readonly timestamp: bigint;
  readonly conditions: bigint;
}

export interface SequenceState extends Record<string, unknown> {
  events: SequenceEvent[];
  sorted: boolean;
  conditionsMet: bigint;
  hasValue: boolean;
}

type Action =
  | { readonly kind: 'star' }
  | { readonly kind: 'any' }
  | { readonly kind: 'event'; readonly bit: bigint }
  | { readonly kind: 'time'; readonly operator: '<=' | '<' | '>=' | '>' | '=='; readonly seconds: bigint };

export interface SequencePattern {
  readonly actions: readonly Action[];
  readonly required: bigint;
  readonly hasTime: boolean;
}

const patterns = new Map<string, SequencePattern>();
const MAX_ITERATIONS = 1_000_000;
const MAX_EVENTS = 100_000_000;

export function parseSequencePattern(pattern: string, steps: number): SequencePattern {
  const key = steps + ':' + pattern;
  const cached = patterns.get(key);
  if (cached !== undefined) return cached;
  const actions: Action[] = [{ kind: 'star' }];
  let required = 0n;
  let hasTime = false;
  let offset = 0;
  while (offset < pattern.length) {
    if (pattern.startsWith('.*', offset)) {
      actions.push({ kind: 'star' });
      offset += 2;
    } else if (pattern[offset] === '.') {
      actions.push({ kind: 'any' });
      offset++;
    } else if (pattern.startsWith('(?', offset)) {
      const match = /^\(\?(?:t(<=|<|>=|>|==)(\d+)|(\d+))\)/.exec(pattern.slice(offset));
      if (match === null) throw new Error('Invalid sequence pattern at position ' + offset);
      const value = BigInt(match[2] ?? match[3]!);
      if (value > 0xffff_ffff_ffff_ffffn) throw new Error('Sequence pattern number is too large');
      if (match[1] !== undefined) {
        const previous = actions.at(-1)!.kind;
        if (previous !== 'event' && previous !== 'any' && previous !== 'star') {
          throw new Error('Temporal condition must follow an event condition');
        }
        actions.push({ kind: 'time', operator: match[1] as Extract<Action, { kind: 'time' }>['operator'], seconds: value });
        hasTime = true;
      } else {
        if (value === 0n || value > BigInt(steps)) throw new Error('Sequence event number is out of range');
        const bit = 1n << (value - 1n);
        required |= bit;
        actions.push({ kind: 'event', bit });
      }
      offset += match[0].length;
    } else throw new Error('Invalid sequence pattern at position ' + offset);
  }
  const result = { actions, required, hasTime };
  if (patterns.size >= 256) patterns.clear();
  patterns.set(key, result);
  return result;
}

export function emptySequence(): SequenceState {
  return { events: [], sorted: true, conditionsMet: 0n, hasValue: false };
}

export function addSequence(state: SequenceState, values: readonly unknown[]): void {
  state.hasValue = true;
  let conditions = 0n;
  for (let index = 1; index < values.length; index++) {
    const value = values[index];
    if (value !== null && value !== undefined && value !== false && value !== 0 && value !== 0n) {
      conditions |= 1n << BigInt(index - 1);
    }
  }
  if (conditions === 0n) return;
  state.events.push({ timestamp: BigInt(values[0] as number | bigint | boolean), conditions });
  state.sorted = false;
  state.conditionsMet |= conditions;
}

export function mergeSequence(left: SequenceState, right: SequenceState): SequenceState {
  return { events: [...left.events, ...right.events], sorted: right.events.length === 0 ? left.sorted : false,
    conditionsMet: left.conditionsMet | right.conditionsMet, hasValue: left.hasValue || right.hasValue };
}

function eventMatches(event: SequenceEvent, action: Action): boolean {
  return action.kind === 'any' || action.kind === 'event' && (event.conditions & action.bit) !== 0n;
}

function timeMatches(delta: bigint, action: Extract<Action, { kind: 'time' }>, scale: bigint): boolean {
  const bound = action.seconds * scale;
  switch (action.operator) {
    case '<=': return delta <= bound;
    case '<': return delta < bound;
    case '>=': return delta >= bound;
    case '>': return delta > bound;
    case '==': return delta === bound;
  }
}

function tooSlow(): never {
  throw new Error('Sequence pattern exceeds the maximum number of iterations');
}

function couldMatch(events: readonly SequenceEvent[], actions: readonly Action[]): boolean {
  let event = 0;
  let start = 0;
  let iterations = 0;
  const matchPart = (end: number): boolean => {
    let initial = event;
    let action = start;
    while (action < end && event < events.length) {
      const current = actions[action]!;
      if (eventMatches(events[event]!, current)) {
        event++;
        action++;
      } else {
        event = ++initial;
        action = start;
      }
      if (++iterations > MAX_ITERATIONS) tooSlow();
    }
    return action === end;
  };
  for (let action = 0; action < actions.length; action++) {
    const kind = actions[action]!.kind;
    if (kind !== 'event' && kind !== 'any') {
      if (!matchPart(action)) return false;
      start = action + 1;
    }
  }
  return matchPart(actions.length);
}

interface BacktrackPoint {
  readonly action: number;
  readonly event: number;
  readonly base: number;
}

function backtrack(
  events: readonly SequenceEvent[], actions: readonly Action[], scale: bigint, start: number, remember: boolean,
): { matched: boolean; next: number; best: bigint[] } {
  let event = start;
  let base = event;
  let action = 0;
  let iterations = 0;
  const stack: BacktrackPoint[] = [];
  const matchedActions: number[] = [];
  const matchedEvents: bigint[] = [];
  let best: bigint[] = [];
  const save = (): void => { stack.push({ action, event, base }); };
  const retry = (): boolean => {
    while (stack.length > 0) {
      const point = stack.pop()!;
      action = point.action;
      event = point.event + 1;
      base = point.base;
      if (remember) {
        while (matchedActions.length > 0 && matchedActions.at(-1)! >= action) {
          matchedActions.pop();
          matchedEvents.pop();
        }
      }
      if (event < events.length) return true;
    }
    return false;
  };
  while (action < actions.length && event < events.length) {
    const current = actions[action]!;
    if (current.kind === 'event') {
      if (eventMatches(events[event]!, current)) {
        if (remember) {
          matchedActions.push(action);
          matchedEvents.push(events[event]!.timestamp);
          if (matchedEvents.length > best.length) best = [...matchedEvents];
        }
        base = event;
        action++;
        event++;
      } else if (!retry()) break;
    } else if (current.kind === 'any') {
      base = event;
      action++;
      event++;
    } else if (current.kind === 'star') {
      save();
      base = event;
      action++;
    } else {
      const delta = events[event]!.timestamp - events[base]!.timestamp;
      if (timeMatches(delta, current, scale)) {
        save();
        base = event;
        action++;
      } else if (current.operator === '<=' || current.operator === '<') {
        if (!retry()) break;
      } else if (++event === events.length && !retry()) break;
    }
    if (++iterations > MAX_ITERATIONS) tooSlow();
  }
  while (action < actions.length) {
    const current = actions[action]!;
    if (current.kind === 'star' || current.kind === 'time' &&
        (current.operator === '<=' || current.operator === '<' || current.operator === '>=' && current.seconds === 0n)) action++;
    else break;
  }
  if (event === start) event++;
  return { matched: action === actions.length, next: event, best };
}

function matchWithoutTime(events: readonly SequenceEvent[], actions: readonly Action[]): boolean {
  let active = new Set<number>([0]);
  const close = (states: Set<number>): void => {
    for (const index of states) if (actions[index]?.kind === 'star') states.add(index + 1);
  };
  close(active);
  if (active.has(actions.length)) return true;
  for (const event of events) {
    const next = new Set<number>();
    for (const index of active) {
      const action = actions[index];
      if (action === undefined) continue;
      if (action.kind === 'star') next.add(index);
      else if (eventMatches(event, action)) next.add(index + 1);
    }
    close(next);
    if (next.has(actions.length)) return true;
    active = next;
    if (active.size === 0) return false;
  }
  return false;
}

export function sequenceResult(
  state: SequenceState, pattern: SequencePattern, kind: 'match' | 'count' | 'events', scale: bigint,
): boolean | bigint | bigint[] {
  if (kind !== 'events' && (state.conditionsMet & pattern.required) !== pattern.required) {
    return kind === 'match' ? false : 0n;
  }
  const events = state.sorted ? state.events : [...state.events];
  if (!state.sorted) sortSequenceEvents(events, (event) => event.timestamp);
  if (kind === 'match' && !pattern.hasTime) return matchWithoutTime(events, pattern.actions);
  if (kind === 'events') return backtrack(events, pattern.actions, scale, 0, true).best;
  if (!couldMatch(events, pattern.actions)) return kind === 'match' ? false : 0n;
  if (kind === 'match') return backtrack(events, pattern.actions, scale, 0, false).matched;
  let count = 0n;
  let position = 0;
  while (position < events.length) {
    const result = backtrack(events, pattern.actions, scale, position, false);
    if (!result.matched) break;
    count++;
    position = result.next;
  }
  return count;
}

export function sequencePayloadLength(header: Uint8Array, width: number): number {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (bytes.length !== 9 || bytes[0]! > 1) throw new Error('Invalid sequence state header');
  const count = bytes.readBigUInt64LE(1);
  if (count > BigInt(MAX_EVENTS)) throw new Error('Oversized sequence state');
  return Number(count) * (width + 8);
}

export function sequenceStateLength(data: Uint8Array, offset: number, width: number): number {
  if (offset < 0 || offset + 9 > data.length) throw new Error('Invalid sequence state header');
  const length = 9 + sequencePayloadLength(data.subarray(offset, offset + 9), width);
  if (offset + length > data.length) throw new Error('Incomplete sequence state');
  return length;
}

export function encodeSequence(state: SequenceState, width: number): Buffer {
  if (state.events.length > MAX_EVENTS) throw new Error('Oversized sequence state');
  const bytes = Buffer.allocUnsafe(9 + state.events.length * (width + 8));
  bytes[0] = Number(state.sorted);
  bytes.writeBigUInt64LE(BigInt(state.events.length), 1);
  let offset = 9;
  for (const event of state.events) {
    let timestamp = BigInt.asUintN(width * 8, event.timestamp);
    for (let index = 0; index < width; index++) { bytes[offset++] = Number(timestamp & 255n); timestamp >>= 8n; }
    bytes.writeBigUInt64LE(event.conditions, offset);
    offset += 8;
  }
  return bytes;
}

export function decodeSequence(data: Uint8Array, offset: number, width: number, signed: boolean): SequenceState {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  sequenceStateLength(bytes, offset, width);
  const count = Number(bytes.readBigUInt64LE(offset + 1));
  const state: SequenceState = { events: [], sorted: bytes[offset] === 1, conditionsMet: 0xffff_ffffn, hasValue: true };
  offset += 9;
  for (let index = 0; index < count; index++) {
    let timestamp = 0n;
    for (let byte = width - 1; byte >= 0; byte--) timestamp = (timestamp << 8n) | BigInt(bytes[offset + byte]!);
    if (signed) timestamp = BigInt.asIntN(width * 8, timestamp);
    offset += width;
    const conditions = bytes.readBigUInt64LE(offset);
    offset += 8;
    state.events.push({ timestamp, conditions });
  }
  return state;
}

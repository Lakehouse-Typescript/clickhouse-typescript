import type { AggregateFunctionParameter } from './aggregate-parameters.js';

interface FunnelEvent {
  readonly timestamp: bigint;
  readonly event: number;
  readonly id: bigint;
}

export interface WindowFunnelState extends Record<string, unknown> {
  events: FunnelEvent[];
  sorted: boolean;
  nextId: bigint;
  hasValue: boolean;
}

function options(parameters: readonly AggregateFunctionParameter[] | undefined) {
  const modes = new Set(parameters?.slice(1));
  return {
    window: BigInt.asUintN(64, parameters?.[0] as bigint),
    once: modes.has('strict_once'),
    order: modes.has('strict_order'),
    deduplicate: modes.has('strict_deduplication'),
    increase: modes.has('strict_increase'),
    reentry: modes.has('allow_reentry'),
  };
}

export function emptyWindowFunnel(): WindowFunnelState {
  return { events: [], sorted: true, nextId: 1n, hasValue: false };
}

function compareEvents(a: FunnelEvent, b: FunnelEvent, once: boolean): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  if (a.event !== b.event) return a.event - b.event;
  return !once || a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

export function addWindowFunnel(
  state: WindowFunnelState, values: readonly unknown[], parameters: readonly AggregateFunctionParameter[] | undefined,
): void {
  const config = options(parameters);
  state.hasValue = true;
  const timestamp = BigInt(values[0] as number | bigint | boolean);
  let matched = false;
  const add = (event: number): void => {
    const current = { timestamp, event, id: state.nextId };
    const previous = state.events.at(-1);
    if (state.sorted && previous !== undefined) state.sorted = compareEvents(previous, current, config.once) <= 0;
    state.events.push(current);
  };
  for (let index = values.length - 1; index > 0; index--) {
    if (values[index] !== 0 && values[index] !== 0n && values[index] !== false && values[index] != null) {
      add(index);
      matched = true;
    }
  }
  if (config.order && !matched) add(0);
  if (config.once) state.nextId = BigInt.asUintN(64, state.nextId + 1n);
}

export function mergeWindowFunnel(
  left: WindowFunnelState, right: WindowFunnelState, parameters: readonly AggregateFunctionParameter[] | undefined,
): WindowFunnelState {
  if (right.events.length === 0) return { ...left, events: [...left.events], hasValue: left.hasValue || right.hasValue };
  const { once } = options(parameters);
  let nextId = left.nextId;
  const events = [...left.events];
  for (const event of right.events) {
    if (!once) { events.push(event); continue; }
    const id = BigInt.asUintN(64, event.id + left.nextId);
    events.push({ ...event, id });
    if (id >= nextId) nextId = BigInt.asUintN(64, id + 1n);
  }
  events.sort((a, b) => compareEvents(a, b, once));
  return { events, sorted: true, nextId, hasValue: left.hasValue || right.hasValue };
}

interface Match {
  readonly first: bigint;
  readonly last: bigint;
  readonly ids: readonly bigint[];
}

export function windowFunnelLevel(
  state: WindowFunnelState, steps: number, parameters: readonly AggregateFunctionParameter[] | undefined,
): number {
  if (state.events.length === 0) return 0;
  const config = options(parameters);
  if (!config.order && steps === 1) return 1;
  const events = state.sorted ? state.events : [...state.events].sort((a, b) => compareEvents(a, b, config.once));
  const matches: Match[][] = Array.from({ length: steps }, () => []);
  let firstEvent = false;
  const level = (): number => {
    for (let index = steps - 1; index >= 0; index--) if (matches[index]!.length > 0) return index + 1;
    return 0;
  };
  for (const current of events) {
    const index = current.event - 1;
    if (config.order && index < 0) {
      if (firstEvent) break;
      continue;
    }
    if (index === 0) {
      const match = { first: BigInt.asUintN(64, current.timestamp), last: BigInt.asUintN(64, current.timestamp), ids: [current.id] };
      if (config.once) matches[0]!.push(match);
      else matches[0] = [match];
      firstEvent = true;
      continue;
    }
    if (config.deduplicate && matches[index]!.length > 0) return level();
    if (config.order && firstEvent && matches[index - 1]!.length === 0) {
      if (config.reentry) continue;
      for (let i = 0; i < steps; i++) if (matches[i]!.length === 0) return i;
    }
    const previous = matches[index - 1]!;
    if (!config.once) {
      if (previous.length === 0) continue;
      const match = previous[0]!;
      if (current.timestamp > BigInt.asUintN(64, match.first + config.window) || config.increase && match.last >= current.timestamp) continue;
      matches[index] = [{ first: match.first, last: BigInt.asUintN(64, current.timestamp), ids: [] }];
    } else {
      for (let i = 0; i < previous.length;) {
        const match = previous[i]!;
        const inWindow = current.timestamp <= BigInt.asUintN(64, match.first + config.window);
        if (!inWindow && previous.length > 1) { previous.splice(i, 1); continue; }
        if (inWindow && !match.ids.includes(current.id) && (!config.increase || match.last < current.timestamp)) {
          matches[index]!.push({ first: match.first, last: BigInt.asUintN(64, current.timestamp), ids: [...match.ids, current.id] });
        }
        i++;
      }
    }
    if (index + 1 === steps && matches[index]!.length > 0) return steps;
  }
  return level();
}

export function windowFunnelStateLength(
  bytes: Uint8Array, offset: number, width: number, once: boolean,
): number {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (offset < 0 || offset + 9 > data.length) throw new Error('Invalid windowFunnel state header');
  const length = 9 + windowFunnelPayloadLength(data.subarray(offset, offset + 9), width, once);
  if (offset + length > data.length) throw new Error('Incomplete windowFunnel state');
  return length;
}

export function windowFunnelPayloadLength(header: Uint8Array, width: number, once: boolean): number {
  const data = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (data.length !== 9 || data[0]! > 1) throw new Error('Invalid windowFunnel state header');
  const count = data.readBigUInt64LE(1);
  if (count > 100_000_000n) throw new Error('Oversized windowFunnel state');
  return Number(count) * (width + 1 + (once ? 8 : 0));
}

export function encodeWindowFunnel(state: WindowFunnelState, width: number, once: boolean): Buffer {
  if (state.events.length > 100_000_000) throw new Error('Oversized windowFunnel state');
  const bytes = Buffer.allocUnsafe(9 + state.events.length * (width + 1 + (once ? 8 : 0)));
  bytes[0] = Number(state.sorted);
  bytes.writeBigUInt64LE(BigInt(state.events.length), 1);
  let offset = 9;
  for (const event of state.events) {
    let value = event.timestamp;
    for (let i = 0; i < width; i++) { bytes[offset++] = Number(value & 255n); value >>= 8n; }
    bytes[offset++] = event.event;
    if (once) { bytes.writeBigUInt64LE(event.id, offset); offset += 8; }
  }
  return bytes;
}

export function decodeWindowFunnel(
  bytes: Uint8Array, offset: number, width: number, once: boolean, order: boolean, steps: number,
): WindowFunnelState {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  windowFunnelStateLength(data, offset, width, once);
  const state = emptyWindowFunnel();
  state.sorted = data[offset] === 1;
  const count = Number(data.readBigUInt64LE(offset + 1));
  state.hasValue = count > 0;
  offset += 9;
  for (let i = 0; i < count; i++) {
    let timestamp = 0n;
    for (let j = width - 1; j >= 0; j--) timestamp = (timestamp << 8n) | BigInt(data[offset + j]!);
    offset += width;
    const event = data[offset++]!;
    if (event > steps || event === 0 && !order) throw new Error('Invalid windowFunnel event');
    const id = once ? data.readBigUInt64LE(offset) : 0n;
    if (once) {
      offset += 8;
      if (id >= state.nextId) state.nextId = BigInt.asUintN(64, id + 1n);
    }
    state.events.push({ timestamp, event, id });
  }
  return state;
}

export function windowFunnelModes(parameters: readonly AggregateFunctionParameter[] | undefined) {
  const modes = new Set(parameters?.slice(1));
  return { once: modes.has('strict_once'), order: modes.has('strict_order') };
}

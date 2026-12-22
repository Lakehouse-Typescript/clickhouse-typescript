import { decodeNativeValue, encodeNativeValue } from './codec.js';
import { type ColumnValue, type TimeSeriesSamplesLayout } from './types.js';

const MAX_SAMPLES = 0x00ff_ffff;
type Timestamp = number | bigint;
interface Sample { timestamp: Timestamp; value: number }

export interface TimeSeriesSamplesState extends Record<string, unknown> {
  samples: Map<bigint, Sample>;
}

export function emptyTimeSeriesSamples(): TimeSeriesSamplesState {
  return { samples: new Map() };
}

function addSample(state: TimeSeriesSamplesState, timestamp: Timestamp, value: number, layout: TimeSeriesSamplesLayout): void {
  if (layout.valueWidth === 4) value = Math.fround(value);
  const key = BigInt(timestamp);
  const previous = state.samples.get(key);
  if (previous !== undefined) {
    const current = previous.value;
    previous.value = Number.isNaN(current) ? value : Number.isNaN(value) ? current : current < value ? value : current;
    return;
  }
  if (layout.lastTwo && state.samples.size === 2) {
    let oldest: bigint | undefined;
    for (const time of state.samples.keys()) if (oldest === undefined || time < oldest) oldest = time;
    if (key < oldest!) return;
    state.samples.delete(oldest!);
  }
  if (state.samples.size >= MAX_SAMPLES) throw new Error('Oversized time series state');
  state.samples.set(key, { timestamp, value });
}

export function addTimeSeriesSamples(
  state: TimeSeriesSamplesState, values: readonly unknown[], layout: TimeSeriesSamplesLayout,
): void {
  if (values.some((value) => value == null)) return;
  const add = (timestamp: unknown, value: unknown): void => {
    if (typeof timestamp !== 'number' && typeof timestamp !== 'bigint' || typeof value !== 'number') {
      throw new Error('Invalid time series sample');
    }
    addSample(state, timestamp, value, layout);
  };
  if (layout.mode === 'pairs') {
    if (!Array.isArray(values[0])) throw new Error('Expected time series tuple array');
    for (const pair of values[0]) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Invalid time series tuple');
      add(pair[0], pair[1]);
    }
  } else if (layout.mode === 'arrays') {
    const [timestamps, samples] = values;
    if (!Array.isArray(timestamps) || !Array.isArray(samples) || timestamps.length !== samples.length) {
      throw new Error('Time series arrays must have equal lengths');
    }
    for (let index = 0; index < timestamps.length; index++) add(timestamps[index], samples[index]);
  } else add(values[0], values[1]);
}

export function mergeTimeSeriesSamples(
  left: TimeSeriesSamplesState, right: TimeSeriesSamplesState, layout: TimeSeriesSamplesLayout,
): TimeSeriesSamplesState {
  const result = emptyTimeSeriesSamples();
  for (const state of [left, right]) for (const { timestamp, value } of state.samples.values()) {
    addSample(result, timestamp, value, layout);
  }
  return result;
}

function sortedSamples(state: TimeSeriesSamplesState, lastTwo: boolean): Sample[] {
  return [...state.samples.entries()].sort(([a], [b]) => a < b ? lastTwo ? 1 : -1 : a > b ? lastTwo ? -1 : 1 : 0)
    .map(([, sample]) => sample);
}

export function timeSeriesSamplesValue(state: TimeSeriesSamplesState, layout: TimeSeriesSamplesLayout): ColumnValue {
  return sortedSamples(state, layout.lastTwo).map(({ timestamp, value }) => [timestamp, value]);
}

export function encodeTimeSeriesSamples(state: TimeSeriesSamplesState, layout: TimeSeriesSamplesLayout): Buffer {
  const samples = sortedSamples(state, layout.lastTwo);
  const header = Buffer.alloc(layout.lastTwo ? 4 : 10);
  header.writeUInt16LE(1);
  if (layout.lastTwo) header.writeUInt16LE(samples.length, 2);
  else header.writeBigUInt64LE(BigInt(samples.length), 2);
  return Buffer.concat([header, ...samples.map(({ timestamp }) => encodeNativeValue(layout.timestampType, timestamp)),
    ...samples.map(({ value }) => encodeNativeValue(layout.valueType, value))]);
}

export function timeSeriesSamplesPayloadLength(header: Uint8Array, layout: Pick<TimeSeriesSamplesLayout,
  'lastTwo' | 'timestampWidth' | 'valueWidth'>): number {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (bytes.length < (layout.lastTwo ? 4 : 10) || bytes.readUInt16LE() !== 1) throw new Error('Invalid time series state header');
  const count = layout.lastTwo ? BigInt(bytes.readUInt16LE(2)) : bytes.readBigUInt64LE(2);
  if (count > BigInt(layout.lastTwo ? 2 : MAX_SAMPLES)) throw new Error('Oversized time series state');
  return Number(count) * (layout.timestampWidth + layout.valueWidth);
}

export function decodeTimeSeriesSamples(bytes: Buffer, layout: TimeSeriesSamplesLayout): TimeSeriesSamplesState {
  const headerSize = layout.lastTwo ? 4 : 10;
  const length = timeSeriesSamplesPayloadLength(bytes.subarray(0, headerSize), layout);
  if (bytes.length !== headerSize + length) throw new Error('Invalid time series state size');
  const count = length / (layout.timestampWidth + layout.valueWidth);
  const state = emptyTimeSeriesSamples();
  let previous: bigint | undefined;
  for (let index = 0; index < count; index++) {
    const timestamp = decodeNativeValue(layout.timestampType, bytes, headerSize + index * layout.timestampWidth).value as Timestamp;
    const value = decodeNativeValue(layout.valueType, bytes, headerSize + count * layout.timestampWidth + index * layout.valueWidth).value as number;
    const key = BigInt(timestamp);
    if (layout.lastTwo && previous !== undefined && key >= previous) throw new Error('Invalid time series timestamp order');
    previous = key;
    addSample(state, timestamp, value, layout);
  }
  return state;
}

export function timeSeriesSamplesStateLength(bytes: Uint8Array, offset: number, layout: TimeSeriesSamplesLayout): number {
  const headerSize = layout.lastTwo ? 4 : 10;
  const length = headerSize + timeSeriesSamplesPayloadLength(bytes.subarray(offset, offset + headerSize), layout);
  if (offset + length > bytes.length) throw new Error('Incomplete time series state');
  return length;
}

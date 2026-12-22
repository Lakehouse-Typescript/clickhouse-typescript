import { decodeNativeValue, encodeNativeValue } from './codec.js';
import { roundFloat32PreservingNaN } from './float-bits.js';
import { timeSeriesGridBucket } from './time-series-grid-geometry.js';
import { timeSeriesGridOrderValue } from './time-series-grid-order.js';
import { timeSeriesGridRegressionValue } from './time-series-grid-regression.js';
import { timeSeriesGridStatisticValue, type TimeSeriesGridSample as GridSample } from './time-series-grid-statistics.js';
import type { ColumnValue, TimeSeriesGridLayout } from './types.js';

type Timestamp = number | bigint;
interface GridBucket extends GridSample { count: bigint; previous?: GridSample; samples?: Map<bigint, GridSample> }
export interface TimeSeriesGridState extends Record<string, unknown> { buckets: Map<bigint, GridBucket>; phi?: number[] }

export function emptyTimeSeriesGrid(): TimeSeriesGridState { return { buckets: new Map() }; }

export function isInstantTimeSeriesGrid(layout: TimeSeriesGridLayout): boolean {
  return layout.operation === 'instantrate' || layout.operation === 'instantdelta';
}

function isExtrapolatedTimeSeriesGrid(layout: TimeSeriesGridLayout): boolean {
  return layout.operation === 'rate' || layout.operation === 'delta' || layout.operation === 'increase';
}

function isStatisticTimeSeriesGrid(layout: TimeSeriesGridLayout): boolean {
  return ['avg', 'changes', 'count', 'max', 'min', 'resets', 'stddev', 'stdvar', 'sum',
    'timestampofmax', 'timestampofmin'].includes(layout.operation);
}

function isSampleTimeSeriesGrid(layout: TimeSeriesGridLayout): boolean {
  return isExtrapolatedTimeSeriesGrid(layout) || ['deriv', 'linearregression', 'predictlinear', 'mad', 'quantile'].includes(layout.operation) || isStatisticTimeSeriesGrid(layout) &&
    layout.operation !== 'max' && layout.operation !== 'timestampofmax';
}

export function hasTimeSeriesGridExtraState(layout: TimeSeriesGridLayout): boolean { return layout.operation === 'quantile'; }

function samePhi(left: number, right: number): boolean {
  return left === right || Number.isNaN(left) && Number.isNaN(right);
}

function mergePhi(left: number[] | undefined, right: number[] | undefined): number[] | undefined {
  if (left === undefined || left.length === 0) return right?.slice();
  if (right === undefined || right.length === 0) return left.slice();
  if (left.length !== right.length || left.some((value, index) => !samePhi(value, right[index]!))) {
    throw new Error('Cannot merge time series quantiles with different phi values');
  }
  return left.slice();
}

function capturePhi(value: unknown, layout: TimeSeriesGridLayout): number[] {
  const values = Array.isArray(value) ? value : [value];
  if (Array.isArray(value) && value.length !== layout.grid.size ||
      !values.every((item) => typeof item === 'number' || typeof item === 'bigint' || typeof item === 'boolean')) {
    throw new Error('Time series quantile phi must be a number or have one value per grid point');
  }
  const numbers = values.map(Number);
  return numbers.every((item) => samePhi(item, numbers[0]!)) ? [numbers[0]!] : numbers;
}

export function timeSeriesGridEntryPrefixSize(layout: TimeSeriesGridLayout): number {
  return isInstantTimeSeriesGrid(layout) ? 10 : isSampleTimeSeriesGrid(layout) ? 16 : 0;
}

function greatestValue(left: number, right: number): number {
  return Number.isNaN(left) ? right : Number.isNaN(right) ? left : left < right ? right : left;
}

function addInstantSample(bucket: GridBucket, timestamp: Timestamp, value: number): void {
  if (timestamp > bucket.timestamp) {
    bucket.previous = { timestamp: bucket.timestamp, value: bucket.value };
    bucket.timestamp = timestamp;
    bucket.value = value;
  } else if (BigInt(timestamp) === BigInt(bucket.timestamp)) {
    bucket.value = greatestValue(bucket.value, value);
  } else if (bucket.previous === undefined || timestamp > bucket.previous.timestamp) {
    bucket.previous = { timestamp, value };
  } else if (BigInt(timestamp) === BigInt(bucket.previous.timestamp)) {
    bucket.previous.value = greatestValue(bucket.previous.value, value);
  }
}

function addBucket(state: TimeSeriesGridState, index: bigint, timestamp: Timestamp, value: number,
  count: bigint, layout: TimeSeriesGridLayout): void {
  const previous = state.buckets.get(index);
  if (isSampleTimeSeriesGrid(layout)) {
    const bucket = previous ?? { timestamp, value, count: 0n, samples: new Map<bigint, GridSample>() };
    if (previous === undefined) state.buckets.set(index, bucket);
    const key = BigInt(timestamp), sample = bucket.samples!.get(key);
    if (sample === undefined) bucket.samples!.set(key, { timestamp, value });
    else sample.value = greatestValue(sample.value, value);
    return;
  }
  if (previous === undefined) {
    state.buckets.set(index, { timestamp, value, count });
    return;
  }
  if (layout.operation === 'present') {
    previous.count = BigInt.asUintN(64, previous.count + count);
    return;
  }
  if (isInstantTimeSeriesGrid(layout)) {
    addInstantSample(previous, timestamp, value);
    return;
  }
  if (layout.operation === 'max' || layout.operation === 'timestampofmax') {
    if (BigInt(timestamp) === BigInt(previous.timestamp)) previous.value = greatestValue(previous.value, value);
    else if (Number.isNaN(previous.value) ? !Number.isNaN(value) || timestamp > previous.timestamp :
      !Number.isNaN(value) && (value > previous.value || value === previous.value && timestamp > previous.timestamp)) {
      previous.timestamp = timestamp;
      previous.value = value;
    }
    return;
  }
  const first = layout.operation === 'first' || layout.operation === 'timestampoffirst';
  if (first ? timestamp < previous.timestamp : timestamp > previous.timestamp) {
    previous.timestamp = timestamp;
    previous.value = value;
  } else if (timestamp === previous.timestamp || BigInt(timestamp) === BigInt(previous.timestamp)) {
    previous.value = greatestValue(previous.value, value);
  }
}

export function addTimeSeriesGrid(state: TimeSeriesGridState, values: readonly unknown[], layout: TimeSeriesGridLayout): void {
  if (values.some((value) => value == null)) return;
  if (hasTimeSeriesGridExtraState(layout)) {
    const phi = capturePhi(values.at(-1), layout);
    state.phi = mergePhi(state.phi, phi)!;
    values = values.slice(0, -1);
  }
  const add = (timestamp: unknown, value: unknown): void => {
    if ((typeof timestamp !== 'number' && typeof timestamp !== 'bigint') || typeof value !== 'number') {
      throw new Error('Invalid time series sample');
    }
    const index = timeSeriesGridBucket(layout.grid, BigInt(timestamp));
    if (index !== undefined) addBucket(state, index, timestamp, layout.valueWidth === 4 ? roundFloat32PreservingNaN(value) : value, 1n, layout);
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

export function mergeTimeSeriesGrid(left: TimeSeriesGridState, right: TimeSeriesGridState,
  layout: TimeSeriesGridLayout): TimeSeriesGridState {
  const result = emptyTimeSeriesGrid();
  if (hasTimeSeriesGridExtraState(layout)) {
    const phi = mergePhi(left.phi, right.phi);
    if (phi !== undefined) result.phi = phi;
  }
  for (const state of [left, right]) for (const [index, bucket] of state.buckets) {
    if (bucket.samples !== undefined) {
      for (const sample of bucket.samples.values()) addBucket(result, index, sample.timestamp, sample.value, 1n, layout);
      continue;
    }
    addBucket(result, index, bucket.timestamp, bucket.value, bucket.count, layout);
    if (bucket.previous !== undefined) addBucket(result, index, bucket.previous.timestamp, bucket.previous.value, 1n, layout);
  }
  return result;
}

interface WindowSummary { first: GridSample; last: GridSample; count: number; resets: number }

function extrapolatedGridValue(state: TimeSeriesGridState, layout: TimeSeriesGridLayout): ColumnValue {
  const { grid, operation } = layout;
  const counter = operation !== 'delta';
  const buckets = [...state.buckets].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([index, bucket]) => {
    const samples = [...bucket.samples!.values()].sort((a, b) => BigInt(a.timestamp) < BigInt(b.timestamp) ? -1 : 1);
    let resets = 0;
    if (counter) for (let i = 1; i < samples.length; i++) {
      if (samples[i - 1]!.value > samples[i]!.value) resets += samples[i - 1]!.value;
    }
    return { index, summary: { first: samples[0]!, last: samples[samples.length - 1]!, count: samples.length, resets } };
  });
  let head = 0, tail = 0;
  let current: WindowSummary | undefined;
  const result: (number | null)[] = [];
  for (let point = 0; point < grid.size; point++) {
    const begin = BigInt(point) * grid.perStep;
    const lower = begin > grid.perWindow - grid.firstWindow ? begin - (grid.perWindow - grid.firstWindow) : 0n;
    const upper = begin + grid.firstWindow;
    while (tail < buckets.length && buckets[tail]!.index < upper) {
      const added = buckets[tail++]!.summary;
      if (current === undefined || current.count === 0) current = { ...added };
      else {
        if (counter && current.last.value > added.first.value) current.resets += current.last.value;
        current.resets += added.resets;
        current.last = added.last;
        current.count += added.count;
      }
    }
    while (head < tail && buckets[head]!.index < lower) {
      const leaving = buckets[head++]!.summary;
      if (current === undefined) throw new Error('Invalid time series window');
      current.resets -= leaving.resets;
      current.count -= leaving.count;
      if (head < tail) {
        const next = buckets[head]!.summary;
        if (counter && leaving.last.value > next.first.value) current.resets -= leaving.last.value;
        current.first = next.first;
      }
    }
    if (current === undefined || current.count < 2) { result.push(null); continue; }
    const first = BigInt(current.first.timestamp) * grid.multiplier;
    const last = BigInt(current.last.timestamp) * grid.multiplier;
    const elapsed = Number(last - first);
    if (elapsed === 0) { result.push(null); continue; }
    const at = grid.start + BigInt(point) * grid.step;
    let toStart = Number(first - at + grid.window), toEnd = Number(at - last);
    const average = elapsed / (current.count - 1), threshold = average * 1.1;
    let difference = current.last.value - current.first.value + current.resets;
    if (toStart >= threshold) toStart = average / 2;
    if (counter && difference > 0 && current.first.value >= 0) {
      toStart = Math.min(elapsed * (current.first.value / difference), toStart);
    }
    if (toEnd >= threshold) toEnd = average / 2;
    let factor = (elapsed + toStart + toEnd) / elapsed;
    if (operation === 'rate') factor = factor * 10 ** Math.max(3, layout.timestampScale) / Number(grid.window);
    difference *= factor;
    result.push(difference);
  }
  return result;
}

export function timeSeriesGridValue(state: TimeSeriesGridState, layout: TimeSeriesGridLayout): ColumnValue {
  if (isExtrapolatedTimeSeriesGrid(layout)) return extrapolatedGridValue(state, layout);
  const { grid, operation } = layout;
  const buckets = [...state.buckets].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (isStatisticTimeSeriesGrid(layout) || ['deriv', 'linearregression', 'predictlinear', 'mad', 'quantile'].includes(operation)) {
    const samples = buckets.map(([index, bucket]) => ({ index,
      samples: bucket.samples === undefined ? [bucket] : [...bucket.samples.values()] }));
    if (operation === 'deriv' || operation === 'linearregression' || operation === 'predictlinear') return timeSeriesGridRegressionValue(samples, layout);
    if (operation === 'mad' || operation === 'quantile') return timeSeriesGridOrderValue(samples, layout, state.phi ?? []);
    return timeSeriesGridStatisticValue(samples, layout);
  }
  const result: (number | bigint | null)[] = [];
  let head = 0, tail = 0;
  const first = operation === 'first' || operation === 'timestampoffirst';
  const timestamp = operation === 'timestampoffirst' || operation === 'timestampoflast';
  for (let point = 0; point < grid.size; point++) {
    const begin = BigInt(point) * grid.perStep;
    const lower = begin > grid.perWindow - grid.firstWindow ? begin - (grid.perWindow - grid.firstWindow) : 0n;
    const upper = begin + grid.firstWindow;
    while (tail < buckets.length && buckets[tail]![0] < upper) tail++;
    while (head < tail && buckets[head]![0] < lower) head++;
    const bucket = head === tail ? undefined : buckets[first ? head : tail - 1]![1];
    if (bucket !== undefined && isInstantTimeSeriesGrid(layout)) {
      const previous = bucket.previous ?? (tail - head >= 2 ? buckets[tail - 2]![1] : undefined);
      if (previous === undefined) result.push(null);
      else {
        const difference = operation === 'instantrate' && bucket.value < previous.value ? bucket.value : bucket.value - previous.value;
        const elapsed = Number(BigInt(bucket.timestamp) - BigInt(previous.timestamp));
        result.push(elapsed === 0 ? null : operation === 'instantrate' ? difference * 10 ** layout.timestampScale / elapsed : difference);
      }
    } else result.push(bucket === undefined ? null : operation === 'present' ? 1 : timestamp ? bucket.timestamp : bucket.value);
  }
  return result;
}

function version(layout: TimeSeriesGridLayout): number {
  switch (layout.operation) {
    case 'first': case 'timestampoffirst': case 'stddev': case 'stdvar': case 'mad': return 1;
    case 'present': case 'avg': case 'count': case 'max': case 'min': case 'sum':
    case 'timestampofmax': case 'timestampofmin': case 'quantile': return 2;
    case 'changes': case 'resets': case 'deriv': case 'linearregression': case 'predictlinear': return 4;
    default: return 5;
  }
}

function entryWidth(layout: TimeSeriesGridLayout): number {
  return layout.operation === 'present' ? 16 : 9 + layout.timestampWidth + layout.valueWidth;
}

export function timeSeriesGridBucketCount(header: Uint8Array, layout: TimeSeriesGridLayout): number {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (bytes.length < 18 || bytes.readUInt16LE() !== version(layout) || bytes.readBigUInt64LE(2) !== layout.grid.bucketCount) {
    throw new Error('Invalid time series grid state header');
  }
  const count = bytes.readBigUInt64LE(10);
  if (count > layout.grid.bucketCount || count > 0xff_ffffn) throw new Error('Oversized time series grid state');
  return Number(count);
}

export function timeSeriesGridPayloadLength(header: Uint8Array, layout: TimeSeriesGridLayout): number {
  if (timeSeriesGridEntryPrefixSize(layout) !== 0) throw new Error('Time series grid buckets have variable lengths');
  return timeSeriesGridBucketCount(header, layout) * entryWidth(layout);
}

export function timeSeriesGridEntryLength(prefix: Uint8Array, layout: TimeSeriesGridLayout): number {
  const bytes = Buffer.from(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  if (bytes.length < timeSeriesGridEntryPrefixSize(layout)) throw new Error('Incomplete time series grid bucket');
  const count = isInstantTimeSeriesGrid(layout) ? BigInt(bytes.readUInt16LE(8)) : bytes.readBigUInt64LE(8);
  if (count > (isInstantTimeSeriesGrid(layout) ? 2n : 0xff_ffffn)) throw new Error('Invalid time series grid bucket size');
  return Number(count) * (layout.timestampWidth + layout.valueWidth);
}

export function encodeTimeSeriesGrid(state: TimeSeriesGridState, layout: TimeSeriesGridLayout): Buffer {
  const instant = isInstantTimeSeriesGrid(layout);
  const sampled = isSampleTimeSeriesGrid(layout);
  const length = instant || sampled ? [...state.buckets.values()].reduce((sum, bucket) => sum +
    (instant ? 10 + (bucket.previous === undefined ? 1 : 2) * (layout.timestampWidth + layout.valueWidth) :
      16 + bucket.samples!.size * (layout.timestampWidth + layout.valueWidth)), 18)
    : 18 + state.buckets.size * entryWidth(layout);
  const phi = hasTimeSeriesGridExtraState(layout) ? state.phi ?? [] : undefined;
  const bytes = Buffer.allocUnsafe(length + (phi === undefined ? 0 : 8 + 8 * phi.length));
  bytes.writeUInt16LE(version(layout));
  bytes.writeBigUInt64LE(layout.grid.bucketCount, 2);
  bytes.writeBigUInt64LE(BigInt(state.buckets.size), 10);
  let offset = 18;
  for (const [index, bucket] of state.buckets) {
    bytes.writeBigUInt64LE(index, offset);
    offset += 8;
    if (sampled) {
      const samples = [...bucket.samples!.values()].sort((a, b) => BigInt(a.timestamp) < BigInt(b.timestamp) ? -1 : 1);
      bytes.writeBigUInt64LE(BigInt(samples.length), offset); offset += 8;
      for (const sample of samples) {
        const timestamp = encodeNativeValue(layout.timestampType, sample.timestamp);
        const value = encodeNativeValue(layout.valueType, sample.value);
        timestamp.copy(bytes, offset); offset += timestamp.length;
        value.copy(bytes, offset); offset += value.length;
      }
    } else if (instant) {
      const samples: GridSample[] = bucket.previous === undefined ? [bucket] : [bucket, bucket.previous];
      bytes.writeUInt16LE(samples.length, offset); offset += 2;
      for (const sample of samples) {
        const timestamp = encodeNativeValue(layout.timestampType, sample.timestamp);
        timestamp.copy(bytes, offset); offset += timestamp.length;
      }
      for (const sample of samples) {
        const value = encodeNativeValue(layout.valueType, sample.value);
        value.copy(bytes, offset); offset += value.length;
      }
    } else if (layout.operation === 'present') {
      bytes.writeBigUInt64LE(bucket.count, offset);
      offset += 8;
    } else {
      bytes[offset++] = 1;
      const timestamp = encodeNativeValue(layout.timestampType, bucket.timestamp);
      const value = encodeNativeValue(layout.valueType, bucket.value);
      timestamp.copy(bytes, offset); offset += timestamp.length;
      value.copy(bytes, offset); offset += value.length;
    }
  }
  if (phi !== undefined) {
    bytes.writeBigUInt64LE(BigInt(phi.length), offset); offset += 8;
    for (const value of phi) { bytes.writeDoubleLE(value, offset); offset += 8; }
  }
  return bytes;
}

export function decodeTimeSeriesGrid(bytes: Buffer, layout: TimeSeriesGridLayout): TimeSeriesGridState {
  if (bytes.length !== timeSeriesGridStateLength(bytes, 0, layout)) throw new Error('Invalid time series grid state size');
  const state = emptyTimeSeriesGrid();
  const seen = new Set<bigint>();
  const count = timeSeriesGridBucketCount(bytes, layout);
  let offset = 18;
  for (let bucketNumber = 0; bucketNumber < count; bucketNumber++) {
    const index = bytes.readBigUInt64LE(offset); offset += 8;
    if (index >= layout.grid.bucketCount || seen.has(index)) throw new Error('Invalid time series grid bucket');
    seen.add(index);
    if (isSampleTimeSeriesGrid(layout)) {
      const count = Number(bytes.readBigUInt64LE(offset)); offset += 8;
      for (let i = 0; i < count; i++) {
        const timestamp = decodeNativeValue(layout.timestampType, bytes, offset); offset = timestamp.nextOffset;
        const value = decodeNativeValue(layout.valueType, bytes, offset); offset = value.nextOffset;
        const time = timestamp.value as Timestamp;
        if (timeSeriesGridBucket(layout.grid, BigInt(time)) !== index) throw new Error('Invalid time series grid timestamp');
        addBucket(state, index, time, value.value as number, 1n, layout);
      }
    } else if (isInstantTimeSeriesGrid(layout)) {
      const count = bytes.readUInt16LE(offset); offset += 2;
      const times: Timestamp[] = [];
      for (let i = 0; i < count; i++) {
        const time = decodeNativeValue(layout.timestampType, bytes, offset); offset = time.nextOffset;
        times.push(time.value as Timestamp);
      }
      for (let i = 0; i < count; i++) {
        const value = decodeNativeValue(layout.valueType, bytes, offset); offset = value.nextOffset;
        const time = times[i]!;
        if (timeSeriesGridBucket(layout.grid, BigInt(time)) !== index || i > 0 && time >= times[i - 1]!) {
          throw new Error('Invalid time series grid timestamp');
        }
        addBucket(state, index, time, value.value as number, 1n, layout);
      }
    } else if (layout.operation === 'present') {
      state.buckets.set(index, { timestamp: 0, value: 0, count: bytes.readBigUInt64LE(offset) });
      offset += 8;
    } else {
      const hasValue = bytes[offset++] !== 0;
      const timestamp = decodeNativeValue(layout.timestampType, bytes, offset); offset = timestamp.nextOffset;
      const value = decodeNativeValue(layout.valueType, bytes, offset); offset = value.nextOffset;
      if (hasValue) {
        const time = timestamp.value as Timestamp;
        if (timeSeriesGridBucket(layout.grid, BigInt(time)) !== index) throw new Error('Invalid time series grid timestamp');
        state.buckets.set(index, { timestamp: time, value: value.value as number, count: 1n });
      }
    }
  }
  if (hasTimeSeriesGridExtraState(layout)) {
    const size = timeSeriesGridExtraPayloadLength(bytes.subarray(offset, offset + 8), layout) / 8;
    offset += 8;
    state.phi = Array.from({ length: size }, () => { const value = bytes.readDoubleLE(offset); offset += 8; return value; });
  }
  return state;
}

export function timeSeriesGridExtraPayloadLength(header: Uint8Array, layout: TimeSeriesGridLayout): number {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  if (!hasTimeSeriesGridExtraState(layout) || bytes.length < 8) throw new Error('Incomplete time series quantile state');
  const count = bytes.readBigUInt64LE();
  if (count > 1n && count !== BigInt(layout.grid.size)) throw new Error('Invalid time series quantile state');
  return Number(count) * 8;
}

export function timeSeriesGridStateLength(bytes: Uint8Array, offset: number, layout: TimeSeriesGridLayout): number {
  const header = bytes.subarray(offset, offset + 18);
  let length = 18;
  const prefixSize = timeSeriesGridEntryPrefixSize(layout);
  if (prefixSize !== 0) {
    const count = timeSeriesGridBucketCount(header, layout);
    for (let i = 0; i < count; i++) {
      length += prefixSize + timeSeriesGridEntryLength(bytes.subarray(offset + length, offset + length + prefixSize), layout);
      if (offset + length > bytes.length) throw new Error('Incomplete time series grid state');
    }
  } else length += timeSeriesGridPayloadLength(header, layout);
  if (hasTimeSeriesGridExtraState(layout)) {
    length += 8 + timeSeriesGridExtraPayloadLength(bytes.subarray(offset + length, offset + length + 8), layout);
  }
  if (offset + length > bytes.length) throw new Error('Incomplete time series grid state');
  return length;
}

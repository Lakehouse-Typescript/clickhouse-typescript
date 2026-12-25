import { ClickHouseError } from '../error-definitions.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType,
  type DataType,
} from './types.js';

/** The aggregate functions that select k time series at each step of a time grid. */
const NAMES = {
  timeseriestopkmasks: 'timeSeriesTopKMasks',
  timeseriesbottomkmasks: 'timeSeriesBottomKMasks',
  timeserieslimitkmasks: 'timeSeriesLimitKMasks',
} as const;

export type MasksFunction = keyof typeof NAMES;

/** A selected series: the value (or the sampling key) that it was selected by, and its key. */
type Entry = readonly [order: number | bigint, key: bigint];

/** The selected series for each time step, as heaps with the worst series first. */
export interface TimeSeriesMasks {
  limits?: readonly bigint[];
  heaps: Entry[][];
}

const FORMAT_VERSION = 1;
export const MASKS_RESULT = 'Array(Tuple(key UInt64, steps_mask Array(UInt8)))' as DataType;

export function isMasksFunction(name: string): name is MasksFunction { return Object.hasOwn(NAMES, name); }

export function masksArgumentCount(name: MasksFunction): number { return name === 'timeserieslimitkmasks' ? 4 : 3; }

/** The type without LowCardinality and Nullable. */
function plainType(type: DataType): DataType {
  const element = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) as DataType : type;
  return isNullableDataType(element) ? element.slice('Nullable('.length, -1) as DataType : element;
}

function withoutLowCardinality(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) return lowCardinalityElementDataType(type) as DataType;
  return isArrayDataType(type) ? `Array(${withoutLowCardinality(arrayElementDataType(type))})` as DataType : type;
}

export function checkMasksArguments(name: MasksFunction, declared: readonly DataType[]): void {
  const shown = NAMES[name];
  const names = name === 'timeserieslimitkmasks' ? ['k', 'key', 'sampling_key', 'values'] : ['k', 'key', 'values'];
  if (declared.length !== names.length) {
    throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
      `Aggregate function ${shown} requires ${names.length} arguments: ${shown}(${names.join(', ')})`);
  }
  const types = declared.map((type) => withoutLowCardinality(plainType(type)));
  names.forEach((argument, index) => {
    const type = types[index]!;
    let expected = 'UInt64', valid = type === 'UInt64';
    if (argument === 'k') {
      expected = 'an unsigned integer or an array of unsigned integers';
      valid = /^(?:UInt(?:8|16|32|64)|Bool)$/.test(isArrayDataType(type) ? arrayElementDataType(type) : type);
    } else if (argument === 'values') {
      expected = 'an array of Float32, Float64, Nullable(Float32) or Nullable(Float64)';
      valid = /^Array\((?:Float(?:32|64)|Nullable\(Float(?:32|64)\))\)$/.test(type);
    }
    if (valid) return;
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Illegal type ${type} of ${index + 1}${['st', 'nd', 'rd'][index] ?? 'th'} ` +
      `argument (${argument}) for aggregate function ${shown}, expected ${expected}`);
  });
}

export function emptyMasks(): TimeSeriesMasks { return { heaps: [] }; }

/** Whether the first series is selected before the second one. NaN is worse than any other value. */
function isBetter(name: MasksFunction, a: Entry, b: Entry): boolean {
  if (a[0] === b[0] || a[0] !== a[0] && b[0] !== b[0]) return a[1] < b[1];
  if (a[0] !== a[0]) return false;
  if (b[0] !== b[0]) return true;
  return name === 'timeseriestopkmasks' ? a[0] > b[0] : a[0] < b[0];
}

function moveUp(name: MasksFunction, heap: Entry[], position: number): void {
  const entry = heap[position]!;
  while (position > 0) {
    const parent = (position - 1) >> 1;
    if (!isBetter(name, heap[parent]!, entry)) break;
    heap[position] = heap[parent]!;
    position = parent;
  }
  heap[position] = entry;
}

function moveDown(name: MasksFunction, heap: Entry[], size: number): void {
  const entry = heap[0]!;
  let position = 0;
  for (let child = 1; child < size; child = position * 2 + 1) {
    if (child + 1 < size && isBetter(name, heap[child]!, heap[child + 1]!)) child++;
    if (!isBetter(name, entry, heap[child]!)) break;
    heap[position] = heap[child]!;
    position = child;
  }
  heap[position] = entry;
}

/** Adds a series to a heap. The layout is a part of the state, so it follows the steps of `std::pop_heap` and `std::push_heap`. */
function select(name: MasksFunction, heap: Entry[], limit: bigint, entry: Entry): void {
  if (BigInt(heap.length) < limit) heap.push(entry);
  else if (heap.length > 0 && isBetter(name, entry, heap[0]!)) {
    const last = heap.length - 1;
    heap[0] = heap[last]!;
    moveDown(name, heap, last);
    heap[last] = entry;
  } else return;
  moveUp(name, heap, heap.length - 1);
}

function badArgument(name: MasksFunction, message: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS', `Aggregate function ${NAMES[name]} requires ${message}`);
}

export function addMasksRow(state: TimeSeriesMasks, name: MasksFunction, values: readonly unknown[]): void {
  const samples = values.at(-1) as readonly (number | null)[];
  const limit = values[0] as number | bigint | boolean | readonly (number | bigint | boolean)[];
  const key = BigInt(values[1] as number | bigint);
  if (Array.isArray(limit) && limit.length !== samples.length) {
    throw badArgument(name, `the \`k\` array to have the same size as the \`values\` array, got ${limit.length} and ${samples.length}`);
  }
  const limits = samples.map((_, step) => BigInt((Array.isArray(limit) ? limit[step] : limit) as number | bigint | boolean));
  if (state.limits === undefined) {
    state.limits = limits;
    state.heaps = samples.map(() => []);
  } else if (state.limits.length !== samples.length) {
    throw badArgument(name, `all \`values\` arrays to have the same size, got ${samples.length} and ${state.limits.length}`);
  } else {
    const changed = limits.findIndex((value, step) => value !== state.limits![step]);
    if (changed >= 0) throw badArgument(name, `the same \`k\` for all rows, got ${limits[changed]} and ${state.limits[changed]}`);
  }
  const samplingKey = name === 'timeserieslimitkmasks' ? BigInt(values[2] as number | bigint) : undefined;
  samples.forEach((sample, step) => {
    // `Number.NaN` replaces NaN values with other bits, like in the server's state
    if (sample !== null) select(name, state.heaps[step]!, limits[step]!, [samplingKey ?? (Number.isNaN(sample) ? Number.NaN : sample), key]);
  });
}

export function mergeMasks(name: MasksFunction, left: TimeSeriesMasks, right: TimeSeriesMasks): TimeSeriesMasks {
  const source = left.limits === undefined ? right : left;
  const result: TimeSeriesMasks = { ...source, heaps: source.heaps.map((heap) => heap.slice()) };
  if (left.limits === undefined || right.limits === undefined) return result;
  if (left.limits.length !== right.limits.length || left.limits.some((limit, step) => limit !== right.limits![step])) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Cannot merge states of aggregate function ${NAMES[name]} created with different ` +
      'arguments: the sizes of the `values` arrays and the values of `k` must be the same for all rows');
  }
  right.heaps.forEach((heap, step) => {
    for (const entry of heap) select(name, result.heaps[step]!, left.limits![step]!, entry);
  });
  return result;
}

export function masksValue(state: TimeSeriesMasks): [key: bigint, mask: number[]][] {
  const masks = new Map<bigint, number[]>();
  state.heaps.forEach((heap, step) => {
    for (const [, key] of heap) {
      let mask = masks.get(key);
      if (mask === undefined) masks.set(key, mask = new Array<number>(state.heaps.length).fill(0));
      mask[step] = 1;
    }
  });
  return [...masks].sort((a, b) => a[0] < b[0] ? -1 : 1);
}

function varUInt(value: number): Buffer {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push(value % 128 + 128);
  return Buffer.from([...bytes, value]);
}

export function encodeMasks(name: MasksFunction, state: TimeSeriesMasks): Buffer {
  if (state.limits === undefined) return Buffer.of(FORMAT_VERSION, 0);
  const limits = Buffer.allocUnsafe(8 * state.limits.length);
  state.limits.forEach((limit, step) => limits.writeBigUInt64LE(limit, 8 * step));
  const parts = [Buffer.of(FORMAT_VERSION, 1), varUInt(state.limits.length), limits];
  for (const heap of state.heaps) {
    const entries = Buffer.allocUnsafe(16 * heap.length);
    heap.forEach(([order, key], index) => {
      if (name === 'timeserieslimitkmasks') entries.writeBigUInt64LE(order as bigint, 16 * index);
      else entries.writeDoubleLE(order as number, 16 * index);
      entries.writeBigUInt64LE(key, 16 * index + 8);
    });
    parts.push(varUInt(heap.length), entries);
  }
  return Buffer.concat(parts);
}

const MAXIMUM_COUNT = 1n << 27n;

/** The size of `count` items in a stream. The limit keeps wrong bytes from asking for huge buffers. */
export function masksByteLength(count: bigint, itemSize: number): number {
  if (count > MAXIMUM_COUNT) throw new Error('Time series masks state is too large');
  return Number(count) * itemSize;
}

function incomplete(): Error { return new Error('Attempt to read after eof'); }

/** Reads one state and returns its bytes behind `offset`. */
export function decodeMasks(name: MasksFunction, data: Uint8Array, offset = 0): { state: TimeSeriesMasks; length: number } {
  const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let position = offset;
  const take = (length: number): number => {
    const start = position;
    if (start + length > buffer.length) throw incomplete();
    position += length;
    return start;
  };
  const readVarUInt = (): number => {
    let value = 0, factor = 1;
    for (;;) {
      const byte = buffer[take(1)]!;
      value += (byte & 127) * factor;
      if (byte < 128) return value;
      factor *= 128;
    }
  };
  const corrupt = (message: string): ClickHouseError =>
    new ClickHouseError('INCORRECT_DATA', `Cannot deserialize state of aggregate function ${NAMES[name]}: ${message}`);
  const version = buffer[take(1)]!;
  if (version !== FORMAT_VERSION) throw corrupt(`expected format version ${FORMAT_VERSION}, got ${version}`);
  if (buffer[take(1)] === 0) return { state: emptyMasks(), length: position - offset };
  const steps = readVarUInt();
  const limitsStart = take(8 * steps);
  const limits = Array.from({ length: steps }, (_, step) => buffer.readBigUInt64LE(limitsStart + 8 * step));
  const heaps = limits.map((limit, step) => {
    const count = readVarUInt();
    if (BigInt(count) > limit) throw corrupt(`${count} entries at time step ${step} exceed k = ${limit}`);
    const heap: Entry[] = [];
    for (let index = 0; index < count; index++) {
      const start = take(16);
      heap.push([name === 'timeserieslimitkmasks' ? buffer.readBigUInt64LE(start) : buffer.readDoubleLE(start),
        buffer.readBigUInt64LE(start + 8)]);
    }
    return heap;
  });
  return { state: { limits, heaps }, length: position - offset };
}

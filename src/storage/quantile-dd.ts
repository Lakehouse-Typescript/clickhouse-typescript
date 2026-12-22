import { quantileDDExp, quantileDDLog } from './quantile-dd-math.js';

export interface DDSketchStore {
  bins: Map<number, number>;
  min: number;
  max: number;
  count: number;
}

export interface QuantileDD extends Record<string, unknown> {
  gamma: number;
  accuracy: number;
  positive: DDSketchStore;
  negative: DDSketchStore;
  zero: number;
  count: number;
  hasInput: boolean;
}

const MAX_BINS = 65536;
const MIN_NORMAL = 2 ** -1022;
const EMPTY_MIN = 0x7fff_ffff;
const EMPTY_MAX = -0x8000_0000;
const multipliers = new Map<number, number>();

function multiplier(gamma: number): number {
  const cached = multipliers.get(gamma);
  if (cached !== undefined) return cached;
  const value = 1 / quantileDDLog(gamma);
  if (multipliers.size >= 256) multipliers.clear();
  multipliers.set(gamma, value);
  return value;
}

function emptyStore(): DDSketchStore {
  return { bins: new Map(), min: EMPTY_MIN, max: EMPTY_MAX, count: 0 };
}

export function emptyQuantileDD(accuracy: number): QuantileDD {
  if (!Number.isFinite(accuracy) || accuracy <= 0 || accuracy >= 1) throw new Error('Invalid quantileDD relative accuracy');
  return { gamma: (1 + accuracy) / (1 - accuracy), accuracy, positive: emptyStore(), negative: emptyStore(),
    zero: 0, count: 0, hasInput: false };
}

function addBin(store: DDSketchStore, key: number, count: number): void {
  const min = Math.min(store.min, key), max = Math.max(store.max, key);
  if (!Number.isSafeInteger(key) || max - min + 1 > MAX_BINS) throw new Error('quantileDD store key range is too large');
  store.min = min;
  store.max = max;
  store.bins.set(key, (store.bins.get(key) ?? 0) + count);
  store.count += count;
}

function keyFor(state: QuantileDD, value: number): number {
  const min = MIN_NORMAL * state.gamma, max = Number.MAX_VALUE / state.gamma;
  if (!Number.isFinite(value) || value < min || value > max) throw new Error('quantileDD value is outside the mapping range');
  const factor = multiplier(state.gamma);
  let key = Math.log(value) * factor;
  if (Math.abs(key - Math.round(key)) <= 8 * Number.EPSILON * Math.max(1, Math.abs(key))) {
    key = quantileDDLog(value) * factor;
  }
  return Math.trunc(key);
}

function lowerBound(state: QuantileDD, key: number): number {
  return quantileDDExp(key / multiplier(state.gamma));
}

export function addQuantileDD(state: QuantileDD, input: unknown): void {
  if (input === null) return;
  state.hasInput = true;
  const value = Number(input);
  if (Number.isNaN(value)) return;
  const min = MIN_NORMAL * state.gamma;
  if (value > min) addBin(state.positive, keyFor(state, value), 1);
  else if (value < -min) addBin(state.negative, keyFor(state, -value), 1);
  else state.zero++;
  state.count++;
}

function copyStore(store: DDSketchStore): DDSketchStore {
  return { ...store, bins: new Map(store.bins) };
}

function copySketch(state: QuantileDD): QuantileDD {
  const accuracy = (state.gamma - 1) / (state.gamma + 1);
  return { ...state, accuracy, gamma: (1 + accuracy) / (1 - accuracy),
    positive: copyStore(state.positive), negative: copyStore(state.negative) };
}

function sameMapping(left: number, right: number): boolean {
  if (left === right) return true;
  const min = Math.min(left, right), max = Math.max(left, right);
  return max - min <= Number.EPSILON * 2 ** Math.floor(Math.log2(min)) * min;
}

function remapSketch(state: QuantileDD, gamma: number): QuantileDD {
  const result = emptyQuantileDD((gamma - 1) / (gamma + 1));
  result.zero = state.zero;
  const remap = (source: DDSketchStore, target: DDSketchStore): void => {
    for (const [key, count] of [...source.bins].sort(([a], [b]) => a - b)) {
      if (count === 0) continue;
      const low = lowerBound(state, key), high = lowerBound(state, key + 1), size = high - low;
      if (!Number.isFinite(low) || !Number.isFinite(high) || size <= 0) continue;
      let next = keyFor(result, low), iterations = 0;
      while (lowerBound(result, next) < high) {
        if (++iterations > 100000) throw new Error('Too many quantileDD mapping iterations');
        const overlap = Math.min(lowerBound(result, next + 1), high) - Math.max(lowerBound(result, next), low);
        addBin(target, next, overlap / size * count);
        next++;
      }
    }
  };
  remap(state.positive, result.positive);
  remap(state.negative, result.negative);
  result.count = result.positive.count + result.negative.count + result.zero;
  result.hasInput = state.hasInput;
  return result;
}

export function mergeQuantileDD(left: QuantileDD, right: QuantileDD): QuantileDD {
  let result = { ...left, positive: copyStore(left.positive), negative: copyStore(left.negative),
    hasInput: left.hasInput || right.hasInput };
  if (!sameMapping(result.gamma, right.gamma)) {
    if (result.gamma > right.gamma) return mergeQuantileDD(result, remapSketch(right, result.gamma));
    result = copySketch(remapSketch(result, right.gamma));
  }
  if (right.count === 0) return result;
  if (result.count === 0) return { ...copySketch(right), hasInput: result.hasInput };
  result.count += right.count;
  result.zero += right.zero;
  const mergeStore = (target: DDSketchStore, source: DDSketchStore): void => {
    for (const [key, count] of [...source.bins].sort(([a], [b]) => a - b)) addBin(target, key, count);
  };
  mergeStore(result.positive, right.positive);
  mergeStore(result.negative, right.negative);
  return result;
}

export function quantileDDValues(state: QuantileDD, levels: readonly (number | bigint)[] | undefined,
  plural: boolean, temporal: boolean): unknown {
  const keyAtRank = (store: DDSketchStore, rank: number, lower: boolean): number => {
    let count = 0;
    for (const [key, value] of [...store.bins].sort(([a], [b]) => a - b)) {
      count += value;
      if (lower ? count > rank : count >= rank + 1) return key;
    }
    return store.max;
  };
  const valueAt = (level: number): number => {
    if (state.count === 0) return NaN;
    const rank = level * (state.count - 1);
    let value: number;
    if (rank < state.negative.count) {
      const key = keyAtRank(state.negative, state.negative.count - rank - 1, false);
      value = -lowerBound(state, key) * (1 + state.accuracy);
    } else if (rank < state.zero + state.negative.count) value = 0;
    else {
      const key = keyAtRank(state.positive, rank - state.zero - state.negative.count, true);
      value = lowerBound(state, key) * (1 + state.accuracy);
    }
    return value;
  };
  const values = (levels ?? [0.5]).map((level) => {
    const value = valueAt(Number(level));
    return temporal ? Number.isFinite(value) ? Math.trunc(value) : 0 : value;
  });
  return plural ? values : values[0];
}

function varUInt(value: bigint): Buffer {
  const bytes: number[] = [];
  do { bytes.push(Number(value & 127n) | (value > 127n ? 128 : 0)); value >>= 7n; } while (value !== 0n);
  return Buffer.from(bytes);
}

function varInt(value: number): Buffer {
  const n = BigInt(value);
  return varUInt(n >= 0n ? n * 2n : -n * 2n - 1n);
}

function encodeStore(store: DDSketchStore): Buffer {
  const entries = [...store.bins].filter(([, count]) => count !== 0).sort(([a], [b]) => a - b);
  const size = store.count === 0 ? 0 : store.max - store.min + 1;
  const dense = (size - entries.length) * 8 <= entries.length * 2;
  const parts = [Buffer.from([dense ? 12 : 4]), varUInt(BigInt(dense ? size : entries.length))];
  if (dense) {
    parts.push(varInt(store.min), varInt(1));
    const counts = Buffer.alloc(size * 8);
    for (const [key, count] of entries) counts.writeDoubleLE(count, (key - store.min) * 8);
    parts.push(counts);
  } else {
    let previous = 0;
    for (const [key, count] of entries) {
      const bytes = Buffer.allocUnsafe(8);
      bytes.writeDoubleLE(count);
      parts.push(varInt(key - previous), bytes);
      previous = key;
    }
  }
  return Buffer.concat(parts);
}

export function encodeQuantileDD(state: QuantileDD): Buffer {
  const mapping = Buffer.alloc(17);
  mapping[0] = 2;
  mapping.writeDoubleLE(state.gamma, 1);
  return Buffer.concat([mapping, Buffer.from([1]), encodeStore(state.positive), Buffer.from([3]),
    encodeStore(state.negative), Buffer.from([4]), (() => { const b = Buffer.allocUnsafe(8); b.writeDoubleLE(state.zero); return b; })()]);
}

function readSketch(bytes: Uint8Array, offset: number, decode: boolean): { length: number; state?: QuantileDD } {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), start = offset;
  const take = (length: number): Buffer => {
    if (!Number.isSafeInteger(length) || length < 0 || offset < 0 || offset + length > data.length) throw new Error('Incomplete quantileDD state');
    const part = data.subarray(offset, offset + length);
    offset += length;
    return part;
  };
  const readVar = (): bigint => {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      const byte = take(1)[0]!;
      if (i === 9 && byte > 1) throw new Error('Invalid quantileDD integer');
      value |= BigInt(byte & 127) << BigInt(i * 7);
      if (byte < 128) return value;
    }
    throw new Error('Invalid quantileDD integer');
  };
  const readSigned = (): bigint => { const n = readVar(); return (n & 1n) === 0n ? n >> 1n : -(n >> 1n) - 1n; };
  if (take(1)[0] !== 2) throw new Error('Invalid quantileDD mapping flag');
  const gamma = take(8).readDoubleLE(), shift = take(8).readDoubleLE();
  const accuracy = (gamma - 1) / (gamma + 1);
  if (!Number.isFinite(gamma) || gamma <= 1 || !Number.isFinite(accuracy) || accuracy <= 0 || accuracy >= 1 || shift !== 0) {
    throw new Error('Invalid quantileDD mapping');
  }
  const state: QuantileDD = { gamma, accuracy, positive: emptyStore(), negative: emptyStore(), zero: 0, count: 0, hasInput: true };
  const factor = multiplier(gamma);
  const minKey = Math.max(-(2 ** 30), Math.trunc(quantileDDLog(MIN_NORMAL * gamma) * factor));
  const maxKey = Math.min(2 ** 30, Math.trunc(quantileDDLog(Number.MAX_VALUE / gamma) * factor));
  const readStore = (store: DDSketchStore): void => {
    const mode = take(1)[0], size = readVar();
    if ((mode !== 12 && mode !== 4) || size > BigInt(MAX_BINS)) throw new Error('Invalid quantileDD store');
    let key = 0n, delta = 0n;
    if (mode === 12) { key = readSigned(); delta = readSigned(); }
    for (let i = 0; i < Number(size); i++) {
      if (mode === 4) key += readSigned();
      const count = take(8).readDoubleLE();
      if (!Number.isFinite(count) || count < 0) throw new Error('Invalid quantileDD bin count');
      if (count > 0) {
        if (key < BigInt(minKey) || key > BigInt(maxKey)) throw new Error('Invalid quantileDD bin key');
        if (decode) addBin(store, Number(key), count);
      }
      if (mode === 12 && i + 1 < Number(size)) key += delta;
    }
  };
  if (take(1)[0] !== 1) throw new Error('Invalid quantileDD positive store flag');
  readStore(state.positive);
  if (take(1)[0] !== 3) throw new Error('Invalid quantileDD negative store flag');
  readStore(state.negative);
  if (take(1)[0] !== 4) throw new Error('Invalid quantileDD zero flag');
  state.zero = take(8).readDoubleLE();
  if (!Number.isFinite(state.zero) || state.zero < 0) throw new Error('Invalid quantileDD zero count');
  state.count = state.negative.count + state.zero + state.positive.count;
  if (decode && !Number.isFinite(state.count)) throw new Error('Invalid quantileDD total count');
  return { length: offset - start, ...(decode ? { state } : {}) };
}

export function quantileDDStateLength(bytes: Uint8Array, offset = 0): number {
  return readSketch(bytes, offset, false).length;
}

export function decodeQuantileDD(bytes: Uint8Array): QuantileDD {
  const result = readSketch(bytes, 0, true);
  if (result.length !== bytes.length) throw new Error('Trailing quantileDD state bytes');
  return result.state!;
}

export function* readQuantileDDWire(): Generator<number | 'var', Buffer, Buffer> {
  const chunks: Buffer[] = [];
  function* bytes(length: number): Generator<number | 'var', Buffer, Buffer> {
    const value = yield length;
    chunks.push(value);
    return value;
  }
  function* integer(): Generator<number | 'var', bigint, Buffer> {
    const value = yield 'var';
    chunks.push(value);
    let result = 0n;
    for (let i = 0; i < value.length; i++) result |= BigInt(value[i]! & 127) << BigInt(7 * i);
    return result;
  }
  const mapping = yield* bytes(17);
  if (mapping[0] !== 2) throw new Error('Invalid quantileDD mapping flag');
  for (const flag of [1, 3]) {
    if ((yield* bytes(1))[0] !== flag) throw new Error('Invalid quantileDD store flag');
    const mode = (yield* bytes(1))[0];
    const size = yield* integer();
    if ((mode !== 12 && mode !== 4) || size > BigInt(MAX_BINS)) throw new Error('Invalid quantileDD store');
    if (mode === 12) {
      yield* integer();
      yield* integer();
      yield* bytes(Number(size) * 8);
    } else {
      for (let i = 0; i < Number(size); i++) {
        yield* integer();
        yield* bytes(8);
      }
    }
  }
  if ((yield* bytes(1))[0] !== 4) throw new Error('Invalid quantileDD zero flag');
  yield* bytes(8);
  const state = Buffer.concat(chunks);
  quantileDDStateLength(state);
  return state;
}


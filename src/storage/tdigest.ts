export interface TDigestCentroid {
  mean: number;
  count: number;
}

export interface TDigest extends Record<string, unknown> {
  centroids: TDigestCentroid[];
  count: number;
  unmerged: number;
  hasInput: boolean;
}

const MAX_CENTROIDS = 2048;
const MAX_DESERIALIZED_CENTROIDS = 65536;
const EPSILON = Math.fround(0.01);

export function emptyTDigest(): TDigest {
  return { centroids: [], count: 0, unmerged: 0, hasInput: false };
}

// Converting a 64-bit integer through Float64 can round twice near a Float32 midpoint.
function float32(value: number | bigint | boolean): number {
  if (typeof value !== 'bigint') return Math.fround(Number(value));
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const shift = magnitude.toString(2).length - 24;
  if (shift <= 0) return Math.fround(Number(value));
  const bits = BigInt(shift);
  let high = magnitude >> bits;
  const remainder = magnitude - (high << bits);
  const midpoint = 1n << (bits - 1n);
  if (remainder > midpoint || remainder === midpoint && (high & 1n) !== 0n) high++;
  const rounded = Number(high) * 2 ** shift;
  return Math.fround(negative ? -rounded : rounded);
}

function sortCentroids(centroids: TDigestCentroid[]): void {
  centroids.sort((a, b) => a.mean < b.mean ? -1 : a.mean > b.mean ? 1 :
    Object.is(a.mean, -0) && Object.is(b.mean, 0) ? -1 :
      Object.is(a.mean, 0) && Object.is(b.mean, -0) ? 1 : 0);
}

function mergeMean(left: TDigestCentroid, right: TDigestCentroid, mean: number, count: number): [number, number] {
  const combined = count + right.count;
  if (right.mean !== mean) mean += right.count * (right.mean - mean) / combined;
  left.mean = Math.fround(mean);
  left.count = Math.fround(combined);
  return [mean, combined];
}

function compressBrute(state: TDigest): void {
  const centroids = state.centroids;
  if (centroids.length <= MAX_CENTROIDS) return;
  const batchSize = Math.ceil(centroids.length / MAX_CENTROIDS);
  let write = 0, batchPosition = 0, sum = 0;
  let mean = centroids[0]!.mean, count = centroids[0]!.count;
  for (let read = 1; read < centroids.length; read++) {
    const right = centroids[read]!;
    if (batchPosition < batchSize - 1) {
      [mean, count] = mergeMean(centroids[write]!, right, mean, count);
      batchPosition++;
    } else {
      if (!Number.isNaN(centroids[write]!.mean)) {
        sum += centroids[write]!.count;
        write++;
      }
      centroids[write] = right;
      mean = right.mean;
      count = right.count;
      batchPosition = 0;
    }
  }
  if (!Number.isNaN(centroids[write]!.mean)) {
    state.count = sum + count;
    centroids.length = write + 1;
  } else {
    state.count = sum;
    centroids.length = write;
  }
}

function compress(state: TDigest): void {
  const centroids = state.centroids;
  if ((state.unmerged > 0 || centroids.length > MAX_CENTROIDS) && centroids.length > 0) {
    sortCentroids(centroids);
    const countEpsilon4 = state.count * EPSILON * 4;
    let write = 0, sum = 0;
    let mean = centroids[0]!.mean, count = centroids[0]!.count;
    for (let read = 1; read < centroids.length; read++) {
      const right = centroids[read]!;
      const ql = (sum + count * 0.5) / state.count;
      const qr = (sum + count + right.count * 0.5) / state.count;
      const k = countEpsilon4 * Math.min(ql * (1 - ql), qr * (1 - qr));
      const canMerge = mean === right.mean || Number.isFinite(mean) && Number.isFinite(right.mean);
      if (count + right.count <= k && canMerge) {
        [mean, count] = mergeMean(centroids[write]!, right, mean, count);
      } else {
        sum += centroids[write]!.count;
        write++;
        centroids[write] = right;
        mean = right.mean;
        count = right.count;
      }
    }
    state.count = sum + count;
    centroids.length = write + 1;
    state.unmerged = 0;
  }
  compressBrute(state);
}

function addCentroid(state: TDigest, centroid: TDigestCentroid): void {
  state.centroids.push({ ...centroid });
  state.count += centroid.count;
  if (++state.unmerged > MAX_CENTROIDS) compress(state);
}

export function addTDigest(state: TDigest, value: unknown, weight: unknown = 1): void {
  if (value === null || weight === null) return;
  state.hasInput = true;
  const amount = BigInt.asUintN(64, BigInt(weight as number | bigint | boolean));
  const mean = float32(value as number | bigint | boolean);
  if (amount === 0n || Number.isNaN(mean)) return;
  addCentroid(state, { mean, count: float32(amount) });
}

export function mergeTDigest(left: TDigest, right: TDigest): TDigest {
  const result = { ...left, centroids: left.centroids.map((c) => ({ ...c })), hasInput: left.hasInput || right.hasInput };
  for (const c of right.centroids) addCentroid(result, c);
  return result;
}

export function encodeTDigest(state: TDigest): Buffer {
  const copy = { ...state, centroids: state.centroids.map((c) => ({ ...c })) };
  compress(copy);
  const size = copy.centroids.length;
  const prefix: number[] = [];
  let n = size;
  while (n >= 128) { prefix.push((n & 127) | 128); n >>>= 7; }
  prefix.push(n);
  const result = Buffer.allocUnsafe(prefix.length + size * 8);
  result.set(prefix);
  copy.centroids.forEach((c, i) => {
    result.writeFloatLE(c.mean, prefix.length + i * 8);
    result.writeFloatLE(c.count, prefix.length + i * 8 + 4);
  });
  return result;
}

export function decodeTDigest(bytes: Uint8Array): TDigest {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size = 0, offset = 0, shift = 0;
  for (;;) {
    if (offset >= data.length || shift > 21) throw new Error('Invalid t-digest state size');
    const byte = data[offset++]!;
    size += (byte & 127) * 2 ** shift;
    if (byte < 128) break;
    shift += 7;
  }
  if (size > MAX_DESERIALIZED_CENTROIDS || offset + size * 8 !== data.length) throw new Error('Invalid t-digest state size');
  const state = emptyTDigest();
  state.hasInput = true;
  for (let i = 0; i < size; i++, offset += 8) {
    const mean = data.readFloatLE(offset), count = data.readFloatLE(offset + 4);
    if (count <= 0 || Number.isNaN(count)) throw new Error('Invalid t-digest centroid count');
    if (!Number.isNaN(mean)) {
      state.centroids.push({ mean, count });
      state.count += count;
    }
  }
  compress(state);
  return state;
}

function quantile(state: TDigest, level: number): number {
  const centroids = state.centroids;
  if (centroids.length === 0) return NaN;
  if (centroids.length === 1) return centroids[0]!.mean;
  const x = level * state.count;
  let previousX = 0, sum = 0;
  let previous = centroids[0]!;
  for (const current of centroids) {
    const currentX = sum + current.count * 0.5;
    if (currentX >= x) {
      const left = previousX + 0.5 * Number(previous.count === 1);
      const right = currentX - 0.5 * Number(current.count === 1);
      if (x <= left) return previous.mean;
      if (x >= right) return current.mean;
      // ClickHouse calculates the interpolation differences in Float32.
      const k = Math.fround(Math.fround(x) - Math.fround(left)) /
        Math.fround(Math.fround(right) - Math.fround(left));
      return Math.fround((1 - k) * previous.mean + k * current.mean);
    }
    sum = Math.fround(sum + current.count);
    previous = current;
    previousX = currentX;
  }
  return centroids[centroids.length - 1]!.mean;
}

export function tdigestQuantiles(state: TDigest, levels: readonly (number | bigint)[] | undefined,
  plural: boolean, temporalMax?: number): unknown {
  const copy = { ...state, centroids: state.centroids.map((c) => ({ ...c })) };
  compress(copy);
  const results = (levels ?? [0.5]).map((level) => {
    const result = quantile(copy, Number(level));
    if (temporalMax === undefined) return result;
    if (Number.isNaN(result)) return 0;
    if (result > temporalMax) {
      if (plural) return Math.trunc(result) % (temporalMax + 1);
      throw new Error('Numeric overflow');
    }
    return Math.trunc(result);
  });
  return plural ? results : results[0];
}

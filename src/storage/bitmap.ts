export interface BitmapIntegerLayout {
  readonly width: 1 | 2 | 4 | 8;
  readonly signed: boolean;
}

type Range = readonly [bigint, bigint];
type BitmapOperation = 'and' | 'or' | 'xor' | 'andnot';

export interface BitmapState extends Record<string, unknown> {
  readonly layout: BitmapIntegerLayout;
  small: bigint[] | undefined;
  ranges: Range[];
  pending: Set<bigint>;
}

const SMALL_LIMIT = 32;
const MAX_CONTAINERS = 1_000_000;
const MAX_ARRAY_LENGTH = 100_000_000;

export function bitmapIntegerLayout(type: string): BitmapIntegerLayout | undefined {
  if (type === 'Bool') return { width: 1, signed: false };
  const match = /^(U?Int)(8|16|32|64)$/.exec(type);
  if (match === null) return undefined;
  return { width: (Number(match[2]) / 8) as BitmapIntegerLayout['width'], signed: match[1] === 'Int' };
}

function elementBits(layout: BitmapIntegerLayout): number { return layout.width * 8; }
function carrierBits(layout: BitmapIntegerLayout): number { return layout.width === 8 ? 64 : 32; }

function encodedValue(value: bigint | number | boolean, layout: BitmapIntegerLayout): bigint {
  const bits = elementBits(layout);
  const number = BigInt(value);
  const element = layout.signed ? BigInt.asIntN(bits, number) : BigInt.asUintN(bits, number);
  return BigInt.asUintN(carrierBits(layout), element);
}

function elementValue(value: bigint, layout: BitmapIntegerLayout): bigint {
  return layout.signed ? BigInt.asIntN(elementBits(layout), value) : BigInt.asUintN(elementBits(layout), value);
}

function appendRange(ranges: Range[], start: bigint, end: bigint): void {
  if (start > end) return;
  const last = ranges.at(-1);
  if (last !== undefined && start <= last[1] + 1n) {
    if (end > last[1]) ranges[ranges.length - 1] = [last[0], end];
  } else ranges.push([start, end]);
}

function unionRanges(left: readonly Range[], right: readonly Range[]): Range[] {
  const result: Range[] = [];
  let i = 0, j = 0;
  while (i < left.length || j < right.length) {
    const range = j >= right.length || i < left.length && left[i]![0] <= right[j]![0] ? left[i++]! : right[j++]!;
    appendRange(result, range[0], range[1]);
  }
  return result;
}

function intersectRanges(left: readonly Range[], right: readonly Range[]): Range[] {
  const result: Range[] = [];
  let i = 0, j = 0;
  while (i < left.length && j < right.length) {
    const [a, b] = left[i]!, [c, d] = right[j]!;
    appendRange(result, a > c ? a : c, b < d ? b : d);
    if (b < d) i++; else j++;
  }
  return result;
}

function subtractRanges(left: readonly Range[], right: readonly Range[]): Range[] {
  const result: Range[] = [];
  let j = 0;
  for (const [start, end] of left) {
    let current = start;
    while (j < right.length && right[j]![1] < current) j++;
    let k = j;
    while (k < right.length && right[k]![0] <= end) {
      const [a, b] = right[k]!;
      if (a > current) appendRange(result, current, a - 1n);
      if (b >= end) { current = end + 1n; break; }
      if (b >= current) current = b + 1n;
      k++;
    }
    if (current <= end) appendRange(result, current, end);
    j = k;
  }
  return result;
}

export function emptyBitmap(layout: BitmapIntegerLayout): BitmapState {
  return { layout, small: [], ranges: [], pending: new Set() };
}

export function promoteBitmap(state: BitmapState): void {
  if (state.small === undefined) return;
  for (const value of state.small) state.pending.add(value);
  state.small = undefined;
}

function addEncoded(state: BitmapState, value: bigint): void {
  if (state.small === undefined) { state.pending.add(value); return; }
  if (state.small.includes(value)) return;
  if (state.small.length < SMALL_LIMIT) { state.small.push(value); return; }
  promoteBitmap(state);
  state.pending.add(value);
}

export function addBitmap(state: BitmapState, value: bigint | number | boolean): void {
  addEncoded(state, encodedValue(value, state.layout));
}

function bitmapRanges(state: BitmapState): Range[] {
  if (state.small !== undefined) {
    const values = [...state.small].sort(compareBigInt);
    const result: Range[] = [];
    for (const value of values) appendRange(result, value, value);
    return result;
  }
  if (state.pending.size > 0) {
    const added: Range[] = [];
    for (const value of [...state.pending].sort(compareBigInt)) appendRange(added, value, value);
    state.ranges = unionRanges(state.ranges, added);
    state.pending.clear();
  }
  return state.ranges;
}

function compareBigInt(a: bigint, b: bigint): number { return a < b ? -1 : a > b ? 1 : 0; }

function containsEncoded(state: BitmapState, value: bigint): boolean {
  if (state.small !== undefined) return state.small.includes(value);
  if (state.pending.has(value)) return true;
  let low = 0, high = state.ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const [start, end] = state.ranges[mid]!;
    if (value < start) high = mid;
    else if (value > end) low = mid + 1;
    else return true;
  }
  return false;
}

export function bitmapContains(state: BitmapState, value: bigint | number | boolean): boolean {
  const unsigned = BigInt.asUintN(64, BigInt(value));
  const maximum = (1n << BigInt(elementBits(state.layout))) - 1n;
  return unsigned <= maximum && containsEncoded(state, encodedValue(unsigned, state.layout));
}

export function bitmapCardinality(state: BitmapState): bigint {
  if (state.small !== undefined) return BigInt(state.small.length);
  return bitmapRanges(state).reduce((count, [start, end]) => count + end - start + 1n, 0n);
}

export function copyBitmap(state: BitmapState): BitmapState {
  return { layout: state.layout, small: state.small?.slice(), ranges: state.ranges.slice(), pending: new Set(state.pending) };
}

export function applyBitmap(left: BitmapState, right: BitmapState, operation: BitmapOperation, swapSmallAnd = false): BitmapState {
  if (left.layout.width !== right.layout.width || left.layout.signed !== right.layout.signed) throw new Error('Bitmap types must match');
  if (swapSmallAnd && operation === 'and' && left.small === undefined && right.small !== undefined) {
    return applyBitmap(right, left, operation);
  }
  const result = copyBitmap(left);
  if (operation === 'or' && right.small !== undefined) {
    for (const value of right.small) addEncoded(result, value);
    return result;
  }
  if ((operation === 'and' || operation === 'andnot') && result.small !== undefined) {
    result.small = result.small.filter((value) => containsEncoded(right, value) === (operation === 'and'));
    return result;
  }
  const a = bitmapRanges(result), b = bitmapRanges(right);
  result.small = undefined;
  result.pending.clear();
  result.ranges = operation === 'and' ? intersectRanges(a, b)
    : operation === 'or' ? unionRanges(a, b)
      : operation === 'andnot' ? subtractRanges(a, b)
        : unionRanges(subtractRanges(a, b), subtractRanges(b, a));
  return result;
}

export function bitmapValues(state: BitmapState): (number | bigint)[] {
  const convert = (value: bigint): number | bigint => {
    const element = elementValue(value, state.layout);
    return state.layout.width === 8 ? element : Number(element);
  };
  if (state.small !== undefined) return state.small.map(convert);
  const count = bitmapCardinality(state);
  if (count > BigInt(MAX_ARRAY_LENGTH)) throw new Error('Bitmap is too large to convert to an array');
  const result: (number | bigint)[] = [];
  for (const [start, end] of bitmapRanges(state)) for (let value = start; value <= end; value++) result.push(convert(value));
  return result;
}

export function bitmapExtreme(state: BitmapState, maximum: boolean): bigint {
  const bits = elementBits(state.layout);
  if (state.small !== undefined) {
    if (state.small.length === 0) return maximum ? 0n : (1n << BigInt(carrierBits(state.layout))) - 1n;
    let result = BigInt.asUintN(bits, state.small[0]!);
    for (const value of state.small) {
      const unsigned = BigInt.asUintN(bits, value);
      if (maximum ? unsigned > result : unsigned < result) result = unsigned;
    }
    return result;
  }
  const ranges = bitmapRanges(state);
  if (ranges.length === 0) return maximum ? 0n : (1n << BigInt(carrierBits(state.layout))) - 1n;
  return BigInt.asUintN(bits, maximum ? ranges.at(-1)![1] : ranges[0]![0]);
}

function writeVarUInt(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = BigInt(value);
  while (remaining >= 128n) { bytes.push(Number(remaining & 127n) | 128); remaining >>= 7n; }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function readVarUInt(data: Buffer, offset: number): { value: number; next: number } {
  let value = 0n;
  for (let i = 0; i < 10 && offset + i < data.length; i++) {
    const byte = data[offset + i]!;
    value |= BigInt(byte & 127) << BigInt(7 * i);
    if (byte < 128) {
      if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Oversized bitmap state');
      return { value: Number(value), next: offset + i + 1 };
    }
  }
  throw new Error('Invalid bitmap state length');
}

export function bitmapStateLength(bytes: Uint8Array, offset: number, layout: BitmapIntegerLayout): number {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (offset < 0 || offset >= data.length || data[offset]! > 1) throw new Error('Invalid bitmap state header');
  const kind = data[offset]!;
  const length = readVarUInt(data, offset + 1);
  if (kind === 0 && length.value > SMALL_LIMIT) throw new Error('Invalid small bitmap state');
  const end = length.next + length.value * (kind === 0 ? layout.width : 1);
  if (!Number.isSafeInteger(end) || end > data.length || kind === 1 && length.value === 0) throw new Error('Incomplete bitmap state');
  return end - offset;
}

export function bitmapWirePayloadLength(kind: number, length: bigint, width: number): number {
  if ((kind !== 0 && kind !== 1) || length < 0n || kind === 0 && length > BigInt(SMALL_LIMIT) ||
      kind === 1 && (length === 0n || length > 100n * 1024n ** 3n)) throw new Error('Invalid bitmap state length');
  return Number(length) * (kind === 0 ? width : 1);
}

interface Container {
  readonly key: number;
  readonly ranges: [number, number][];
  cardinality: number;
  kind: 'array' | 'bitmap' | 'run';
}

function encodeRoaring32(ranges: readonly Range[]): Buffer {
  const containers: Container[] = [];
  for (const [start, end] of ranges) {
    let value = start;
    while (value <= end) {
      const key = Number(value >> 16n);
      const limit = ((value >> 16n) << 16n) + 65535n;
      const last = end < limit ? end : limit;
      let container = containers.at(-1);
      if (container === undefined || container.key !== key) {
        if (containers.length >= 65536) throw new Error('Invalid roaring bitmap');
        container = { key, ranges: [], cardinality: 0, kind: 'array' };
        containers.push(container);
      }
      const low = Number(value & 65535n), high = Number(last & 65535n);
      container.ranges.push([low, high]);
      container.cardinality += high - low + 1;
      value = last + 1n;
    }
  }
  let hasRun = false;
  let payloadLength = 0;
  for (const container of containers) {
    const normalSize = container.cardinality <= 4096 ? container.cardinality * 2 : 8192;
    const runSize = 2 + 4 * container.ranges.length;
    container.kind = runSize < normalSize ? 'run' : container.cardinality <= 4096 ? 'array' : 'bitmap';
    if (container.kind === 'run') hasRun = true;
    payloadLength += container.kind === 'run' ? runSize : normalSize;
  }
  const count = containers.length;
  const flags = hasRun ? Math.ceil(count / 8) : 0;
  const offsets = !hasRun || count >= 4;
  const header = (hasRun ? 4 + flags : 8) + count * (offsets ? 8 : 4);
  const data = Buffer.alloc(header + payloadLength);
  let position = 0;
  if (hasRun) {
    data.writeUInt32LE(12347 + (count - 1) * 65536, position); position += 4;
    for (let i = 0; i < count; i++) if (containers[i]!.kind === 'run') data[position + (i >>> 3)]! |= 1 << (i & 7);
    position += flags;
  } else {
    data.writeUInt32LE(12346, position); data.writeUInt32LE(count, position + 4); position += 8;
  }
  for (const container of containers) {
    data.writeUInt16LE(container.key, position);
    data.writeUInt16LE(container.cardinality - 1, position + 2);
    position += 4;
  }
  let payload = header;
  if (offsets) for (const container of containers) {
    data.writeUInt32LE(payload, position); position += 4;
    payload += container.kind === 'run' ? 2 + 4 * container.ranges.length : container.cardinality <= 4096 ? 2 * container.cardinality : 8192;
  }
  for (const container of containers) {
    if (container.kind === 'run') {
      data.writeUInt16LE(container.ranges.length, position); position += 2;
      for (const [start, end] of container.ranges) {
        data.writeUInt16LE(start, position); data.writeUInt16LE(end - start, position + 2); position += 4;
      }
    } else if (container.kind === 'array') {
      for (const [start, end] of container.ranges) for (let value = start; value <= end; value++) {
        data.writeUInt16LE(value, position); position += 2;
      }
    } else {
      for (const [start, end] of container.ranges) for (let value = start; value <= end; value++) {
        data[position + (value >>> 3)]! |= 1 << (value & 7);
      }
      position += 8192;
    }
  }
  return data;
}

function encodeRoaring(state: BitmapState): Buffer {
  const ranges = bitmapRanges(state).slice();
  if (state.layout.width !== 8) return encodeRoaring32(ranges);
  const parts: Buffer[] = [];
  let index = 0;
  let count = 0;
  while (index < ranges.length) {
    if (++count > MAX_CONTAINERS) throw new Error('Oversized bitmap state');
    const key = ranges[index]![0] >> 32n;
    const base = key << 32n, limit = base + 0xffff_ffffn;
    const local: Range[] = [];
    while (index < ranges.length && ranges[index]![0] <= limit) {
      const [start, end] = ranges[index]!;
      local.push([start - base, (end < limit ? end : limit) - base]);
      if (end > limit) { ranges[index] = [limit + 1n, end]; break; }
      index++;
    }
    const keyBytes = Buffer.allocUnsafe(4);
    keyBytes.writeUInt32LE(Number(key));
    parts.push(keyBytes, encodeRoaring32(local));
  }
  const size = Buffer.allocUnsafe(8);
  size.writeBigUInt64LE(BigInt(count));
  return Buffer.concat([size, ...parts]);
}

export function encodeBitmap(state: BitmapState): Buffer {
  if (state.small !== undefined) {
    const size = writeVarUInt(state.small.length);
    const data = Buffer.allocUnsafe(1 + size.length + state.small.length * state.layout.width);
    data[0] = 0; size.copy(data, 1);
    let offset = 1 + size.length;
    for (const value of state.small) {
      const raw = BigInt.asUintN(elementBits(state.layout), value);
      if (state.layout.width === 8) data.writeBigUInt64LE(raw, offset);
      else data.writeUIntLE(Number(raw), offset, state.layout.width);
      offset += state.layout.width;
    }
    return data;
  }
  const payload = encodeRoaring(state);
  return Buffer.concat([Buffer.from([1]), writeVarUInt(payload.length), payload]);
}

function requireBytes(data: Buffer, offset: number, size: number): void {
  if (offset < 0 || !Number.isSafeInteger(size) || size < 0 || offset + size > data.length) throw new Error('Invalid roaring bitmap');
}

function decodeRoaring32(data: Buffer, offset: number, base: bigint, ranges: Range[]): number {
  const initial = offset;
  requireBytes(data, offset, 4);
  const cookie = data.readUInt32LE(offset); offset += 4;
  const hasRun = (cookie & 65535) === 12347;
  let count: number;
  if (hasRun) count = (cookie >>> 16) + 1;
  else {
    if (cookie !== 12346) throw new Error('Invalid roaring bitmap cookie');
    requireBytes(data, offset, 4); count = data.readUInt32LE(offset); offset += 4;
    if (count > 65536) throw new Error('Invalid roaring bitmap container count');
  }
  const flagStart = offset, flagSize = hasRun ? Math.ceil(count / 8) : 0;
  requireBytes(data, offset, flagSize + 4 * count); offset += flagSize;
  const metadata = offset; offset += 4 * count;
  const hasOffsets = !hasRun || count >= 4;
  const offsets = offset;
  if (hasOffsets) { requireBytes(data, offset, 4 * count); offset += 4 * count; }
  let previousKey = -1;
  for (let i = 0; i < count; i++) {
    const key = data.readUInt16LE(metadata + 4 * i);
    const card = data.readUInt16LE(metadata + 4 * i + 2) + 1;
    if (key <= previousKey) throw new Error('Unordered roaring bitmap containers');
    previousKey = key;
    if (hasOffsets && data.readUInt32LE(offsets + 4 * i) !== offset - initial) throw new Error('Invalid roaring bitmap offset');
    const containerBase = base + (BigInt(key) << 16n);
    const run = hasRun && (data[flagStart + (i >>> 3)]! & (1 << (i & 7))) !== 0;
    let found = 0, previous = -1;
    const add = (start: number, end: number): void => {
      if (start <= previous || end < start || end > 65535) throw new Error('Invalid roaring bitmap values');
      previous = end; found += end - start + 1;
      appendRange(ranges, containerBase + BigInt(start), containerBase + BigInt(end));
    };
    if (run) {
      requireBytes(data, offset, 2);
      const runs = data.readUInt16LE(offset); offset += 2;
      requireBytes(data, offset, runs * 4);
      for (let j = 0; j < runs; j++) {
        const start = data.readUInt16LE(offset), length = data.readUInt16LE(offset + 2); offset += 4;
        add(start, start + length);
      }
    } else if (card <= 4096) {
      requireBytes(data, offset, card * 2);
      for (let j = 0; j < card; j++) { add(data.readUInt16LE(offset), data.readUInt16LE(offset)); offset += 2; }
    } else {
      requireBytes(data, offset, 8192);
      for (let word = 0; word < 2048; word++) {
        const bits = data.readUInt32LE(offset + word * 4);
        for (let bit = 0; bit < 32; bit++) if ((bits & (1 << bit)) !== 0) add(word * 32 + bit, word * 32 + bit);
      }
      offset += 8192;
    }
    if (found !== card) throw new Error('Invalid roaring bitmap cardinality');
  }
  return offset;
}

export function decodeBitmap(bytes: Uint8Array, offset: number, layout: BitmapIntegerLayout): BitmapState {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = bitmapStateLength(data, offset, layout);
  const end = offset + length;
  const kind = data[offset++]!;
  const size = readVarUInt(data, offset); offset = size.next;
  const state = emptyBitmap(layout);
  if (kind === 0) {
    for (let i = 0; i < size.value; i++) {
      const raw = layout.width === 8 ? data.readBigUInt64LE(offset) : BigInt(data.readUIntLE(offset, layout.width));
      addBitmap(state, raw); offset += layout.width;
    }
  } else {
    state.small = undefined;
    if (layout.width === 8) {
      requireBytes(data, offset, 8);
      const count = data.readBigUInt64LE(offset); offset += 8;
      if (count > BigInt(MAX_CONTAINERS)) throw new Error('Oversized bitmap state');
      let previous = -1;
      for (let i = 0; i < Number(count); i++) {
        requireBytes(data, offset, 4);
        const key = data.readUInt32LE(offset); offset += 4;
        if (key <= previous) throw new Error('Unordered roaring bitmap partitions');
        previous = key;
        offset = decodeRoaring32(data, offset, BigInt(key) << 32n, state.ranges);
      }
    } else offset = decodeRoaring32(data, offset, 0n, state.ranges);
  }
  if (offset !== end) throw new Error('Invalid bitmap state size');
  return state;
}

function appendEncodedRange(state: BitmapState, start: bigint, end: bigint): void {
  if (start > end) return;
  while (start <= end && state.small !== undefined) addEncoded(state, start++);
  if (start <= end) {
    const ranges = bitmapRanges(state);
    appendRange(ranges, start, end);
  }
}

// Floyd–Rivest selection adapted from miniselect by Danila Kutenin.
// Distributed under Boost Software License 1.0. See LICENSE.miniselect.md.
function selectBitmapPrefix(values: bigint[], target: number, bits: number): void {
  const compare = (a: number, b: number): number =>
    compareBigInt(BigInt.asUintN(bits, values[a]!), BigInt.asUintN(bits, values[b]!));
  const swap = (a: number, b: number): void => { [values[a], values[b]] = [values[b]!, values[a]!]; };
  const select = (start: number, end: number, rank: number): void => {
    let left = start, right = end;
    while (right > left) {
      if (right - left > 600) {
        const size = right - left + 1, index = rank - left + 1;
        const log = Math.log(size), sample = 0.5 * Math.exp(2 * log / 3);
        let deviation = 0.5 * Math.sqrt(log * sample * (size - sample) / size);
        if (index < Math.floor(size / 2)) deviation = -deviation;
        select(Math.max(left, Math.trunc(rank - index * sample / size + deviation)),
          Math.min(right, Math.trunc(rank + (size - index) * sample / size + deviation)), rank);
      }
      let i = left, j = right;
      swap(left, rank);
      const reversed = compare(left, right) < 0;
      if (reversed) swap(left, right);
      const pivot = reversed ? left : right;
      while (i < j) {
        swap(i++, j--);
        while (i <= right && compare(i, pivot) < 0) i++;
        while (j >= left && compare(pivot, j) < 0) j--;
      }
      if (reversed) swap(left, j);
      else swap(right, ++j);
      if (j <= rank) left = j + 1;
      if (rank <= j) right = j - 1;
    }
  };
  select(0, values.length - 1, target);
}

export function bitmapSubsetRange(state: BitmapState, start: bigint, end: bigint, limit?: bigint): BitmapState {
  const result = emptyBitmap(state.layout);
  if (limit === 0n || limit === undefined && start >= end) return result;
  const bits = elementBits(state.layout);
  if (state.small !== undefined) {
    const values = state.small.filter((value) => {
      const unsigned = BigInt.asUintN(bits, value);
      return unsigned >= start && (limit !== undefined || unsigned < end);
    });
    if (limit !== undefined && limit < BigInt(values.length)) {
      selectBitmapPrefix(values, Number(limit), bits);
      values.length = Number(limit);
    }
    for (const value of values) addEncoded(result, value);
    return result;
  }
  let remaining = limit;
  for (const [a, b] of bitmapRanges(state)) {
    const unsigned = BigInt.asUintN(bits, a);
    const last = unsigned + b - a;
    if (last < start) continue;
    const first = unsigned < start ? start : unsigned;
    const final = limit === undefined && last >= end ? end - 1n : last;
    if (first > final) continue;
    const count = final - first + 1n;
    const taken = remaining !== undefined && remaining < count ? remaining : count;
    appendEncodedRange(result, a + first - unsigned, a + first - unsigned + taken - 1n);
    if (remaining !== undefined) {
      remaining -= taken;
      if (remaining === 0n) break;
    }
  }
  return result;
}

export function bitmapSubOffset(state: BitmapState, offset: bigint, limit: bigint): BitmapState {
  const result = emptyBitmap(state.layout);
  if (limit === 0n) return result;
  if (state.small !== undefined) {
    const bits = elementBits(state.layout);
    const sorted = [...state.small].sort((a, b) => compareBigInt(BigInt.asUintN(bits, a), BigInt.asUintN(bits, b)));
    for (const value of sorted.slice(Number(offset > 32n ? 32n : offset), Number(offset + limit > 32n ? 32n : offset + limit))) {
      addEncoded(result, value);
    }
    return result;
  }
  let skip = offset, remaining = limit;
  for (const [start, end] of bitmapRanges(state)) {
    const count = end - start + 1n;
    if (skip >= count) { skip -= count; continue; }
    const first = start + skip;
    skip = 0n;
    const taken = remaining < end - first + 1n ? remaining : end - first + 1n;
    appendEncodedRange(result, first, first + taken - 1n);
    remaining -= taken;
    if (remaining === 0n) break;
  }
  return result;
}

export function bitmapTransform(state: BitmapState, from: readonly unknown[], to: readonly unknown[]): BitmapState {
  if (from.length !== to.length) throw new Error('From array size and to array size mismatch');
  const result = copyBitmap(state);
  promoteBitmap(result);
  const maximum = (1n << BigInt(elementBits(state.layout))) - 1n;
  for (let i = 0; i < from.length; i++) {
    const source = BigInt.asUintN(64, BigInt(from[i] as number | bigint | boolean));
    const target = BigInt.asUintN(64, BigInt(to[i] as number | bigint | boolean));
    if (source === target) continue;
    if (target > maximum) throw new Error('Replacement value does not fit into the bitmap element type');
    if (source > maximum) continue;
    const a = encodedValue(source, state.layout);
    if (!containsEncoded(result, a)) continue;
    result.ranges = subtractRanges(bitmapRanges(result), [[a, a]]);
    result.pending.clear();
    result.pending.add(encodedValue(target, state.layout));
  }
  return result;
}

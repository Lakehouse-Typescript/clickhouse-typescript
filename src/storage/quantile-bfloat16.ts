import { bfloat16Bits, bfloat16Value } from './bfloat16.js';
import { clickHouseHashMapValues } from './clickhouse-hash-map.js';
import { baseDataType, type DataType } from './types.js';

export interface QuantileBFloat16 extends Record<string, unknown> {
  bins: Map<string, bigint>;
  initialCapacity: number;
  hasInput: boolean;
}

export function emptyQuantileBFloat16(): QuantileBFloat16 {
  return { bins: new Map(), initialCapacity: 16, hasInput: false };
}

// Converting through a double can round a large integer twice.
function integerFloat32(value: bigint): number {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const shift = magnitude.toString(2).length - 24;
  if (shift <= 0) return Number(value);
  const width = BigInt(shift);
  let significand = magnitude >> width;
  const remainder = magnitude - (significand << width);
  const half = 1n << (width - 1n);
  if (remainder > half || remainder === half && (significand & 1n) !== 0n) significand++;
  const result = Number(significand) * 2 ** shift;
  return negative ? -result : result;
}

export function addQuantileBFloat16(state: QuantileBFloat16, input: unknown, weight: unknown = 1): void {
  if (input === null || weight === null) return;
  if (typeof input !== 'number' && typeof input !== 'bigint' && typeof input !== 'boolean') {
    throw new Error('BFloat16 quantiles expect a numeric value');
  }
  if (typeof weight !== 'number' && typeof weight !== 'bigint' && typeof weight !== 'boolean') {
    throw new Error('BFloat16 quantiles expect an unsigned integer weight');
  }
  state.hasInput = true;
  const value = typeof input === 'bigint' ? integerFloat32(input) : Number(input);
  if (Number.isNaN(value)) return;
  const key = bfloat16Bits(value).toString(16).padStart(4, '0');
  const amount = BigInt.asUintN(64, BigInt(weight));
  state.bins.set(key, BigInt.asUintN(64, (state.bins.get(key) ?? 0n) + amount));
}

export function quantileBFloat16Entries(state: QuantileBFloat16): [number, bigint][] {
  const entries = Array.from(state.bins, ([key, weight]) => [key, [Number.parseInt(key, 16), weight] as [number, bigint]] as const);
  return clickHouseHashMapValues(entries, { trivialHash: true, initialCapacity: state.initialCapacity });
}

export function decodeQuantileBFloat16(bytes: Buffer, count: number, offset: number): QuantileBFloat16 {
  const state = emptyQuantileBFloat16();
  if (count > 1) state.initialCapacity = Math.max(16, 2 ** (Math.floor(Math.log2(count - 1)) + 2));
  for (let i = 0; i < count; i++) {
    const key = bytes.readUInt16LE(offset).toString(16).padStart(4, '0');
    if (!state.bins.has(key)) state.bins.set(key, bytes.readBigUInt64LE(offset + 2));
    offset += 10;
  }
  state.hasInput = state.bins.size > 0;
  return state;
}

export function mergeQuantileBFloat16(left: QuantileBFloat16, right: QuantileBFloat16): QuantileBFloat16 {
  const result = { ...left, bins: new Map(left.bins), hasInput: left.hasInput || right.hasInput };
  for (const [bits, weight] of quantileBFloat16Entries(right)) {
    const key = bits.toString(16).padStart(4, '0');
    result.bins.set(key, BigInt.asUintN(64, (result.bins.get(key) ?? 0n) + weight));
  }
  return result;
}

export function quantileBFloat16Values(
  state: QuantileBFloat16, levels: readonly (number | bigint)[] | undefined, plural: boolean, type: DataType,
): unknown {
  const scalar = baseDataType(type);
  const temporalMax = scalar === 'Date' ? 65535 : scalar === 'DateTime' ? 4294967295 : undefined;
  const requested = levels ?? [0.5];
  const entries = quantileBFloat16Entries(state);
  if (entries.length === 0) {
    const empty = temporalMax === undefined ? NaN : 0;
    return plural ? requested.map(() => empty) : empty;
  }
  let total = 0;
  const values = entries.map(([bits, weight]) => {
    total += Number(weight);
    return { value: bfloat16Value(bits), weight: Number(weight) };
  }).sort((a, b) => a.value - b.value);
  const result = new Array<number>(requested.length);
  const indices = requested.map((_, i) => i).sort((a, b) => Number(requested[a]) - Number(requested[b]));
  let levelIndex = 0, accumulated = 0;
  const cast = (value: number): number => temporalMax === undefined ? value :
    Math.max(0, Math.min(temporalMax, Math.trunc(value)));
  for (const { value, weight } of values) {
    accumulated += weight;
    while (levelIndex < indices.length && accumulated >= Math.ceil(total * Number(requested[indices[levelIndex]!]))) {
      result[indices[levelIndex++]!] = cast(value);
    }
  }
  while (levelIndex < indices.length) result[indices[levelIndex++]!] = cast(values[values.length - 1]!.value);
  return plural ? result : result[0];
}

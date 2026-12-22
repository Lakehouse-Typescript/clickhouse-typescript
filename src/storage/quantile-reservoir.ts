export interface QuantileReservoir extends Record<string, unknown> {
  capacity: bigint;
  total: bigint;
  rng: bigint;
  samples: unknown[];
  hasInput: boolean;
}

const MULTIPLIER = 6364136223846793005n;
const INITIAL_RNG = 123459n;
const MAX_COUNT = 0xffff_ffff_ffff_ffffn;

export function reservoirSampleCount(header: Buffer): number {
  if (header.length !== 16) throw new Error('Invalid quantile reservoir header');
  const capacity = header.readBigUInt64LE(0);
  const total = header.readBigUInt64LE(8);
  if (capacity === 0n || capacity > 1_048_576n) throw new Error('Quantile reservoir capacity exceeds the supported size');
  return Number(total < capacity ? total : capacity);
}

export function emptyReservoir(): QuantileReservoir {
  return { capacity: 8192n, total: 0n, rng: INITIAL_RNG, samples: [], hasInput: false };
}

function random32(state: QuantileReservoir): bigint {
  const old = state.rng;
  state.rng = BigInt.asUintN(64, old * MULTIPLIER);
  return BigInt.asUintN(32, (old ^ (old >> 22n)) >> (22n + (old >> 61n)));
}

function randomBelow(state: QuantileReservoir, limit: bigint): bigint {
  const value = limit <= 0xffff_ffffn ? random32(state) : (random32(state) << 32n) + random32(state);
  return value % limit;
}

export function insertReservoir(state: QuantileReservoir, value: unknown): void {
  state.hasInput = true;
  if (typeof value === 'number' && Number.isNaN(value)) return;
  if (state.total < MAX_COUNT) state.total++;
  if (BigInt(state.samples.length) < state.capacity) state.samples.push(value);
  else {
    const index = randomBelow(state, state.total);
    if (index < state.capacity) state.samples[Number(index)] = value;
  }
}

export function mergeReservoir(left: QuantileReservoir, right: QuantileReservoir): QuantileReservoir {
  if (left.capacity !== right.capacity) throw new Error('Quantile reservoir capacities differ');
  const result = { ...left, samples: [...left.samples], hasInput: left.hasInput || right.hasInput };
  if (right.total <= right.capacity) {
    for (const value of right.samples) insertReservoir(result, value);
  } else if (left.total <= left.capacity) {
    const previous = result.samples;
    result.samples = [...right.samples];
    result.total = right.total;
    for (const value of previous) insertReservoir(result, value);
  } else {
    result.total = left.total + right.total > MAX_COUNT ? MAX_COUNT : left.total + right.total;
    const frequency = Number(result.total) / Number(right.total);
    const capacity = Number(result.capacity);
    if (frequency * 2 >= capacity) {
      const index = randomBelow(result, BigInt(Math.trunc(frequency)));
      if (index < result.capacity) result.samples[Number(index)] = right.samples[Number(index)];
    } else {
      for (let i = 0; i < capacity; i += frequency) {
        const index = Math.trunc(i);
        result.samples[index] = right.samples[index];
      }
    }
  }
  return result;
}

export function reservoirRngText(rng: bigint): string {
  return `${MULTIPLIER} 0 ${rng}`;
}

export function parseReservoirRng(text: string): bigint {
  const match = /^(\d+) (\d+) (\d+)$/.exec(text);
  if (match === null || BigInt(match[1]!) !== MULTIPLIER || BigInt(match[2]!) !== 0n) throw new Error('Invalid quantile reservoir random state');
  const rng = BigInt(match[3]!);
  if (rng > MAX_COUNT || (rng & 3n) !== 3n) throw new Error('Invalid quantile reservoir random state');
  return rng;
}

function decimalInterpolation(a: bigint, b: bigint, fraction: number): bigint {
  if (fraction === 0) return a;
  const bits = Buffer.allocUnsafe(8);
  bits.writeDoubleLE(fraction);
  const raw = bits.readBigUInt64LE();
  const exponent = Number((raw >> 52n) & 0x7ffn);
  const numerator = (raw & 0x000f_ffff_ffff_ffffn) | (exponent === 0 ? 0n : 1n << 52n);
  const denominator = 1n << BigInt(exponent === 0 ? 1074 : 1075 - exponent);
  return (a * (denominator - numerator) + b * numerator) / denominator;
}

export function reservoirQuantiles(
  samples: readonly unknown[], levels: readonly (number | bigint)[] | undefined,
  plural: boolean, native: 'decimal' | 'temporal' | undefined, empty: unknown,
): unknown {
  const sorted = [...samples].sort((a, b) => {
    const x = typeof a === 'boolean' ? Number(a) : a as number | bigint;
    const y = typeof b === 'boolean' ? Number(b) : b as number | bigint;
    return x < y ? -1 : x > y ? 1 : 0;
  });
  const results = (levels ?? [0.5]).map((level) => {
    if (sorted.length === 0) return empty;
    const index = Number(level) * (sorted.length - 1);
    const left = Math.floor(index);
    const a = sorted[left] as number | bigint | boolean;
    if (left + 1 === sorted.length) return native === 'decimal' ? a : Number(a);
    const b = sorted[left + 1] as number | bigint | boolean;
    const fraction = index - left;
    if (native === 'decimal') return decimalInterpolation(BigInt(a), BigInt(b), fraction);
    const value = Number(a) * (1 - fraction) + Number(b) * fraction;
    return native === 'temporal' ? Math.trunc(value) : value;
  });
  return plural ? results : results[0];
}

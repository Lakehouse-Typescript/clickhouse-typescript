import { cityHash64 } from '../cityhash.js';
import { ClickHouseError } from '../../error-definitions.js';
import { increment, numberOrder, pairOrder, trivialOrder, valueHasher, type CountKey, type EntryOrder } from './count-map.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { StateWriter, type StateReader } from './stream.js';
import {
  defaultValueOf, illegalArgument, isFloatType, isNativeNumberType, plainType, requireNoParameters, requirePlainCall, toNumber, wrongArgumentCount,
} from './support.js';
import {
  arrayElementDataType, isArrayDataType, isMapDataType, isTupleDataType, isVariantDataType, type ArrayDataType, type DataType,
} from '../types.js';

type Counts = Map<CountKey, number>;

function writeCounts(
  counts: Counts, order: EntryOrder<CountKey>, bytesOf: (key: CountKey) => Buffer, out: StateWriter,
): void {
  out.varuint(counts.size);
  for (const key of order(counts.keys(), bytesOf)) {
    out.raw(bytesOf(key));
    out.u64(counts.get(key)!);
  }
}

function readCounts(input: StateReader, keySize: number, readKey: (input: StateReader) => CountKey): Counts {
  const size = input.size();
  input.expect(size * (keySize + 8));
  const counts: Counts = new Map();
  for (let index = 0; index < size; index += 1) {
    const key = readKey(input);
    increment(counts, key, Number(input.u64()));
  }
  return counts;
}

function mergeCounts(target: Counts, source: Counts): void {
  for (const [key, count] of source) increment(target, key, count);
}

const latin1 = (key: CountKey): Buffer => Buffer.from(key as string, 'latin1');

function valueBytes(type: DataType, value: unknown): Buffer {
  const out = new StateWriter();
  out.value(type, value);
  return out.finish();
}

/** JavaScript maps treat 0 and -0 as one key, ClickHouse does not. */
const NEGATIVE_ZERO = '-0';

const entropy: AggregateDefinition = {
  name: 'entropy',
  resolve: (call): AggregateImplementation<{ counts: Counts }> => {
    requireNoParameters(call);
    if (call.types.length === 0) throw wrongArgumentCount(`Incorrect number of arguments for aggregate function ${call.name}`);
    const type = plainType(call.types[0]!);
    const numeric = call.types.length === 1 &&
      /^(?:U?Int(?:8|16|32|64)|Int128|U?Int256|B?Float\d+|Bool|Date|DateTime(?:\(.*)?|Enum.*|IPv4|UUID)$/.test(type);
    const float = isFloatType(type);
    const bytesOf = numeric ? (key: CountKey): Buffer => valueBytes(type, key === NEGATIVE_ZERO && float ? -0 : key) : latin1;
    const order = numeric || call.types.length === 1 && type === 'IPv6' ? numberOrder : trivialOrder;
    const hash = numeric ? undefined : call.types.length === 1 && type === 'IPv6'
      ? (values: readonly unknown[]): string => valueBytes(type, values[0]).toString('latin1') : valueHasher(call.types.map(plainType));
    const keySize = numeric ? valueBytes(type, defaultValueOf(type)).length : 16;
    return {
      resultType: 'Float64',
      create: () => ({ counts: new Map() }),
      add: ({ counts }, values) => {
        if (hash !== undefined) {
          increment(counts, hash(values));
          return;
        }
        const value = values[0] as CountKey;
        if (!float) increment(counts, value);
        else if (!Number.isNaN(value)) increment(counts, Object.is(value, -0) ? NEGATIVE_ZERO : value);
      },
      merge: (state, other) => { mergeCounts(state.counts, other.counts); },
      write: ({ counts }, out) => { writeCounts(counts, order, bytesOf, out); },
      read: (input) => ({
        counts: readCounts(input, keySize, numeric ? (source) => {
          const value = source.value(type) as CountKey;
          return Object.is(value, -0) ? NEGATIVE_ZERO : value;
        } : (source) => source.raw(16).toString('latin1')),
      }),
      finalize: ({ counts }) => {
        let total = 0;
        for (const count of counts.values()) total += count;
        let sum = 0;
        for (const key of order(counts.keys(), bytesOf)) {
          const frequency = counts.get(key)! / total;
          sum += frequency * Math.log2(frequency);
        }
        return 0 - sum;
      },
    };
  },
};

/** The counts of a contingency table. The keys are 64-bit hashes of the values, as raw bytes. */
interface CrossTab {
  count: number;
  readonly a: Counts;
  readonly b: Counts;
  readonly ab: Counts;
}

/** Hashes the stored bytes of a value. */
function dataHasher(type: DataType): (value: unknown) => string {
  if (isArrayDataType(type) && !isNativeNumberType(arrayElementDataType(type)) || isTupleDataType(type) || isMapDataType(type) ||
      isVariantDataType(type) ||
      type === 'Dynamic') {
    return () => { throw new ClickHouseError('NOT_IMPLEMENTED', `Method getDataAt is not supported for ${type}`); };
  }
  const cache = new Map<unknown, string>();
  return (value) => {
    let hash = Object.is(value, -0) ? undefined : cache.get(value);
    if (hash === undefined) {
      const data = type === 'String' ? Buffer.from(value as string) :
        Array.isArray(value) ? Buffer.concat(value.map((item) => valueBytes(arrayElementDataType(type as ArrayDataType), item)))
          : valueBytes(type, value);
      const bytes = Buffer.allocUnsafe(8);
      bytes.writeBigUInt64LE(cityHash64(data));
      hash = bytes.toString('latin1');
      if (cache.size >= 4096) cache.clear();
      if (!Object.is(value, -0) && typeof value !== 'object') cache.set(value, hash);
    }
    return hash;
  };
}

/** Chi-squared divided by the row count, in the order of operations that gives the last digits of ClickHouse. */
function phiSquared({ a, b, ab }: CrossTab): number {
  let sum = 0;
  for (const key of pairOrder(ab.keys(), latin1)) {
    const observed = ab.get(key)!;
    sum += observed * observed / (a.get((key as string).slice(0, 8))! * b.get((key as string).slice(8))!);
  }
  return Math.max(0, sum - 1);
}

function crossTab(name: string, result: (state: CrossTab) => number): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<CrossTab> => {
      requirePlainCall(call, 2);
      const hashA = dataHasher(plainType(call.types[0]!));
      const hashB = dataHasher(plainType(call.types[1]!));
      return {
        resultType: 'Float64',
        create: () => ({ count: 0, a: new Map(), b: new Map(), ab: new Map() }),
        add: (state, values) => {
          const a = hashA(values[0]);
          const b = hashB(values[1]);
          state.count += 1;
          increment(state.a, a);
          increment(state.b, b);
          increment(state.ab, a + b);
        },
        merge: (state, other) => {
          state.count += other.count;
          mergeCounts(state.a, other.a);
          mergeCounts(state.b, other.b);
          mergeCounts(state.ab, other.ab);
        },
        write: (state, out) => {
          out.u64(state.count);
          writeCounts(state.a, trivialOrder, latin1, out);
          writeCounts(state.b, trivialOrder, latin1, out);
          writeCounts(state.ab, pairOrder, latin1, out);
        },
        read: (input) => {
          const key = (size: number) => (source: StateReader): string => source.raw(size).toString('latin1');
          const count = Number(input.u64());
          return { count, a: readCounts(input, 8, key(8)), b: readCounts(input, 8, key(8)), ab: readCounts(input, 16, key(16)) };
        },
        finalize: (state) => state.count < 2 ? NaN : result(state),
      };
    },
  };
}

const cramersV = crossTab('cramersV', (state) => Math.sqrt(phiSquared(state) / (Math.min(state.a.size, state.b.size) - 1)));

const cramersVBiasCorrected = crossTab('cramersVBiasCorrected', (state) => {
  const a = state.a.size - 1;
  const b = state.b.size - 1;
  const rest = state.count - 1;
  const corrected = Math.max(0, phiSquared(state) - a * b / rest);
  return Math.sqrt(corrected / (Math.min(state.a.size - a * a / rest, state.b.size - b * b / rest) - 1));
});

const contingency = crossTab('contingency', (state) => {
  const phi = phiSquared(state);
  return Math.sqrt(phi / (phi + 1));
});

const theilsU = crossTab('theilsU', ({ count, a, b, ab }) => {
  let own = 0;
  for (const key of trivialOrder(a.keys(), latin1)) {
    const frequency = a.get(key)! / count;
    own += frequency * Math.log(frequency);
  }
  if (own === 0) return 0;
  let dependent = 0;
  for (const key of pairOrder(ab.keys(), latin1)) {
    const pair = ab.get(key)!;
    dependent += pair / count * Math.log(pair / b.get((key as string).slice(8))!);
  }
  return (own - dependent) / own;
});

const categoricalInformationValue: AggregateDefinition = {
  name: 'categoricalInformationValue',
  resolve: (call): AggregateImplementation<{ counts: number[] }> => {
    if (call.types.length < 2) throw wrongArgumentCount(`Aggregate function ${call.name} requires two or more arguments`);
    requireNoParameters(call);
    if (!call.types.every((type) => /^(?:UInt8|Bool)$/.test(plainType(type)))) {
      throw illegalArgument(`All the arguments of aggregate function ${call.name} should be UInt8`);
    }
    const categories = call.types.length - 1;
    // Two counters for each category and two totals, for the rows without and with the target.
    const size = 2 * (categories + 1);
    return {
      resultType: 'Array(Float64)',
      create: () => ({ counts: new Array<number>(size).fill(0) }),
      add: ({ counts }, values) => {
        const target = toNumber(values[categories]) === 0 ? 0 : 1;
        for (let index = 0; index < categories; index += 1) {
          if (toNumber(values[index]) !== 0) counts[2 * index + target]! += 1;
        }
        counts[2 * categories + target]! += 1;
      },
      merge: (state, other) => { for (let index = 0; index < size; index += 1) state.counts[index]! += other.counts[index]!; },
      write: ({ counts }, out) => { for (const count of counts) out.u64(count); },
      read: (input) => {
        input.expect(size * 8);
        return { counts: Array.from({ length: size }, () => Number(input.u64())) };
      },
      finalize: ({ counts }) => {
        const none = counts[size - 2]!;
        const all = counts[size - 1]!;
        return Array.from({ length: categories }, (_, index) => {
          const without = counts[2 * index]! / none;
          const withTarget = counts[2 * index + 1]! / all;
          return (without - withTarget) * Math.log(without / withTarget);
        });
      },
    };
  },
};

export const dependenceAggregates: readonly AggregateDefinition[] = [
  entropy, cramersV, cramersVBiasCorrected, contingency, theilsU, categoricalInformationValue,
];

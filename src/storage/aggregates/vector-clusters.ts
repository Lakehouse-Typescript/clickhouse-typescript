import { ClickHouseError } from '../../error-definitions.js';
import { hierarchicalKMeans, mixSeed } from '../k-means.js';
import { Pcg32 } from '../pcg.js';
import { arrayElementDataType, isArrayDataType, type AggregateFunctionParameter } from '../types.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { badArguments, illegalArgument, wrongArgumentCount } from './support.js';

/** A random sample of the rows, with at most `sample_cap` vectors. */
interface VectorSample {
  size: number;
  rows: number;
  vectors: Float32Array[];
  random: Pcg32;
}

const NAME = 'hierarchicalKMeans';
const PARAMETERS = ['k', 'branching', 'max_iter', 'sample_cap', 'seed', 'cosine_distance'] as const;
const DEFAULTS = [0n, 16n, 20n, 1_000_000n, 0n, 0n] as const;
const LARGEST_SAMPLE = 0xffff_ffffn;

function integerParameter(value: AggregateFunctionParameter, name: string): bigint {
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'bigint' && value >= 0n) return value;
  const text = typeof value === 'bigint' ? `Int64_${value}` : typeof value === 'number' ? `Float64_${value}` : `'${String(value)}'`;
  throw badArguments(`${NAME}: parameter ${name} must be a non-negative integer, got ${text}`);
}

function checkedParameters(parameters: readonly AggregateFunctionParameter[]): readonly bigint[] {
  if (parameters.length === 0) throw wrongArgumentCount(`Aggregate function ${NAME} requires at least the parameter k`);
  if (parameters.length > PARAMETERS.length) {
    throw wrongArgumentCount(
      `Aggregate function ${NAME} accepts at most 6 parameters (${PARAMETERS.join(', ')}), got ${parameters.length}`);
  }
  const values = PARAMETERS.map((name, index) => index < parameters.length ? integerParameter(parameters[index]!, name) : DEFAULTS[index]!);
  const [clusters, branching, iterations, capacity] = values as [bigint, bigint, bigint, bigint];
  if (clusters === 0n) throw badArguments(`${NAME}: k must be greater than 0`);
  if (branching < 2n) throw badArguments(`${NAME}: branching must be at least 2, got ${branching}`);
  if (iterations === 0n) throw badArguments(`${NAME}: max_iter must be greater than 0`);
  if (capacity > LARGEST_SAMPLE) throw badArguments(`${NAME}: sample_cap must not exceed ${LARGEST_SAMPLE}, got ${capacity}`);
  if (capacity < clusters) {
    throw badArguments(`${NAME}: sample_cap (${capacity}) must be at least k (${clusters}), ` +
      'otherwise the reservoir cannot hold enough points to train k centroids');
  }
  return values;
}

/** `count` of the vectors, by a partial Fisher-Yates shuffle. */
function randomPart(vectors: readonly Float32Array[], count: number, random: Pcg32): Float32Array[] {
  const shuffled = [...vectors];
  for (let index = 0; index < count; index += 1) {
    const target = index + random.below(shuffled.length - index);
    [shuffled[index], shuffled[target]] = [shuffled[target]!, shuffled[index]!];
  }
  return shuffled.slice(0, count);
}

const vectorClusters: AggregateDefinition = {
  name: NAME,
  resolve: (call): AggregateImplementation<VectorSample> => {
    const [clusters, branching, iterations, capacity, seed, cosine] = checkedParameters(call.parameters) as
      [bigint, bigint, bigint, bigint, bigint, bigint];
    if (call.types.length !== 1) {
      throw wrongArgumentCount(`Aggregate function ${NAME} requires exactly one argument (the vector column)`);
    }
    const type = call.types[0]!;
    if (!isArrayDataType(type) || !/^(?:B?Float\d+)$/.test(arrayElementDataType(type))) {
      throw illegalArgument(`Aggregate function ${NAME} requires an array of floats`);
    }
    const limit = Number(capacity);
    const checkSize = (state: VectorSample, size: number): void => {
      if (state.size === 0) state.size = size;
      else if (state.size !== size) {
        throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH', `${NAME}: got a vector of size ${size} but expected ${state.size}`);
      }
    };
    const insert = (state: VectorSample, vector: ArrayLike<number>): void => {
      state.rows += 1;
      if (state.vectors.length < limit) {
        state.vectors.push(Float32Array.from(vector));
        return;
      }
      const index = state.random.below(state.rows);
      if (index < limit) state.vectors[index] = Float32Array.from(vector);
    };
    return {
      resultType: 'Array(Array(Float32))',
      create: () => ({ size: 0, rows: 0, vectors: [], random: new Pcg32(mixSeed(seed)) }),
      add: (state, values) => {
        const vector = values[0] as readonly number[];
        if (vector.length === 0) throw badArguments(`${NAME}: input vector must not be empty`);
        checkSize(state, vector.length);
        let nonZero = false;
        for (const value of vector) {
          const single = Math.fround(value);
          if (!Number.isFinite(single)) {
            throw new ClickHouseError('INCORRECT_DATA', `${NAME}: input vector must not contain non-finite values (NaN or Inf)`);
          }
          if (single !== 0) nonZero = true;
        }
        if (cosine !== 0n && !nonZero) {
          throw badArguments(`${NAME}: zero-norm vectors are not allowed with cosine_distance = 1 ` +
            '(cosine is undefined for a vector with no direction)');
        }
        insert(state, vector);
      },
      merge: (state, other) => {
        if (other.rows === 0) return;
        checkSize(state, other.size);
        if (state.rows === 0 || state.rows <= limit && other.rows > limit) {
          const { vectors } = state;
          state.vectors = [...other.vectors];
          state.rows = other.rows;
          state.random = other.random.copy();
          for (const vector of vectors) insert(state, vector);
        } else if (other.rows <= limit) {
          for (const vector of other.vectors) insert(state, vector);
        } else {
          let ours = 0;
          let left = state.rows;
          let others = other.rows;
          for (let index = 0; index < limit; index += 1) {
            if (state.random.below(left + others) < others) others -= 1;
            else {
              left -= 1;
              ours += 1;
            }
          }
          state.vectors = [...randomPart(state.vectors, ours, state.random), ...randomPart(other.vectors, limit - ours, state.random)];
          state.rows += other.rows;
        }
      },
      write: ({ size, rows, vectors, random }, out) => {
        out.varuint(size);
        out.varuint(rows);
        out.varuint(vectors.length * size);
        for (const vector of vectors) for (const value of vector) out.f32(value);
        out.string(Buffer.from(random.toString()));
      },
      read: (input) => {
        const size = Number(input.varuint());
        const rows = Number(input.varuint());
        const numbers = input.size();
        if (size === 0 ? numbers > 0 : numbers % size !== 0) {
          throw new ClickHouseError('INCORRECT_DATA', `Invalid state of aggregate function ${NAME}`);
        }
        const vectors = Array.from({ length: size === 0 ? 0 : numbers / size }, () => Float32Array.from({ length: size }, () => input.f32()));
        const random = Pcg32.parse(input.string().toString('latin1'));
        if (random === undefined || vectors.length > limit || vectors.length > rows || size === 0 && rows > 0) {
          throw new ClickHouseError('INCORRECT_DATA', `Invalid state of aggregate function ${NAME}`);
        }
        return { size, rows, vectors, random };
      },
      finalize: ({ vectors }) => vectors.length === 0 ? [] : hierarchicalKMeans(vectors, {
        clusters: Number(clusters), branching: Number(branching), iterations: Number(iterations), seed, cosine: cosine !== 0n,
      }).map((center) => [...center]),
    };
  },
};

export const vectorClusterAggregates: readonly AggregateDefinition[] = [vectorClusters];

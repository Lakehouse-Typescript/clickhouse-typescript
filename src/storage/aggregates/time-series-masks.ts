import { ClickHouseError } from '../../error-definitions.js';
import { arrayElementDataType, isArrayDataType, type DataType } from '../types.js';
import type { AggregateCall, AggregateDefinition, AggregateImplementation } from './registry.js';
import { illegalArgument, integerLayout, plainType, requireNoParameters, wrongArgumentCount } from './support.js';

const STATE_VERSION = 1;

/** The chosen series of one time step: a heap with the entry on top that leaves first. */
interface Step {
  readonly limit: number;
  readonly ranks: (number | bigint)[];
  readonly keys: bigint[];
}

interface Selection {
  steps: Step[] | undefined;
}

type Kind = 'top' | 'bottom' | 'limit';

/** Whether an entry leaves the selection before another one. Equal ranks prefer the smaller key. */
type LeavesFirst = (rank: number | bigint, key: bigint, otherRank: number | bigint, otherKey: bigint) => boolean;

function ordering(kind: Kind): LeavesFirst {
  return (rank, key, otherRank, otherKey) => {
    const missing = rank !== rank;
    const otherMissing = otherRank !== otherRank;
    if (missing || otherMissing) return missing && otherMissing ? key > otherKey : missing;
    if (rank === otherRank) return key > otherKey;
    return kind === 'top' ? rank < otherRank : rank > otherRank;
  };
}

/** Moves an entry up from the last place, like `std::push_heap`. */
function siftUp({ ranks, keys }: Step, start: number, rank: number | bigint, key: bigint, leavesFirst: LeavesFirst): void {
  let at = start;
  while (at > 0) {
    const parent = at - 1 >> 1;
    if (!leavesFirst(rank, key, ranks[parent]!, keys[parent]!)) break;
    ranks[at] = ranks[parent]!;
    keys[at] = keys[parent]!;
    at = parent;
  }
  ranks[at] = rank;
  keys[at] = key;
}

function offer(step: Step, rank: number | bigint, key: bigint, leavesFirst: LeavesFirst): void {
  const { limit, ranks, keys } = step;
  const size = ranks.length;
  if (size < limit) {
    siftUp(step, size, rank, key, leavesFirst);
    return;
  }
  if (limit === 0 || !leavesFirst(ranks[0]!, keys[0]!, rank, key)) return;
  // Like `std::pop_heap`: the hole of the top sinks to a leaf, and the last entry rises from there.
  const lastRank = ranks[size - 1]!;
  const lastKey = keys[size - 1]!;
  let hole = 0;
  for (let child = 1; child < size; child = 2 * hole + 1) {
    if (child + 1 < size && leavesFirst(ranks[child + 1]!, keys[child + 1]!, ranks[child]!, keys[child]!)) child += 1;
    ranks[hole] = ranks[child]!;
    keys[hole] = keys[child]!;
    hole = child;
  }
  if (hole < size - 1) siftUp(step, hole, lastRank, lastKey, leavesFirst);
  siftUp(step, size - 1, rank, key, leavesFirst);
}

function checkTypes(call: AggregateCall, kind: Kind): { readonly manyLimits: boolean } {
  const { name } = call;
  requireNoParameters(call);
  const names = kind === 'limit' ? ['k', 'key', 'sampling_key', 'values'] : ['k', 'key', 'values'];
  if (call.types.length !== names.length) {
    throw wrongArgumentCount(`Aggregate function ${name} requires ${names.length} arguments: ${name}(${names.join(', ')})`);
  }
  const reject = (index: number, expected: string): never => {
    const position = `${index + 1}${['st', 'nd', 'rd', 'th'][index]}`;
    throw illegalArgument(`Illegal type ${call.types[index]} of ${position} argument (${names[index]}) for aggregate function ${name}, expected ${expected}`);
  };
  const limitType = call.types[0]!;
  const manyLimits = isArrayDataType(limitType);
  const layout = integerLayout(manyLimits ? arrayElementDataType(limitType) : limitType);
  if (layout?.signed !== false || layout.bits > 64) reject(0, 'an unsigned integer or an array of unsigned integers');
  names.slice(1, -1).forEach((_, index) => { if (call.types[index + 1] !== 'UInt64') reject(index + 1, 'UInt64'); });
  const last = names.length - 1;
  const valuesType = call.types[last]!;
  if (!isArrayDataType(valuesType) || !/^Float(?:32|64)$/.test(plainType(arrayElementDataType(valuesType)))) {
    reject(last, 'an array of Float32, Float64, Nullable(Float32) or Nullable(Float64)');
  }
  return { manyLimits };
}

function timeSeriesMasks(name: string, kind: Kind): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<Selection> => {
      const { manyLimits } = checkTypes(call, kind);
      const leavesFirst = ordering(kind);
      const badArguments = (message: string): ClickHouseError => new ClickHouseError('BAD_ARGUMENTS', `Aggregate function ${name} ${message}`);
      const last = kind === 'limit' ? 3 : 2;
      const rankType: DataType = kind === 'limit' ? 'UInt64' : 'Float64';
      const prepareSteps = (state: Selection, limits: unknown, size: number): Step[] => {
        if (state.steps !== undefined && state.steps.length !== size) {
          throw badArguments(`requires all \`values\` arrays to have the same size, got ${size} and ${state.steps.length}`);
        }
        if (manyLimits && (limits as readonly unknown[]).length !== size) {
          throw badArguments('requires the `k` array to have the same size as the `values` array, ' +
            `got ${(limits as readonly unknown[]).length} and ${size}`);
        }
        const limitAt = (index: number): number => Number(manyLimits ? (limits as readonly (number | bigint)[])[index] : limits);
        if (state.steps === undefined) {
          return state.steps = Array.from({ length: size }, (_, index) => ({ limit: limitAt(index), ranks: [], keys: [] }));
        }
        state.steps.forEach(({ limit }, index) => {
          if (limit !== limitAt(index)) throw badArguments(`requires the same \`k\` for all rows, got ${limitAt(index)} and ${limit}`);
        });
        return state.steps;
      };
      return {
        resultType: 'Array(Tuple(key UInt64, steps_mask Array(UInt8)))' as DataType,
        create: () => ({ steps: undefined }),
        add: (state, args) => {
          const values = args[last] as readonly (number | null)[];
          const key = args[1] as bigint;
          const steps = prepareSteps(state, args[0], values.length);
          for (let index = 0; index < values.length; index += 1) {
            const value = values[index]!;
            if (value !== null) offer(steps[index]!, kind === 'limit' ? args[2] as bigint : value, key, leavesFirst);
          }
        },
        merge: (state, other) => {
          if (other.steps === undefined) return;
          if (state.steps === undefined) {
            state.steps = other.steps;
            return;
          }
          const { steps } = state;
          if (steps.length !== other.steps.length || other.steps.some(({ limit }, index) => limit !== steps[index]!.limit)) {
            throw new ClickHouseError('BAD_ARGUMENTS', `Cannot merge states of aggregate function ${name} created with different arguments: ` +
              'the sizes of the `values` arrays and the values of `k` must be the same for all rows');
          }
          other.steps.forEach(({ ranks, keys }, index) => {
            for (let entry = 0; entry < ranks.length; entry += 1) offer(steps[index]!, ranks[entry]!, keys[entry]!, leavesFirst);
          });
        },
        write: (state, out) => {
          out.u8(STATE_VERSION);
          out.bool(state.steps !== undefined);
          if (state.steps === undefined) return;
          out.varuint(state.steps.length);
          for (const { limit } of state.steps) out.u64(limit);
          for (const { ranks, keys } of state.steps) {
            out.varuint(ranks.length);
            ranks.forEach((rank, index) => {
              out.value(rankType, rank);
              out.u64(keys[index]!);
            });
          }
        },
        read: (input) => {
          const version = input.u8();
          if (version !== STATE_VERSION) {
            throw new ClickHouseError('INCORRECT_DATA', `Unknown version ${version} of the state of ${name}`);
          }
          if (!input.bool()) return { steps: undefined };
          const limits = Array.from({ length: input.size() }, () => Number(input.u64()));
          const steps = limits.map((limit): Step => {
            const step: Step = { limit, ranks: [], keys: [] };
            for (let left = input.size(); left > 0; left -= 1) {
              step.ranks.push(input.value(rankType) as number | bigint);
              step.keys.push(input.u64());
            }
            return step;
          });
          return { steps };
        },
        finalize: ({ steps = [] }) => {
          const masks = new Map<bigint, number[]>();
          steps.forEach(({ keys }, index) => {
            for (const key of keys) {
              let mask = masks.get(key);
              if (mask === undefined) masks.set(key, mask = new Array<number>(steps.length).fill(0));
              mask[index] = 1;
            }
          });
          return [...masks].sort(([left], [right]) => left < right ? -1 : 1);
        },
      };
    },
  };
}

export const timeSeriesMaskAggregates: readonly AggregateDefinition[] = [
  timeSeriesMasks('timeSeriesTopKMasks', 'top'), timeSeriesMasks('timeSeriesBottomKMasks', 'bottom'),
  timeSeriesMasks('timeSeriesLimitKMasks', 'limit'),
];

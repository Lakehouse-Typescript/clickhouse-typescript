import { ClickHouseError } from '../../error-definitions.js';
import { Pcg32, randomSeed } from '../pcg.js';
import { arrayElementDataType, isArrayDataType, type AggregateFunctionParameter } from '../types.js';
import { groupArrayCodec } from './element-codec.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { illegalArgument, requireArguments, wrongArgumentCount } from './support.js';
import { valueSetLayout } from './value-set.js';

/** Values that all arrays so far had in common, by their identity. */
interface Intersection {
  /** The number of arrays and merges. 0 means that the state saw no array. */
  version: number;
  values: Map<unknown, unknown>;
}

/** The set of ClickHouse starts with 256 cells. */
const SET_CAPACITY = 256;

const groupArrayIntersect: AggregateDefinition = {
  name: 'groupArrayIntersect',
  resolve: (call): AggregateImplementation<Intersection> => {
    requireArguments(call, 1);
    if (call.parameters.length > 0) {
      throw wrongArgumentCount(`Incorrect number of parameters for aggregate function ${call.name}, should be 0`);
    }
    const [array] = call.types;
    if (!isArrayDataType(array!)) throw illegalArgument(`Aggregate function ${call.name} accepts only array type argument`);
    const layout = valueSetLayout(arrayElementDataType(array));
    const ordered = ({ values }: Intersection): unknown[] => layout.order(values.values(), SET_CAPACITY);
    return {
      resultType: array,
      create: () => ({ version: 0, values: new Map() }),
      add: (state, arguments_) => {
        const items = arguments_[0] as readonly unknown[];
        state.version += 1;
        if (state.version > 1 && state.values.size === 0) return;
        const values = new Map<unknown, unknown>();
        for (const item of items) {
          const key = layout.key(item);
          if (!values.has(key) && (state.version === 1 || state.values.has(key))) values.set(key, item);
        }
        state.values = values;
      },
      merge: (state, other) => {
        if (other.version === 0) return;
        state.version += 1;
        if (state.version === 1) {
          state.values = other.values;
          return;
        }
        if (state.values.size === 0) return;
        const [from, against] = other.values.size < state.values.size ? [other, state] : [state, other];
        const values = new Map<unknown, unknown>();
        for (const item of ordered(from)) {
          const key = layout.key(item);
          if (against.values.has(key)) values.set(key, item);
        }
        state.values = values;
      },
      write: (state, out) => {
        out.varuint(state.version);
        out.varuint(state.values.size);
        for (const value of ordered(state)) layout.codec.write(out, value);
      },
      read: (input) => {
        const version = Number(input.varuint());
        const values = new Map<unknown, unknown>();
        for (let left = input.size(); left > 0; left -= 1) {
          const value = layout.codec.read(input);
          values.set(layout.key(value), value);
        }
        return { version, values };
      },
      finalize: ordered,
    };
  },
};

interface Sample {
  values: unknown[];
  total: number;
  random: Pcg32;
}

function positiveParameter(name: string, value: AggregateFunctionParameter): bigint {
  if (typeof value === 'boolean') value = value ? 1n : 0n;
  if (typeof value === 'bigint' && value > 0n) return value;
  throw new ClickHouseError('BAD_ARGUMENTS', `Parameter for aggregate function ${name} should be positive number`);
}

const groupArraySample: AggregateDefinition = {
  name: 'groupArraySample',
  resolve: (call): AggregateImplementation<Sample> => {
    requireArguments(call, 1);
    const [size, seed] = call.parameters;
    if (size === undefined || call.parameters.length > 2) {
      throw wrongArgumentCount(`Incorrect number of parameters for aggregate function ${call.name}, should be 1 or 2`);
    }
    const limit = Number(positiveParameter(call.name, size));
    const fixedSeed = seed === undefined ? undefined : positiveParameter(call.name, seed);
    const type = call.types[0]!;
    const codec = groupArrayCodec(type);
    const insert = (state: Sample, value: unknown): void => {
      state.total += 1;
      if (state.values.length < limit) {
        state.values.push(value);
        return;
      }
      const index = state.random.below(state.total);
      if (index < limit) state.values[index] = value;
    };
    return {
      resultType: `Array(${type})`,
      create: () => ({ values: [], total: 0, random: new Pcg32(fixedSeed ?? randomSeed()) }),
      add: (state, values) => { insert(state, values[0]); },
      merge: (state, other) => {
        if (other.total <= limit) {
          for (const value of other.values) insert(state, value);
        } else if (state.total <= limit) {
          const { values } = state;
          state.values = other.values;
          state.total = other.total;
          for (const value of values) insert(state, value);
        } else {
          const { values, random } = state;
          for (let index = 1; index < values.length; index += 1) {
            const target = random.below(index + 1);
            [values[index], values[target]] = [values[target], values[index]];
          }
          state.total += other.total;
          for (let index = 0; index < limit; index += 1) if (random.below(state.total) < other.total) values[index] = other.values[index];
        }
      },
      write: ({ values, total, random }, out) => {
        out.varuint(values.length);
        for (const value of values) codec.write(out, value);
        out.u64(total);
        out.string(Buffer.from(random.toString()));
      },
      read: (input) => {
        const values = Array.from({ length: input.size() }, () => codec.read(input));
        const total = Number(input.u64());
        const random = Pcg32.parse(input.string().toString('latin1'));
        if (random === undefined) {
          throw new ClickHouseError('INCORRECT_DATA', `Invalid random state of aggregate function ${call.name}`);
        }
        return { values, total, random };
      },
      finalize: ({ values }) => [...values],
    };
  },
};

export const groupArrayAggregates: readonly AggregateDefinition[] = [groupArrayIntersect, groupArraySample];

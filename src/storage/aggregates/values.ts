import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../types.js';
import { canBeInsideNullable, isNullable, nothingInstance, NULL_ONLY, nullableResult } from './null-rules.js';
import type { AggregateCall, AggregateDefinition, AggregateImplementation } from './registry.js';
import { singleValueCodec } from './single-value.js';
import { compareTypedAggregateValues } from '../aggregate-state.js';
import { defaultValueOf, illegalArgument, requireNoParameters, requirePlainCall } from './support.js';

interface RespectedValue {
  has: boolean;
  value: unknown;
}

/** `any` and `anyLast` that also return a NULL. */
function respectNulls(name: string, last: boolean): AggregateDefinition {
  return {
    name, nulls: 'keep',
    resolve: (call): AggregateImplementation<RespectedValue> => {
      requirePlainCall(call, 1);
      const type = call.types[0]!;
      return {
        resultType: type,
        create: () => ({ has: false, value: null }),
        add: (state, values) => {
          if (state.has && !last) return;
          state.has = true;
          state.value = values[0];
        },
        merge: (state, other) => {
          if (other.has && (last || !state.has)) Object.assign(state, other);
        },
        // The first byte tells apart "no value", "NULL" and "a value follows".
        write: (state, out) => {
          out.u8(!state.has ? 1 : state.value === null ? 2 : 3);
          if (state.has && state.value !== null) out.value(type, state.value);
        },
        read: (input) => {
          const flag = input.u8();
          if (flag < 1 || flag > 3) throw new ClickHouseError('INCORRECT_DATA', `Incorrect type ${flag} in ${name}'s state`);
          return { has: flag > 1, value: flag === 3 ? input.value(type) : null };
        },
        finalize: (state) => state.has ? state.value : defaultValueOf(type),
      };
    },
  };
}

interface SingleValueState {
  has: boolean;
  value: unknown;
  /** The state got a value. This and `different` are only known in memory. */
  seen: boolean;
  different: boolean;
}

/** Returns the value of a group when all rows have the same one. Subqueries as scalars use it. */
const singleValueOrNull: AggregateDefinition = {
  name: 'singleValueOrNull',
  richerInMemory: true,
  resolve: (call): AggregateImplementation<SingleValueState> => {
    requirePlainCall(call, 1);
    const type = call.types[0]!;
    if (!canBeInsideNullable(type)) throw illegalArgument(`Nested type ${type} cannot be inside Nullable type`);
    const codec = singleValueCodec(type);
    const differs = (state: SingleValueState, value: unknown): boolean =>
      !state.has || compareTypedAggregateValues(type, state.value, value) !== 0;
    return {
      resultType: nullableResult(type),
      create: () => ({ has: false, value: null, seen: false, different: false }),
      add: (state, values) => {
        if (!state.seen) {
          state.seen = state.has = true;
          state.value = values[0];
        } else if (!state.different && differs(state, values[0])) state.different = true;
      },
      // The bytes of a state have no `seen`, so ClickHouse returns NULL for states that it read.
      merge: (state, other) => {
        if (other.different) state.different = true;
        else if (!other.has) return;
        else if (!state.seen && other.seen) {
          state.seen = state.has = true;
          state.value = other.value;
        } else if (differs(state, other.value)) state.different = true;
      },
      write: (state, out) => codec.write(out, state.has, state.value),
      read: (input) => {
        const { has, key } = codec.read(input);
        return { has, value: key, seen: false, different: false };
      },
      finalize: (state) => state.seen && !state.different ? state.value : null,
    };
  },
};

function nothing(name: string, result: (types: readonly DataType[]) => DataType, value: (type: DataType) => unknown): AggregateDefinition {
  return {
    name, ...(name === 'nothingUInt64' ? { onlyNull: 'zero' as const } : {}),
    resolve: (call) => {
      requireNoParameters(call);
      const resultType = result(call.types);
      return nothingInstance(name, resultType, value(resultType), call.types, call.parameters, {});
    },
  };
}

/** Throws with the given probability, to test how a query cleans up after an exception. */
const aggThrow: AggregateDefinition = {
  name: 'aggThrow',
  resolve: (call: AggregateCall): AggregateImplementation<undefined> => {
    const [probability = 1] = call.parameters;
    if (call.parameters.length > 1) {
      throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION', 'Aggregate function aggThrow cannot have more than one parameter');
    }
    if (typeof probability !== 'number') {
      const has = typeof probability === 'bigint' ? probability < 0n ? 'Int64' : 'UInt64' : 'String';
      throw new ClickHouseError('BAD_GET', `Bad get: has ${has}, requested Float64`);
    }
    return {
      resultType: 'UInt8',
      create: () => {
        if (Math.random() < probability) {
          throw new ClickHouseError('AGGREGATE_FUNCTION_THROW', 'Aggregate function aggThrow has thrown exception successfully');
        }
        return undefined;
      },
      add: () => undefined,
      merge: () => undefined,
      write: (_state, out) => out.u8(0),
      read: (input) => { input.u8(); return undefined; },
      finalize: () => 0,
    };
  },
};

export const valueAggregates: readonly AggregateDefinition[] = [
  respectNulls('any_respect_nulls', false),
  respectNulls('anyLast_respect_nulls', true),
  singleValueOrNull,
  nothing('nothing', (types) => types.length === 0 ? NULL_ONLY : types[0]!, (type) => isNullable(type) ? null : defaultValueOf(type)),
  nothing('nothingNull', () => NULL_ONLY, () => null),
  nothing('nothingUInt64', () => 'UInt64', () => 0n),
  aggThrow,
];

import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import {
  defaultValueOf, illegalArgument, illegalType, integerLayout, isFloatType, isNativeNumberType, plainType, requireArguments, requireNoParameters,
  wrongArgumentCount,
} from './support.js';
import type { DataType } from '../types.js';

type Numeric = number | bigint;

interface Arithmetic {
  /** `total + (to - from)` with the overflow behavior of the type. */
  advance(total: Numeric, to: Numeric, from: Numeric): Numeric;
  add(left: Numeric, right: Numeric): Numeric;
}

const FLOATS: Arithmetic = {
  advance: (total, to, from) => (total as number) + ((to as number) - (from as number)),
  add: (left, right) => (left as number) + (right as number),
};
const SINGLES: Arithmetic = {
  advance: (total, to, from) => Math.fround((total as number) + Math.fround((to as number) - (from as number))),
  add: (left, right) => Math.fround((left as number) + (right as number)),
};

function arithmetic(type: DataType): Arithmetic {
  if (isFloatType(type)) return type === 'Float64' ? FLOATS : SINGLES;
  const { signed, bits } = integerLayout(type)!;
  if (bits > 32) {
    const wrap = signed ? BigInt.asIntN : BigInt.asUintN;
    return {
      advance: (total, to, from) => wrap(bits, (total as bigint) + (to as bigint) - (from as bigint)),
      add: (left, right) => wrap(bits, (left as bigint) + (right as bigint)),
    };
  }
  const shift = 32 - bits;
  const wrap = signed ? (value: number): number => value << shift >> shift : (value: number): number => value << shift >>> shift;
  return {
    advance: (total, to, from) => wrap(Number(total) + Number(to) - Number(from)),
    add: (left, right) => wrap(Number(left) + Number(right)),
  };
}

interface DeltaState {
  seen: boolean;
  sum: Numeric;
  first: Numeric;
  last: Numeric;
}

/** ClickHouse returns UInt8 for Bool arguments. */
const numericType = (type: DataType): DataType => plainType(type) === 'Bool' ? 'UInt8' : plainType(type);

const deltaSum: AggregateDefinition = {
  name: 'deltaSum',
  resolve: (call): AggregateImplementation<DeltaState> => {
    requireNoParameters(call);
    if (call.types.length !== 1) throw wrongArgumentCount(`Incorrect number of arguments for aggregate function ${call.name}`);
    const type = numericType(call.types[0]!);
    if (integerLayout(type) === undefined && !isFloatType(type)) throw illegalType(call, call.types[0]!);
    const { advance, add } = arithmetic(type);
    const zero = defaultValueOf(type) as Numeric;
    return {
      resultType: type,
      create: () => ({ seen: false, sum: zero, first: zero, last: zero }),
      add: (state, values) => {
        const value = values[0] as Numeric;
        if (state.seen) {
          if (state.last < value) state.sum = advance(state.sum, value, state.last);
        } else {
          state.seen = true;
          state.first = value;
        }
        state.last = value;
      },
      // The states arrive in the order of their rows. A smaller first value after a larger last one is a counter reset.
      merge: (state, other) => {
        if (!other.seen) return;
        if (!state.seen) {
          Object.assign(state, other);
          return;
        }
        if (state.last < other.first) state.sum = advance(state.sum, other.first, state.last);
        else if (!(other.first < state.last)) return;
        state.sum = add(state.sum, other.sum);
        state.last = other.last;
      },
      write: (state, out) => {
        for (const value of [state.sum, state.first, state.last]) out.value(type, value);
        out.bool(state.seen);
      },
      read: (input) => {
        const sum = input.value(type) as Numeric;
        const first = input.value(type) as Numeric;
        const last = input.value(type) as Numeric;
        return { sum, first, last, seen: input.bool() };
      },
      finalize: (state) => state.sum,
    };
  },
};

interface TimedDeltaState extends DeltaState {
  firstTime: Numeric;
  lastTime: Numeric;
}

const deltaSumTimestamp: AggregateDefinition = {
  name: 'deltaSumTimestamp',
  resolve: (call): AggregateImplementation<TimedDeltaState> => {
    requireNoParameters(call);
    requireArguments(call, 2);
    const accepted = (type: DataType): boolean => isNativeNumberType(type) || integerLayout(type) !== undefined;
    const isTime = (type: DataType): boolean => type === 'Date' || /^DateTime(?:$|\()/.test(type);
    for (const type of [call.types[1]!, call.types[0]!]) {
      if (!accepted(type) && !isTime(plainType(type))) {
        throw illegalArgument(`Illegal type ${type} of argument for aggregate function ${call.name}, must be Int, Float, Date, DateTime`);
      }
    }
    const type = numericType(call.types[0]!);
    const timeType = numericType(call.types[1]!);
    if (!/^(?:U?Int(?:8|16|32|64)|Float(?:32|64))$/.test(type) || !/^(?:U?Int(?:32|64)|Float(?:32|64)|Date|DateTime.*)$/.test(timeType)) {
      throw illegalArgument(`Illegal type ${call.types[0]} of argument for aggregate function ${call.name}, this type is not supported`);
    }
    const { advance, add } = arithmetic(type);
    const zero = defaultValueOf(type) as Numeric;
    const start = defaultValueOf(timeType) as Numeric;
    const precedes = (left: TimedDeltaState, right: TimedDeltaState): boolean => left.lastTime < right.firstTime ||
      left.lastTime === right.firstTime && (right.firstTime < right.lastTime || left.firstTime < left.lastTime);
    return {
      resultType: type,
      create: () => ({ seen: false, sum: zero, first: zero, last: zero, firstTime: start, lastTime: start }),
      add: (state, values) => {
        const value = values[0] as Numeric;
        const time = values[1] as Numeric;
        if (state.seen) {
          if (state.last < value) state.sum = advance(state.sum, value, state.last);
        } else {
          state.seen = true;
          state.first = value;
          state.firstTime = time;
        }
        state.last = value;
        state.lastTime = time;
      },
      merge: (state, other) => {
        if (!other.seen) return;
        if (!state.seen) {
          Object.assign(state, other);
        } else if (precedes(state, other)) {
          if (other.first > state.last) state.sum = advance(state.sum, other.first, state.last);
          state.sum = add(state.sum, other.sum);
          state.last = other.last;
          state.lastTime = other.lastTime;
        } else if (precedes(other, state)) {
          if (state.first > other.last) state.sum = advance(state.sum, state.first, other.last);
          state.sum = add(state.sum, other.sum);
          state.first = other.first;
          state.firstTime = other.firstTime;
        } else if (state.first < other.first) {
          // All timestamps are equal: a rule that does not depend on the order.
          state.first = other.first;
          state.last = other.last;
        }
      },
      write: (state, out) => {
        out.value(type, state.sum);
        out.value(type, state.first);
        out.value(timeType, state.firstTime);
        out.value(type, state.last);
        out.value(timeType, state.lastTime);
        out.bool(state.seen);
      },
      read: (input) => {
        const sum = input.value(type) as Numeric;
        const first = input.value(type) as Numeric;
        const firstTime = input.value(timeType) as Numeric;
        const last = input.value(type) as Numeric;
        const lastTime = input.value(timeType) as Numeric;
        return { sum, first, firstTime, last, lastTime, seen: input.bool() };
      },
      finalize: (state) => state.sum,
    };
  },
};

export const deltaAggregates: readonly AggregateDefinition[] = [deltaSum, deltaSumTimestamp];

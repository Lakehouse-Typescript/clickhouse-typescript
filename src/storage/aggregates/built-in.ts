import { ClickHouseError, IncompleteStateError } from '../../error-definitions.js';
import {
  addRow, aggregateFunctionStateBinaryLength, createGroupUniqArrayKeyEncoder, createUniqExactKeyEncoder, decodeState, emptyAccumulator,
  encodeState, finalizeAccumulator, isSkippedAggregateValue, mergeAccumulators,
} from '../aggregate-state.js';
import {
  aggregateDefaultsForOnlyNull, aggregateFunctionDataType, aggregateFunctionInfo, aggregateFunctionDisplayName, isBuiltInAggregateBase,
  type AggregateFunctionParameter, type DataType,
} from '../types.js';
import type { SpaceSavingState } from '../space-saving.js';
import type { AggregateInstance, AggregateProperties } from './registry.js';
import { illegalType, wrongArgumentCount } from './support.js';

/** The functions that `aggregate-state.ts` implements, by their lower-case canonical name without combinators. */
export function builtInAggregateName(name: string): string | undefined {
  return isBuiltInAggregateBase(name) ? name : undefined;
}

export function builtInAggregateDisplayName(name: string): string {
  return aggregateFunctionDisplayName(name);
}

let inferResultType: ((stateType: DataType) => DataType | undefined) | undefined;

/** The engine knows the result types of the older functions, so it provides them here. */
export function provideBuiltInResultTypes(infer: (stateType: DataType) => DataType | undefined): void {
  inferResultType = infer;
}

export function builtInProperties(name: string): AggregateProperties {
  return aggregateDefaultsForOnlyNull(name) ? { onlyNull: 'zero' } : {};
}

interface Holder {
  value: ReturnType<typeof emptyAccumulator>;
  keys?: Set<string> | undefined;
}

/** Adapts an older function to the interface of the registry, so that it works below every combinator. */
export function resolveBuiltInAggregate(
  name: string, types: readonly DataType[], parameters: readonly AggregateFunctionParameter[], version?: 0 | 1,
): AggregateInstance {
  const shown = builtInAggregateDisplayName(name);
  let stateType: DataType;
  try {
    stateType = aggregateFunctionDataType(name, types, parameters.length === 0 ? undefined : parameters) as DataType;
    if (version === 0) stateType = stateType.replace('AggregateFunction(1, ', 'AggregateFunction(') as DataType;
  } catch (error) {
    if (error instanceof ClickHouseError) throw error;
    const single = !/^(?:arg|corr|covar|quantile\w*weighted|quantiles?deterministic|topkweighted|avgweighted|simplelinear|grouparrayinsert)/.test(name);
    if (types.length === 0 || single && types.length > 1) {
      throw wrongArgumentCount(`Aggregate function ${shown} requires single argument`);
    }
    throw illegalType({ name: shown, types, parameters }, types[0]!);
  }
  const info = aggregateFunctionInfo(stateType)!;
  const resultType = inferResultType?.(stateType);
  if (resultType === undefined) throw illegalType({ name: shown, types, parameters }, types[0]!);
  const { functionName, argumentTypes } = info;
  const width = types.length;
  const limited = ['grouparray', 'groupuniqarray', 'grouparrayarray'].includes(functionName)
    ? info.parameters?.[0] as bigint | undefined : undefined;
  const topK = functionName === 'topk' || functionName === 'topkweighted';
  const encode = (state: Holder): Buffer => encodeState(stateType, info, state.value);
  // `addRow` compares a new value with all previous values, so sets of values get an index here.
  const keyOf = functionName === 'uniqexact' ? createUniqExactKeyEncoder(argumentTypes)
    : functionName === 'groupuniqarray' ? createGroupUniqArrayKeyEncoder(argumentTypes[0]!) : undefined;
  const addToSet = (state: Holder, values: readonly unknown[]): void => {
    for (let index = 0; index < width; index += 1) if (isSkippedAggregateValue(values[index], argumentTypes[index])) return;
    const items = (functionName === 'uniqexact' ? state.value.tuples : state.value.values) as unknown[];
    const itemKey = (item: unknown): string => (keyOf as (value: unknown) => string)(item);
    const item = functionName === 'uniqexact' ? values.slice(0, width) : values[0];
    state.keys ??= new Set(items.map(itemKey));
    const key = itemKey(item);
    if (state.keys.has(key)) return;
    state.keys.add(key);
    items.push(item);
  };
  return {
    name: shown, types, parameters, definition: builtInProperties(name), resultType,
    ...(info.version === undefined ? {} : { version: info.version }),
    create: (): Holder => ({ value: emptyAccumulator(functionName, info.parameters, argumentTypes) }),
    add: (state: Holder, values) => {
      if (limited !== undefined && BigInt((state.value.values as unknown[]).length) >= limited) return;
      if (keyOf !== undefined) {
        addToSet(state, values);
        return;
      }
      if (topK) (state.value.space as SpaceSavingState).initialized = true;
      addRow(functionName, state.value, values.length === width ? values : values.slice(0, width), argumentTypes, info.parameters);
    },
    merge: (state: Holder, other: Holder) => {
      state.value = mergeAccumulators(functionName, state.value, other.value, argumentTypes, info.parameters);
      state.keys = undefined;
    },
    write: (state: Holder, out) => out.raw(encode(state)),
    read: (input): Holder => {
      let length: number | undefined;
      try {
        length = aggregateFunctionStateBinaryLength(stateType, input.data, input.offset);
      } catch {
        throw new IncompleteStateError(input.data.length + 1);
      }
      if (length === undefined) throw new ClickHouseError('NOT_IMPLEMENTED', `States of ${shown} cannot be read here`);
      return { value: decodeState(stateType, info, input.raw(length)) };
    },
    finalize: (state: Holder) => finalizeAccumulator(functionName, argumentTypes, state.value, info.parameters),
  };
}

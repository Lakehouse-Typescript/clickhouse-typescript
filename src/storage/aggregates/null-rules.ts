import { ClickHouseError } from '../../error-definitions.js';
import {
  isAggregateFunctionDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  isVariantDataType, type AggregateFunctionParameter, type DataType,
} from '../types.js';
import { stateInstance } from './combinators.js';
import type { AggregateInstance, AggregateProperties } from './registry.js';

/** The type of a NULL literal. */
export const NULL_ONLY = 'Nullable(Nothing)' as DataType;

export function isNullable(type: DataType): boolean {
  return isNullableDataType(type) || type === NULL_ONLY;
}

export function nonNullable(type: DataType): DataType {
  return isNullable(type) ? type.slice('Nullable('.length, -1) as DataType : type;
}

/** Whether an aggregate result can become Nullable. Unlike scalar functions, that includes tuples. */
export function canBeInsideNullable(type: DataType): boolean {
  return !isNullable(type) && !isArrayDataType(type) && !isMapDataType(type) && !isVariantDataType(type) &&
    !isAggregateFunctionDataType(type) && !isLowCardinalityDataType(type) && type !== 'Dynamic';
}

export function nullableResult(type: DataType): DataType {
  return canBeInsideNullable(type) ? `Nullable(${type})` as DataType : type;
}

/** The state of a function whose rows with NULL arguments are skipped. */
export interface NullState {
  present: boolean;
  readonly nested: unknown;
}

/**
 * Builds the wrapper that skips NULL rows. ClickHouse writes a flag byte before the state when the result can be NULL or
 * when the caller asks for it; without a nullable result that flag is always 1.
 */
export function skipNulls(
  nested: AggregateInstance, types: readonly DataType[],
  options: { readonly nullableResult: boolean; readonly flag: boolean; readonly condition?: boolean },
): AggregateInstance {
  const checked = types.flatMap((type, index) => isNullable(type) ? [index] : []);
  const only = checked.length === 1 ? checked[0]! : undefined;
  const condition = options.condition === true ? types.length - 1 : undefined;
  const accepts = (values: readonly unknown[]): boolean => {
    if (condition !== undefined && !values[condition]) return false;
    if (only !== undefined) return values[only] !== null;
    for (const index of checked) if (values[index] === null) return false;
    return true;
  };
  const base = { name: nested.name, types, parameters: nested.parameters, definition: nested.definition,
    ...(nested.version === undefined ? {} : { version: nested.version }) };
  if (!options.nullableResult) {
    return {
      ...base, resultType: nested.resultType,
      create: () => nested.create(),
      add: (state, values) => { if (accepts(values)) nested.add(state, values); },
      merge: (state, other) => nested.merge(state, other),
      write: (state, out) => { if (options.flag) out.u8(1); nested.write(state, out); },
      read: (input) => options.flag && !input.bool() ? nested.create() : nested.read(input),
      finalize: (state) => nested.finalize(state),
    };
  }
  return {
    ...base, resultType: nullableResult(nested.resultType),
    create: (): NullState => ({ present: false, nested: nested.create() }),
    add: (state: NullState, values) => {
      if (!accepts(values)) return;
      state.present = true;
      nested.add(state.nested, values);
    },
    merge: (state: NullState, other: NullState) => {
      if (!other.present) return;
      state.present = true;
      nested.merge(state.nested, other.nested);
    },
    write: (state: NullState, out) => {
      out.bool(state.present);
      if (state.present) nested.write(state.nested, out);
    },
    read: (input): NullState => input.bool() ? { present: true, nested: nested.read(input) } : { present: false, nested: nested.create() },
    finalize: (state: NullState) => state.present ? nested.finalize(state.nested) : null,
  };
}

/** The function without an input: `nothing`, `nothingNull` and `nothingUInt64`. */
export function nothingInstance(
  name: string, resultType: DataType, value: unknown, types: readonly DataType[],
  parameters: readonly AggregateFunctionParameter[], definition: AggregateProperties,
): AggregateInstance {
  return {
    name, types, parameters, definition, resultType,
    create: () => undefined, add: () => undefined, merge: () => undefined,
    write: (_state, out) => out.u8(0),
    read: (input) => {
      const byte = input.u8();
      if (byte !== 0) {
        throw new ClickHouseError('INCORRECT_DATA', `Incorrect state of aggregate function '${name}', ` +
          `it should contain exactly one zero byte, while it is ${byte}`);
      }
      return undefined;
    },
    finalize: () => value,
  };
}

/** Wraps a function that was resolved without Nullable for its declared, partly Nullable arguments. */
export function applyNullRules(nested: AggregateInstance, types: readonly DataType[]): AggregateInstance {
  if (types.some((type, index) => type === NULL_ONLY && nested.nullLiteralArguments?.includes(index) !== true)) {
    return nested.definition.onlyNull === 'zero'
      ? nothingInstance('nothingUInt64', 'UInt64', 0n, types, nested.parameters, nested.definition)
      : nothingInstance('nothingNull', NULL_ONLY, null, types, nested.parameters, nested.definition);
  }
  if (nested.withNullRules !== undefined) return nested.withNullRules(types);
  // A state cannot be Nullable, so the rules move below the -State combinator.
  if (nested.stateOf !== undefined) return stateInstance(applyNullRules(nested.stateOf, types));
  const zero = nested.definition.onlyNull === 'zero';
  const nullable = !zero && canBeInsideNullable(nested.resultType);
  return skipNulls(nested, types, { nullableResult: nullable, flag: nullable || zero || types.length > 1 });
}

/** The rules of -If: the condition does not make the result Nullable, and tuples stay as they are. */
export function applyConditionalNullRules(nested: AggregateInstance, types: readonly DataType[]): AggregateInstance {
  const zero = nested.definition.onlyNull === 'zero';
  const nullable = !zero && canBeInsideNullable(nested.resultType) && !isTupleDataType(nested.resultType) &&
    types.slice(0, -1).some(isNullable);
  return skipNulls(nested, types, { nullableResult: nullable, flag: nullable || zero, condition: true });
}

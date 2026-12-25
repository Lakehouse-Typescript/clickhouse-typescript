import { ClickHouseError } from '../../error-definitions.js';
import { decodeSpaceSavingKey, encodeSpaceSavingKey, spaceSavingConfig } from '../aggregate-state.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import {
  decodeSpaceSaving, emptySpaceSaving, encodeSpaceSaving, insertSpaceSaving, mergeSpaceSaving, topSpaceSaving, type SpaceSavingState,
} from '../space-saving.js';
import { illegalArgument, integerLayout, requireArguments } from './support.js';
import { isLowCardinalityDataType, lowCardinalityElementDataType, type AggregateFunctionParameter, type DataType } from '../types.js';

const MAX_SIZE = 0xff_ffffn;

/** ClickHouse converts a parameter to UInt64: floats lose their fraction and negative numbers wrap around. */
function unsignedParameter(value: AggregateFunctionParameter): bigint {
  if (typeof value === 'bigint') return BigInt.asUintN(64, value);
  if (typeof value === 'boolean') return value ? 1n : 0n;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt.asUintN(64, BigInt(Math.trunc(value)));
  if (typeof value === 'object' && value !== null && 'decimal' in value) return BigInt(Math.trunc(Number(value.decimal)));
  const type = value === null ? 'NULL' : typeof value === 'string' || value instanceof Uint8Array ? 'String'
    : Array.isArray(value) ? 'Array' : 'Tuple';
  throw new ClickHouseError('CANNOT_CONVERT_TYPE', `Cannot convert ${type} to unsigned long`);
}

function approximateTop(name: 'approx_top_k' | 'approx_top_sum'): AggregateDefinition {
  const weighted = name === 'approx_top_sum';
  return {
    name,
    caseInsensitive: true,
    richerInMemory: true,
    resolve: (call): AggregateImplementation<{ space: SpaceSavingState }> => {
      requireArguments(call, weighted ? 2 : 1);
      if (weighted && integerLayout(call.types[1]!) === undefined) {
        throw illegalArgument("The second argument for aggregate function 'topKWeighted' must have integer type");
      }
      const { count, capacity } = sizes(name, call.parameters);
      const type = (isLowCardinalityDataType(call.types[0]!) ? lowCardinalityElementDataType(call.types[0]!) : call.types[0]!) as DataType;
      const config = spaceSavingConfig([type], [1n, BigInt(capacity)]);
      return {
        resultType: `Array(Tuple(item ${type}, count UInt64, error UInt64))` as DataType,
        create: () => ({ space: emptySpaceSaving() }),
        add: (state, values) => {
          const weight = weighted ? BigInt.asUintN(64, BigInt(values[1] as number | bigint | boolean)) : 1n;
          insertSpaceSaving(state.space, encodeSpaceSavingKey(type, values[0]), weight, config);
        },
        merge: (state, other) => { state.space = mergeSpaceSaving(state.space, other.space, config); },
        write: (state, out) => { out.raw(encodeSpaceSaving(state.space, config)); },
        read: (input) => ({
          space: input.decode((data, offset) => {
            const { state, length } = decodeSpaceSaving(data, offset, config);
            return { value: state, nextOffset: offset + length };
          }) as SpaceSavingState,
        }),
        finalize: (state) => topSpaceSaving(state.space, count)
          .map((entry) => [decodeSpaceSavingKey(type, entry.key), entry.count, entry.error]),
      };
    },
  };
}

function sizes(name: string, parameters: readonly AggregateFunctionParameter[]): { count: number; capacity: number } {
  if (parameters.length > 3) {
    throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION', `Aggregate function '${name}' requires three parameters or less`);
  }
  const count = parameters.length === 0 ? 10n : unsignedParameter(parameters[0]!);
  let reserved = BigInt.asUintN(64, count * 3n);
  if (parameters.length >= 2) {
    reserved = unsignedParameter(parameters[1]!);
    if (reserved < 1n) {
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
        `Too small parameter 'reserved' for aggregate function '${name}' (got ${reserved}, minimum is 1)`);
    }
  }
  if (parameters.length === 3) {
    const option = parameters[2]!;
    if (typeof option !== 'string') {
      const type = typeof option === 'bigint' ? option < 0n ? 'Int64' : 'UInt64' : typeof option === 'number' ? 'Float64' : 'Field';
      throw new ClickHouseError('BAD_GET', `Bad get: has ${type}, requested String`);
    }
    if (option !== 'counts') {
      throw new ClickHouseError('BAD_ARGUMENTS', `Aggregate function ${name} doesn't support a parameter: ${option}`);
    }
  }
  if (count > MAX_SIZE || reserved > MAX_SIZE) {
    throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
      `Too large parameter(s) for aggregate function '${name}' (maximum is ${MAX_SIZE})`);
  }
  if (count === 0n) throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Parameter 0 is illegal for aggregate function '${name}'`);
  return { count: Number(count), capacity: Number(reserved) };
}

export const heavyHitterAggregates: readonly AggregateDefinition[] = [approximateTop('approx_top_k'), approximateTop('approx_top_sum')];

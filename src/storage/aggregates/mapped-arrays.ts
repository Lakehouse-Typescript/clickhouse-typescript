import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../decimal.js';
import {
  arrayElementDataType, isArrayDataType, isTupleDataType, tupleFields, type AggregateFunctionParameter, type ArrayDataType, type DataType,
} from '../types.js';
import { resolveBuiltInAggregate } from './built-in.js';
import type { AggregateCall, AggregateDefinition, AggregateImplementation } from './registry.js';
import {
  illegalArgument, integerLayout, isFloatType, isNumberType, plainType, requireNoParameters, wrongArgumentCount,
} from './support.js';

/** Checks the arrays of keys and values, which can also come as one tuple. */
function arrayTypes(call: AggregateCall): readonly ArrayDataType[] {
  const [first] = call.types;
  if (call.types.length === 1 && !isTupleDataType(first!)) {
    throw illegalArgument(`When function ${call.name} gets one argument it must be a tuple`);
  }
  const arrays = call.types.length === 1 ? tupleFields(first!).map((field) => field.type) : call.types;
  if (arrays.length < 2) {
    throw wrongArgumentCount(`Aggregate function ${call.name} requires at least two arguments of Array type ` +
      'or one argument of tuple of two arrays');
  }
  return arrays.map((type, index) => {
    if (isArrayDataType(type)) return type;
    throw illegalArgument(`Argument #${index + 1} for function ${call.name} must be an array, not ${type}`);
  });
}

/** The functions share the implementation of `sumMap`, `minMap` and `maxMap` over arrays. */
function mapped(name: string, base: string, stateName?: string): AggregateDefinition {
  const filtered = name.startsWith('sumMapFiltered');
  return {
    name,
    resolve: (call): AggregateImplementation<any> => {
      const arrays = arrayTypes(call);
      const keep = filtered ? keyFilter(call, arrayElementDataType(arrays[0]!)) : undefined;
      if (!filtered) requireNoParameters({ ...call, name: stateName ?? name });
      if (base.startsWith('sum')) {
        for (const array of arrays.slice(1)) {
          const type = arrayElementDataType(array);
          if (!isNumberType(type) || plainType(type) === 'Bool') {
            throw illegalArgument(`Values for -Map cannot be summed, passed type ${type}`);
          }
        }
      }
      const tuple = call.types.length === 1;
      const shared = resolveBuiltInAggregate(base, call.types, [], 1);
      return {
        ...shared,
        version: 1,
        ...(stateName === undefined ? {} : { stateName }),
        add: (state, values) => {
          let columns = (tuple ? values[0] : values.slice(0, arrays.length)) as readonly (readonly unknown[])[];
          const keys = columns[0]!;
          if (columns.some((column) => column.length !== keys.length)) {
            throw new ClickHouseError('BAD_ARGUMENTS', 'Sizes of keys and values arrays do not match');
          }
          if (keep !== undefined) columns = columns.map((column) => column.filter((_, index) => keep(keys[index])));
          shared.add(state, tuple ? [columns] : columns);
        },
      };
    },
  };
}

/** Prepares the test for the keys of the whitelist. ClickHouse compares them without type conversion. */
function keyFilter(call: AggregateCall, keyType: DataType): (key: unknown) => boolean {
  if (call.parameters.length !== 1) {
    throw wrongArgumentCount(`Aggregate function '${call.name}' requires exactly one parameter of Array type`);
  }
  const [allowed] = call.parameters;
  if (!Array.isArray(allowed)) throw illegalArgument(`Aggregate function ${call.name} requires an Array as a parameter`);
  const known = new Set((allowed as readonly AggregateFunctionParameter[]).map(parameterKey));
  const plain = plainType(keyType);
  const integral = integerLayout(plain) !== undefined || /^(?:Date|Enum)/.test(plain);
  const float = isFloatType(plain);
  if (!integral && !float && plain !== 'String' && known.size > 0 && decimalTypeInfo(plain) === undefined) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Keys of type ${keyType} are not supported by ${call.name}`);
  }
  return (key) => {
    if (key === null) return known.has('null');
    if (float) return known.has(`f${Number(key)}`);
    if (integral) return known.has(`i${typeof key === 'boolean' ? Number(key) : String(key)}`);
    return known.has(parameterKey(key as AggregateFunctionParameter));
  };
}

function parameterKey(value: AggregateFunctionParameter): string {
  if (value === null) return 'null';
  if (typeof value === 'number') return `f${value}`;
  if (typeof value === 'bigint' || typeof value === 'boolean') return `i${typeof value === 'bigint' ? value : Number(value)}`;
  if (value instanceof Uint8Array) return `b${Buffer.from(value).toString('hex')}`;
  if (typeof value === 'object' && 'decimal' in value) return `d${value.decimal}`;
  return `s${String(value)}`;
}

export const mappedArrayAggregates: readonly AggregateDefinition[] = [
  mapped('sumMappedArrays', 'summap', 'sumMap'), mapped('minMappedArrays', 'minmap', 'minMap'), mapped('maxMappedArrays', 'maxmap', 'maxMap'),
  mapped('sumMapFiltered', 'summap'), mapped('sumMapFilteredWithOverflow', 'summapwithoverflow'),
];

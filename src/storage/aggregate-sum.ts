import { decimalTypeInfo } from './decimal.js';
import { isIntervalDataType } from './interval.js';
import {
  baseDataType, isArrayDataType, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType,
  simpleAggregateFunctionInfo, type DataType,
} from './types.js';

export interface AggregateIntegerLayout {
  readonly bits: number;
  readonly signed: boolean;
}

export function aggregateIntegerLayout(type: DataType | undefined): AggregateIntegerLayout | undefined {
  if (type === undefined) return undefined;
  let scalar = type;
  while (true) {
    const simple = simpleAggregateFunctionInfo(scalar);
    if (simple !== undefined) scalar = simple.argumentType;
    else if (isLowCardinalityDataType(scalar)) scalar = lowCardinalityElementDataType(scalar);
    else if (isNullableDataType(scalar)) scalar = scalar.slice('Nullable('.length, -1) as DataType;
    else break;
  }
  if (isArrayDataType(scalar)) return undefined;
  const decimal = decimalTypeInfo(scalar);
  if (decimal !== undefined) return { bits: Math.max(128, decimal.width), signed: true };
  const base = baseDataType(scalar);
  if (base === 'Bool') return { bits: 64, signed: false };
  if (isIntervalDataType(base)) return { bits: 64, signed: true };
  const integer = /^(U?)Int(8|16|32|64|128|256|512)$/.exec(base);
  return integer === null ? undefined : {
    bits: Math.max(64, Number(integer[2])),
    signed: integer[1] !== 'U',
  };
}

export function aggregateIntegerValue(value: unknown): bigint {
  if (typeof value === 'boolean') return BigInt(Number(value));
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error('Aggregate expects integer values');
}

export function wrapAggregateInteger(value: bigint, layout: AggregateIntegerLayout): bigint {
  return layout.signed ? BigInt.asIntN(layout.bits, value) : BigInt.asUintN(layout.bits, value);
}

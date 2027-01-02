import { getHeapStatistics } from 'node:v8';
import { decimalTypeInfo } from '../storage/decimal.js';
import { removeLowCardinalityFromType } from '../storage/low-cardinality.js';
import { isNullableDataType, simpleAggregateFunctionInfo, type DataType } from '../storage/types.js';

/** Whether a function takes the type as a number of elements. A size can be a fraction, a number of places can be missing. */
export function isArrayTransformCountType(type: DataType | undefined, allowFloat = false): type is DataType {
  if (type === undefined) return false;
  const plain = removeLowCardinalityFromType(type);
  return allowFloat ? /^(?:U?Int(?:8|16|32|64)|Bool|Float32|Float64)$/.test(plain)
    : /^(?:Nullable\()?(?:U?Int(?:8|16|32|64)|Bool)\)?$/.test(plain);
}

export function arrayTransformCount(value: unknown, type: DataType, label: string, allowFloat = false): bigint {
  if (!isArrayTransformCountType(type, allowFloat)) throw new Error(`${label} expects a non-nullable integer`);
  if (value === null) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'boolean') return BigInt(value);
  if (typeof value === 'number' && Number.isFinite(value) && (allowFloat || Number.isSafeInteger(value))) {
    return BigInt(allowFloat ? Math.trunc(value) : value);
  }
  throw new Error(`${label} expects a non-nullable integer`);
}

export function checkArrayResizeAllocation(length: bigint, elementType: DataType): void {
  if (length > 0xffff_ffffn) throw new Error('arrayResize exceeds the maximum supported JavaScript array length');
  if (length <= 10_000n) return;
  const heap = getHeapStatistics();
  const available = Math.min(heap.heap_size_limit - heap.used_heap_size, process.availableMemory());
  const baseType = isNullableDataType(elementType) ? elementType.slice('Nullable('.length, -1) : elementType;
  const wide = /^(?:U?Int)(?:64|128|256|512)$/.test(baseType) || decimalTypeInfo(simpleAggregateFunctionInfo(baseType)?.argumentType ?? baseType) !== undefined;
  if (length * (wide ? 24n : 8n) > BigInt(Math.max(0, Math.floor(available / 2)))) {
    throw new Error('arrayResize exceeds available runtime memory');
  }
}

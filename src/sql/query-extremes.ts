import { createEmptyAggregateFunctionState } from '../storage/aggregate-state.js';
import {
  arrayElementDataType, isAggregateFunctionDataType, isArrayDataType, isDynamicValue, isLowCardinalityDataType,
  isMapDataType, isNullableDataType, isTupleDataType, isVariantDataType, lowCardinalityElementDataType,
  mapKeyValueDataTypes, simpleAggregateFunctionInfo, tupleFields, type DataType,
} from '../storage/types.js';

export interface ColumnExtremes {
  readonly min: readonly unknown[];
  readonly max: readonly unknown[];
}

const positiveNull = Symbol('positive null');

export function mergeColumnExtremes(bounds: readonly ColumnExtremes[]): ColumnExtremes | undefined {
  const first = bounds[0];
  if (first === undefined) return undefined;
  const min = [...first.min];
  const max = [...first.max];
  for (const current of bounds.slice(1)) {
    for (let column = 0; column < min.length; column += 1) {
      const currentMin = current.min[column];
      const currentMax = current.max[column];
      if (missing(min[column]) || !missing(currentMin) && compareFields(currentMin, min[column], 0) < 0) min[column] = currentMin;
      if (missing(max[column]) || !missing(currentMax) && compareFields(currentMax, max[column], 0) > 0) max[column] = currentMax;
    }
  }
  return { min, max };
}

export function queryColumnExtremes(
  types: readonly (DataType | undefined)[],
  rowCount: number,
  valueAt: (row: number, column: number) => unknown,
  blockAt: (row: number) => bigint,
  constantColumns: readonly boolean[] = [],
): ColumnExtremes | undefined {
  if (rowCount === 0) return undefined;
  const min: unknown[] = [];
  const max: unknown[] = [];
  for (let column = 0; column < types.length; column += 1) {
    if (constantColumns[column]) {
      min.push(valueAt(0, column));
      max.push(valueAt(0, column));
      continue;
    }
    let bounds: readonly [unknown, unknown] | undefined;
    for (let start = 0; start < rowCount;) {
      const block = blockAt(start);
      let end = start + 1;
      while (end < rowCount && blockAt(end) === block) end += 1;
      const values = Array.from({ length: end - start }, (_, index) => valueAt(start + index, column));
      const current = blockExtremes(values, types[column]);
      if (bounds === undefined) bounds = [materialize(current[0]), materialize(current[1])];
      else {
        const [previousMin, previousMax] = bounds;
        const [currentMin, currentMax] = current;
        bounds = [
          materialize(missing(previousMin) || !missing(currentMin) && compareFields(currentMin, previousMin, 0) < 0 ? currentMin : previousMin),
          materialize(missing(previousMax) || !missing(currentMax) && compareFields(currentMax, previousMax, 0) > 0 ? currentMax : previousMax),
        ];
      }
      start = end;
    }
    min.push(bounds?.[0] ?? null);
    max.push(bounds?.[1] ?? null);
  }
  return { min, max };
}

function missing(value: unknown): boolean {
  return value === null || value === undefined || value === positiveNull || typeof value === 'number' && Number.isNaN(value);
}

function materialize(value: unknown): unknown {
  if (value === positiveNull) return null;
  return Array.isArray(value) ? value.map(materialize) : value;
}

function blockExtremes(values: readonly unknown[], type: DataType | undefined): readonly [unknown, unknown] {
  if (type !== undefined) {
    const simple = simpleAggregateFunctionInfo(type);
    if (simple !== undefined) return blockExtremes(values, simple.argumentType);
    if (isLowCardinalityDataType(type)) return blockExtremes(values, lowCardinalityElementDataType(type));
    if (isNullableDataType(type)) {
      const present = values.filter((value) => value !== null && value !== undefined);
      return present.length === 0 ? [positiveNull, positiveNull] : blockExtremes(present, type.slice(9, -1) as DataType);
    }
    if (isTupleDataType(type)) {
      const bounds = tupleFields(type).map((field, index) =>
        blockExtremes(values.map((value) => Array.isArray(value) ? value[index] : null), field.type));
      return [bounds.map((bound) => bound[0]), bounds.map((bound) => bound[1])];
    }
    if (type === 'Dynamic' || isVariantDataType(type)) return [null, null];
    if (isAggregateFunctionDataType(type)) {
      const empty = createEmptyAggregateFunctionState(type);
      return [empty, empty];
    }
  }
  const collection = type !== undefined && (isArrayDataType(type) || isMapDataType(type));
  if (collection) {
    let min = values[0];
    let max = min;
    for (const value of values.slice(1)) {
      if (compareFields(value, min, 1, type) < 0) min = value;
      else if (compareFields(value, max, -1, type) > 0) max = value;
    }
    return [min, max];
  }
  let min: unknown = null;
  let max: unknown = null;
  let found = false;
  let nan: unknown = null;
  for (const value of values) {
    if (missing(value)) {
      if (typeof value === 'number') nan = value;
      continue;
    }
    if (!found) {
      min = value;
      max = value;
      found = true;
    } else {
      if (compareFields(value, min, 0, type) < 0) min = value;
      if (compareFields(value, max, 0, type) > 0) max = value;
    }
  }
  return found ? [min, max] : [nan, nan];
}

function compareFields(left: unknown, right: unknown, missingDirection: -1 | 0 | 1, type?: DataType): number {
  if (left === right) return 0;
  if (left === positiveNull || right === positiveNull) {
    const other = left === positiveNull ? right : left;
    const compared = other === null || other === undefined ? 1 : -1;
    return left === positiveNull ? compared : -compared;
  }
  const leftNull = left === null || left === undefined;
  const rightNull = right === null || right === undefined;
  if (leftNull || rightNull) return leftNull === rightNull ? 0 : (leftNull ? 1 : -1) * (missingDirection || -1);
  const leftNaN = typeof left === 'number' && Number.isNaN(left);
  const rightNaN = typeof right === 'number' && Number.isNaN(right);
  if (leftNaN || rightNaN) return leftNaN === rightNaN ? 0 : (leftNaN ? 1 : -1) * (missingDirection || 1);
  if (typeof left === 'boolean') left = Number(left);
  if (typeof right === 'boolean') right = Number(right);
  if ((typeof left === 'number' || typeof left === 'bigint') && (typeof right === 'number' || typeof right === 'bigint')) {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if ((typeof left === 'string' || left instanceof Uint8Array) && (typeof right === 'string' || right instanceof Uint8Array)) {
    return Buffer.compare(Buffer.from(left), Buffer.from(right));
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    let scalar = type;
    if (scalar !== undefined && isNullableDataType(scalar)) scalar = scalar.slice(9, -1) as DataType;
    if (scalar !== undefined && isLowCardinalityDataType(scalar)) scalar = lowCardinalityElementDataType(scalar);
    const element = scalar !== undefined && isArrayDataType(scalar) ? arrayElementDataType(scalar) : undefined;
    const fields = scalar !== undefined && isTupleDataType(scalar) ? tupleFields(scalar) : undefined;
    const map = scalar !== undefined && isMapDataType(scalar) ? mapKeyValueDataTypes(scalar) : undefined;
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
      const childType = element ?? fields?.[index]?.type;
      const compared = map !== undefined
        ? compareMapEntry(left[index], right[index], missingDirection, map)
        : compareFields(left[index], right[index], missingDirection, childType);
      if (compared !== 0) return compared;
    }
    return left.length - right.length;
  }
  if (isDynamicValue(left) && isDynamicValue(right)) {
    return left.type === right.type ? compareFields(left.value, right.value, missingDirection) : left.type.localeCompare(right.type);
  }
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    const leftEntries = Object.entries(left).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const rightEntries = Object.entries(right).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    for (let index = 0; index < Math.min(leftEntries.length, rightEntries.length); index += 1) {
      const compared = compareFields(leftEntries[index]![0], rightEntries[index]![0], missingDirection) ||
        compareFields(leftEntries[index]![1], rightEntries[index]![1], missingDirection);
      if (compared !== 0) return compared;
    }
    return leftEntries.length - rightEntries.length;
  }
  return String(left).localeCompare(String(right));
}

function compareMapEntry(left: unknown, right: unknown, direction: -1 | 0 | 1, types: readonly [DataType, DataType]): number {
  if (!Array.isArray(left) || !Array.isArray(right)) return compareFields(left, right, direction);
  return compareFields(left[0], right[0], direction, types[0]) || compareFields(left[1], right[1], direction, types[1]);
}

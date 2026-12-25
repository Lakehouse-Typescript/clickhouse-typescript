import { ClickHouseError } from '../error-definitions.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { enumTypeInfo } from '../storage/enums.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import {
  baseDataType, isArrayDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  lowCardinalityElementDataType, tupleFields, type DataType,
} from '../storage/types.js';

function plainType(type: DataType): DataType {
  const element = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  return isNullableDataType(element) ? element.slice('Nullable('.length, -1) as DataType : element;
}

function family(type: DataType): string {
  if (isArrayDataType(type)) return 'Array';
  if (isTupleDataType(type)) return 'Tuple';
  if (isMapDataType(type)) return 'Maps';
  const base = baseDataType(type);
  if (base === 'String' || isFixedStringDataType(base) || enumTypeInfo(type) !== undefined) return 'String/FixedString/Enum';
  if (/^Date/.test(base)) return 'Date/Date32/DateTime/DateTime64';
  if (/^U?Int|^Float|^BFloat|^Bool$/.test(base) || decimalTypeInfo(type) !== undefined) return 'numbers';
  return base;
}

function reason(types: readonly DataType[]): string {
  const families = [...new Set(types.map(family))];
  for (const name of ['String/FixedString/Enum', 'Date/Date32/DateTime/DateTime64', 'Array', 'Tuple', 'Maps', 'numbers']) {
    if (families.includes(name) && families.length > 1) return ` because some of them are ${name} and some of them are not`;
  }
  if (families[0] === 'Tuple') return ' because Tuples have different sizes';
  if (families[0] !== 'numbers') return '';
  return types.some((type) => /^B?Float/.test(baseDataType(type)))
    ? ' because some of them are integers and some are floating point, but there is no floating point type, ' +
      'that can exactly represent all required integers'
    : ' because some of them are signed integers and some are unsigned integers, but there is no signed integer type, ' +
      'that can exactly represent all required unsigned integer values';
}

/** The first types inside Arrays, Tuples and Maps that have no common type. */
function conflictingTypes(types: readonly DataType[], hasCommonType: (types: readonly DataType[]) => boolean): readonly DataType[] {
  if (types.every(isArrayDataType)) {
    return conflictingTypes(types.map((type) => plainType(type.slice('Array('.length, -1) as DataType)), hasCommonType);
  }
  if (types.every(isTupleDataType)) {
    const fields = types.map(tupleFields);
    if (fields.some((entry) => entry.length !== fields[0]!.length)) return types;
    for (const index of fields[0]!.keys()) {
      const column = fields.map((entry) => plainType(entry[index]!.type));
      if (!hasCommonType(column)) return conflictingTypes(column, hasCommonType);
    }
  }
  return types;
}

/** The error of ClickHouse for values that no single type can hold. */
export function noSupertypeError(
  types: readonly DataType[], hasCommonType: (types: readonly DataType[]) => boolean,
): ClickHouseError {
  const conflicting = conflictingTypes(types.map(plainType), hasCommonType);
  return new ClickHouseError('NO_COMMON_TYPE',
    `There is no supertype for types ${[...new Set(conflicting)].join(', ')}${reason(conflicting)}`);
}

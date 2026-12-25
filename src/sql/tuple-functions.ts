import { ClickHouseError } from '../error-definitions.js';
import {
  arrayElementDataType, isArrayDataType, isNullableDataType, isTupleDataType, tupleDataType, tupleFields,
  type DataType,
} from '../storage/types.js';
import { plainType } from './comparison-types.js';

const arithmetic = new Map<string, { readonly scalar: string; readonly byNumber?: true; readonly unary?: true }>([
  ['tupleplus', { scalar: 'plus' }],
  ['tupleminus', { scalar: 'minus' }],
  ['tuplemultiply', { scalar: 'multiply' }],
  ['tupledivide', { scalar: 'divide' }],
  ['tupleintdiv', { scalar: 'intdiv' }],
  ['tupleintdivorzero', { scalar: 'intdivorzero' }],
  ['tuplemodulo', { scalar: 'modulo' }],
  ['tuplemultiplybynumber', { scalar: 'multiply', byNumber: true }],
  ['tupledividebynumber', { scalar: 'divide', byNumber: true }],
  ['tupleintdivbynumber', { scalar: 'intdiv', byNumber: true }],
  ['tupleintdivorzerobynumber', { scalar: 'intdivorzero', byNumber: true }],
  ['tuplemodulobynumber', { scalar: 'modulo', byNumber: true }],
  ['tuplepositivemodulobynumber', { scalar: 'positivemodulo', byNumber: true }],
  ['tuplenegate', { scalar: 'negate', unary: true }],
]);

export interface TupleFunctionOperations {
  scalarType(name: string, types: readonly DataType[]): DataType;
  scalarValue(name: string, types: readonly DataType[], values: readonly unknown[]): unknown;
  nullable(type: DataType): DataType;
  defaultValue(type: DataType): unknown;
}

export function isTupleFunction(name: string): boolean {
  return arithmetic.has(name) ||
    ['tupleconcat', 'tuplenames', 'tupletonamevaluepairs', 'flattentuple', 'tuplehammingdistance'].includes(name);
}

function unwrap(type: DataType): DataType {
  return isNullableDataType(type) ? type.slice(9, -1) as DataType : type;
}

function tupleType(type: DataType, name: string, nullable = false): DataType {
  const inner = nullable ? unwrap(type) : type;
  if (!isTupleDataType(inner)) throw new Error(name + ' expects a Tuple');
  return inner;
}

function names(type: DataType): readonly string[] {
  return tupleFields(type).map((field, index) => field.name ?? String(index + 1));
}

interface FlatField {
  readonly name: string;
  readonly type: DataType;
  readonly read: (value: unknown) => unknown;
}

function flattenFields(type: DataType, path: string, ops: TupleFunctionOperations): readonly FlatField[] {
  const inner = unwrap(type);
  if (isTupleDataType(inner)) {
    const fields = tupleFields(inner);
    return fields.flatMap((field, index) => {
      const name = field.name ?? String(index + 1);
      const childPath = path === '' ? name : path + '.' + name;
      return flattenFields(field.type, childPath, ops).map((child) => ({
        ...child,
        read: (value: unknown) => {
          const tuple = value === null ? ops.defaultValue(inner) : value;
          if (!Array.isArray(tuple)) throw new Error('Invalid Tuple value');
          return child.read(tuple[index]);
        },
      }));
    });
  }
  if (isArrayDataType(type)) {
    return flattenFields(arrayElementDataType(type), path, ops).map((child) => ({
      ...child,
      type: `Array(${child.type})` as DataType,
      read: (value: unknown) => {
        if (!Array.isArray(value)) throw new Error('Invalid Array value');
        return value.map(child.read);
      },
    }));
  }
  return [{ name: path, type, read: (value) => value }];
}

export function tupleFunctionType(
  name: string, input: readonly (DataType | undefined)[], ops: TupleFunctionOperations,
): DataType {
  if (input.some((type) => type === undefined)) throw new Error(name + ' cannot infer its arguments');
  const types = input as readonly DataType[];
  const spec = arithmetic.get(name);
  const arity = spec?.unary || ['tuplenames', 'tupletonamevaluepairs', 'flattentuple'].includes(name) ? 1 : 2;
  if (spec !== undefined && types.length !== arity) {
    if (types.length < arity) {
      throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION', `Function ${name} requires at least ${arity} arguments`);
    }
    const other = types.findIndex((type) => !isTupleDataType(plainType(type)));
    if (other >= 0) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Argument ${other} of function ${name} should be tuple, got ${types[other]}`);
    }
  }
  if (name === 'tupleconcat' ? types.length < 1 : types.length !== arity) {
    throw new Error(name + ' received an invalid number of arguments');
  }
  if (name === 'tuplenames') {
    tupleType(types[0]!, name, true);
    return 'Array(String)';
  }
  if (name === 'tupletonamevaluepairs') {
    const type = tupleType(types[0]!, name, true);
    const fields = tupleFields(type);
    const first = fields[0]?.type;
    if (first === undefined || fields.some((field) => field.type !== first)) {
      throw new Error(name + ' expects a nonempty Tuple with equal element types');
    }
    const valueType = isNullableDataType(types[0]!) ? ops.nullable(first) : first;
    return `Array(Tuple(String, ${valueType}))` as DataType;
  }
  if (name === 'flattentuple') {
    const type = tupleType(types[0]!, name, true);
    const fields = tupleFields(type);
    if (fields.length === 0 || fields[0]?.name === undefined) throw new Error(name + ' expects a named Tuple');
    const flat = flattenFields(type, '', ops);
    if (flat.length === 0) throw new Error(name + ' has no scalar fields');
    const result = tupleDataType(flat.map(({ name: fieldName, type: fieldType }) => ({ name: fieldName, type: fieldType })));
    return isNullableDataType(types[0]!) ? ops.nullable(result) : result;
  }
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  const nullable = types.some(isNullableDataType);
  const first = tupleType(types[0]!, name, true);
  if (name === 'tupleconcat') {
    const fields = types.flatMap((type) => tupleFields(tupleType(type, name, true)).map((field) => ({ type: field.type })));
    const result = tupleDataType(fields);
    return nullable ? ops.nullable(result) : result;
  }
  const left = tupleFields(first);
  const right = spec?.unary || spec?.byNumber ? undefined : tupleFields(tupleType(types[1]!, name, true));
  if (right !== undefined && left.length !== right.length) throw new Error(name + ' expects Tuples of the same size');
  if (name === 'tuplehammingdistance') {
    const comparisons = left.map((field, index) => ops.scalarType('notequals', [field.type, right![index]!.type]));
    const result = comparisons.length === 0 ? 'UInt8' :
      comparisons.slice(1).reduce((sum, type) => ops.scalarType('plus', [sum, type]), comparisons[0]!);
    return nullable ? ops.nullable(result) : result;
  }
  if (spec === undefined) throw new Error('Unknown Tuple function ' + name);
  const result = tupleDataType(left.map((field, index) => ({
    type: ops.scalarType(spec.scalar, spec.unary ? [field.type] :
      [field.type, spec.byNumber ? unwrap(types[1]!) : right![index]!.type]),
  })));
  return nullable ? ops.nullable(result) : result;
}

export function evaluateTupleFunction(
  name: string, types: readonly (DataType | undefined)[], values: readonly unknown[], ops: TupleFunctionOperations,
): unknown {
  tupleFunctionType(name, types, ops);
  const input = types as readonly DataType[];
  const first = input[0]!;
  if (name === 'tuplenames') return names(tupleType(first, name, true));
  if (name === 'tupletonamevaluepairs') {
    const keys = names(tupleType(first, name, true));
    const tuple = values[0];
    return keys.map((key, index) => [key, tuple === null ? null : (tuple as readonly unknown[])[index]]);
  }
  if (values.some((value) => value === null)) return null;
  if (name === 'flattentuple') {
    return flattenFields(tupleType(first, name, true), '', ops).map((field) => field.read(values[0]));
  }
  if (name === 'tupleconcat') return values.flatMap((value) => value as readonly unknown[]);
  const left = values[0] as readonly unknown[];
  const fields = tupleFields(tupleType(first, name, true));
  const spec = arithmetic.get(name);
  const right = spec?.unary || spec?.byNumber ? undefined : values[1] as readonly unknown[];
  const rightFields = spec?.unary || spec?.byNumber ? undefined : tupleFields(tupleType(input[1]!, name, true));
  if (name === 'tuplehammingdistance') {
    const comparisons = fields.map((field, index) => ({
      type: ops.scalarType('notequals', [field.type, rightFields![index]!.type]),
      value: ops.scalarValue('notequals', [field.type, rightFields![index]!.type], [left[index], right![index]]),
    }));
    if (comparisons.length === 0) return 0;
    return comparisons.slice(1).reduce((sum, item) => ({
      type: ops.scalarType('plus', [sum.type, item.type]),
      value: ops.scalarValue('plus', [sum.type, item.type], [sum.value, item.value]),
    }), comparisons[0]!).value;
  }
  if (spec === undefined) throw new Error('Unknown Tuple function ' + name);
  return fields.map((field, index) => {
    if (spec.unary) return ops.scalarValue(spec.scalar, [field.type], [left[index]]);
    const rightType = spec.byNumber ? unwrap(input[1]!) : rightFields![index]!.type;
    const rightValue = spec.byNumber ? values[1] : right![index];
    return ops.scalarValue(spec.scalar, [field.type, rightType], [left[index], rightValue]);
  });
}

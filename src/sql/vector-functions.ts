import { ClickHouseError } from '../error-definitions.js';
import {
  arrayElementDataType, baseDataType, isArrayDataType, isNullableDataType, isTupleDataType,
  tupleDataType, tupleFields, type DataType,
} from '../storage/types.js';
import { removeLowCardinalityFromType } from '../storage/low-cardinality.js';

type Operator = '+' | '-' | '*' | '/';
type Metric = '1' | '2' | '2squared' | 'inf' | 'p';
type Operation = 'norm' | 'normalize' | 'distance' | 'dot' | 'cosine';
type VectorSpec = { readonly operation: Operation; readonly metric?: Metric };
type Scalar = { readonly type: DataType; readonly value: unknown };

export interface VectorArithmetic {
  binaryType(operator: Operator, left: DataType, right: DataType): DataType;
  binary(operator: Operator, left: unknown, right: unknown, leftType: DataType, rightType: DataType): unknown;
  absType(type: DataType): DataType | undefined;
  number(value: unknown, type: DataType): number;
  arrayDotType(left: DataType, right: DataType): DataType | undefined;
  commonType(left: DataType, right: DataType): DataType | undefined;
}

const functions = new Map<string, VectorSpec>();
for (const [metric, label] of [['1', 'l1'], ['2', 'l2'], ['2squared', 'l2squared'], ['inf', 'linf'], ['p', 'lp']] as const) {
  functions.set(label + 'norm', { operation: 'norm', metric });
  functions.set(label + 'distance', { operation: 'distance', metric });
  if (metric !== '2squared') functions.set(label + 'normalize', { operation: 'normalize', metric });
  functions.set('norm' + label, { operation: 'norm', metric });
  functions.set('distance' + label, { operation: 'distance', metric });
  if (metric !== '2squared') functions.set('normalize' + label, { operation: 'normalize', metric });
}
functions.set('dotproduct', { operation: 'dot' });
functions.set('scalarproduct', { operation: 'dot' });
functions.set('cosinedistance', { operation: 'cosine' });
functions.set('distancecosine', { operation: 'cosine' });

export function isVectorFunction(name: string): boolean { return functions.has(name); }
export function vectorFunctionUsesPower(name: string): boolean { return functions.get(name)?.metric === 'p'; }

function arrayNumberType(type: DataType): boolean {
  return /^(?:U?Int(?:8|16|32|64)|Float32|Float64|BFloat16|Bool)$/.test(type);
}

function vectorNumberType(type: DataType): boolean {
  const base = baseDataType(type);
  return /^(?:U?Int(?:8|16|32|64|128|256)|Float32|Float64|BFloat16|Bool)$/.test(base) || base.startsWith('Decimal');
}

function arrayFloatType(types: readonly DataType[]): 'Float32' | 'Float64' {
  return (types.includes('Float32') || types.includes('BFloat16')) && types.every((type) =>
    /^(?:U?Int(?:8|16)|Float32|BFloat16|Bool)$/.test(type)) ? 'Float32' : 'Float64';
}

function nullableResult(type: DataType, source: DataType): DataType {
  return isNullableDataType(source) ? `Nullable(${type})` as DataType : type;
}

function isWideInteger(type: DataType): boolean {
  return /^U?Int(?:128|256)$/.test(baseDataType(type));
}

function scalarBinary(op: Operator, left: Scalar, right: Scalar, calculate: boolean, ops: VectorArithmetic): Scalar {
  if (left.type === 'Nullable(Nothing)' || right.type === 'Nullable(Nothing)') return { type: 'Nullable(Nothing)', value: null };
  const type = ops.binaryType(op, left.type, right.type);
  return { type, value: calculate ? ops.binary(op, left.value, right.value, left.type, right.type) : undefined };
}

function absolute(value: Scalar, calculate: boolean, ops: VectorArithmetic): Scalar {
  if (value.type === 'Nullable(Nothing)') return value;
  const type = ops.absType(value.type);
  if (type === undefined) throw new Error('Vector elements must be numeric');
  const input = value.value;
  return {
    type: nullableResult(type, value.type),
    value: !calculate || input === null ? input : typeof input === 'bigint' ? input < 0n ? -input : input :
      Math.abs(Number(input)),
  };
}

function sum(values: readonly Scalar[], calculate: boolean, ops: VectorArithmetic): Scalar {
  if (values.length === 0) return { type: 'UInt8', value: 0 };
  return values.slice(1).reduce((total, value) => scalarBinary('+', total, value, calculate, ops), values[0]!);
}

function norm(values: readonly Scalar[], metric: Metric, p: number, calculate: boolean, ops: VectorArithmetic): Scalar {
  if (values.length === 0) return { type: 'UInt8', value: 0 };
  if (metric === '1') return sum(values.map((value) => absolute(value, calculate, ops)), calculate, ops);
  if (metric === 'inf') {
    const abs = values.map((value) => absolute(value, calculate, ops));
    if (abs.length === 1) return abs[0]!;
    if (abs.some((value) => isWideInteger(value.type))) throw new Error('LinfNorm cannot compare wide integers');
    if (abs.some((value) => value.type === 'Nullable(Nothing)')) return { type: 'Nullable(Nothing)', value: null };
    const type = abs.some((value) => isNullableDataType(value.type)) ? 'Nullable(Float64)' : 'Float64';
    return { type, value: !calculate ? undefined : abs.some((value) => value.value === null) ? null :
      abs.map((value) => ops.number(value.value, value.type)).reduce((left, right) => left > right ? left : right) };
  }
  if (metric === '2' || metric === '2squared') {
    const squared = sum(values.map((value) => scalarBinary('*', value, value, calculate, ops)), calculate, ops);
    if (metric === '2squared') return squared;
    const type = squared.type === 'Nullable(Nothing)' ? squared.type : nullableResult('Float64', squared.type);
    return { type, value: !calculate ? undefined : squared.value === null ? null : Math.sqrt(ops.number(squared.value, squared.type)) };
  }
  if (values.some((value) => isWideInteger(value.type))) throw new Error('LpNorm cannot use wide integers');
  if (values.some((value) => baseDataType(value.type) === 'BFloat16')) throw new Error('LpNorm cannot use BFloat16 tuple elements');
  if (values.some((value) => value.type === 'Nullable(Nothing)')) return { type: 'Nullable(Nothing)', value: null };
  const type = values.some((value) => isNullableDataType(value.type)) ? 'Nullable(Float64)' : 'Float64';
  if (!calculate) return { type, value: undefined };
  if (values.some((value) => value.value === null)) return { type, value: null };
  const total = values.reduce((acc, value) => acc + Math.pow(Math.abs(ops.number(value.value, value.type)), p), 0);
  return { type, value: Math.pow(total, 1 / p) };
}

function tupleDot(left: readonly Scalar[], right: readonly Scalar[], calculate: boolean, ops: VectorArithmetic): Scalar {
  if (left.length !== right.length) throw new Error('Vector tuples must have equal sizes');
  return sum(left.map((value, index) => scalarBinary('*', value, right[index]!, calculate, ops)), calculate, ops);
}

function tupleResult(spec: VectorSpec, types: readonly DataType[], values: readonly unknown[] | undefined, p: number, ops: VectorArithmetic): Scalar {
  const calculate = values !== undefined;
  const vectors = types.slice(0, spec.operation === 'distance' || spec.operation === 'dot' || spec.operation === 'cosine' ? 2 : 1)
    .map((type, index) => {
      if (!isTupleDataType(type)) throw new Error('Vector arguments must all be tuples or all be arrays');
      const fields = tupleFields(type);
      if (fields.some((field) => field.type !== 'Nullable(Nothing)' && !vectorNumberType(field.type))) {
        throw new Error('Vector elements must be numeric');
      }
      const input = values?.[index];
      if (calculate && !Array.isArray(input)) throw new Error('Expected a tuple');
      return fields.map((field, position) => ({ type: field.type, value: Array.isArray(input) ? input[position] : undefined }));
    });
  const left = vectors[0]!;
  const right = vectors[1];
  if (right !== undefined && left.length !== right.length) throw new Error('Vector tuples must have equal sizes');
  if (spec.operation === 'dot') return tupleDot(left, right!, calculate, ops);
  if (spec.operation === 'cosine') {
    if (left.length === 0) throw new Error('cosineDistance is undefined for empty tuples');
    const dot = tupleDot(left, right!, calculate, ops);
    const a = norm(left, '2', p, calculate, ops);
    const b = norm(right!, '2', p, calculate, ops);
    const denominator = scalarBinary('*', a, b, calculate, ops);
    const ratio = scalarBinary('/', dot, denominator, calculate, ops);
    const result = scalarBinary('-', { type: 'UInt8', value: 1 }, ratio, calculate, ops);
    return calculate && isNullableDataType(result.type) ? { ...result, value: null } : result;
  }
  if (spec.operation === 'distance') {
    const difference = left.map((value, index) => scalarBinary('-', value, right![index]!, calculate, ops));
    return norm(difference, spec.metric!, p, calculate, ops);
  }
  const length = norm(left, spec.metric!, p, calculate, ops);
  if (spec.operation === 'norm') return length;
  const divided = left.map((value) => scalarBinary('/', value, length, calculate, ops));
  return {
    type: tupleDataType(divided.map((value) => ({ type: value.type }))),
    value: calculate ? divided.map((value) => value.value) : undefined,
  };
}

function arrayResult(spec: VectorSpec, types: readonly DataType[], values: readonly unknown[] | undefined, p: number, ops: VectorArithmetic): Scalar {
  const count = spec.operation === 'distance' || spec.operation === 'dot' || spec.operation === 'cosine' ? 2 : 1;
  const elements = types.slice(0, count).map((type) => {
    if (!isArrayDataType(type)) throw new Error('Vector arguments must all be arrays or all be tuples');
    const element = arrayElementDataType(type);
    if (!arrayNumberType(element)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Arguments of a vector function have the nested type ${element}. ` +
        'Supported types: UInt8, UInt16, UInt32, UInt64, Int8, Int16, Int32, Int64, BFloat16, Float32, Float64');
    }
    return element;
  });
  if (spec.operation === 'dot') {
    const type = ops.arrayDotType(elements[0]!, elements[1]!);
    if (type === undefined) throw new Error('Unsupported dotProduct argument types');
    return { type, value: undefined };
  }
  if (count === 2 && ops.commonType(elements[0]!, elements[1]!) === undefined) {
    throw new Error('Vector element types have no common type');
  }
  const floatType = arrayFloatType(elements);
  const type = spec.operation === 'normalize' ? `Array(${floatType})` as DataType : floatType;
  if (values === undefined) return { type, value: undefined };
  const left = values[0];
  const right = values[1];
  if (!Array.isArray(left) || count === 2 && !Array.isArray(right)) throw new Error('Expected vector arrays');
  if (count === 2 && left.length !== (right as unknown[]).length) throw new Error('Vector arrays must have equal sizes');
  const round = floatType === 'Float32' ? Math.fround : (value: number) => value;
  const x = left.map((value) => round(Number(value)));
  const y = count === 2 ? (right as unknown[]).map((value) => round(Number(value))) : undefined;
  if (spec.operation === 'cosine') {
    let dot = 0, xx = 0, yy = 0;
    for (let index = 0; index < x.length; index++) {
      const a = x[index]!, b = y![index]!;
      dot = round(dot + round(a * b)); xx = round(xx + round(a * a)); yy = round(yy + round(b * b));
    }
    return { type, value: round(1 - round(dot / round(Math.sqrt(round(xx * yy))))) };
  }
  const data = y === undefined ? x : x.map((value, index) => round(value - y[index]!));
  let result = 0;
  for (const value of data) {
    switch (spec.metric) {
      case '1': result = round(result + Math.abs(value)); break;
      case '2': case '2squared': result = round(result + round(value * value)); break;
      case 'inf': if (!Number.isNaN(value)) result = Math.max(result, Math.abs(value)); break;
      case 'p': result = round(result + round(Math.pow(Math.abs(value), p))); break;
    }
  }
  if (spec.metric === '2') result = round(Math.sqrt(result));
  if (spec.metric === 'p') result = round(Math.pow(result, 1 / p));
  return { type, value: spec.operation === 'normalize' ? x.map((value) => round(value / result)) : result };
}

export function vectorFunctionResult(
  name: string, argumentTypes: readonly (DataType | undefined)[], values: readonly unknown[] | undefined,
  hasParameters: boolean, ops: VectorArithmetic, constantPower?: unknown,
): Scalar | undefined {
  const spec = functions.get(name);
  if (spec === undefined) return undefined;
  const binary = spec.operation === 'distance' || spec.operation === 'dot' || spec.operation === 'cosine';
  const hasP = spec.metric === 'p';
  if (hasParameters || argumentTypes.length !== (binary ? 2 : 1) + Number(hasP)) throw new Error(`Invalid arguments for ${name}`);
  if (argumentTypes.some((type) => type === undefined)) return undefined;
  const types = (argumentTypes as readonly DataType[]).map((type) => type.includes('LowCardinality(') ? removeLowCardinalityFromType(type) : type);
  const isTuple = isTupleDataType(types[0]!);
  if (!isTuple && !isArrayDataType(types[0]!)) throw new Error(`${name} expects a vector`);
  const emptyTuple = isTuple && tupleFields(types[0]!).length === 0;
  if (hasP && !emptyTuple && !/^(?:U?Int(?:8|16|32|64|128|256)|Float32|Float64|BFloat16)$/.test(types.at(-1)!)) {
    throw new Error(`${name} expects a numeric power`);
  }
  if (hasP && isTuple && !emptyTuple && isWideInteger(types.at(-1)!)) throw new Error(`${name} cannot use a wide integer power for tuples`);
  const power = values === undefined ? constantPower : values.at(-1);
  const p = hasP && power !== undefined ? Number(power) : 2;
  if (hasP && power !== undefined && !emptyTuple && (!Number.isFinite(p) || p < 1)) {
    throw new Error(`${name} requires a finite power of at least one`);
  }
  if (isTuple) return tupleResult(spec, types, values, p, ops);
  return arrayResult(spec, types, values, p, ops);
}

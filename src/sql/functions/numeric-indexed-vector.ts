import { ClickHouseError } from '../../error-definitions.js';
import {
  checkVectorAggregate, combineVectors, combineVectorWithConstant, compareVectors, compareVectorWithConstant, decodeVector,
  addVectorValue, emptyVector, encodeVector, vectorCardinality, vectorDebugString, vectorEntries, vectorSum, vectorValue,
  type NumericIndexedVector, type VectorArithmetic, type VectorComparison,
} from '../../storage/numeric-indexed-vector.js';
import {
  aggregateFunctionDataType, aggregateFunctionInfo, isLowCardinalityDataType, isMapDataType, isNullableDataType,
  lowCardinalityElementDataType, mapKeyValueDataTypes, type DataType, type MapDataType,
} from '../../storage/types.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { wrongArgumentCount } from './typed-arguments.js';

type VectorValue = number | bigint | boolean;

function requireCount(args: readonly FunctionArgument[], context: FunctionContext, count: number): void {
  if (args.length !== count) throw wrongArgumentCount(context, args.length, String(count));
}

function vectorTypes(type: DataType): readonly [index: DataType, value: DataType] | undefined {
  const info = aggregateFunctionInfo(type);
  if (info?.functionName !== 'groupnumericindexedvector') return undefined;
  return info.argumentTypes as [DataType, DataType];
}

function requireVector(args: readonly FunctionArgument[], context: FunctionContext): readonly [DataType, DataType] {
  const types = vectorTypes(args[0]!.type);
  if (types !== undefined) return types;
  throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `First argument for function ${context.name} must be a NumericIndexedVector but it has type ${args[0]!.type}`);
}

function decoder(args: readonly FunctionArgument[], context: FunctionContext): (state: unknown) => NumericIndexedVector {
  const [index, value] = requireVector(args, context).map((type) => type.replace(/^Nullable\((.*)\)$/, '$1')) as [string, string];
  return (state) => decodeVector(state as Uint8Array, index, value);
}

/** A function of one vector. */
function vectorFunction(
  name: string, type: (index: DataType, value: DataType) => DataType, evaluate: (vector: NumericIndexedVector) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: [0, Infinity],
    result(args, context) {
      requireCount(args, context, 1);
      return type(...requireVector(args, context));
    },
    prepare(args, context) {
      const decode = decoder(args, context);
      return ([state]) => evaluate(decode(state));
    },
  };
}

function withoutLowCardinality(type: DataType): DataType {
  return isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
}

const build: ScalarFunction = {
  name: 'numericIndexedVectorBuild',
  arguments: [0, Infinity],
  result(args, context) {
    requireCount(args, context, 1);
    const { type } = args[0]!;
    if (!isMapDataType(type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `The argument for function ${context.name} must be Map type`);
    }
    const types = mapKeyValueDataTypes(type as MapDataType).map(withoutLowCardinality);
    checkVectorAggregate(types);
    if (isNullableDataType(types[1]!)) throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Unexpected value type ${types[1]!}`);
    return aggregateFunctionDataType('groupNumericIndexedVector', types);
  },
  prepare(_args, _context, result) {
    const [index, value] = vectorTypes(result)!;
    return ([map]) => {
      const vector = emptyVector(index, value);
      for (const [key, item] of map as [number | boolean, VectorValue][]) addVectorValue(vector, Number(key), item);
      return encodeVector(vector);
    };
  },
};

function mapType(index: DataType, value: string): DataType {
  if (isNullableDataType(index)) throw new ClickHouseError('BAD_ARGUMENTS', `Map cannot have a key of type ${index}`);
  // not a template, because the compiler would expand it for each pair of types
  return ['Map(', index, ', ', value, ')'].join('') as DataType;
}

const getValue: ScalarFunction = {
  name: 'numericIndexedVectorGetValue',
  arguments: [0, Infinity],
  result(args, context) {
    requireCount(args, context, 2);
    const [, value] = requireVector(args, context);
    return value === 'Bool' ? 'UInt8' : value;
  },
  prepare(args, context) {
    const decode = decoder(args, context);
    const cast = context.cast(args[1]!.type, requireVector(args, context)[0]);
    return ([state, index]) => {
      const value = vectorValue(decode(state), Number(cast(index)));
      return typeof value === 'boolean' ? Number(value) : value;
    };
  },
};

type PairOperation = (left: NumericIndexedVector, right: NumericIndexedVector) => NumericIndexedVector;
type ConstantOperation = (vector: NumericIndexedVector, value: VectorValue) => NumericIndexedVector;

/** A function that combines a vector with another vector or with one number, index by index. */
function pointwise(name: string, pair: PairOperation, constant: ConstantOperation): ScalarFunction {
  return {
    name: `numericIndexedVectorPointwise${name}`,
    arguments: [0, Infinity],
    result(args, context) {
      requireCount(args, context, 2);
      const left = requireVector(args, context);
      const second = args[1]!.type;
      const right = vectorTypes(second);
      if (right !== undefined && (left[0] !== right[0] || left[1] !== right[1])) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'The nested types in NumericIndexedVector must be the same, ' +
          `but one is (${left.join(', ')}), and the other is (${right.join(', ')})`);
      }
      if (right === undefined && aggregateFunctionInfo(second) !== undefined) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Second argument for function ${context.name} must be a NumericIndexedVector or Numeric Value`);
      }
      return args[0]!.type;
    },
    prepare(args, context) {
      const decode = decoder(args, context);
      const second = args[1]!.type;
      if (vectorTypes(second) !== undefined) return ([left, right]) => encodeVector(pair(decode(left), decode(right)));
      const cast = context.cast(second, requireVector(args, context)[1]);
      return ([state, value]) => encodeVector(constant(decode(state), cast(value) as VectorValue));
    },
  };
}

const ARITHMETIC: readonly VectorArithmetic[] = ['Add', 'Subtract', 'Multiply', 'Divide'];
const COMPARISONS: readonly VectorComparison[] = ['Equal', 'NotEqual', 'Less', 'LessEqual', 'Greater', 'GreaterEqual'];

export const NUMERIC_INDEXED_VECTOR_FUNCTIONS: readonly ScalarFunction[] = [
  build,
  vectorFunction('numericIndexedVectorToMap', mapType, vectorEntries),
  vectorFunction('numericIndexedVectorCardinality', () => 'UInt64', vectorCardinality),
  vectorFunction('numericIndexedVectorAllValueSum', () => 'Float64', vectorSum),
  vectorFunction('numericIndexedVectorShortDebugString', () => 'String', vectorDebugString),
  getValue,
  ...ARITHMETIC.map((name) => pointwise(name,
    (left, right) => combineVectors(left, right, name), (vector, value) => combineVectorWithConstant(vector, value, name))),
  ...COMPARISONS.map((name) => pointwise(name,
    (left, right) => compareVectors(left, right, name), (vector, value) => compareVectorWithConstant(vector, value, name))),
];

import {
  addBitmap, applyBitmap, bitmapCardinality, bitmapContains, bitmapExtreme, bitmapIntegerLayout,
  bitmapStateLength, bitmapSubOffset, bitmapSubsetRange, bitmapTransform, bitmapValues, decodeBitmap, emptyBitmap, encodeBitmap,
  type BitmapState,
} from '../storage/bitmap.js';
import {
  aggregateFunctionDataType, aggregateFunctionInfo, arrayElementDataType, isArrayDataType, isLowCardinalityDataType,
  isNullableValueType, lowCardinalityElementDataType, simpleAggregateFunctionInfo, type DataType,
} from '../storage/types.js';

const names = new Map([
  'bitmapBuild', 'bitmapToArray', 'bitmapCardinality', 'bitmapMin', 'bitmapMax', 'bitmapContains',
  'bitmapAnd', 'bitmapOr', 'bitmapXor', 'bitmapAndnot', 'bitmapAndCardinality', 'bitmapOrCardinality',
  'bitmapXorCardinality', 'bitmapAndnotCardinality', 'bitmapHasAll', 'bitmapHasAny',
  'bitmapSubsetInRange', 'bitmapSubsetLimit', 'subBitmap', 'bitmapTransform',
].map((name) => [name.toLowerCase(), name]));

export function bitmapFunctionName(name: string): string | undefined { return names.get(name); }

function scalarType(type: DataType): DataType {
  const simple = simpleAggregateFunctionInfo(type)?.argumentType ?? type;
  if (isLowCardinalityDataType(simple)) return scalarType(lowCardinalityElementDataType(simple));
  return simple.startsWith('Nullable(') ? scalarType(simple.slice(9, -1) as DataType) : simple;
}

function bitmapElement(type: DataType): DataType {
  const info = aggregateFunctionInfo(type);
  const element = info?.argumentTypes[0];
  if (info?.functionName !== 'groupbitmap' || info.argumentTypes.length !== 1 ||
      element === undefined || bitmapIntegerLayout(element) === undefined) throw new Error('Expected a groupBitmap state');
  return element;
}

export function bitmapFunctionResultType(name: string, types: readonly DataType[]): DataType {
  const arity = name === 'bitmapbuild' || name === 'bitmaptoarray' || name === 'bitmapcardinality' ||
    name === 'bitmapmin' || name === 'bitmapmax' ? 1 :
    ['bitmapsubsetinrange', 'bitmapsubsetlimit', 'subbitmap', 'bitmaptransform'].includes(name) ? 3 : 2;
  if (types.length !== arity) throw new Error(`${name} expects ${arity} arguments`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (name === 'bitmapbuild') {
    const type = types[0]!;
    if (!isArrayDataType(type)) throw new Error('bitmapBuild expects an integer array');
    const element = arrayElementDataType(type);
    if (bitmapIntegerLayout(element) === undefined) throw new Error('bitmapBuild expects an integer array');
    return aggregateFunctionDataType('groupBitmap', [element]);
  }
  const element = bitmapElement(types[0]!);
  if (name === 'bitmaptoarray') return `Array(${element})` as DataType;
  if (name === 'bitmapcardinality' || name === 'bitmapmin' || name === 'bitmapmax') return 'UInt64';
  if (name === 'bitmapcontains') {
    if (bitmapIntegerLayout(scalarType(types[1]!)) === undefined) throw new Error('bitmapContains expects an integer');
    return isNullableValueType(types[1]!) ? 'Nullable(UInt8)' : 'UInt8';
  }
  if (name === 'bitmaptransform') {
    for (const type of types.slice(1)) {
      if (!isArrayDataType(type) || !/^(?:UInt(?:8|16|32|64)|Bool)$/.test(arrayElementDataType(type))) {
        throw new Error('bitmapTransform expects unsigned integer arrays');
      }
    }
    return types[0]!;
  }
  if (['bitmapsubsetinrange', 'bitmapsubsetlimit', 'subbitmap'].includes(name)) {
    if (types.slice(1).some((type) => !/^(?:UInt(?:8|16|32|64)|Bool)$/.test(scalarType(type)))) {
      throw new Error(`${name} expects unsigned integer bounds`);
    }
    return types[0]!;
  }
  const other = bitmapElement(types[1]!);
  if (element !== other) throw new Error('Bitmap types must match');
  if (name === 'bitmaphasall' || name === 'bitmaphasany') return 'UInt8';
  if (name.endsWith('cardinality')) return 'UInt64';
  return types[0]!;
}

export function evaluateBitmapFunction(name: string, types: readonly DataType[], values: readonly unknown[]): unknown {
  const resultType = bitmapFunctionResultType(name, types);
  if (resultType === 'Nullable(Nothing)' || values.some((value) => value == null)) return null;
  if (name === 'bitmapbuild') {
    const element = arrayElementDataType(types[0] as `Array(${string})`);
    const bitmap = emptyBitmap(bitmapIntegerLayout(element)!);
    if (!Array.isArray(values[0])) throw new Error('bitmapBuild expects an array');
    for (const value of values[0]) addBitmap(bitmap, value as number | bigint | boolean);
    return encodeBitmap(bitmap);
  }
  const element = bitmapElement(types[0]!);
  const layout = bitmapIntegerLayout(element)!;
  const decode = (value: unknown): BitmapState => {
    if (!(value instanceof Uint8Array)) throw new Error('Expected a groupBitmap state');
    if (bitmapStateLength(value, 0, layout) !== value.length) throw new Error('Invalid groupBitmap state');
    return decodeBitmap(value, 0, layout);
  };
  const left = decode(values[0]);
  if (name === 'bitmaptoarray') return element === 'Bool' ? bitmapValues(left).map(Boolean) : bitmapValues(left);
  if (name === 'bitmapcardinality') return BigInt.asUintN(64, bitmapCardinality(left));
  if (name === 'bitmapmin' || name === 'bitmapmax') return bitmapExtreme(left, name === 'bitmapmax');
  if (name === 'bitmapcontains') return Number(bitmapContains(left, values[1] as number | bigint | boolean));
  if (name === 'bitmaptransform') {
    return encodeBitmap(bitmapTransform(left, values[1] as unknown[], values[2] as unknown[]));
  }
  if (name === 'bitmapsubsetinrange' || name === 'bitmapsubsetlimit' || name === 'subbitmap') {
    const a = BigInt(values[1] as number | bigint | boolean), b = BigInt(values[2] as number | bigint | boolean);
    return encodeBitmap(name === 'subbitmap' ? bitmapSubOffset(left, a, b) :
      name === 'bitmapsubsetlimit' ? bitmapSubsetRange(left, a, 0n, b) : bitmapSubsetRange(left, a, b));
  }
  const right = decode(values[1]);
  if (name === 'bitmaphasall') return Number(bitmapCardinality(applyBitmap(right, left, 'andnot')) === 0n);
  if (name === 'bitmaphasany') return Number(bitmapCardinality(applyBitmap(left, right, 'and')) > 0n);
  const operation = name.startsWith('bitmapandnot') ? 'andnot' : name.startsWith('bitmapand') ? 'and' :
    name.startsWith('bitmapxor') ? 'xor' : 'or';
  const result = applyBitmap(left, right, operation, true);
  return name.endsWith('cardinality') ? BigInt.asUintN(64, bitmapCardinality(result)) : encodeBitmap(result);
}

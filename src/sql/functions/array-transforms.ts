import { removeLowCardinalityFromType } from '../../storage/low-cardinality.js';
import { defaultValueForType as storageDefault } from '../../storage/merge-tree.js';
import { arrayElementDataType, isArrayDataType, isDataType, type ArrayDataType } from '../../storage/types.js';
import { arrayTransformCount, checkArrayResizeAllocation, isArrayTransformCountType } from '../array-size.js';
import type { FunctionArgument, ScalarFunction } from './registry.js';

function arrayType(args: readonly FunctionArgument[], name: string): ArrayDataType {
  const type = args[0]!.type;
  if (!isArrayDataType(type)) throw new Error(`${name} expects an Array`);
  return type;
}

function rotateOrShift(name: 'arrayRotateLeft' | 'arrayRotateRight' | 'arrayShiftLeft' | 'arrayShiftRight'): ScalarFunction {
  const rotate = name.startsWith('arrayRotate');
  const left = name.endsWith('Left');
  const label = name.toLowerCase();
  return {
    name, arguments: rotate ? 2 : [2, 3], nulls: 'custom', lowCardinality: 'keep',
    result(args, context) {
      const source = arrayType(args, label);
      if (!isArrayTransformCountType(args[1]!.type)) throw new Error(`${label} expects a non-nullable integer count`);
      if (rotate) return source;
      const element = removeLowCardinalityFromType(arrayElementDataType(source));
      const fill = args[2];
      if (fill?.type === 'Nullable(Nothing)') return fill.type;
      if (fill && context.commonElementType(element, fill.type) !== element) {
        throw new Error(`${label} default must have the Array element type ${element}`);
      }
      return source;
    },
    prepare(args, context, result) {
      if (result === 'Nullable(Nothing)') return () => null;
      const countType = args[1]!.type;
      const element = removeLowCardinalityFromType(arrayElementDataType(arrayType(args, label)));
      const convert = args[2] && context.elementConverter(args[2].type, element);
      return ([value, count, fill]) => {
        if (value === null || (convert && fill === null)) return null;
        if (!Array.isArray(value)) throw new Error(`${label} expects an Array`);
        if (!rotate && !convert && element === 'Nothing') throw new Error(`${label} cannot fill an Array(Nothing)`);
        const amount = arrayTransformCount(count, countType, label);
        if (!value.length || !amount) return [...value];
        const length = BigInt(value.length);
        const signedLeft = left ? amount : -amount;
        if (rotate) {
          const offset = Number(((signedLeft % length) + length) % length);
          return [...value.slice(offset), ...value.slice(0, offset)];
        }
        const magnitude = signedLeft < 0n ? -signedLeft : signedLeft;
        const shifted = Number(magnitude > length ? length : magnitude);
        const elements = Array(shifted).fill(convert ? convert(fill) : storageDefault(element));
        return signedLeft > 0n
          ? [...value.slice(shifted), ...elements]
          : [...elements, ...value.slice(0, value.length - shifted)];
      };
    },
  };
}

const resize: ScalarFunction = {
  name: 'arrayResize', arguments: [2, 3], nulls: 'custom', lowCardinality: 'keep',
  result(args, context) {
    const source = arrayType(args, 'arrayResize');
    if (!isArrayTransformCountType(args[1]!.type, true)) throw new Error('arrayResize expects a numeric size');
    const element = arrayElementDataType(source);
    const output = args[2] ? context.commonElementType(element, args[2].type) : element;
    const type = `Array(${output})`;
    if (output === undefined || !isDataType(type)) throw new Error('arrayResize extender has an incompatible type');
    return type;
  },
  prepare(args, context, result) {
    const input = arrayElementDataType(arrayType(args, 'arrayResize'));
    const output = arrayElementDataType(result as ArrayDataType);
    const convert = context.elementConverter(input, output);
    const extend = args[2] && context.elementConverter(args[2].type, output);
    const sizeType = args[1]!.type;
    return ([value, size, extender]) => {
      if (value === null) return null;
      if (!Array.isArray(value)) throw new Error('arrayResize expects an Array');
      const signedSize = arrayTransformCount(size, sizeType, 'arrayResize', true);
      const length = signedSize < 0n ? -signedSize : signedSize;
      checkArrayResizeAllocation(length, output);
      const target = Number(length);
      if (target <= value.length) {
        return (signedSize < 0n ? value.slice(value.length - target) : value.slice(0, target)).map(convert);
      }
      if (output === 'Nothing' && !extend) throw new Error('Cannot resize Array(Nothing) because it has no default element value');
      const extension = Array(target - value.length).fill(extend ? extend(extender) : context.defaultValue(output));
      const items = value.map(convert);
      return signedSize < 0n ? [...extension, ...items] : [...items, ...extension];
    };
  },
};

const removeAt: ScalarFunction = {
  name: 'arrayRemoveAt', arguments: 2, nulls: 'custom', lowCardinality: 'keep',
  result(args) {
    if (args[0]!.type === 'Nullable(Nothing)') return args[0]!.type;
    const source = arrayType(args, 'arrayRemoveAt');
    if (!/^(?:U?Int(?:8|16|32|64)|Bool)$/.test(args[1]!.type)) {
      throw new Error('arrayRemoveAt expects a non-nullable integer index');
    }
    return source;
  },
  prepare(args) {
    const indexType = args[1]!.type;
    return ([value, index]) => {
      if (value === null) return null;
      if (!Array.isArray(value)) throw new Error('arrayRemoveAt expects an Array');
      if (index === null) throw new Error('arrayRemoveAt expects a non-nullable integer index');
      const position = arrayTransformCount(index, indexType, 'arrayRemoveAt');
      if (position === 0n) throw new Error('Array indices are 1-based');
      const offset = position > 0n ? position - 1n : BigInt(value.length) + position;
      if (offset < 0n || offset >= BigInt(value.length)) return [...value];
      const result = [...value];
      result.splice(Number(offset), 1);
      return result;
    };
  },
};

export const ARRAY_TRANSFORMS: readonly ScalarFunction[] = [
  rotateOrShift('arrayRotateLeft'), rotateOrShift('arrayRotateRight'),
  rotateOrShift('arrayShiftLeft'), rotateOrShift('arrayShiftRight'),
  resize, removeAt,
];

import { hashUniqValues, uniqExactScalarBytes } from '../aggregate-state.js';
import { decimalTypeInfo } from '../decimal.js';
import { ThetaSketch } from '../theta-sketch.js';
import { isArrayDataType, isJsonDataType, isMapDataType, isTupleDataType, isVariantDataType, type DataType } from '../types.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { requireNoParameters, stringBytes, wrongArgumentCount } from './support.js';

/** Plain values go into the sketch with their bytes. The other types and several arguments go through a 64-bit hash. */
function isPlain(type: DataType): boolean {
  return decimalTypeInfo(type) === undefined && !/^(?:DateTime64|Time64)/.test(type) && !isArrayDataType(type) &&
    !isMapDataType(type) && !isTupleDataType(type) && !isVariantDataType(type) && !isJsonDataType(type) &&
    type !== 'Dynamic';
}

const uniqTheta: AggregateDefinition = {
  name: 'uniqTheta',
  onlyNull: 'zero',
  resolve: (call): AggregateImplementation<ThetaSketch> => {
    requireNoParameters(call);
    const { types } = call;
    if (types.length === 0) throw wrongArgumentCount(`Incorrect number of arguments for aggregate function ${call.name}`);
    const [type] = types as [DataType];
    const hash = Buffer.alloc(8);
    const bytes: (values: readonly unknown[]) => Uint8Array = types.length > 1 || !isPlain(type)
      ? (values) => { hash.writeBigUInt64LE(hashUniqValues(types, values)); return hash; }
      : type === 'String' ? (values) => stringBytes(values[0] as string | Uint8Array) : (values) => uniqExactScalarBytes(type, values[0]);
    return {
      resultType: 'UInt64',
      create: () => new ThetaSketch(),
      add: (state, values) => state.add(bytes(values)),
      merge: (state, other) => state.merge(other),
      write: (state, out) => out.string(state.serialize()),
      read: (input) => ThetaSketch.deserialize(input.string()),
      finalize: (state) => state.estimate(),
    };
  },
};

export const uniqThetaAggregates: readonly AggregateDefinition[] = [uniqTheta];

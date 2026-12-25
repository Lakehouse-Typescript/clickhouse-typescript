import { ClickHouseError } from '../../error-definitions.js';
import { StateReader, StateWriter } from '../../storage/aggregates/stream.js';
import { ThetaSketch, type ThetaOperation } from '../../storage/theta-sketch.js';
import { aggregateFunctionInfo } from '../../storage/types.js';
import type { ScalarFunction } from './registry.js';
import { wrongArgumentCount } from './typed-arguments.js';

function sketchOf(state: unknown): Buffer {
  return new StateReader(Buffer.from(state as Uint8Array)).string();
}

function thetaFunction(name: string, operation: ThetaOperation): ScalarFunction {
  return {
    name, arguments: [0, Infinity],
    result(args, context) {
      if (args.length !== 2) throw wrongArgumentCount(context, args.length, '2');
      const functions = args.map(({ type }, index) => {
        const info = aggregateFunctionInfo(type);
        if (info?.functionName === 'uniqtheta') return info;
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `${index === 0 ? 'First' : 'Second'} argument for function ${context.name} must be a uniqTheta but it has type ${type}`);
      });
      if (functions[0]!.argumentTypes.join() !== functions[1]!.argumentTypes.join()) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `All nested types in ${context.name} must be the same, but got ${args[0]!.type} and ${args[1]!.type}`);
      }
      return args[0]!.type;
    },
    prepare: () => ([left, right]) => {
      const output = new StateWriter();
      output.string(ThetaSketch.combine(operation, sketchOf(left), sketchOf(right)));
      return output.finish();
    },
  };
}

export const THETA_FUNCTIONS: readonly ScalarFunction[] = [
  thetaFunction('uniqThetaUnion', 'union'), thetaFunction('uniqThetaIntersect', 'intersect'), thetaFunction('uniqThetaNot', 'not'),
];

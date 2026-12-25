import { ClickHouseError } from '../../error-definitions.js';
import { modelPredictor } from '../../storage/aggregates/stochastic-regression.js';
import { aggregateFunctionInfo, isAggregateFunctionDataType } from '../../storage/types.js';
import type { ScalarFunction } from './registry.js';
import { isNativeNumber } from './support.js';

const evalMlMethod: ScalarFunction = {
  name: 'evalMLMethod',
  arguments: [1, 1024],
  result: ([model, ...features], context) => {
    if (model === undefined || !isAggregateFunctionDataType(model.type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'model' to function " +
        `'${context.name}'. Expected: AggregateFunctionState, got: ${model?.declaredType ?? 'nothing'}`);
    }
    if (modelPredictor(model.type) === undefined) {
      throw new ClickHouseError('NOT_IMPLEMENTED',
        `Prediction is not supported for ${aggregateFunctionInfo(model.type)?.functionName ?? model.type}`);
    }
    features.forEach((feature, index) => {
      if (isNativeNumber(feature.type)) return;
      const position = index + 2;
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `A value of illegal type was provided as ${position}${position === 2 ? 'nd' : position === 3 ? 'rd' : 'th'} ` +
        `argument 'xi' to function '${context.name}'. Expected: Float* or (U)Int*, got: ${feature.declaredType}`);
    });
    return 'Float64';
  },
  prepare: ([model, ...features]) => {
    const predictor = modelPredictor(model!.type)!;
    if (features.length !== predictor.features) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Predict got incorrect number of arguments. Got: ${features.length + 1}. Required: ${predictor.features + 1}`);
    }
    let lastState: unknown;
    let predict: ((features: readonly number[]) => number) | undefined;
    return ([state, ...values]) => {
      if (predict === undefined || state !== lastState) {
        predict = predictor.predict(state);
        lastState = state;
      }
      return predict(values.map(Number));
    };
  },
};

export const MACHINE_LEARNING_FUNCTIONS: readonly ScalarFunction[] = [evalMlMethod];

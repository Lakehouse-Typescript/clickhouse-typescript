import { ClickHouseError } from '../../error-definitions.js';
import { exp } from '../elementary.js';
import type { AggregateFunctionParameter, DataType } from '../types.js';
import { readState } from './combinators.js';
import { fieldTypeName } from './mean-tests.js';
import { registeredStateInfo, type AggregateCall, type AggregateDefinition, type AggregateImplementation } from './registry.js';
import type { StateReader, StateWriter } from './stream.js';
import { illegalArgument, isNativeNumberType, toNumber } from './support.js';

const LINEAR = 'stochasticLinearRegression';
const LOGISTIC = 'stochasticLogisticRegression';

const METHODS = ['SGD', 'Momentum', 'Nesterov', 'Adam'] as const;
type Method = typeof METHODS[number];

const ADAM_BETA1 = 0.9;
const ADAM_BETA2 = 0.999;
const ADAM_EPSILON = 0.000001;

interface Settings {
  readonly learningRate: number;
  readonly l2: number;
  readonly batchCapacity: number;
  readonly method: Method;
  readonly logistic: boolean;
}

/** A linear model in training. The last element of every gradient belongs to the bias. */
interface Model {
  bias: number;
  weights: Float64Array;
  iterations: number;
  gradient: Float64Array;
  batchSize: number;
  /** The gradients that Momentum, Nesterov and Adam carry from batch to batch. */
  average: Float64Array;
  /** The second average of Adam. */
  squares: Float64Array;
  /** Powers of Adam's decay rates. ClickHouse does not store them in a state. */
  beta1: number;
  beta2: number;
}

/** Adds the gradient of one row to the batch. */
function addGradient(model: Model, values: readonly unknown[], settings: Settings): void {
  const { gradient, average, weights } = model;
  const count = weights.length;
  // Nesterov looks at the place where the accumulated gradient leads to.
  const shift = settings.method === 'Nesterov' ? 0.9 : 0;
  const weightAt = (index: number): number => shift === 0 ? weights[index]! : weights[index]! + average[index]! * shift;
  const bias = shift === 0 ? model.bias : model.bias + average[count]! * shift;
  const target = toNumber(values[0]);
  const penalty = 2 * settings.l2;
  if (settings.logistic) {
    let derivative = bias;
    for (let index = 0; index < count; index += 1) derivative += weightAt(index) * toNumber(values[index + 1]);
    derivative = exp(derivative * target);
    gradient[count]! += target / (derivative + 1);
    for (let index = 0; index < count; index += 1) {
      gradient[index]! += target * toNumber(values[index + 1]) / (derivative + 1) - penalty * weightAt(index);
    }
    return;
  }
  let derivative = target - bias;
  for (let index = 0; index < count; index += 1) derivative -= weightAt(index) * toNumber(values[index + 1]);
  derivative *= 2;
  gradient[count]! += derivative;
  for (let index = 0; index < count; index += 1) gradient[index]! += derivative * toNumber(values[index + 1]) - penalty * weightAt(index);
}

/** Moves the weights along the gradient of the batch. */
function finishBatch(model: Model, { learningRate, method }: Settings): void {
  const { gradient, weights, average, squares, batchSize } = model;
  if (batchSize === 0) return;
  const count = weights.length;
  for (let index = 0; index <= count; index += 1) {
    let step: number;
    if (method === 'Adam') {
      const mean = gradient[index]! / batchSize;
      average[index] = ADAM_BETA1 * average[index]! + (1 - ADAM_BETA1) * mean;
      squares[index] = ADAM_BETA2 * squares[index]! + (1 - ADAM_BETA2) * mean * mean;
      step = learningRate * average[index]! / ((1 - model.beta1) * (Math.sqrt(squares[index]! / (1 - model.beta2)) + ADAM_EPSILON));
    } else {
      step = learningRate * gradient[index]! / batchSize;
      if (method !== 'SGD') step = average[index] = average[index]! * (method === 'Nesterov' ? 0.9 : 0.1) + step;
    }
    if (index === count) model.bias += step;
    else weights[index]! += step;
  }
  if (method === 'Adam') {
    model.beta1 *= ADAM_BETA1;
    model.beta2 *= ADAM_BETA2;
  }
  gradient.fill(0);
  model.batchSize = 0;
  model.iterations += 1;
}

function mergeModels(model: Model, other: Model, settings: Settings): void {
  if (model.iterations === 0 && other.iterations === 0) return;
  finishBatch(model, settings);
  // The squares favour the model with more steps.
  const own = model.iterations * model.iterations;
  const fraction = own / (own + other.iterations * other.iterations);
  const rest = 1 - fraction;
  const blend = (left: Float64Array, right: Float64Array): void => {
    for (let index = 0; index < left.length; index += 1) left[index] = left[index]! * fraction + right[index]! * rest;
  };
  blend(model.weights, other.weights);
  model.bias = model.bias * fraction + other.bias * rest;
  model.iterations += other.iterations;
  if (settings.method === 'SGD') return;
  blend(model.average, other.average);
  if (settings.method !== 'Adam') return;
  blend(model.squares, other.squares);
  model.beta1 *= other.beta1;
  model.beta2 *= other.beta2;
}

function writeDoubles(out: StateWriter, values: Float64Array): void {
  out.varuint(values.length);
  for (const value of values) out.f64(value);
}

function readDoubles(input: StateReader, expected: number): Float64Array {
  const size = input.size();
  if (size !== expected) {
    throw new ClickHouseError('INCORRECT_DATA', `Unexpected number of weights in a model: ${size} instead of ${expected}`);
  }
  return Float64Array.from({ length: size }, () => input.f64());
}

function numericParameter(value: AggregateFunctionParameter | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint' || typeof value === 'boolean') return Number(value);
  if (typeof value === 'object' && value !== null && 'decimal' in value) return Number(value.decimal);
  throw new ClickHouseError('CANNOT_CONVERT_TYPE', `Cannot convert ${fieldTypeName(value)} to double`);
}

function settingsOf(call: AggregateCall, logistic: boolean): Settings {
  const { name, parameters } = call;
  if (parameters.length > 4) {
    throw new ClickHouseError('TOO_MANY_ARGUMENTS_FOR_FUNCTION', `Aggregate function ${name} requires at most four parameters: ` +
      'learning_rate, l2_regularization_coef, mini-batch size and weights_updater method');
  }
  if (call.types.length < 2) {
    throw new ClickHouseError('TOO_FEW_ARGUMENTS_FOR_FUNCTION',
      `Aggregate function ${name} requires at least two arguments: target and model's parameters`);
  }
  call.types.forEach((type, index) => {
    if (!isNativeNumberType(type)) {
      throw illegalArgument(`Argument ${index} of type ${type} must be numeric for aggregate function ${name}`);
    }
  });
  const method = parameters[3] ?? 'Adam';
  if (typeof method !== 'string') throw new ClickHouseError('BAD_GET', `Bad get: has ${fieldTypeName(method)}, requested String`);
  if (!METHODS.includes(method as Method)) {
    throw illegalArgument("Invalid parameter for weights updater. The only supported are 'SGD', 'Momentum' and 'Nesterov'");
  }
  return {
    learningRate: numericParameter(parameters[0], 1), l2: numericParameter(parameters[1], 0.5),
    batchCapacity: Math.trunc(numericParameter(parameters[2], 15)), method: method as Method, logistic,
  };
}

function stochasticRegression(name: string, logistic: boolean): AggregateDefinition {
  return {
    name,
    resolve: (call): AggregateImplementation<Model> => {
      const settings = settingsOf(call, logistic);
      const count = call.types.length - 1;
      const create = (): Model => ({
        bias: 0, weights: new Float64Array(count), iterations: 0, gradient: new Float64Array(count + 1), batchSize: 0,
        average: new Float64Array(count + 1), squares: new Float64Array(count + 1), beta1: ADAM_BETA1, beta2: ADAM_BETA2,
      });
      return {
        resultType: 'Array(Float64)' as DataType,
        create,
        add: (state, values) => {
          addGradient(state, values, settings);
          state.batchSize += 1;
          if (state.batchSize === settings.batchCapacity) finishBatch(state, settings);
        },
        merge: (state, other) => mergeModels(state, other, settings),
        write: (state, out) => {
          out.f64(state.bias);
          writeDoubles(out, state.weights);
          out.u64(state.iterations);
          writeDoubles(out, state.gradient);
          out.u64(state.batchSize);
          if (settings.method !== 'SGD') writeDoubles(out, state.average);
          if (settings.method === 'Adam') writeDoubles(out, state.squares);
        },
        read: (input) => {
          const state = create();
          state.bias = input.f64();
          state.weights = readDoubles(input, count);
          state.iterations = Number(input.u64());
          state.gradient = readDoubles(input, count + 1);
          state.batchSize = Number(input.u64());
          if (settings.method !== 'SGD') state.average = readDoubles(input, count + 1);
          if (settings.method === 'Adam') state.squares = readDoubles(input, count + 1);
          return state;
        },
        finalize: (state) => [...state.weights, state.bias],
      };
    },
  };
}

/** The number of features and the prediction of a model state, for `evalMLMethod`. */
export function modelPredictor(
  stateType: DataType,
): { readonly features: number; predict(state: unknown): (features: readonly number[]) => number } | undefined {
  const info = registeredStateInfo(stateType);
  const name = info?.instance.name;
  if (info === undefined || info === null || name !== LINEAR && name !== LOGISTIC) return undefined;
  return {
    features: info.instance.types.length - 1,
    predict: (value) => {
      const { bias, weights } = readState(info.instance, value) as Model;
      return (features) => {
        let sum = bias;
        for (let index = 0; index < weights.length; index += 1) sum += features[index]! * weights[index]!;
        return name === LINEAR ? sum : 1 / (1 + exp(-sum));
      };
    },
  };
}

export const stochasticRegressionAggregates: readonly AggregateDefinition[] = [
  stochasticRegression(LINEAR, false), stochasticRegression(LOGISTIC, true),
];

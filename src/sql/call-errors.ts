import { ClickHouseError } from '../error-definitions.js';

/** Functions that take a lambda as their first argument. */
const TAKES_LAMBDA = new Set([
  'if',
  ...['all', 'avg', 'bottomk', 'compact', 'count', 'cumsum', 'cumsumnonnegative', 'difference', 'exists', 'fill', 'filter', 'first', 'firstindex',
    'firstornull', 'fold', 'last', 'lastindex', 'lastornull', 'map', 'max', 'maxindex', 'min', 'minindex', 'packbitgroupstofixedstring',
    'packbitgroupstostring', 'packbitgroupstouint64', 'packbitstofixedstring', 'packbitstostring', 'packbitstouint64', 'partialreversesort',
    'partialsort', 'product', 'reversefill', 'reversesort', 'reversesplit', 'sort', 'split', 'sum', 'topk'].map((name) => `array${name}`),
  ...['all', 'apply', 'exists', 'filter', 'partialreversesort', 'partialsort', 'reversesort', 'sort'].map((name) => `map${name}`),
]);

/** The error for a lambda in a call of a function that does not take one. */
export function lambdaArgumentError(name: string, shown: string): ClickHouseError | undefined {
  return TAKES_LAMBDA.has(name) ? undefined
    : new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Function ${shown} can't have lambda-expressions as arguments`);
}

const TYPE_BEFORE_COUNT = /^(?:to\w+or(?:null|zero)|(?:ngram|wordshingle)(?:sim|min)hash\w*)$/;

/** Whether a function looks at the type of its first argument before it counts its arguments. */
export const checksTypeFirst = (name: string): boolean => TYPE_BEFORE_COUNT.test(name);

export const wrongDefaultType = (expected: string, actual: string): ClickHouseError => new ClickHouseError('BAD_ARGUMENTS',
  `Default value type should be same as cast type. Expected ${expected}. Actual ${actual}`);

export const textConversionOnly = (name: string, type: string): ClickHouseError => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
  `Illegal type ${type} of first argument of function ${name}. Conversion functions with postfix 'OrZero' or 'OrNull' should take String argument`);

export const wrongCount = (name: string, count: number, expected: string): ClickHouseError => new ClickHouseError(
  'NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Number of arguments for function ${name} doesn't match: passed ${count}, should be ${expected}`);

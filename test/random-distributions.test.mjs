import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkAnswers, checkErrors, queryText, withEngine } from './helpers/expressions.mjs';

test('random functions have the types of the server', () => checkAnswers({
  'toTypeName(randUniform(1, 2))': 'String\tFloat64',
  'toTypeName(randNormal(10, 2, 3))': 'String\tFloat64',
  'toTypeName(randLogNormal(10, 2))': 'String\tFloat64',
  'toTypeName(randExponential(1))': 'String\tFloat64',
  'toTypeName(randChiSquared(1))': 'String\tFloat64',
  'toTypeName(randStudentT(5))': 'String\tFloat64',
  'toTypeName(randFisherF(1, 2))': 'String\tFloat64',
  'toTypeName(randBernoulli(0.5))': 'String\tUInt8',
  'toTypeName(randBinomial(10, 0.5))': 'String\tUInt64',
  'toTypeName(randNegativeBinomial(10, 0.5))': 'String\tUInt64',
  'toTypeName(randPoisson(4))': 'String\tUInt64',
  'toTypeName(randomString(3))': 'String\tString',
  'toTypeName(randomFixedString(3))': 'String\tFixedString(3)',
  'toTypeName(randomPrintableASCII(3))': 'String\tString',
  'toTypeName(randomStringUTF8(3))': 'String\tString',
  'randUniform(1, 1)': 'Float64\t1',
  'randNormal(10, 0)': 'Float64\t10',
  'randBernoulli(0)': 'UInt8\t0',
  'randBernoulli(1)': 'UInt8\t1',
  'randBinomial(10, 0)': 'UInt64\t0',
  'randBinomial(10, 1)': 'UInt64\t10',
  'randBinomial(0, 0.5)': 'UInt64\t0',
  'randNegativeBinomial(10, 1)': 'UInt64\t0',
  'length(randomString(7))': 'UInt64\t7',
  'length(randomString(0))': 'UInt64\t0',
  'length(randomFixedString(7))': 'UInt64\t7',
  'length(randomPrintableASCII(7))': 'UInt64\t7',
  'lengthUTF8(randomStringUTF8(7))': 'UInt64\t7',
  'isValidUTF8(randomStringUTF8(1000))': 'UInt8\t1',
  "match(randomPrintableASCII(1000), '^[ -~]{1000}$')": 'UInt8\t1',
  'SELECT length(randomString(number)) FROM numbers(4)': '0 | 1 | 2 | 3',
  'SELECT uniqExact(hex(randomString(10))) FROM numbers(1000)': '1000',
  'randUniform(NULL, 1)': 'Nullable(Nothing)\t\\N',
  'randNegativeBinomial(10, 0)': 'UInt64\t18446744073709551615',
  'randNegativeBinomial(0, 0.5)': 'UInt64\t0',
  'randPoisson(0)': 'UInt64\t0',
}));

test('random function errors', () => checkErrors({
  'randUniform(1)': ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Wrong number of arguments for function randUniform. Should be 2 or 3'],
  'randUniform(2, 1)': ['BAD_ARGUMENTS', 'Argument min (2) of function randUniform should not be greater than max (1)'],
  "randUniform('a', 1)":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type String of argument of function randUniform, expected Float64 or integer'],
  'randUniform(materialize(1), 1)': ['ILLEGAL_COLUMN', 'Parameter number 0 of function randUniform must be constant'],
  'randUniform(nan, 1)': ['BAD_ARGUMENTS', 'Parameter number 0 of function randUniform cannot be NaN of infinite'],
  'randNormal(10, -1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int8 of argument of function randNormal, expected Float64 or integer'],
  'randNormal(10)': ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', 'Wrong number of arguments for function randNormal. Should be 2 or 3'],
  'randLogNormal(10, -1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int8 of argument of function randLogNormal, expected Float64 or integer'],
  'randExponential(-1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int8 of argument of function randExponential, expected Float64 or integer'],
  'randExponential(0)': ['BAD_ARGUMENTS', 'Argument (lambda) of function randExponential should be greater than zero'],
  'randChiSquared(-1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int8 of argument of function randChiSquared, expected Float64 or integer'],
  'randStudentT(0)': ['BAD_ARGUMENTS', 'Argument (degrees of freedom) of function randStudentT should be greater than zero'],
  'randFisherF(1, 0)': ['BAD_ARGUMENTS', 'Argument (degrees of freedom) of function randFisherF should be greater than zero'],
  'randBernoulli(1.5)':
    ['BAD_ARGUMENTS', 'Argument of function randBernoulli should be inside [0, 1] because it is a probability'],
  'randBernoulli(nan)': ['BAD_ARGUMENTS', 'Parameter number 0 of function randBernoulli cannot be NaN of infinite'],
  'randBinomial(10, 2)':
    ['BAD_ARGUMENTS', 'Argument of function randBinomial should be inside [0, 1] because it is a probability'],
  'randPoisson(-1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Int8 of argument of function randPoisson, expected Float64 or integer'],
  'randomString()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'randomString'. Expected 1 mandatory argument and"],
  "randomString('x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'length' to function 'randomString'. Expected: (U)Int*,"],
  'randomString(-1)': ['TOO_LARGE_STRING_SIZE', 'Too large string size in function randomString'],
  'randomFixedString(0)': ['ARGUMENT_OUT_OF_BOUND', 'FixedString size must be positive'],
  'randomFixedString(materialize(5))': ['ILLEGAL_COLUMN', 'First argument for function randomFixedString must be constant'],
  "randomPrintableASCII('x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'length' to function 'randomPrintableASCII'. Expected:"],
  "randomStringUTF8('x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'length' to function 'randomStringUTF8'. Expected:"],
}));

const ROWS = 20_000;
// the mean and the variance that each distribution has in theory
const MOMENTS = {
  'randUniform(2, 8)': [5, 3],
  'randNormal(10, 2)': [10, 4],
  'randLogNormal(0, 0.5)': [Math.exp(0.125), (Math.exp(0.25) - 1) * Math.exp(0.25)],
  'randExponential(0.5)': [2, 4],
  'randChiSquared(3)': [3, 6],
  'randStudentT(12)': [0, 1.2],
  'randFisherF(8, 20)': [20 / 18, 2 * 20 ** 2 * 26 / (8 * 18 ** 2 * 16)],
  'randBernoulli(0.3)': [0.3, 0.21],
  'randBinomial(20, 0.25)': [5, 3.75],
  'randNegativeBinomial(5, 0.4)': [7.5, 18.75],
  'randPoisson(4)': [4, 4],
};

test('random numbers follow the mean and the variance of their distributions', () => withEngine(async (engine) => {
  for (const [expression, [mean, variance]] of Object.entries(MOMENTS)) {
    const text = await queryText(engine, `SELECT avg(x), varPop(x) FROM (SELECT ${expression} AS x FROM numbers(${ROWS}))`);
    const [average, spread] = text.split('\t').map(Number);
    // eight standard errors, so that a correct generator practically never fails
    assert.ok(Math.abs(average - mean) < 8 * Math.sqrt(variance / ROWS), `${expression}: mean ${average}, not ${mean}`);
    assert.ok(Math.abs(spread / variance - 1) < 0.15, `${expression}: variance ${spread}, not ${variance}`);
  }
}));

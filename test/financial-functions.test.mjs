import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

test('net present value', () => checkAnswers({
  'financialNetPresentValue(0.08, [-40000., 5000., 8000., 12000., 30000.])': 'Float64\t3065.2226681795255',
  'financialNetPresentValue(0.08, [-40000., 5000., 8000., 12000., 30000.], false)': 'Float64\t2838.1691372032656',
  'financialNetPresentValue(materialize(0.08), [-40000., 5000.])': 'Float64\t-35370.37037037037',
  'financialNetPresentValue(0.08, [toFloat32(1.5), 2.25])': 'Float64\t3.583333333333333',
  "financialNetPresentValueExtended(0.1, [-10000., 5750., 4250., 3250.], [toDate('2020-01-01'), toDate('2020-03-01'), toDate('2020-10-30'), toDate('2021-02-15')])":
    'Float64\t2506.579458169746',
  "financialNetPresentValueExtended(0.1, [-10000, 5750], [toDate32('2020-01-01'), toDate32('2020-03-01')], 'ACT_365_25')":
    'Float64\t-4339.324950716108',
  "financialNetPresentValueExtended(0.1, [-10000, 5750], [toDate32('2020-01-01'), toDate32('2020-03-01')], 'ACT_365F')":
    'Float64\t-4339.385654163429',
  'SELECT round(financialNetPresentValue(number / 10, [-100, 60, 60]), 6) FROM numbers(3)': '20 | 4.132231 | -8.333333',
  "financialNetPresentValueExtended(-1.5, [-10000, 5750], [toDate('2020-01-01'), toDate('2021-01-01')])": 'Float64\tinf',
}));

test('net present value errors', () => checkErrors({
  'financialNetPresentValue(0.08)':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'financialNetPresentValue'. Expected 2 mandatory"],
  "financialNetPresentValue('x', [1.])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'rate' to function 'financialNetPresentValue'. Expected:"],
  'financialNetPresentValue(0.08, 5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'cashflow' to function 'financialNetPresentValue'."],
  'financialNetPresentValue(0.08, [toDecimal32(1, 2)])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'cashflow' to function 'financialNetPresentValue'."],
  "financialNetPresentValue(0.08, [1., 2.], 'x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 3rd argument 'start_from_zero' to function"],
  "financialNetPresentValueExtended(0.1, [-10000, 5750], [toDate('2020-01-01')])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Cashflow and date arrays must have the same size for each row'],
  "financialNetPresentValueExtended(0.1, [-10000, 5750], [toDate('2020-01-01'), toDate('2020-03-01')], 'x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Invalid day count value: x'],
  'financialNetPresentValueExtended(0.1, [], [])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'cashflow' to function"],
  'financialNetPresentValue(0, [-100, 39, 59])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'rate' to function 'financialNetPresentValue'. Expected:"],
  'financialNetPresentValue(0.08, []::Array(Float64), false)': ['ILLEGAL_TYPE_OF_ARGUMENT', 'Cashflow array must not be empty'],
}));

test('internal rate of return', () => checkAnswers({
  'financialInternalRateOfReturn([-100, 39, 59, 55, 20])': 'Float64\t0.2809484211599611',
  'financialInternalRateOfReturn([-100, 39, 59, 55, 20], 0.1)': 'Float64\t0.2809484211599611',
  'financialInternalRateOfReturn([-100., 0., 0., 0., 74.])': 'Float64\t-0.07251278892684318',
  "financialInternalRateOfReturnExtended([-10000, 5750, 4250, 3250], [toDate('2020-01-01'), toDate('2020-03-01'), toDate('2020-10-30'), toDate('2021-02-15')])":
    'Float64\t0.6342972615260243',
  "financialInternalRateOfReturnExtended([-10000, 5750, 4250, 3250], [toDate('2020-01-01'), toDate('2020-03-01'), toDate('2020-10-30'), toDate('2021-02-15')], 0.5, 'ACT_365_25')":
    'Float64\t0.6348472087619019',
}));

test('internal rate of return errors', () => checkErrors({
  'financialInternalRateOfReturn()':
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "An incorrect number of arguments was specified for function 'financialInternalRateOfReturn'. Expected 1"],
  "financialInternalRateOfReturn(['x'])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'cashflow' to function 'financialInternalRateOfReturn'."],
  "financialInternalRateOfReturn([-100, 39], 'x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'guess' to function 'financialInternalRateOfReturn'."],
  'financialInternalRateOfReturn(5)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'cashflow' to function 'financialInternalRateOfReturn'."],
  "financialInternalRateOfReturnExtended([-10000, 5750], [toDate('2020-01-01')])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Cashflow and date arrays must have the same size for each row'],
  'financialInternalRateOfReturnExtended([-10000, 5750], [1, 2])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 2nd argument 'date' to function"],
  "financialInternalRateOfReturnExtended([-10000, 5750], [toDate('2020-01-01'), toDate('2021-01-01')], 0.1, 'x')":
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Invalid day count value: x'],
  'financialInternalRateOfReturn([-100, 39, 59, 55, 20], materialize(0.1))':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Second argument (guess) must be a constant'],
  'financialInternalRateOfReturn([0, 0, 0])':
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'cashflow' to function 'financialInternalRateOfReturn'."],
  "financialInternalRateOfReturnExtended([100000], [toDate('2020-01-01')])":
    ['ILLEGAL_TYPE_OF_ARGUMENT', "A value of illegal type was provided as 1st argument 'cashflow' to function"],
}));

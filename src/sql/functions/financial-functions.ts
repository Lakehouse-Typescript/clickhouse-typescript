import { ClickHouseError } from '../../error-definitions.js';
import { arrayElementDataType, isArrayDataType, type DataType } from '../../storage/types.js';
import { bracketedRoot, newtonRoot } from '../root-finding.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { plainNumber, textOf } from './support.js';
import { checkArguments, type ArgumentRule } from './typed-arguments.js';

const isRate = (type: DataType): boolean => type === 'Float32' || type === 'Float64';

const RATE: ArgumentRule = { name: 'rate', expected: 'Float32|Float64', accepts: isRate };
const GUESS: ArgumentRule = { name: 'guess', expected: 'Float32|Float64', accepts: isRate };
const CASHFLOW: ArgumentRule = {
  name: 'cashflow',
  expected: 'Array[Float64|Float32|Int64|Int32|Int16|Int8]',
  accepts: (type) => isArrayDataType(type) && /^(?:Float(?:32|64)|Int(?:8|16|32|64))$/.test(arrayElementDataType(type)),
};
const isDateArray = (type: DataType): boolean => isArrayDataType(type) && /^Date(?:32)?$/.test(arrayElementDataType(type));
const DATES: ArgumentRule = { name: 'date', expected: 'Array[Date|Date32]', accepts: isDateArray };
const START: ArgumentRule = { name: 'start_from_zero', expected: 'Bool', accepts: (type) => type === 'Bool' || type === 'UInt8' };
const DAY_COUNT: ArgumentRule = { name: 'daycount', expected: 'String', accepts: (type) => type === 'String' };

/** The interval that the reference server searches for a rate. */
const MIN_RATE = -0.999999;
const MAX_RATE = 100;
const ITERATIONS = 100;

function badArgument(message: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
}

function numbers(value: unknown): number[] {
  return (value as readonly unknown[]).map(plainNumber);
}

/** Computes a constant argument for the first row, because an invalid value is no error for the result type. */
function lazily<T>(compute: () => T): () => T {
  let result: { readonly value: T } | undefined;
  return () => (result ??= { value: compute() }).value;
}

function yearLength(args: readonly FunctionArgument[], index: number, position: string): () => number {
  return lazily(() => {
    const argument = args[index];
    if (argument === undefined) return 365;
    if (!argument.constant) throw badArgument(`${position} argument (daycount) must be a constant string`);
    const name = textOf(argument.value);
    if (name === 'ACT_365F') return 365;
    if (name === 'ACT_365_25') return 365.25;
    throw badArgument(`Invalid day count value: ${name}`);
  });
}

function guessValue(args: readonly FunctionArgument[], index: number, position: string): () => number {
  return lazily(() => {
    const argument = args[index];
    if (argument === undefined) return 0.1;
    if (!argument.constant) throw badArgument(`${position} argument (guess) must be a constant`);
    return plainNumber(argument.value);
  });
}

function presentValue(rate: number, cashflow: readonly number[], fromZero: boolean): number {
  let total = 0;
  let discount = fromZero ? 1 : 1 + rate;
  for (const amount of cashflow) {
    total += amount / discount;
    discount *= 1 + rate;
  }
  return total;
}

function presentValueSlope(rate: number, cashflow: readonly number[]): number {
  let total = 0;
  let discount = 1 + rate;
  cashflow.forEach((amount, index) => {
    total -= index * amount / discount;
    discount *= 1 + rate;
  });
  return total;
}

function datedValue(rate: number, cashflow: readonly number[], years: readonly number[]): number {
  if (rate <= -1) return Infinity;
  let total = 0;
  for (let index = 0; index < cashflow.length; index++) total += cashflow[index]! / Math.pow(1 + rate, years[index]!);
  return total;
}

function datedValueSlope(rate: number, cashflow: readonly number[], years: readonly number[]): number {
  let total = 0;
  for (let index = 0; index < cashflow.length; index++) {
    total -= years[index]! * cashflow[index]! / Math.pow(1 + rate, years[index]! + 1);
  }
  return total;
}

function findRate(cashflow: readonly number[], guess: number, value: (rate: number) => number, slope: (rate: number) => number): number {
  if (cashflow.length < 2 || !cashflow.some((amount) => amount > 0) || !cashflow.some((amount) => amount < 0)) return NaN;
  if (guess > -1) {
    const rate = newtonRoot(value, slope, guess, MIN_RATE, MAX_RATE, ITERATIONS);
    if (rate === undefined) return NaN;
    if (rate > MIN_RATE && rate < MAX_RATE && Math.abs(value(rate)) < 1e-6) return rate;
  }
  return bracketedRoot(value, MIN_RATE, MAX_RATE, ITERATIONS);
}

function requireSameLength(cashflow: readonly number[], dates: readonly number[]): void {
  if (cashflow.length !== dates.length) throw badArgument('Cashflow and date arrays must have the same size for each row');
}

const float64 = (check: (args: readonly FunctionArgument[], context: FunctionContext) => void): ScalarFunction['result'] =>
  (args, context) => {
    check(args, context);
    return 'Float64';
  };

export const FINANCIAL_FUNCTIONS: readonly ScalarFunction[] = [
  {
    name: 'financialNetPresentValue',
    arguments: [0, Infinity],
    result: float64((args, context) => checkArguments(args, context, [RATE, CASHFLOW], [START])),
    prepare: (args) => {
      const fromZero = lazily(() => {
        if (args[2] === undefined) return true;
        if (!args[2].constant) throw badArgument('Third argument (start_from_zero) must be a constant boolean');
        return plainNumber(args[2].value) !== 0;
      });
      return ([rate, cashflow]) => {
        const amounts = numbers(cashflow);
        const start = fromZero();
        if (amounts.length === 0) throw badArgument('Cashflow array must not be empty');
        return presentValue(plainNumber(rate), amounts, start);
      };
    },
  },
  {
    name: 'financialNetPresentValueExtended',
    arguments: [0, Infinity],
    result: float64((args, context) => checkArguments(args, context, [RATE, CASHFLOW, DATES], [DAY_COUNT])),
    prepare: (args) => {
      const daysPerYear = yearLength(args, 3, 'Fourth');
      return ([rate, cashflow, date]) => {
        const amounts = numbers(cashflow);
        const dates = numbers(date);
        const year = daysPerYear();
        requireSameLength(amounts, dates);
        return datedValue(plainNumber(rate), amounts, dates.map((day) => (day - dates[0]!) / year));
      };
    },
  },
  {
    name: 'financialInternalRateOfReturn',
    arguments: [0, Infinity],
    result: float64((args, context) => checkArguments(args, context, [CASHFLOW], [GUESS])),
    prepare: (args) => {
      const guess = guessValue(args, 1, 'Second');
      return ([cashflow]) => {
        const amounts = numbers(cashflow);
        return findRate(amounts, guess(), (rate) => presentValue(rate, amounts, true), (rate) => presentValueSlope(rate, amounts));
      };
    },
  },
  {
    name: 'financialInternalRateOfReturnExtended',
    arguments: [0, Infinity],
    result: float64((args, context) =>
      checkArguments(args, context, [CASHFLOW, { ...DATES, expected: 'Array[Date/Date32]' }], [GUESS, DAY_COUNT])),
    prepare: (args) => {
      const guess = guessValue(args, 2, 'Third');
      const daysPerYear = yearLength(args, 3, 'Fourth');
      return ([cashflow, date]) => {
        const amounts = numbers(cashflow);
        const dates = numbers(date);
        const start = guess();
        const year = daysPerYear();
        requireSameLength(amounts, dates);
        if (dates.some((day, index) => index > 0 && day <= dates[index - 1]!)) return NaN;
        const years = dates.map((day) => (day - dates[0]!) / year);
        return findRate(amounts, start, (rate) => datedValue(rate, amounts, years), (rate) => datedValueSlope(rate, amounts, years));
      };
    },
  },
];

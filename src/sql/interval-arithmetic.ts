import { ClickHouseError } from '../error-definitions.js';
import { convertInterval, intervalKindOf, type IntervalKind } from '../storage/interval.js';
import {
  isAggregateFunctionDataType, isLowCardinalityDataType, isNullableDataType, isTupleDataType, lowCardinalityElementDataType, tupleFields,
  type DataType, type TupleDataType,
} from '../storage/types.js';
import { calendarFunctionType, evaluateCalendarFunction } from './calendar-functions.js';
import { dateKindOf, DAYS_BEFORE_EPOCH, MAX_DATE32_DAY } from './functions/civil-time.js';
import { integerType, isDecimal, isFloat, isNativeNumber } from './functions/support.js';

type Evaluate = (left: unknown, right: unknown) => unknown;

/** How to add an interval to a date. The engine extends it with the Time types. */
export interface DateShift {
  /** The result type, or `undefined` when the kind does not fit. */
  type(input: DataType, kind: IntervalKind): DataType | undefined;
  value(value: unknown, input: DataType, kind: IntervalKind, amount: bigint): unknown;
}

const calendarName = (kind: IntervalKind) => `add${kind.toLowerCase()}s`;

export const CALENDAR_SHIFT: DateShift = {
  type: (input, kind) => calendarFunctionType(calendarName(kind), [input, 'Int64'], []),
  value: (value, input, kind, amount) => {
    if (kind === 'Day' && input === 'Date32') {
      return Math.max(-DAYS_BEFORE_EPOCH, Math.min(MAX_DATE32_DAY, Number(value) + Number(amount)));
    }
    return evaluateCalendarFunction(calendarName(kind), [value, amount], [input, 'Int64']);
  },
};

const OPERATOR_NAMES: Readonly<Record<string, string>> = { '+': 'plus', '-': 'minus', '*': 'multiply', '/': 'divide', '%': 'modulo' };

interface Operand {
  readonly type: DataType;
  readonly nullable: boolean;
}

function unwrap(type: DataType): Operand {
  const element = isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) as DataType : type;
  const nullable = isNullableDataType(element);
  return { type: nullable ? element.slice('Nullable('.length, -1) as DataType : element, nullable };
}

function intervalFields(type: DataType): readonly IntervalKind[] | undefined {
  if (!isTupleDataType(type)) return undefined;
  const kinds = tupleFields(type).map((field) => intervalKindOf(field.type));
  return kinds.length > 0 && kinds.every((kind) => kind !== undefined) ? kinds : undefined;
}

export function intervalTuple(kinds: readonly IntervalKind[]): DataType {
  return `Tuple(${kinds.map((kind) => `Interval${kind}`).join(', ')})` as DataType;
}

/** Adds an interval to the last element of the same kind, or appends it. */
export function appendedKinds(kinds: readonly IntervalKind[], kind: IntervalKind): readonly IntervalKind[] {
  return kinds.at(-1) === kind ? kinds : [...kinds, kind];
}

export function appendInterval(values: readonly bigint[], kinds: readonly IntervalKind[], value: bigint, kind: IntervalKind): bigint[] {
  if (kinds.at(-1) !== kind) return [...values, BigInt.asIntN(64, value)];
  return [...values.slice(0, -1), BigInt.asIntN(64, values.at(-1)! + value)];
}

function illegal(operator: string, left: DataType, right: DataType): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Illegal types ${left} and ${right} of arguments of function ${OPERATOR_NAMES[operator]}`);
}

function intervalFirst(what: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
    `Wrong order of arguments for function minus: argument of ${what} cannot be first`);
}

const isNumber = (type: DataType) => integerType(type) !== undefined || isFloat(type) || isDecimal(type);

/**
 * Whether `resolveIntervalArithmetic` handles an operator: one side is an interval, or a date meets a number or a tuple. It also
 * rejects operators that dates do not have.
 */
export function isIntervalArithmetic(operator: string, left: DataType | undefined, right: DataType | undefined): boolean {
  if (left === undefined || right === undefined || OPERATOR_NAMES[operator] === undefined) return false;
  // The engine asks for every row, so remember the answers for the last types.
  let answers = knownArithmetic.get(left);
  if (answers === undefined) {
    if (knownArithmetic.size >= 256) knownArithmetic.clear();
    knownArithmetic.set(left, answers = new Map());
  }
  let answer = answers.get(right)?.[operator];
  if (answer === undefined) {
    if (answers.size >= 256) answers.clear();
    answer = handlesArithmetic(operator, left, right);
    answers.set(right, { ...answers.get(right), [operator]: answer });
  }
  return answer;
}

const knownArithmetic = new Map<DataType, Map<DataType, Readonly<Record<string, boolean>>>>();

function handlesArithmetic(operator: string, left: DataType, right: DataType): boolean {
  if (isAggregateFunctionDataType(left) || isAggregateFunctionDataType(right)) return false;
  const [a, b] = [unwrap(left).type, unwrap(right).type];
  if (a === 'Nothing' || b === 'Nothing') return false;
  if (intervalKindOf(a) !== undefined || intervalKindOf(b) !== undefined) return true;
  const isDate = (type: DataType) => dateKindOf(type) !== undefined;
  if (isDate(a) && isNumber(b) || isNumber(a) && isDate(b)) return operator !== '%';
  if (isDate(a) && isDate(b)) return operator !== '%' && operator !== '-';
  return (operator === '+' || operator === '-') && (isDate(a) && isTupleDataType(b) || isTupleDataType(a) && isDate(b));
}

/** A number counts days for dates and seconds for times. */
function numberKind(date: DataType): IntervalKind {
  return ['Date', 'Date32'].includes(dateKindOf(date)!) ? 'Day' : 'Second';
}

function numberReader(type: DataType, date: DataType, operator: string): (value: unknown) => bigint {
  if (!isNativeNumber(type) || type === 'BFloat16') {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `Second argument for function ${operator === '-' ? 'subtract' : 'add'}${numberKind(date)}s must be a number`);
  }
  return (value) => {
    const number = Number(value);
    if (Number.isNaN(number) && dateKindOf(date) !== 'DateTime64') return 0n;
    if (!(Math.abs(number) < 2 ** 63)) throw new ClickHouseError('DECIMAL_OVERFLOW', 'Numeric overflow');
    return typeof value === 'bigint' ? value : BigInt(Math.trunc(number));
  };
}

/** Adds the elements of a tuple one after the other. */
function shiftByTuple(
  operator: string, input: DataType, tuple: TupleDataType, shift: DateShift,
): { readonly type: DataType; readonly evaluate: Evaluate } {
  let type = input;
  const steps = tupleFields(tuple).map((field): Evaluate => {
    if (field.type === 'Nullable(Nothing)' || type === 'Nullable(Nothing)') {
      type = 'Nullable(Nothing)';
      return () => null;
    }
    if (!isIntervalArithmetic(operator, type, field.type)) throw illegal(operator, type, field.type);
    const step = resolveIntervalArithmetic(operator, type, field.type, shift);
    type = step.type;
    return step.evaluate;
  });
  return {
    type,
    evaluate: (value, amounts) => steps.reduce((result, step, index) => step(result, (amounts as readonly unknown[])[index]), value),
  };
}

/** Resolves arithmetic that `isIntervalArithmetic` accepts. */
export function resolveIntervalArithmetic(
  operator: string, leftType: DataType, rightType: DataType, shift: DateShift,
): { readonly type: DataType; readonly evaluate: Evaluate } {
  const left = unwrap(leftType);
  const right = unwrap(rightType);
  const fail = () => illegal(operator, leftType, rightType);
  const shifted = (input: DataType, kind: IntervalKind): DataType => {
    if (isTupleDataType(input)) throw fail();
    const type = shift.type(input, kind);
    if (type !== undefined) return type;
    if (dateKindOf(input) === undefined) throw fail();
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `${operator === '-' ? 'subtract' : 'add'}${kind}s cannot be used with ${input}`);
  };
  if (operator !== '+' && operator !== '-') throw fail();
  const sign = operator === '-' ? -1n : 1n;
  const leftKind = intervalKindOf(left.type);
  const rightKind = intervalKindOf(right.type);
  const result = (type: DataType, evaluate: Evaluate) => ({
    type: (left.nullable || right.nullable ? `Nullable(${type})` : type) as DataType,
    evaluate: (a: unknown, b: unknown) => a === null || b === null ? null : evaluate(a, b),
  });

  if (leftKind !== undefined && rightKind !== undefined) {
    if (leftKind === rightKind) {
      return result(left.type, (a, b) => BigInt.asIntN(64, (a as bigint) + sign * (b as bigint)));
    }
    return result(intervalTuple([leftKind, rightKind]), (a, b) => [a, BigInt.asIntN(64, sign * (b as bigint))]);
  }
  if (rightKind !== undefined) {
    const kinds = intervalFields(left.type);
    if (kinds !== undefined) {
      return result(intervalTuple(appendedKinds(kinds, rightKind)),
        (a, b) => appendInterval(a as bigint[], kinds, sign * (b as bigint), rightKind));
    }
    return result(shifted(left.type, rightKind), (a, b) => shift.value(a, left.type, rightKind, sign * (b as bigint)));
  }
  if (leftKind !== undefined) {
    const type = shifted(right.type, leftKind);
    if (operator === '-') throw intervalFirst('type Interval');
    return result(type, (a, b) => shift.value(b, right.type, leftKind, a as bigint));
  }
  if (isNumber(right.type) && dateKindOf(left.type) !== undefined) {
    const kind = numberKind(left.type);
    const read = numberReader(right.type, left.type, operator);
    return result(shifted(left.type, kind), (a, b) => shift.value(a, left.type, kind, sign * read(b)));
  }
  if (isNumber(left.type) && dateKindOf(right.type) !== undefined) {
    if (operator === '-') throw intervalFirst('type Interval');
    const kind = numberKind(right.type);
    const read = numberReader(left.type, right.type, operator);
    return result(shifted(right.type, kind), (a, b) => shift.value(b, right.type, kind, read(a)));
  }
  if (isTupleDataType(right.type)) {
    const { type, evaluate } = shiftByTuple(operator, left.type, right.type, shift);
    return result(type, evaluate);
  }
  if (!isTupleDataType(left.type)) throw fail();
  if (operator === '-') throw intervalFirst('Tuple type');
  const { type, evaluate } = shiftByTuple(operator, right.type, left.type, shift);
  return result(type, (a, b) => evaluate(b, a));
}

/** Converts a value between two interval types. Other values stay the same. */
export function convertIntervalValue(value: unknown, from: DataType | undefined, to: DataType): unknown {
  if (typeof value !== 'bigint' || from === undefined) return value;
  const source = intervalKindOf(unwrap(from).type);
  const target = intervalKindOf(unwrap(to).type);
  return source === undefined || target === undefined || source === target ? value : convertInterval(value, source, target);
}

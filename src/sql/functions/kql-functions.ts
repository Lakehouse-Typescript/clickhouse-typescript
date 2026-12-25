import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType,
  type DataType } from '../../storage/types.js';
import type { Expression } from '../ast.js';
import {
  call, column, DAY_NANOSECONDS, dateTimeNanoseconds, divideDown, divisionByZero, hasFixedLength, intervalKind,
  intervalNanoseconds, intervalScaler, isDateOrDateTime, isDateTime, isDateTime64, isNumber, operation, parseTimespan,
  prepareOperation, TIMESPAN, type TypedOperation,
} from './kql-values.js';
import { nullable, withoutNullable, type FunctionArgument, type FunctionContext, type ScalarFunction } from './registry.js';
import { integerType, isFloat, isStringLike, numberReader, plainBigInt, textOf } from './support.js';

const QUOTIENT: Expression = { kind: 'function', name: 'intdiv', originalName: 'intDiv', arguments: [column('a'), column('b')] };
const ONLY_NULL = 'Nullable(Nothing)' as DataType;

function illegal(message: string): ClickHouseError {
  return new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
}

function illegalOperands(name: string, left: DataType, right: DataType): ClickHouseError {
  return illegal(`Illegal types ${left} and ${right} of arguments of function ${name}`);
}

/** Lists types like `A, B and C`. */
function listed(types: readonly DataType[], context: string): string {
  return `${context} ${types.slice(0, -1).join(', ')} and ${types.at(-1)}`;
}

function shownTypes(args: readonly FunctionArgument[]): DataType[] {
  return args.map(({ type }) => isLowCardinalityDataType(type) &&
    isStringLike(withoutNullable(lowCardinalityElementDataType(type) as DataType))
    ? withoutNullable(lowCardinalityElementDataType(type) as DataType) : type);
}

function isUnsigned(type: DataType): boolean {
  return integerType(type)?.signed === false;
}

/** `floor(x / y) * y`. A negative bin size gives NULL. */
function numberBin(value: DataType, size: DataType, context: FunctionContext): TypedOperation {
  const layout = integerType(size);
  const types = [value, size];
  if (isFloat(value) && layout !== undefined && layout.bits > 64) throw illegalOperands('multiply', 'Float64', size);
  let bin: TypedOperation;
  if (integerType(value) !== undefined && layout !== undefined) {
    const quotient = prepareOperation(QUOTIENT, types, context);
    // The type comes from the correction for negative values, which subtracts a UInt8.
    const corrected = isUnsigned(value) && !layout.signed ? quotient.type
      : prepareOperation(operation(column('a'), '-', column('b')), [quotient.type, 'UInt8'], context).type;
    const { type } = prepareOperation(operation(column('a'), '*', column('b')), [corrected, size], context);
    const result = integerType(type)!;
    bin = {
      type,
      evaluate: (left, right) => {
        const [number, divisor] = [plainBigInt(left), plainBigInt(right)];
        if (divisor === 0n) throw divisionByZero();
        const below = number < 0n && number % divisor !== 0n ? 1n : 0n;
        const exact = (plainBigInt(quotient.evaluate(left, right)) - below) * divisor;
        const wrapped = result.signed ? BigInt.asIntN(result.bits, exact) : BigInt.asUintN(result.bits, exact);
        return result.bits > 32 ? wrapped : Number(wrapped);
      },
    };
  } else {
    bin = prepareOperation(operation(call('floor', operation(column('a'), '/', column('b'))), '*', column('b')), types, context);
  }
  if (isUnsigned(size)) return bin;
  return {
    type: nullable(bin.type),
    evaluate: (left, right) => (right as number | bigint) < 0 ? null : bin.evaluate(left, right),
  };
}

function numberBinAt([value, size, start]: readonly DataType[], context: FunctionContext): TypedOperation {
  const distance = prepareOperation(operation(column('a'), '-', column('b')), [value!, start!], context);
  const bin = numberBin(distance.type, size!, context);
  const sum = prepareOperation(operation(column('a'), '+', column('b')), [withoutNullable(bin.type), start!], context);
  return {
    type: isNullableDataType(bin.type) ? nullable(sum.type) : sum.type,
    evaluate: (left, step, from) => {
      const result = bin.evaluate(distance.evaluate(left, from), step);
      return result === null ? null : sum.evaluate(result, from);
    },
  };
}

function timespanBin(types: readonly DataType[], context: FunctionContext): TypedOperation {
  const kinds = types.map((type) => intervalKind(type));
  if (kinds.includes(undefined)) {
    throw illegal(listed(types, `Function ${context.name} rounds a timespan by a timespan from a timespan fixed point, got`));
  }
  const same = kinds.every((kind) => kind === kinds[0]);
  if (!same && !kinds.every((kind) => hasFixedLength(kind!))) {
    throw illegal(`Function ${context.name} cannot round ${types[0]} by ${types[1]}${types.length === 3 ? ` from ${types[2]}`
      : ''}: ` +
      `the kinds differ and not ${types.length === 3 ? 'all' : 'both'} have a fixed length`);
  }
  const read = (value: unknown, index: number): bigint => same ? plainBigInt(value) : intervalNanoseconds(value, kinds[index]!);
  return {
    type: nullable(same ? types[0]! : TIMESPAN),
    evaluate: (value, size, start) => {
      const step = read(size, 1);
      const from = types.length === 3 ? read(start, 2) : 0n;
      if (step === 0n) throw divisionByZero();
      return step < 0n ? null : BigInt.asIntN(64, divideDown(read(value, 0) - from, step) * step + from);
    },
  };
}

/** Calendar kinds go to toStartOfInterval, which reads its interval and origin as constants. */
function calendarBin(args: readonly FunctionArgument[], kind: string, context: FunctionContext): TypedOperation {
  const [value, size, start] = args;
  if (start !== undefined && start.type !== value!.type) {
    throw illegal('Datetime argument and origin argument for function toStartOfInterval must have the same type');
  }
  const origin = start === undefined ? [] : [start.constant
    ? call('cast', { kind: 'literal', value: textOf(context.text(start.value, start.type)) },
      { kind: 'literal', value: start.type })
    : column('c')];
  const interval = size!.constant
    ? call(`tointerval${kind.toLowerCase()}`, { kind: 'literal', value: plainBigInt(size!.value) }) : column('b');
  return prepareOperation(call('tostartofinterval', column('a'), interval, ...origin), args.map(({ type }) => type), context);
}

function dateTimeBin(args: readonly FunctionArgument[], context: FunctionContext, averageMonths = false): TypedOperation {
  const [value, size, start] = args.map(({ type }) => withoutNullable(type));
  const kind = intervalKind(size!);
  if (kind === undefined) {
    throw illegal(`Function ${context.name} rounds a datetime by a timespan, but the second argument has type ${size}`);
  }
  if (start !== undefined && !isDateOrDateTime(start)) {
    throw illegal(`Function ${context.name} rounds a datetime from a datetime fixed point, but the third argument has type ${start}`);
  }
  if (!averageMonths && !hasFixedLength(kind)) return calendarBin(args, kind, context);
  const point = dateTimeNanoseconds(value!, context);
  const origin = start === undefined ? undefined : dateTimeNanoseconds(start, context);
  return {
    type: nullable(point.type),
    evaluate: (left, interval, from) => {
      const step = intervalNanoseconds(interval, kind);
      if (step <= 0n) return null;
      const offset = origin === undefined ? 0n : origin.read(from);
      return point.write(divideDown(point.read(left) - offset, step) * step + offset);
    },
  };
}

function resolveBin(args: readonly FunctionArgument[], context: FunctionContext): TypedOperation {
  const types = args.map(({ type }) => type);
  const at = types.length === 3;
  if (types.every(isNumber)) return at ? numberBinAt(types, context) : numberBin(types[0]!, types[1]!, context);
  if (isDateOrDateTime(types[0]!)) return dateTimeBin(args, context);
  if (intervalKind(types[0]!) !== undefined && (at || intervalKind(types[1]!) !== undefined)) return timespanBin(types, context);
  throw illegal(listed(shownTypes(args), `Function ${context.name} expects ` + (at
    ? 'a number rounded by a number from a number, a timespan rounded by a timespan from a timespan, or a datetime rounded ' +
      'by a timespan from a datetime, got'
    : 'a number rounded by a number, a timespan rounded by a timespan, or a datetime rounded by a timespan, got')));
}

function binFunction(name: string, count: number): ScalarFunction {
  return {
    name, arguments: count, lowCardinality: 'keep',
    result: (args, context) => resolveBin(args, context).type,
    prepare: (args, context) => {
      const bin = resolveBin(args, context);
      return (values) => bin.evaluate(...values);
    },
  };
}

function resolveDateTimeBin(args: readonly FunctionArgument[], context: FunctionContext): TypedOperation {
  const types = args.map(({ type }) => withoutNullable(type));
  if (!isDateTime64(types[0]!) || intervalKind(types[1]!) === undefined || !isDateTime64(types[2]!)) {
    throw illegal(`Function ${context.name} expects a datetime, a timespan and a datetime`);
  }
  return dateTimeBin(args, context, true);
}

/** Types that `divide` and `multiply` never accept, so the error names them like the real server. */
function requireOperands(name: string, left: DataType, right: DataType): void {
  const rejects = (type: DataType): boolean => isStringLike(type) || isDateOrDateTime(type) || type === 'UUID' ||
    type === 'IPv4' || type === 'IPv6' || type.startsWith('Enum') || type.startsWith('Time') || intervalKind(type) !== undefined;
  if (rejects(left) || rejects(right)) throw illegalOperands(name, left, right);
}

function resolveDivide(args: readonly FunctionArgument[], context: FunctionContext): TypedOperation {
  const [left, right] = args.map(({ type }) => type) as [DataType, DataType];
  const kinds = [intervalKind(left), intervalKind(right)];
  if (kinds[0] !== undefined && kinds[1] !== undefined) {
    const same = kinds[0] === kinds[1];
    if (!same && !(hasFixedLength(kinds[0]) && hasFixedLength(kinds[1]))) {
      throw illegal(`Function ${context.name} cannot divide ${left} by ${right}: the kinds differ and not both have a fixed length`);
    }
    const read = (value: unknown, kind: string): number => Number(same ? value : intervalNanoseconds(value, kind));
    return { type: 'Float64', evaluate: (a, b) => read(a, kinds[0]!) / read(b, kinds[1]!) };
  }
  // The real server looks at the declared type here, so LowCardinality integers divide to a float.
  const integers = args.every(({ type, declaredType }) => integerType(type) !== undefined &&
    !isLowCardinalityDataType(declaredType));
  if (integers) return prepareOperation(QUOTIENT, [left, right], context);
  requireOperands('divide', left, right);
  return prepareOperation(operation(column('a'), '/', column('b')), [left, right], context);
}

function resolveMultiply(args: readonly FunctionArgument[], context: FunctionContext): TypedOperation {
  const [left, right] = args.map(({ type }) => withoutNullable(type)) as [DataType, DataType];
  const interval = intervalKind(left) !== undefined ? 0 : intervalKind(right) !== undefined ? 1 : undefined;
  if (interval === undefined) {
    requireOperands('multiply', left, right);
    return prepareOperation(operation(column('a'), '*', column('b')), [left, right], context);
  }
  const factor = interval === 0 ? right : left;
  if (!isNumber(factor)) {
    throw illegal(`Function ${context.name} scales a timespan by a number, but the arguments have types ` +
      `${args[0]!.type} and ${args[1]!.type}`);
  }
  const scale = intervalScaler(factor, context);
  return {
    type: interval === 0 ? left : right,
    evaluate: (a, b) => interval === 0 ? scale(plainBigInt(a), b) : scale(plainBigInt(b), a),
  };
}

const kqlMultiply: ScalarFunction = {
  name: 'kqlMultiply', arguments: 2, nulls: 'custom',
  result: (args, context) => {
    const types = args.map(({ type }) => type);
    if (types.includes(ONLY_NULL) && types.every((type) => intervalKind(withoutNullable(type)) === undefined)) return ONLY_NULL;
    const { type } = resolveMultiply(args, context);
    return types.some(isNullableDataType) ? nullable(type) : type;
  },
  prepare: (args, context, result) => {
    if (result === ONLY_NULL) return () => null;
    const multiply = resolveMultiply(args, context);
    return ([left, right]) => left === null || right === null ? null : multiply.evaluate(left, right);
  },
};

/** The ClickHouse type of each KQL type, and the argument types that belong to it. */
interface DeclaredType {
  readonly type: DataType;
  accepts(type: DataType): boolean;
}

function acceptsInteger(type: DataType): boolean {
  return (integerType(type)?.bits ?? 256) <= 64;
}

const LONG: DeclaredType = { type: 'Int64', accepts: acceptsInteger };
const REAL: DeclaredType = {
  type: 'Float64', accepts: (type) => acceptsInteger(type) || type === 'Float32' || type === 'Float64',
};
const BOOL: DeclaredType = { type: 'Bool', accepts: (type) => type === 'Bool' || type === 'UInt8' };
const DATETIME: DeclaredType = { type: "DateTime64(7, 'UTC')", accepts: isDateOrDateTime };
const TIMESPAN_TYPE: DeclaredType = {
  type: TIMESPAN, accepts: (type) => { const kind = intervalKind(type); return kind !== undefined && hasFixedLength(kind); },
};
const GUID: DeclaredType = { type: 'UUID', accepts: (type) => type === 'UUID' };
const DECLARED_TYPES: ReadonlyMap<string, DeclaredType> = new Map([
  ['long', LONG], ['int', { type: 'Int32', accepts: acceptsInteger }], ['real', REAL], ['double', REAL],
  ['decimal', { type: 'Decimal(38, 20)', accepts: (type) => acceptsInteger(type) || decimalTypeInfo(type) !== undefined }],
  ['bool', BOOL], ['boolean', BOOL], ['string', { type: 'String', accepts: isStringLike }],
  ['datetime', DATETIME], ['date', DATETIME], ['timespan', TIMESPAN_TYPE], ['time', TIMESPAN_TYPE], ['guid', GUID],
  ['uuid', GUID],
]);

function constantText(args: readonly FunctionArgument[], index: number, purpose: string, context: FunctionContext): string {
  const argument = args[index]!;
  if (argument.declaredType !== 'String' || !argument.constant) {
    throw illegal(`Function ${context.name} requires a constant string as the ${purpose}`);
  }
  return textOf(argument.value);
}

function declaredKqlType(args: readonly FunctionArgument[], context: FunctionContext): DeclaredType {
  const name = constantText(args, 1, 'declared type', context);
  const parameter = constantText(args, 2, 'parameter description', context);
  const declared = DECLARED_TYPES.get(name);
  if (declared === undefined) throw illegal(`Function ${context.name} does not know the KQL type '${name}'`);
  const { type } = args[0]!;
  if (type !== ONLY_NULL && !declared.accepts(withoutNullable(type))) {
    throw illegal(`${parameter} is declared '${name}', but the argument has type ${type}`);
  }
  return declared;
}

const INTEGER_LIMITS: ReadonlyMap<string, readonly [bigint, bigint]> = new Map([
  ['Int32', [-(1n << 31n), (1n << 31n) - 1n]], ['Int64', [-(1n << 63n), (1n << 63n) - 1n]],
]);

function parameterReader(source: DataType, target: DataType, context: FunctionContext): (value: unknown) => unknown {
  const unsafe = (): ClickHouseError => new ClickHouseError('CANNOT_CONVERT_TYPE',
    `Value in column ${source} cannot be safely converted into type ${target}`);
  const limits = INTEGER_LIMITS.get(target);
  if (limits !== undefined) {
    return (value) => {
      const integer = plainBigInt(value);
      if (integer < limits[0] || integer > limits[1]) throw unsafe();
      return target === 'Int64' ? integer : Number(integer);
    };
  }
  if (target === 'Float64') {
    return (value) => {
      const number = Number(value);
      if (typeof value === 'bigint' && BigInt(number) !== value) throw unsafe();
      return number;
    };
  }
  if (target === TIMESPAN) return (value) => intervalNanoseconds(value, intervalKind(source)!);
  // The real server multiplies without an overflow check.
  if (target.startsWith('Decimal') && integerType(source) !== undefined) {
    return (value) => BigInt.asIntN(128, plainBigInt(value) * 10n ** 20n);
  }
  if (target.startsWith('DateTime64') && (source === 'Date' || source === 'Date32')) {
    return (value) => plainBigInt(value) * 864_000_000_000n;
  }
  return context.cast(source, target);
}

const kqlParameterCast: ScalarFunction = {
  name: 'kqlParameterCast', arguments: 3, nulls: 'custom', lowCardinality: 'full',
  result: (args, context) => {
    const { type } = declaredKqlType(args, context);
    return isNullableDataType(args[0]!.type) ? nullable(type) : type;
  },
  prepare: (args, context, result) => {
    if (args[0]!.type === ONLY_NULL) return () => null;
    const read = parameterReader(withoutNullable(args[0]!.type), withoutNullable(result), context);
    return ([value]) => value === null ? null : read(value);
  },
};

function rangeError(message: string): ClickHouseError {
  return new ClickHouseError('BAD_ARGUMENTS', message);
}

/** Prepares the counter of a range: `floor((to - from) / step) + 1`. */
function rangeCounter(args: readonly FunctionArgument[], context: FunctionContext): (values: readonly unknown[]) => bigint {
  const types = args.map(({ type }) => withoutNullable(type)) as [DataType, DataType, DataType];
  const count = (distance: bigint, step: bigint): bigint => {
    if (step === 0n) throw rangeError("The step of a 'range' must not be zero");
    return limited(divideDown(distance, step));
  };
  const limited = (steps: bigint): bigint => {
    if (steps >= (1n << 64n) - 1n) throw rangeError("The 'range' has too many rows to count");
    return steps < 0n ? 0n : steps + 1n;
  };
  if (types.every(isNumber)) {
    if (!types.some(isFloat)) {
      const scales = types.map((type) => decimalTypeInfo(type)?.scale ?? 0);
      const scale = Math.max(...scales);
      const factors = scales.map((own) => 10n ** BigInt(scale - own));
      return (values) => {
        const [from, to, step] = values.map((value, index) => plainBigInt(value) * factors[index]!) as [bigint, bigint, bigint];
        return count(to - from, step);
      };
    }
    const readers = types.map(numberReader);
    return (values) => {
      const [from, to, step] = values.map((value, index) => readers[index]!(value)) as [number, number, number];
      if (![from, to, step].every(Number.isFinite)) throw rangeError("The bounds and the step of a 'range' must be finite");
      if (step === 0) throw rangeError("The step of a 'range' must not be zero");
      const steps = Math.floor((to - from) / step);
      return limited(Number.isFinite(steps) ? BigInt(steps) : 1n << 64n);
    };
  }
  const kinds = types.map(intervalKind);
  const step = kinds[2];
  const dates = types.slice(0, 2).every(isDateTime);
  if (step === undefined || !dates && (kinds[0] === undefined || kinds[1] === undefined)) {
    throw illegal(listed(types,
      "A 'range' goes from a number by a number, from a datetime by a timespan, or from a timespan by a " +
      'timespan, but the bounds and the step have types'));
  }
  if (!hasFixedLength(step)) throw rangeError(`A 'range' cannot step by ${step}, which has no fixed length`);
  const bounds = types.slice(0, 2).map((type, index) => dates ? dateTimeNanoseconds(type, context).read
    : (value: unknown) => intervalNanoseconds(value, kinds[index]!));
  return (values) => count(bounds[1]!(values[1]) - bounds[0]!(values[0]), intervalNanoseconds(values[2], step));
}

const kqlRangeCount: ScalarFunction = {
  name: 'kqlRangeCount', arguments: 3, nulls: 'custom',
  result: (args, context) => {
    rangeCounter(args, context);
    return 'UInt64';
  },
  prepare: (args, context) => {
    const count = rangeCounter(args, context);
    return (values) => {
      if (values.includes(null)) throw rangeError("The bounds and the step of a 'range' may not be null");
      return count(values);
    };
  },
};

const kqlToTimespan: ScalarFunction = {
  name: 'kqlToTimespan', arguments: 1, nulls: 'custom',
  result: ([argument], context) => {
    const type = withoutNullable(argument!.type);
    if (intervalKind(type) !== undefined) return argument!.type;
    if (isNumber(type)) return isNullableDataType(argument!.type) ? nullable(TIMESPAN) : TIMESPAN;
    if (isStringLike(type) || argument!.type === ONLY_NULL) return nullable(TIMESPAN);
    throw illegal(`Function ${context.name} converts a timespan, a number of days or a string, but the argument has type ${type}`);
  },
  prepare: ([argument], context) => {
    const type = withoutNullable(argument!.type);
    if (intervalKind(type) !== undefined || argument!.type === ONLY_NULL) return ([value]) => value;
    if (isStringLike(type)) return ([value]) => value === null ? null : parseTimespan(textOf(value).replace(/\0+$/, ''));
    const scale = intervalScaler(type, context);
    return ([value]) => value === null ? null : scale(DAY_NANOSECONDS, value);
  },
};

/** The functions behind the operators of the Kusto Query Language. */
export const KQL_FUNCTIONS: readonly ScalarFunction[] = [
  binFunction('kqlBin', 2),
  binFunction('kqlBinAt', 3),
  {
    name: 'kqlDateTimeBinAt', arguments: 3, nulls: 'custom',
    result: (args, context) => resolveDateTimeBin(args, context).type,
    prepare: (args, context) => {
      const bin = resolveDateTimeBin(args, context);
      return (values) => values.includes(null) ? null : bin.evaluate(...values);
    },
  },
  {
    name: 'kqlDivide', arguments: 2,
    result: (args, context) => resolveDivide(args, context).type,
    prepare: (args, context) => {
      const divide = resolveDivide(args, context);
      return ([left, right]) => divide.evaluate(left, right);
    },
  },
  kqlMultiply, kqlParameterCast, kqlRangeCount, kqlToTimespan,
];

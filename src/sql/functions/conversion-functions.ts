import { describeError } from '../../error-classification.js';
import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import { intervalKindOf } from '../../storage/interval.js';
import {
  dateTime64PrecisionOf, isArrayDataType, isMapDataType, isNullableDataType, isTupleDataType, isVariantDataType, lowCardinalityElementDataType,
  isClickHouseTimeZone, isDynamicValue, isLowCardinalityDataType, timeZoneOf, type DataType,
} from '../../storage/types.js';
import { integerToDecimal } from '../decimal-casts.js';
import { illegalType, nullable, type FunctionArgument, type FunctionContext, type FunctionEvaluator, type ScalarFunction } from './registry.js';
import { dateTime64TypeName, dateTimeTypeName } from './civil-time.js';
import { bytesOf, integerType, isStringLike, textOf } from './support.js';
import { checkArguments, requireTimeZone, type ArgumentRule } from './typed-arguments.js';

const DECIMAL_WIDTHS = [32, 64, 128, 256] as const;
const INTEGER_WIDTHS = [8, 16, 32, 64, 128, 256] as const;

const ANY: ArgumentRule = { name: 'value', expected: 'Any', accepts: () => true };
const SCALE: ArgumentRule = {
  name: 'scale', expected: 'Integer', accepts: (type) => integerType(type)?.signed === false, constant: true,
};
const ZONE: ArgumentRule = { name: 'timezone', expected: 'String', accepts: (type) => type === 'String' };

const isComposite = (type: DataType): boolean => isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type);
const isEnum = (type: DataType): boolean => /^Enum(?:8|16)\(/.test(type);
const isAddress = (type: DataType): boolean => type === 'UUID' || type === 'IPv4' || type === 'IPv6';
const isDecimalType = (type: DataType): boolean => decimalTypeInfo(type) !== undefined;

function holdsNull(type: DataType): boolean {
  return isNullableDataType(isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) as DataType : type);
}

/** Text in a Nullable column that is not a value of the type becomes NULL instead of an error. */
function givesNull(argument: FunctionArgument): boolean {
  return isStringLike(argument.type) && holdsNull(argument.declaredType);
}

function illegalColumn(type: DataType, context: FunctionContext): ClickHouseError {
  return new ClickHouseError('ILLEGAL_COLUMN', `Illegal column ${type} of first argument of function ${context.name}`);
}

function notImplemented(type: DataType, target: string): ClickHouseError {
  const unquoted = type === 'UUID' || type === 'IPv6' ? type : target === 'UUID' || target === 'IPv6' ? target : undefined;
  return new ClickHouseError('NOT_IMPLEMENTED', unquoted === undefined
    ? `Conversion from ${type} to ${target} is not supported`
    : `Conversion between numeric types and ${unquoted} is not supported. Probably the passed ${unquoted} is unquoted`);
}

/** The errors for argument types that a conversion function refuses, where they differ from those of CAST. */
function refuse(type: DataType, target: DataType, context: FunctionContext): void {
  if (isComposite(type)) throw illegalType(context, type);
  const plain = target.replace(/\(.*$/s, '');
  if (isDecimalType(target) && (isAddress(type) || isEnum(type) || intervalKindOf(type) !== undefined)) throw illegalColumn(type, context);
  if ((plain === 'DateTime64' || plain === 'Time64') && isAddress(type)) throw notImplemented(type, plain);
  if (isAddress(target) && isDecimalType(type)) throw illegalColumn(type, context);
}

/** Adds the hint that ClickHouse gives for the functions that have a variant for text that is not a number. */
function withHint(name: string, convert: (value: unknown) => unknown): (value: unknown) => unknown {
  return (value) => {
    try {
      return convert(value);
    } catch (error) {
      const { name: code, message } = describeError(error);
      if (code !== 'CANNOT_PARSE_TEXT' || message.includes('Note: ')) throw error;
      throw new ClickHouseError('CANNOT_PARSE_TEXT',
        `${message}. Note: there are ${name}OrZero and ${name}OrNull functions, which returns zero/NULL instead of throwing exception.`);
    }
  };
}

function converter(args: readonly FunctionArgument[], context: FunctionContext, target: DataType): (value: unknown) => unknown {
  const [argument] = args;
  if (!givesNull(argument!) || /^(?:DateTime64|Time64)\(/.test(target)) return context.cast(argument!.type, target);
  return argument!.type === 'String' ? context.cast('String', nullable(target)) : orNull(context.cast(argument!.type, target));
}

function orNull(convert: (value: unknown) => unknown): (value: unknown) => unknown {
  return (value) => {
    try { return convert(value); } catch { return null; }
  };
}

const withoutNull = (type: DataType): DataType => isNullableDataType(type) ? type.slice('Nullable('.length, -1) as DataType : type;

const first = (convert: (value: unknown) => unknown): FunctionEvaluator => (values) => convert(values[0]);

function numberFunction(type: DataType): ScalarFunction {
  const name = `to${type}`;
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => {
      checkArguments(args, context, [ANY]);
      refuse(args[0]!.type, type, context);
      return type;
    },
    prepare: (args, context) => {
      const convert = converter(args, context, type);
      return first(isStringLike(args[0]!.type) && type !== 'BFloat16' ? withHint(name, convert) : convert);
    },
  };
}

function constantScale(argument: FunctionArgument, maximum: number, message: (scale: number) => ClickHouseError): number {
  const scale = Number(argument.value);
  if (scale > maximum) throw message(scale);
  return scale;
}

function decimalFunction(width: typeof DECIMAL_WIDTHS[number]): ScalarFunction {
  const precision = { 32: 9, 64: 18, 128: 38, 256: 76 }[width];
  const target = (args: readonly FunctionArgument[], context: FunctionContext): DataType => {
    checkArguments(args, context, [ANY, SCALE]);
    const scale = constantScale(args[1]!, precision, (value) =>
      new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `Scale ${value} is out of bounds (max scale: ${precision})`));
    return `Decimal(${precision}, ${scale})` as DataType;
  };
  return {
    name: `toDecimal${width}`, arguments: [0, Infinity],
    result: (args, context) => {
      const type = target(args, context);
      refuse(args[0]!.type, type, context);
      return type;
    },
    prepare: (args, context, type) => {
      const decimal = decimalTypeInfo(type)!;
      // CAST does not take integers of more than 64 bits.
      if ((integerType(args[0]!.type)?.bits ?? 0) > 64) return ([value]) => integerToDecimal(value as bigint, decimal);
      return first(converter(args, context, type));
    },
  };
}

function zoneName(argument: FunctionArgument | undefined): string | undefined {
  if (argument === undefined) return undefined;
  if (!argument.constant) {
    throw new ClickHouseError('ILLEGAL_COLUMN',
      `Illegal column ${argument.name ?? 'timezone'} of time zone argument of function, must be a constant string`);
  }
  const zone = textOf(argument.value);
  return zone === '' ? undefined : requireTimeZone(zone);
}

function requireConstantZone(argument: FunctionArgument | undefined, context: FunctionContext): void {
  if (argument === undefined || argument.constant) return;
  throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index 1 for function ${context.name} must be constant`);
}

/** Whether every value of a type is a day, so that no time zone is needed. */
function isAlwaysDay(type: DataType, target: 'Date' | 'Date32'): boolean {
  return type === 'Bool' || type === 'UInt8' || type === 'Date' || target === 'Date32' && (type === 'Int8' || type === 'Date32');
}

function dateFunction(target: 'Date' | 'Date32'): ScalarFunction {
  return {
    name: `to${target}`, arguments: [0, Infinity],
    result: (args, context) => {
      checkArguments(args, context, [ANY], [ZONE]);
      refuse(args[0]!.type, target, context);
      return target;
    },
    prepare: (args, context) => {
      const { type } = args[0]!;
      const isTime = /^DateTime/.test(type);
      requireConstantZone(args[1], context);
      const needsZone = !isStringLike(type) && !isAlwaysDay(type, target);
      const zone = needsZone || args[1] !== undefined && isClickHouseTimeZone(textOf(args[1].value)) ? zoneName(args[1]) : undefined;
      if (zone !== undefined && isTime) {
        const precision = dateTime64PrecisionOf(type);
        const zoned = precision === undefined ? dateTimeTypeName(zone) : dateTime64TypeName(precision, zone);
        return first(context.cast(zoned as DataType, target));
      }
      const parsesNumbers = !isStringLike(type) && type !== 'Date' && type !== 'Date32';
      return first(zone !== undefined && parsesNumbers ? context.dateInZone(type, target, zone) : converter(args, context, target));
    },
  };
}

/** The time zone that the result keeps when the function names none. */
function resultZone(argument: FunctionArgument, zone: string | undefined): string | undefined {
  return zone ?? (/^DateTime/.test(argument.type) ? timeZoneOf(argument.type) : undefined);
}

function dateTimeEvaluator(args: readonly FunctionArgument[], context: FunctionContext, target: DataType): FunctionEvaluator {
  const [argument] = args;
  if (!isStringLike(argument!.type)) return first(context.cast(argument!.type, target));
  const parse = context.dateTimeText(argument!.type, target);
  return first(dateTime64PrecisionOf(target) !== undefined || !givesNull(argument!) ? parse : orNull(parse));
}

function dateTimeFunction(name: 'toDateTime' | 'toDateTime32'): ScalarFunction {
  const withScale = (args: readonly FunctionArgument[]): boolean => name === 'toDateTime' &&
    (args.length === 3 || args.length === 2 && SCALE.accepts(args[1]!.type));
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => {
      const precise = withScale(args);
      checkArguments(args, context, precise ? [ANY, SCALE] : [ANY], [ZONE]);
      const scale = precise ? dateTimeScale(args[1]!) : undefined;
      const zone = resultZone(args[0]!, zoneName(args[precise ? 2 : 1]));
      const type = scale === undefined ? dateTimeTypeName(zone) : dateTime64TypeName(scale, zone);
      refuse(args[0]!.type, type as DataType, context);
      return type as DataType;
    },
    prepare: dateTimeEvaluator,
  };
}

function dateTimeScale(argument: FunctionArgument): number {
  return constantScale(argument, 9, (scale) => new ClickHouseError('ARGUMENT_OUT_OF_BOUND',
    `Scale ${scale} is too large for DateTime64. Maximum is up to nanoseconds (9)`));
}

const TO_DATE_TIME_64: ScalarFunction = {
  name: 'toDateTime64', arguments: [0, Infinity],
  result: (args, context) => {
    checkArguments(args, context, [ANY, SCALE], [ZONE]);
    const type = dateTime64TypeName(dateTimeScale(args[1]!), resultZone(args[0]!, zoneName(args[2]))) as DataType;
    refuse(args[0]!.type, type, context);
    return type;
  },
  prepare: dateTimeEvaluator,
};

function timeType(args: readonly FunctionArgument[], context: FunctionContext, precise: boolean): DataType {
  checkArguments(args, context, precise ? [ANY, SCALE] : [ANY]);
  if (!precise) return 'Time';
  const scale = constantScale(args[1]!, 9, (value) =>
    new ClickHouseError('BAD_ARGUMENTS', `DataTypeTime64 scale ${value} is too large, maximum is 9`));
  return `Time64(${scale})` as DataType;
}

function timeFunction(name: 'toTime' | 'toTime64'): ScalarFunction {
  const precise = (args: readonly FunctionArgument[]): boolean =>
    name === 'toTime64' || args.length > 1 && SCALE.accepts(args[1]!.type);
  return {
    name, arguments: [0, Infinity],
    result: (args, context) => {
      const type = timeType(args, context, precise(args));
      refuse(args[0]!.type, type, context);
      return type;
    },
    prepare: (args, context, type) => first(converter(args, context, type)),
  };
}

function addressFunction(target: 'UUID' | 'IPv4' | 'IPv6'): ScalarFunction {
  return {
    name: `to${target}`, arguments: [0, Infinity],
    result: (args, context) => {
      checkArguments(args, context, [ANY]);
      refuse(args[0]!.type, target, context);
      return target;
    },
    prepare: (args, context) => {
      const { type } = args[0]!;
      if (!isStringLike(type) || type === 'String' || type === 'FixedString(16)' && target !== 'IPv4') {
        return first(converter(args, context, target));
      }
      const read = context.cast('String', target);
      const convert = (value: unknown): unknown => read(bytesOf(value).toString('utf8').replace(/\0+$/, ''));
      return first(givesNull(args[0]!) ? orNull(convert) : convert);
    },
  };
}

const TO_BOOL: ScalarFunction = {
  // NULL gives NULL as usual, but unlike other functions this one keeps its type for an argument that is only NULL.
  name: 'toBool', arguments: 1, nulls: 'custom',
  result: ([argument], context) => {
    const type = withoutNull(argument!.type);
    if (type !== 'Nothing') refuse(type, 'Bool', context);
    return type === argument!.type && type !== 'Nothing' ? 'Bool' : 'Nullable(Bool)';
  },
  prepare: ([argument], context) => {
    const type = withoutNull(argument!.type);
    // Sums of Bool columns can hold other bytes than 0 and 1.
    const convert = type === 'Bool' ? (value: unknown) => Number(value) !== 0 : type === 'Nothing' ? () => null : context.cast(type, 'Bool');
    // An empty Variant or Dynamic value has a type without NULL and gives false.
    const keepsNull = type !== argument!.type || type === 'Nothing';
    return ([value]) => value === null && keepsNull ? null : convert(value);
  },
};

const TO_FIXED_STRING: ScalarFunction = {
  name: 'toFixedString', arguments: 2,
  result: ([argument, length], context) => {
    if (!length!.constant) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Second argument for function ${context.name} must be constant`);
    }
    if (integerType(length!.type)?.signed !== false) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Second argument for function ${context.name} must be unsigned integer`);
    }
    if (!isStringLike(argument!.type)) {
      throw new ClickHouseError('NOT_IMPLEMENTED', `${context.name} is only implemented for types String and FixedString`);
    }
    if (Number(length!.value) === 0) throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', 'FixedString size must be positive');
    return `FixedString(${String(length!.value)})` as DataType;
  },
  prepare: (args, context, type) => {
    const size = Number(args[1]!.value);
    return ([value]) => {
      const bytes = bytesOf(value);
      if (bytes.length > size) throw new ClickHouseError('TOO_LARGE_STRING_SIZE', `String too long for type ${type}`);
      return context.cast(args[0]!.type, type)(value);
    };
  },
};

const TO_UNIX_TIMESTAMP: ScalarFunction = {
  name: 'toUnixTimestamp', arguments: [0, Infinity],
  result: (args, context) => {
    checkArguments(args, context, [ANY], [ZONE]);
    refuse(args[0]!.type, 'UInt32', context);
    return 'UInt32';
  },
  prepare: (args, context) => {
    requireConstantZone(args[1], context);
    const { type } = args[0]!;
    if (type === 'Date' || type === 'Date32') return ([day]) => Number(BigInt.asUintN(32, BigInt(day as number) * 86_400n));
    if (type !== 'String') return first(converter(args, context, 'UInt32'));
    if (args[1] !== undefined && textOf(args[1].value) === '') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'Provided time zone must be non-empty and be a valid time zone');
    }
    return dateTimeEvaluator(args, context, dateTimeTypeName(zoneName(args[1])));
  },
};

const TO_STRING: ScalarFunction = {
  name: 'toString', arguments: [0, Infinity],
  result: (args, context) => {
    const zoned = /^DateTime/.test(args[0]?.type ?? '');
    checkArguments(args, context, [ANY], zoned ? [ZONE] : []);
    return 'String';
  },
  prepare: (args, context) => {
    const { type } = args[0]!;
    if (args.length === 1) {
      if (type === 'String') return ([value]) => value;
      if (type !== 'Dynamic' && !isVariantDataType(type)) return ([value]) => context.convertedText(value, type);
      return ([value]) => value === null || isDynamicValue(value) && value.value === null ? '' : context.convertedText(value, type);
    }
    const precision = dateTime64PrecisionOf(type);
    const zones = new Map<string, DataType>();
    return ([value, zone]) => {
      const name = textOf(zone);
      let zoned = zones.get(name);
      if (zoned === undefined) {
        if (name === '') throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', 'Provided time zone must be non-empty');
        requireTimeZone(name);
        zoned = (precision === undefined ? dateTimeTypeName(name) : dateTime64TypeName(precision, name)) as DataType;
        zones.set(name, zoned);
      }
      return context.convertedText(value, zoned);
    };
  },
};

export const CONVERSION_FUNCTIONS: readonly ScalarFunction[] = [
  ...INTEGER_WIDTHS.flatMap((width) => [numberFunction(`Int${width}`), numberFunction(`UInt${width}`)]),
  numberFunction('Float32'), numberFunction('Float64'), numberFunction('BFloat16'),
  ...DECIMAL_WIDTHS.map(decimalFunction),
  dateFunction('Date'), dateFunction('Date32'),
  dateTimeFunction('toDateTime'), dateTimeFunction('toDateTime32'), TO_DATE_TIME_64,
  timeFunction('toTime'), timeFunction('toTime64'),
  addressFunction('UUID'), addressFunction('IPv4'), addressFunction('IPv6'),
  TO_BOOL, TO_FIXED_STRING, TO_UNIX_TIMESTAMP, TO_STRING,
].map((definition) => ({ ...definition, convertsDynamic: true as const }));

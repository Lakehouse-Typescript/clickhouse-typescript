import { ClickHouseError } from '../error-definitions.js';
import {
  baseDataType,
  clickHouseTimeZoneOffsetAt,
  dateTime64PrecisionOf,
  dateTime64ToUnixSeconds,
  dateToDayNumber32,
  dayNumberToDate,
  dayNumberToDate32,
  formatDateTime64Value,
  isAggregateFunctionDataType,
  isArrayDataType,
  isDataType,
  isLowCardinalityDataType,
  isNullableValueType,
  lowCardinalityDataType,
  normalizeDateTime64Value,
  rescaleDateTime64,
  effectiveTimeZone,
  timeZoneOf,
  timeZoneOffsetAt,
  type DataType,
} from '../storage/types.js';
import { lowCardinalityIfAllowed } from '../storage/low-cardinality.js';
import { calendarFormatParts, monthNames, weekdayNames } from './calendar-format.js';
import { parseCalendar, validateCalendarParseFormat } from './calendar-parsing.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import { isBestEffortDateTime, parseBestEffortDateTime } from './best-effort-date-time.js';
import { parseDateTimeString, type DateTimeInputMode } from './date-time-conversion.js';
import { expressionSetting } from './expression-settings.js';
import { requireTimeZone } from './functions/typed-arguments.js';

const calendarNames = new Set([
  'todayofweek', 'dayofweek', 'day_of_week', 'todayofyear', 'dayofyear', 'day_of_year',
  'toquarter', 'toyyyymmdd', 'todaysinmonth', 'tohour', 'tominute', 'tosecond',
  'tostartofyear', 'tostartofquarter', 'tostartofmonth', 'tostartofweek', 'tomonday',
  'tostartofday', 'tostartofhour', 'tostartofminute', 'tostartoffiveminutes',
  'tostartoftenminutes', 'tostartoffifteenminutes', 'tostartofsecond',
  'tomillisecond', 'tomicrosecond', 'tonanosecond', 'tostartofmillisecond',
  'tostartofmicrosecond', 'tostartofnanosecond',
  'tounixtimestamp64second', 'tounixtimestamp64milli', 'tounixtimestamp64micro', 'tounixtimestamp64nano',
  'fromunixtimestamp64second', 'fromunixtimestamp64milli', 'fromunixtimestamp64micro', 'fromunixtimestamp64nano',
  'toweek', 'week', 'toyearweek', 'yearweek', 'toisoweek', 'week_of_year',
  'toisoyear', 'year_of_week', 'tostartofisoyear', 'tolastdayofmonth', 'tolastdayofweek',
  'torelativeyearnum', 'torelativequarternum', 'torelativemonthnum', 'torelativeweeknum',
  'torelativedaynum', 'torelativehournum', 'torelativeminutenum', 'torelativesecondnum',
  'formatdatetime', 'date_format',
  'parsedatetime', 'parsedatetimeornull', 'parsedatetimeorzero',
  'parsedatetime64', 'parsedatetime64ornull', 'parsedatetime64orzero', 'to_unixtime', 'str_to_date',
  'datediff', 'date_diff', 'timestampdiff', 'timestamp_diff', 'age', 'timediff',
]);

const unixPrecisions = new Map<string, 0 | 3 | 6 | 9>([
  ['second', 0], ['milli', 3], ['micro', 6], ['nano', 9],
]);
const fractionNames = new Map<string, 3 | 6 | 9>([
  ['millisecond', 3], ['microsecond', 6], ['nanosecond', 9],
]);

function unixPrecision(name: string, prefix: string): 0 | 3 | 6 | 9 | undefined {
  return name.startsWith(prefix) ? unixPrecisions.get(name.slice(prefix.length)) : undefined;
}

function numericKind(type: DataType | undefined, integersOnly = false): boolean {
  if (type === undefined || isArrayDataType(type) || isAggregateFunctionDataType(type)) return false;
  const base = baseDataType(type);
  return /^(?:U?Int(?:8|16|32|64|128|256|512))$/.test(base) || !integersOnly && /^Float(?:32|64)$/.test(base);
}

const weekNumberNames = new Set(['toweek', 'week', 'toyearweek', 'yearweek']);
const weekNames = new Set(['todayofweek', 'dayofweek', 'day_of_week', 'tostartofweek', 'tolastdayofweek', ...weekNumberNames]);
const isoYearNames = new Set(['toisoyear', 'year_of_week']);
const relativeUnits = new Set(['year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second']);

function relativeUnit(name: string): string | undefined {
  if (!name.startsWith('torelative') || !name.endsWith('num')) return undefined;
  const unit = name.slice('torelative'.length, -3);
  return relativeUnits.has(unit) ? unit : undefined;
}
const dateDiffNames = new Set(['datediff', 'date_diff', 'timestampdiff', 'timestamp_diff', 'age']);
const dateStarts = new Set(['tostartofyear', 'tostartofquarter', 'tostartofmonth', 'tostartofweek', 'tomonday']);
const timeStarts = new Map([
  ['tostartofday', 86400], ['tostartofhour', 3600], ['tostartofminute', 60],
  ['tostartoffiveminutes', 300], ['tostartoftenminutes', 600], ['tostartoffifteenminutes', 900],
]);
const units = new Map<string, string>([
  ...['nanosecond', 'nanoseconds', 'ns'].map((unit): [string, string] => [unit, 'nanosecond']),
  ...['microsecond', 'microseconds', 'us', 'u'].map((unit): [string, string] => [unit, 'microsecond']),
  ...['millisecond', 'milliseconds', 'ms'].map((unit): [string, string] => [unit, 'millisecond']),
  ...['second', 'seconds', 'ss', 's'].map((unit): [string, string] => [unit, 'second']),
  ...['minute', 'minutes', 'mi', 'n'].map((unit): [string, string] => [unit, 'minute']),
  ...['hour', 'hours', 'hh', 'h'].map((unit): [string, string] => [unit, 'hour']),
  ...['day', 'days', 'dd', 'd'].map((unit): [string, string] => [unit, 'day']),
  ...['week', 'weeks', 'wk', 'ww'].map((unit): [string, string] => [unit, 'week']),
  ...['month', 'months', 'mm', 'm'].map((unit): [string, string] => [unit, 'month']),
  ...['quarter', 'quarters', 'qq', 'q'].map((unit): [string, string] => [unit, 'quarter']),
  ...['year', 'years', 'yyyy', 'yy'].map((unit): [string, string] => [unit, 'year']),
]);

export function isCalendarFunction(name: string): boolean {
  return calendarNames.has(name) || isBestEffortDateTime(name) || isDateTimeOrConversion(name) ||
    calendarArithmetic(name) !== undefined;
}

export function isCalendarDateDiff(name: string): boolean {
  return dateDiffNames.has(name);
}

export function isDateTimeOrConversion(name: string): boolean {
  return /^todatetime(?:64)?or(?:null|zero)$/.test(name);
}

export function isCalendarFormat(name: string): boolean {
  return name === 'formatdatetime' || name === 'date_format';
}

export function isCalendarParse(name: string): boolean {
  return /^(?:parsedatetime(?:64)?(?:ornull|orzero)?|to_unixtime|str_to_date)$/.test(name);
}

function defaultCalendarZone(): string {
  return effectiveTimeZone() ?? 'UTC';
}

export type CalendarUnit = 'nanosecond' | 'microsecond' | 'millisecond' | 'second' | 'minute' | 'hour' |
  'day' | 'week' | 'month' | 'quarter' | 'year';

function subsecondPrecision(unit: CalendarUnit): 3 | 6 | 9 | undefined {
  return unit === 'millisecond' ? 3 : unit === 'microsecond' ? 6 : unit === 'nanosecond' ? 9 : undefined;
}

function calendarArithmetic(name: string): { readonly unit: CalendarUnit; readonly sign: 1 | -1 } | undefined {
  const match = /^(add|subtract)(nanoseconds|microseconds|milliseconds|seconds|minutes|hours|days|weeks|months|quarters|years)$/.exec(name);
  if (match === null) return undefined;
  return { unit: match[2]!.slice(0, -1) as CalendarUnit, sign: match[1] === 'add' ? 1 : -1 };
}

export function isCalendarArithmetic(name: string): boolean {
  return calendarArithmetic(name) !== undefined;
}

function dateKind(type: DataType | undefined): 'Date' | 'Date32' | 'DateTime' | 'DateTime64' | undefined {
  if (type === undefined || isArrayDataType(type) || isAggregateFunctionDataType(type)) return undefined;
  const base = baseDataType(type);
  return base === 'Date' || base === 'Date32' || base === 'DateTime' || base === 'DateTime64' ? base : undefined;
}

/** Throws for a time zone argument that is not constant, and for one that is no time zone. False: it has the wrong type. */
function isKnownZoneArgument(value: unknown, type: DataType | undefined = 'String'): value is string {
  if (value === undefined && type !== undefined && !isArrayDataType(type) && baseDataType(type) === 'String') {
    throw new ClickHouseError('ILLEGAL_COLUMN', 'Illegal column of time zone argument of function, must be a constant string');
  }
  if (typeof value !== 'string') return false;
  requireTimeZone(value);
  return true;
}

function validTimeZone(value: unknown): value is string {
  return typeof value === 'string' && isDataType("DateTime('" + value + "')");
}

function dateTimeType(zone: string | undefined): DataType {
  return !zone ? 'DateTime' : "DateTime('" + zone + "')" as DataType;
}

function dateTime64Type(precision: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9, zone: string | undefined): DataType {
  return ('DateTime64(' + precision + (!zone ? '' : ", '" + zone + "'") + ')') as DataType;
}

function nullableResult(type: DataType, types: readonly (DataType | undefined)[]): DataType {
  return types.some(isNullableValueType) ? ('Nullable(' + type + ')') as DataType : type;
}

/** Whether a function that rounds a value of this kind keeps its range, instead of fitting the result into a Date or a DateTime. */
function keepsRange(kind: ReturnType<typeof dateKind>): boolean {
  return (kind === 'Date32' || kind === 'DateTime64') && expressionSetting('enable_extended_results_for_datetime_functions') === true;
}

export function calendarBucketType(
  input: DataType | undefined,
  unit: CalendarUnit,
  origin: DataType | undefined,
  zone: unknown,
): DataType | undefined {
  const kind = dateKind(input);
  if (kind === undefined || input === undefined || zone !== undefined && !validTimeZone(zone)) return undefined;
  const fractionalPrecision = subsecondPrecision(unit);
  const dateInput = kind === 'Date' || kind === 'Date32';
  if (dateInput && !['day', 'week', 'month', 'quarter', 'year'].includes(unit)) return undefined;
  const dateResult = ['week', 'month', 'quarter', 'year'].includes(unit);
  if (origin !== undefined) {
    if (dateKind(origin) !== kind ||
        kind === 'DateTime64' && dateTime64PrecisionOf(origin) !== dateTime64PrecisionOf(input)) return undefined;
  }
  if (dateInput && dateResult && zone !== undefined) return undefined;
  const timeZone = zone as string | undefined ?? timeZoneOf(input);
  let result: DataType;
  if (fractionalPrecision !== undefined) result = dateTime64Type(fractionalPrecision, timeZone);
  else if (origin !== undefined) {
    if (kind === 'Date' || kind === 'Date32') result = kind;
    else if (kind === 'DateTime') result = dateTimeType(timeZone);
    else result = dateTime64Type(dateTime64PrecisionOf(input) ?? 3, timeZone);
  } else if (dateResult) result = keepsRange(kind) ? 'Date32' : 'Date';
  else result = keepsRange(kind) ? dateTime64Type(0, timeZone) : dateTimeType(timeZone);
  return nullableResult(result, [input, origin]);
}

export function calendarTruncUnit(value: unknown): CalendarUnit | undefined {
  if (typeof value !== 'string') return undefined;
  const unit = value.toLowerCase();
  return ['nanosecond', 'microsecond', 'millisecond', 'second', 'minute', 'hour',
    'day', 'week', 'month', 'quarter', 'year'].includes(unit) ? unit as CalendarUnit : undefined;
}

export function calendarTruncType(
  input: DataType, unit: CalendarUnit, zone: string | undefined, legacy: boolean,
): DataType {
  if (input === 'Nullable(Nothing)') return input;
  const kind = dateKind(input);
  const refuse = (message: string): ClickHouseError => new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', message);
  if (kind === undefined) throw refuse(`Illegal type ${input} of 2nd argument of function dateTrunc. Should be a date or a date with time`);
  if (zone === '') throw refuse('Provided time zone must be non-empty and be a valid time zone');
  if (zone !== undefined) requireTimeZone(zone);
  const date = kind === 'Date' || kind === 'Date32';
  const precision = subsecondPrecision(unit);
  if (date && !['day', 'week', 'month', 'quarter', 'year'].includes(unit) ||
      precision !== undefined && kind !== 'DateTime64') {
    throw refuse(date ? `Illegal type ${input} of argument for function dateTrunc` : `Illegal interval kind for argument data type ${input}`);
  }
  const calendar = ['week', 'month', 'quarter', 'year'].includes(unit);
  const extended = kind === 'Date32' || kind === 'DateTime64';
  if (zone !== undefined && date && calendar && (!extended || legacy)) {
    throw refuse(`The timezone argument of function dateTrunc with datepart '${unit}' is allowed only when the 2nd argument has the type DateTime`);
  }
  const timeZone = zone ?? timeZoneOf(input);
  const result: DataType = calendar ? extended && !legacy ? 'Date32' : 'Date' :
    precision !== undefined ? dateTime64Type(precision, timeZone) :
      extended && !legacy ? dateTime64Type(0, timeZone) : dateTimeType(timeZone);
  const nullable = nullableResult(result, [input]);
  return isLowCardinalityDataType(input)
    ? lowCardinalityIfAllowed(nullable) : nullable;
}

export function truncateCalendar(
  value: unknown, input: DataType, unit: CalendarUnit, zone: string | undefined, legacy: boolean,
): number | bigint | null {
  if (value === null) return null;
  const result = calendarTruncType(input, unit, zone, legacy);
  const kind = dateKind(input)!;
  const timeZone = zone ?? timeZoneOf(input);
  const parts = calendarParts(value, input, timeZone);
  const calendar = ['week', 'month', 'quarter', 'year'].includes(unit);
  if (calendar) {
    const day = unit === 'week' ? weekStart(parts.dayNumber, true) :
      unit === 'year' ? yearStart(parts.year) :
        firstDayOfMonth(parts.year, unit === 'quarter' ? Math.floor((parts.month - 1) / 3) * 3 + 1 : parts.month);
    if (baseDataType(result) === 'Date32') return Math.max(-719_528, Math.min(2_932_896, day));
    if (kind === 'Date32' && legacy) return Number(BigInt.asUintN(16, BigInt(day)));
    return Math.max(0, Math.min(65_535, day));
  }
  const precision = subsecondPrecision(unit);
  if (precision !== undefined) {
    const sourcePrecision = dateTime64PrecisionOf(input) ?? 3;
    const ticks = value as bigint;
    const difference = precision - sourcePrecision;
    return difference >= 0 ? BigInt.asIntN(64, ticks * 10n ** BigInt(difference)) :
      floorDivide(ticks, 10n ** BigInt(-difference));
  }
  let seconds: bigint;
  if (kind === 'Date' || kind === 'Date32') {
    seconds = wallSeconds(parts.dayNumber, 0, 0, 0, timeZone);
  } else {
    const whole = kind === 'DateTime64'
      ? floorDivide(value as bigint, 10n ** BigInt(dateTime64PrecisionOf(input) ?? 3)) : BigInt(value as number);
    if (unit === 'second') seconds = whole;
    else if (unit === 'day' && kind === 'DateTime' && parts.dayNumber < 0) {
      seconds = wallSeconds(0, 0, 0, 0, timeZone);
    } else {
      seconds = roundCalendarSeconds(whole, unit as 'day' | 'hour' | 'minute', 1, timeZone);
    }
  }
  if (baseDataType(result) === 'DateTime64') return seconds;
  if (kind === 'Date32' && legacy) return Number(BigInt.asUintN(32, seconds));
  return Number(seconds < 0n ? 0n : seconds > 4_294_967_295n ? 4_294_967_295n : seconds);
}

export function calendarFunctionType(
  name: string,
  types: readonly (DataType | undefined)[],
  constants: readonly unknown[],
): DataType | undefined {
  if (types.includes('Nullable(Nothing)' as DataType)) return 'Nullable(Nothing)' as DataType;
  if (isBestEffortDateTime(name) || isDateTimeOrConversion(name)) {
    const input = types[0];
    // With a number of digits the other functions give DateTime64 too.
    const digits = types[1] !== undefined && /^UInt(?:8|16|32|64)$/.test(types[1]);
    const precise = name.startsWith('parsedatetime64') || name.startsWith('todatetime64') || digits && !/^parsedatetime32|besteffortus/.test(name);
    const zoneIndex = precise ? 2 : 1;
    if (types.length < 1 || types.length > zoneIndex + 1 || input === undefined ||
        isArrayDataType(input) || isAggregateFunctionDataType(input) ||
        baseDataType(input) !== 'String' && !isFixedStringDataType(baseDataType(input))) return undefined;
    const precision = precise && types.length > 1 ? constants[1] : 3;
    const precisionType = types[1];
    if (precise && types.length > 1 && (precisionType === undefined || isArrayDataType(precisionType) ||
        isAggregateFunctionDataType(precisionType) || baseDataType(precisionType) !== 'UInt8' ||
        precision !== null && typeof precision !== 'number' && typeof precision !== 'bigint')) return undefined;
    const scale = Number(precision);
    if (!Number.isInteger(scale) || scale < 0 || scale > 9) return undefined;
    if (types.length > zoneIndex && constants[zoneIndex] !== null && constants[zoneIndex] !== '' &&
        !isKnownZoneArgument(constants[zoneIndex], types[zoneIndex])) return undefined;
    const zone = constants[zoneIndex] as string | null | undefined ?? undefined;
    const result = precise ? dateTime64Type(scale as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9, zone) : dateTimeType(zone);
    return name.endsWith('ornull') ? ('Nullable(' + result + ')') as DataType : nullableResult(result, types);
  }
  if (isCalendarParse(name)) {
    const input = types[0];
    const format = types[1];
    if (types.length < 1 || types.length > 3 || input === undefined ||
        isArrayDataType(input) || isAggregateFunctionDataType(input) || baseDataType(input) !== 'String' ||
        types.length > 1 && (format === undefined || isArrayDataType(format) ||
          isAggregateFunctionDataType(format) || baseDataType(format) !== 'String' || typeof constants[1] !== 'string') ||
        types.length === 3 && constants[2] !== '' && !isKnownZoneArgument(constants[2], types[2])) return undefined;
    const zone = constants[2] as string | undefined || defaultCalendarZone();
    const result = name.startsWith('parsedatetime64') ? dateTime64Type(6, zone) : dateTimeType(zone);
    if (name.endsWith('ornull') || name === 'str_to_date') return ('Nullable(' + result + ')') as DataType;
    return nullableResult(result, types);
  }
  if (isCalendarFormat(name)) {
    const format = types[1];
    if (types.length < 2 || types.length > 3 || dateKind(types[0]) === undefined ||
        format === undefined || isArrayDataType(format) || isAggregateFunctionDataType(format) ||
        baseDataType(format) !== 'String' || typeof constants[1] !== 'string' ||
        types.length === 3 && !isKnownZoneArgument(constants[2], types[2])) return undefined;
    return nullableResult('String', types);
  }
  const fromUnix = unixPrecision(name, 'fromunixtimestamp64');
  const toUnix = unixPrecision(name, 'tounixtimestamp64');
  if (fromUnix !== undefined) {
    if (/^(?:Nullable\()?U?Int(?:128|256)/.test(types[0] ?? '')) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column ${types[0]} of first argument of function ${name}`);
    }
    if (types.length === 2 && typeof constants[1] !== 'string' && (numericKind(types[0], true) || types[0] === 'Bool')) {
      throw new ClickHouseError('ILLEGAL_COLUMN',
        `Illegal column ${String(constants[1] ?? '')} of time zone argument of function, must be a constant string`);
    }
    if (types.length < 1 || types.length > 2 || !numericKind(types[0], true) && types[0]?.replace(/^Nullable\((.*)\)$/, '$1') !== 'Bool' ||
        types.length === 2 && constants[1] !== '' && !isKnownZoneArgument(constants[1], types[1])) return undefined;
    return nullableResult(dateTime64Type(fromUnix, constants[1] as string | undefined), types);
  }
  if (toUnix !== undefined) {
    if (types.length !== 1 || dateKind(types[0]) !== 'DateTime64') return undefined;
    return nullableResult('Int64', types);
  }
  const arithmetic = calendarArithmetic(name);
  if (arithmetic !== undefined) {
    const input = types[0];
    const amount = types[1];
    if (types.length !== 2 || input === undefined || amount === undefined ||
        isArrayDataType(amount) || isAggregateFunctionDataType(amount) ||
        !/^(?:U?Int(?:8|16|32|64|128|256|512)|Float(?:32|64))$/.test(baseDataType(amount))) return undefined;
    const kind = dateKind(input);
    const isString = !isArrayDataType(input) && !isAggregateFunctionDataType(input) && baseDataType(input) === 'String';
    if (kind === undefined && !isString) return undefined;
    const fractionalPrecision = subsecondPrecision(arithmetic.unit);
    if (fractionalPrecision !== undefined && (kind === 'Date' || kind === 'Date32')) return undefined;
    const subDay = ['second', 'minute', 'hour'].includes(arithmetic.unit);
    let result: DataType;
    if (fractionalPrecision !== undefined) {
      const precision = Math.max(fractionalPrecision, kind === 'DateTime64' ? dateTime64PrecisionOf(input) ?? 3 : isString ? 3 : 0);
      const zone = isString ? undefined : timeZoneOf(input);
      result = ('DateTime64(' + precision + (zone === undefined ? '' : ", '" + zone + "'") + ')') as DataType;
    } else if (isString || kind === 'Date32' && subDay) result = 'DateTime64(3)';
    else if (kind === 'Date' && subDay) result = 'DateTime';
    else if (kind === 'Date' || kind === 'Date32') result = kind;
    else if (kind === 'DateTime') result = dateTimeType(timeZoneOf(input));
    else {
      const precision = dateTime64PrecisionOf(input) ?? 3;
      const zone = timeZoneOf(input);
      result = ('DateTime64(' + precision + (zone === undefined ? '' : ", '" + zone + "'") + ')') as DataType;
    }
    return nullableResult(result, types);
  }
  if (dateDiffNames.has(name)) {
    if ((types.length !== 3 && types.length !== 4) || types[0] === undefined ||
        isArrayDataType(types[0]) || isAggregateFunctionDataType(types[0]) || baseDataType(types[0]) !== 'String' ||
        types.length === 4 && (types[3] === undefined || isArrayDataType(types[3]) ||
          isAggregateFunctionDataType(types[3]) || baseDataType(types[3]) !== 'String') ||
        dateKind(types[1]) === undefined ||
        dateKind(types[2]) === undefined) return undefined;
    return nullableResult('Int64', types);
  }
  if (name === 'timediff') {
    return types.length === 2 && dateKind(types[0]) !== undefined && dateKind(types[1]) !== undefined
      ? nullableResult('Int64', types) : undefined;
  }
  const input = types[0];
  const stringWeekInput = weekNumberNames.has(name) && input !== undefined &&
    !isArrayDataType(input) && !isAggregateFunctionDataType(input) && baseDataType(input) === 'String';
  const kind = dateKind(input) ?? (stringWeekInput ? 'Date32' : undefined);
  if (kind === undefined) return undefined;
  const maxArgs = weekNames.has(name) ? 3 : 2;
  if (types.length < 1 || types.length > maxArgs) return undefined;
  if ((weekNumberNames.has(name) || name === 'tolastdayofweek') && types.length > 1 &&
      (types[1] === undefined || isArrayDataType(types[1]) || isAggregateFunctionDataType(types[1]) ||
       baseDataType(types[1]) !== 'UInt8')) return undefined;
  if (name === 'tostartofisoyear' && kind !== 'DateTime' && kind !== 'DateTime64' && types.length > 1) return undefined;
  const zoneIndex = weekNames.has(name) ? 2 : 1;
  if ((name === 'tolastdayofmonth' || name === 'tolastdayofweek') &&
      kind !== 'DateTime' && kind !== 'DateTime64' && types.length > zoneIndex) return undefined;
  const zone = types.length > zoneIndex ? constants[zoneIndex] : undefined;
  if (types.length > zoneIndex && !isKnownZoneArgument(zone, types[zoneIndex])) return undefined;
  const fraction = fractionNames.get(name.slice(2));
  const fractionStart = name.startsWith('tostartof') ? fractionNames.get(name.slice('tostartof'.length)) : undefined;
  if ((name === 'tohour' || name === 'tominute' || name === 'tosecond' || fraction !== undefined ||
      timeStarts.has(name) && name !== 'tostartofday') && kind !== 'DateTime' && kind !== 'DateTime64') {
    return undefined;
  }
  let result: DataType;
  if (dateStarts.has(name) || name === 'tostartofisoyear' || name === 'tolastdayofmonth' ||
      name === 'tolastdayofweek') result = keepsRange(kind) ? 'Date32' : 'Date';
  else if (name === 'toyearweek' || name === 'yearweek' ||
      relativeUnit(name) !== undefined && name !== 'torelativeyearnum') result = 'UInt32';
  else if (name === 'torelativeyearnum') result = 'UInt16';
  else if (isoYearNames.has(name)) result = 'UInt16';
  else if (timeStarts.has(name)) {
    const timeZone = zone as string | undefined ?? timeZoneOf(types[0]!);
    result = keepsRange(kind) ? dateTime64Type(dateTime64PrecisionOf(types[0]!) ?? 3, timeZone) : dateTimeType(timeZone);
  }
  else if (name === 'tostartofsecond' || fractionStart !== undefined) {
    if (kind !== 'DateTime64') return undefined;
    const precision = Math.max(dateTime64PrecisionOf(types[0]!) ?? 3, fractionStart ?? 0) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
    const timeZone = zone as string | undefined ?? timeZoneOf(types[0]!);
    result = dateTime64Type(precision, timeZone);
  } else if (fraction !== undefined) {
    result = fraction === 3 ? 'UInt16' : 'UInt32';
  } else if (name === 'todayofyear' || name === 'dayofyear' || name === 'day_of_year') result = 'UInt16';
  else if (name === 'toyyyymmdd') result = 'UInt32';
  else result = 'UInt8';
  return nullableResult(result, types);
}

export interface CalendarParts {
  readonly dayNumber: number;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export function calendarParts(value: unknown, type: DataType, zone?: string): CalendarParts {
  const kind = dateKind(type);
  let text: string;
  if ((kind === 'Date' || kind === 'Date32') && typeof value === 'number') {
    text = (kind === 'Date' ? dayNumberToDate(value) : dayNumberToDate32(value)) + ' 00:00:00';
  } else if (kind === 'DateTime' && typeof value === 'number') {
    text = formatDateTime64Value(BigInt(value), 0, zone ?? timeZoneOf(type));
  } else if (kind === 'DateTime64' && typeof value === 'bigint') {
    text = formatDateTime64Value(value, dateTime64PrecisionOf(type) ?? 3, zone ?? timeZoneOf(type));
  } else {
    throw new Error('Expected a Date or DateTime value');
  }
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(text);
  if (match === null) throw new Error('Invalid calendar value');
  const date = match[1]!;
  return {
    dayNumber: dateToDayNumber32(date),
    year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), day: Number(date.slice(8, 10)),
    hour: Number(match[2]), minute: Number(match[3]), second: Number(match[4]),
  };
}

function floorDivide(value: bigint, divisor: bigint): bigint {
  const quotient = value / divisor;
  return value < 0n && value % divisor !== 0n ? quotient - 1n : quotient;
}

function dateAtDay(day: number): string {
  return new Date(day * 86400000).toISOString().slice(0, 10);
}

function firstDayOfMonth(year: number, month: number): number {
  return dateToDayNumber32(String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-01');
}

function sundayIndex(day: number): number {
  return ((day + 4) % 7 + 7) % 7;
}

function weekStart(day: number, monday: boolean): number {
  return day - (sundayIndex(day) + (monday ? 6 : 0)) % 7;
}

function yearAtDay(day: number): number {
  return new Date(day * 86400000).getUTCFullYear();
}

function yearStart(year: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, 0, 1);
  return date.getTime() / 86400000;
}

const lastCalendarLookupDay = dateToDayNumber32('2299-12-31');

function calendarDayOfYear(day: number, year: number): number {
  // The reference lookup table saturates its final day when advancing to the next day.
  return day - yearStart(year) + 1 - Number(day === lastCalendarLookupDay);
}

function calendarWeek(day: number, mode: number): readonly [number, number] {
  const monday = Boolean(mode & 1);
  if (mode & 8) {
    const start = weekStart(day, monday);
    const year = yearAtDay(start + 6);
    return [year, Math.floor((start - weekStart(yearStart(year), monday)) / 7) + 1];
  }
  const firstWeekday = monday ? Boolean(mode & 4) : !Boolean(mode & 4);
  const firstWeek = (year: number): number => {
    const first = yearStart(year);
    if (!firstWeekday) return weekStart(first + 3, monday);
    const start = weekStart(first, monday);
    return start === first ? start : start + 7;
  };
  let year = yearAtDay(day);
  let start = firstWeek(year);
  if (day < start) {
    if (!(mode & 2)) return [year, 0];
    year -= 1;
    start = firstWeek(year);
  } else if (mode & 2) {
    const next = firstWeek(year + 1);
    if (day >= next) {
      year += 1;
      start = next;
    }
  }
  return [year, Math.floor((day - start) / 7) + 1];
}

function formatCalendar(value: unknown, type: DataType, format: string, zone: string | undefined): string {
  const parts = calendarParts(value, type, zone);
  const { year, month, day, dayNumber, hour, minute, second } = parts;
  const weekday = sundayIndex(dayNumber);
  const pad = (number: number, width = 2): string => String(number).padStart(width, '0');
  /** A number that only gets a leading zero because of MySQL. */
  const short = (number: number): string => expressionSetting('formatdatetime_format_without_leading_zeros') === true ? String(number) : pad(number);
  const hour12 = hour % 12 || 12;
  const ampm = hour < 12 ? 'AM' : 'PM';
  let iso: readonly [number, number] | undefined;
  const isoWeek = (): readonly [number, number] => iso ??= calendarWeek(dayNumber, 3);
  const field = (code: string): string => {
    switch (code) {
      case '%': return '%';
      case 'a': return weekdayNames[weekday]!.slice(0, 3);
      case 'W': return weekdayNames[weekday]!;
      case 'b': return monthNames[month - 1]!.slice(0, 3);
      case 'M': return expressionSetting('formatdatetime_parsedatetime_m_is_month_name') === false ? pad(minute) : monthNames[month - 1]!;
      case 'c': return short(month);
      case 'm': return pad(month);
      case 'C': return pad(Math.floor(year / 100));
      case 'd': return pad(day);
      case 'e': return expressionSetting('formatdatetime_e_with_space_padding') === true ? String(day).padStart(2) : String(day);
      case 'D': return pad(month) + '/' + pad(day) + '/' + pad(year % 100);
      case 'F': return pad(year, 4) + '-' + pad(month) + '-' + pad(day);
      case 'g': return pad(Math.max(0, Math.min(9999, isoWeek()[0])) % 100);
      case 'G': return pad(Math.max(0, Math.min(9999, isoWeek()[0])), 4);
      case 'h': case 'I': return pad(hour12);
      case 'l': return short(hour12);
      case 'H': return pad(hour);
      case 'k': return short(hour);
      case 'i': return pad(minute);
      case 'j': return pad(calendarDayOfYear(dayNumber, year), 3);
      case 'n': return '\n';
      case 'p': return ampm;
      case 'Q': return String(Math.floor((month - 1) / 3) + 1);
      case 'r': return pad(hour12) + ':' + pad(minute) + ' ' + ampm;
      case 'R': return pad(hour) + ':' + pad(minute);
      case 's': case 'S': return pad(second);
      case 't': return '\t';
      case 'T': return pad(hour) + ':' + pad(minute) + ':' + pad(second);
      case 'u': return String(weekday === 0 ? 7 : weekday);
      case 'V': return pad(isoWeek()[1]);
      case 'w': return String(weekday);
      case 'y': return pad(year % 100);
      case 'Y': return pad(year, 4);
      case 'f': {
        const precision = dateTime64PrecisionOf(type) ?? 0;
        const scale = 10n ** BigInt(precision);
        const ticks = typeof value === 'bigint' ? value : 0n;
        const fraction = ((ticks % scale) + scale) % scale;
        const isShort = expressionSetting('formatdatetime_f_prints_single_zero') === true;
        if (isShort && precision === 0) return '0';
        if (precision > 0 && (isShort || expressionSetting('formatdatetime_f_prints_scale_number_of_digits') === true)) {
          return String(fraction).padStart(precision, '0');
        }
        return String(fraction * 1000000n / scale).padStart(6, '0');
      }
      case 'z': {
        const kind = dateKind(type);
        if (kind === 'Date' || kind === 'Date32') throw new Error('Timezone offset requires a DateTime value');
        const seconds = typeof value === 'bigint' ? dateTime64ToUnixSeconds(value, dateTime64PrecisionOf(type) ?? 3) :
          typeof value === 'number' ? value : NaN;
        if (!Number.isFinite(seconds)) throw new Error('Invalid DateTime value');
        const offset = zone === undefined ? timeZoneOffsetAt(seconds) : clickHouseTimeZoneOffsetAt(seconds, zone);
        const absolute = Math.abs(offset);
        return (offset < 0 ? '-' : '+') + pad(Math.floor(absolute / 3600)) + pad(Math.floor(absolute % 3600 / 60));
      }
      default: throw new Error('Unsupported date format %' + code);
    }
  };
  return calendarFormatParts(format).map((part) => typeof part === 'string' ? part : field(part.code)).join('');
}

function relativeCalendarNumber(
  unit: string,
  parts: CalendarParts,
  value: unknown,
  type: DataType,
  zone: string | undefined,
): number {
  const { year, month, dayNumber } = parts;
  const boundedDay = (day: number): number => Math.max(0, Math.min(65535, day));
  switch (unit) {
    case 'year': return year;
    case 'quarter': return year * 4 + Math.floor((month - 1) / 3);
    case 'month': return (year * 12 + month) % 65536;
    case 'week': return boundedDay(Math.floor((dayNumber + 3) / 7));
    case 'day': return boundedDay(dayNumber);
  }
  const kind = dateKind(type);
  if ((kind === 'Date' || kind === 'Date32') && dayNumber < -3) return 0;
  let seconds: number;
  if (kind === 'Date' || kind === 'Date32') {
    seconds = Number(normalizeDateTime64Value(dateAtDay(dayNumber) + ' 00:00:00', 0, zone));
  } else if (kind === 'DateTime64' && typeof value === 'bigint') {
    seconds = dateTime64ToUnixSeconds(value, dateTime64PrecisionOf(type) ?? 3);
  } else if (kind === 'DateTime' && typeof value === 'number') {
    seconds = value;
  } else throw new Error('Expected a Date or DateTime value');
  const max = 4294967295;
  if (unit === 'hour') {
    const alignment = zoneAlignment(zone);
    const hours = seconds >= 0 && alignment.hours ? Math.floor(seconds / 3600) :
      Math.floor((seconds - alignment.epochOffset) / 3600) + 24;
    return kind === 'Date' ? Number(BigInt.asUintN(32, BigInt(hours))) : Math.max(0, Math.min(max, hours));
  }
  if (unit === 'minute') {
    const minutes = Math.floor(seconds / 60);
    return kind === 'Date' ? Number(BigInt.asUintN(32, BigInt(minutes))) : Math.max(0, Math.min(max, minutes));
  }
  if (kind === 'Date' && seconds < 0) seconds += 86400;
  return Math.max(0, Math.min(max, seconds));
}

function weekMode(value: unknown): number {
  const mode = typeof value === 'bigint' ? Number(value) : value;
  if (typeof mode !== 'number' || !Number.isSafeInteger(mode) || mode < 0 || mode > 255) {
    throw new Error('Week mode must be an unsigned byte');
  }
  return mode;
}

function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

function shiftCalendarDay(parts: CalendarParts, unit: CalendarUnit, amount: number): number {
  if (unit === 'day' || unit === 'week') {
    const day = parts.dayNumber + amount * (unit === 'week' ? 7 : 1);
    if (!Number.isSafeInteger(day)) throw new Error('Calendar interval is outside the supported range');
    return day;
  }
  const months = amount * (unit === 'year' ? 12 : unit === 'quarter' ? 3 : 1);
  const index = parts.year * 12 + parts.month - 1 + months;
  if (!Number.isSafeInteger(index)) throw new Error('Calendar interval is outside the supported range');
  const year = Math.floor(index / 12);
  const month = ((index % 12) + 12) % 12 + 1;
  if (year < 0 || year > 9999) throw new Error('Calendar interval is outside the supported range');
  const day = Math.min(parts.day, daysInMonth(year, month));
  return dateToDayNumber32(String(year).padStart(4, '0') + '-' + String(month).padStart(2, '0') + '-' +
    String(day).padStart(2, '0'));
}

function shiftCalendar(value: unknown, inputType: DataType, amountValue: unknown, name: string): unknown {
  const operation = calendarArithmetic(name)!;
  const amountNumber = typeof amountValue === 'bigint' ? Number(amountValue) :
    typeof amountValue === 'number' ? Math.trunc(amountValue) : NaN;
  if (!Number.isSafeInteger(amountNumber)) throw new Error(name + ' expects a safe numeric interval');
  const amount = amountNumber * operation.sign;
  let type = inputType;
  let source = value;
  if (baseDataType(type) === 'String') {
    if (typeof source !== 'string') throw new Error(name + ' expects a date string');
    source = normalizeDateTime64Value(source, 3);
    type = 'DateTime64(3)';
  }
  const kind = dateKind(type);
  const { unit } = operation;
  const secondsPerUnit = unit === 'second' ? 1 : unit === 'minute' ? 60 : unit === 'hour' ? 3600 : undefined;
  const fractionalPrecision = subsecondPrecision(unit);
  const zone = timeZoneOf(type);
  if ((kind === 'Date' || kind === 'Date32') && typeof source === 'number') {
    if (secondsPerUnit === undefined) {
      const parts = calendarParts(source, type);
      if (kind === 'Date' && (unit === 'day' || unit === 'week')) {
        return Number(BigInt.asUintN(16, BigInt(source) + BigInt(amount) * (unit === 'week' ? 7n : 1n)));
      }
      if (kind === 'Date' && amount < 0 && parts.year * 12 + parts.month - 1 +
          amount * (unit === 'year' ? 12 : unit === 'quarter' ? 3 : 1) < 1970 * 12) return 0;
      const day = shiftCalendarDay(parts, unit, amount);
      if (kind === 'Date') return Math.max(0, day) % 65536;
      dayNumberToDate32(day);
      return day;
    }
    const date = kind === 'Date' ? dayNumberToDate(source) : dayNumberToDate32(source);
    let seconds = normalizeDateTime64Value(date + ' 00:00:00', 0, zone);
    if (kind === 'Date' && seconds < 0n) {
      seconds = normalizeDateTime64Value(dateAtDay(source + 1) + ' 00:00:00', 0, zone);
    }
    const shifted = seconds + BigInt(amount) * BigInt(secondsPerUnit);
    return kind === 'Date' ? Number(BigInt.asUintN(32, shifted)) : rescaleDateTime64(shifted * 1000n, 3, 3);
  }
  if (kind !== 'DateTime' && kind !== 'DateTime64') throw new Error(name + ' expects a date value');
  const precision = kind === 'DateTime64' ? dateTime64PrecisionOf(type) ?? 3 : 0;
  const scale = 10n ** BigInt(precision);
  const ticks = typeof source === 'bigint' ? source : typeof source === 'number' ? BigInt(source) : undefined;
  if (ticks === undefined) throw new Error(name + ' expects a date value');
  if (fractionalPrecision !== undefined) {
    const resultPrecision = Math.max(precision, fractionalPrecision) as 3 | 6 | 9;
    const result = rescaleDateTime64(ticks, precision, resultPrecision) +
      BigInt(amount) * 10n ** BigInt(resultPrecision - fractionalPrecision);
    return rescaleDateTime64(result, resultPrecision, resultPrecision);
  }
  if (secondsPerUnit !== undefined) {
    const shifted = ticks + BigInt(amount) * BigInt(secondsPerUnit) * scale;
    return kind === 'DateTime' ? Number(BigInt.asUintN(32, shifted)) : rescaleDateTime64(shifted, precision, precision);
  }
  const parts = calendarParts(source, type, zone);
  const day = shiftCalendarDay(parts, unit, amount);
  const pad = (part: number) => String(part).padStart(2, '0');
  const target = dateAtDay(day) + ' ' + pad(parts.hour) + ':' + pad(parts.minute) + ':' + pad(parts.second);
  let seconds = normalizeDateTime64Value(target, 0, zone);
  const formatted = formatDateTime64Value(seconds, 0, zone);
  if (formatted !== target) {
    const difference = (Date.parse(formatted.replace(' ', 'T') + 'Z') - Date.parse(target.replace(' ', 'T') + 'Z')) / 1000;
    if (difference > 0) seconds -= BigInt(difference);
  }
  const whole = floorDivide(ticks, scale);
  const shifted = seconds * scale + (ticks - whole * scale);
  if (kind === 'DateTime') {
    if (unit === 'month' || unit === 'quarter' || unit === 'year') return Number(BigInt.asUintN(32, shifted < 0n ? 0n : shifted));
    return Number(BigInt.asUintN(32, shifted));
  }
  return rescaleDateTime64(shifted, precision, precision);
}

function calendarTypeInZone(type: DataType, zone: string | undefined): DataType {
  const kind = dateKind(type);
  if (zone === undefined || kind === 'Date' || kind === 'Date32') return type;
  if (kind === 'DateTime') return dateTimeType(zone);
  return dateTime64Type(dateTime64PrecisionOf(type) ?? 3, zone);
}

function wallSeconds(day: number, hour: number, minute: number, second: number, zone: string | undefined): bigint {
  const pad = (part: number) => String(part).padStart(2, '0');
  const target = dateAtDay(day) + ' ' + pad(hour) + ':' + pad(minute) + ':' + pad(second);
  return normalizeDateTime64Value(target, 0, zone);
}

interface ZoneAlignment {
  readonly hours: boolean;
  readonly minutes: boolean;
  readonly epochOffset: number;
}

const zoneAlignments = new Map<string, ZoneAlignment>();

function zoneAlignment(zone: string | undefined): ZoneAlignment {
  const key = zone ?? effectiveTimeZone() ?? 'UTC';
  const cached = zoneAlignments.get(key);
  if (cached !== undefined) return cached;
  let hours = true;
  let minutes = true;
  const epochOffset = timeZoneOffsetAt(0, key);
  if (key.startsWith('Fixed/UTC')) {
    hours = epochOffset % 3600 === 0;
    minutes = epochOffset % 60 === 0;
  } else {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: key, timeZoneName: 'longOffset' });
    for (let year = 1970; year <= 2300 && minutes; year++) {
      for (const month of [0, 3, 6, 9]) {
        const offset = formatter.formatToParts(Date.UTC(year, month, 1))
          .find((part) => part.type === 'timeZoneName')?.value ?? 'GMT';
        const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(offset);
        const seconds = match === null ? 0 : Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0);
        hours &&= seconds % 3600 === 0;
        minutes &&= seconds % 60 === 0;
      }
    }
  }
  const result = { hours, minutes, epochOffset };
  if (zoneAlignments.size >= 128) zoneAlignments.delete(zoneAlignments.keys().next().value!);
  zoneAlignments.set(key, result);
  return result;
}

function roundCalendarSeconds(
  whole: bigint,
  unit: 'day' | 'hour' | 'minute' | 'second',
  count: number,
  zone: string | undefined,
): bigint {
  if (unit === 'day') {
    const parts = calendarParts(whole, dateTime64Type(0, zone), zone);
    return wallSeconds(Math.floor(parts.dayNumber / count) * count, 0, 0, 0, zone);
  }
  const alignment = zoneAlignment(zone);
  const width = BigInt(count) * (unit === 'hour' ? 3600n : unit === 'minute' ? 60n : 1n);
  const modular = unit === 'hour' ? count === 1 && alignment.hours :
    unit === 'minute' || count % 60 === 0 ? alignment.minutes : alignment.hours;
  if (whole >= 0n && modular) return floorDivide(whole, width) * width;
  const parts = calendarParts(whole, dateTime64Type(0, zone), zone);
  const midnight = wallSeconds(parts.dayNumber, 0, 0, 0, zone);
  if (unit === 'hour' && count !== 1) {
    const hour = Math.floor(parts.hour / count) * count;
    const target = wallSeconds(parts.dayNumber, hour, 0, 0, zone);
    const currentWall = Date.parse((dateAtDay(parts.dayNumber) + ' ' +
      [parts.hour, parts.minute, parts.second].map((part) => String(part).padStart(2, '0')).join(':')).replace(' ', 'T') + 'Z') / 1000;
    const targetWall = parts.dayNumber * 86400 + hour * 3600;
    const candidate = BigInt(targetWall - (currentWall - Number(whole)));
    if (candidate <= whole && formatDateTime64Value(candidate, 0, zone) ===
        dateAtDay(parts.dayNumber) + ' ' + String(hour).padStart(2, '0') + ':00:00') return candidate;
    return target;
  }
  return midnight + floorDivide(whole - midnight, width) * width;
}

function unitNanoseconds(unit: CalendarUnit): bigint | undefined {
  switch (unit) {
    case 'nanosecond': return 1n;
    case 'microsecond': return 1000n;
    case 'millisecond': return 1000000n;
    case 'second': return 1000000000n;
    case 'minute': return 60000000000n;
    case 'hour': return 3600000000000n;
    case 'day': return 86400000000000n;
    case 'week': return 604800000000000n;
    default: return undefined;
  }
}

function dateTimeResult(seconds: bigint, saturate: boolean): number {
  if (!saturate) return Number(BigInt.asUintN(32, seconds));
  return Number(seconds < 0n ? 0n : seconds > 4294967295n ? 4294967295n : seconds);
}

export function evaluateCalendarBucket(
  value: unknown,
  input: DataType,
  unit: CalendarUnit,
  count: number,
  origin: { readonly value: unknown; readonly type: DataType } | undefined,
  zone: string | undefined,
): unknown {
  if (value === null || origin?.value === null) return null;
  if (!Number.isSafeInteger(count) || count <= 0) throw new Error('Interval size must be a positive safe integer');
  const effectiveZone = zone ?? timeZoneOf(input);
  const effectiveType = calendarTypeInZone(input, effectiveZone);
  const kind = dateKind(input);
  const fractionalPrecision = subsecondPrecision(unit);
  const step = unitNanoseconds(unit);
  if (origin !== undefined) {
    if ((typeof value !== 'number' && typeof value !== 'bigint') ||
        (typeof origin.value !== 'number' && typeof origin.value !== 'bigint')) throw new Error('Invalid interval origin');
    if (value < origin.value) throw new ClickHouseError('BAD_ARGUMENTS', 'The origin must be before the end date / date with time');
    if (unit === 'month' || unit === 'quarter' || unit === 'year') {
      const start = calendarParts(origin.value, effectiveType, effectiveZone);
      const end = calendarParts(value, effectiveType, effectiveZone);
      const width = count * (unit === 'year' ? 12 : unit === 'quarter' ? 3 : 1);
      const months = (end.year - start.year) * 12 + end.month - start.month;
      let offset = Math.floor(months / width) * width;
      let result = offset === 0 ? origin.value : shiftCalendar(origin.value, effectiveType, offset, 'addmonths');
      while (offset > 0 && (result as number | bigint) > value) {
        offset -= width;
        result = offset === 0 ? origin.value : shiftCalendar(origin.value, effectiveType, offset, 'addmonths');
      }
      return result;
    }
    if (kind === 'Date' || kind === 'Date32') {
      const width = count * (unit === 'week' ? 7 : 1);
      return (origin.value as number) + Math.floor(((value as number) - (origin.value as number)) / width) * width;
    }
    const precision = kind === 'DateTime64' ? dateTime64PrecisionOf(input) ?? 3 : 0;
    const scale = 10n ** BigInt(precision);
    const source = BigInt(value);
    const anchor = BigInt(origin.value);
    if (fractionalPrecision !== undefined) {
      const quantum = 10n ** BigInt(9 - fractionalPrecision);
      const nanoseconds = 10n ** BigInt(9 - precision);
      const start = anchor * nanoseconds;
      const distance = (source - anchor) * nanoseconds;
      return floorDivide(start + floorDivide(distance, step! * BigInt(count)) * step! * BigInt(count), quantum);
    }
    const seconds = floorDivide(source - anchor, scale);
    const durationUnit = unit === 'week' ? 'day' : unit as 'day' | 'hour' | 'minute' | 'second';
    const rounded = roundCalendarSeconds(seconds, durationUnit, count * (unit === 'week' ? 7 : 1), effectiveZone);
    const result = anchor + rounded * scale;
    return kind === 'DateTime' ? Number(BigInt.asUintN(32, result)) : rescaleDateTime64(result, precision, precision);
  }
  const parts = calendarParts(value, effectiveType, effectiveZone);
  if (['week', 'month', 'quarter', 'year'].includes(unit)) {
    let day: number;
    if (unit === 'week') {
      day = 4 + Math.floor((parts.dayNumber - 4) / (count * 7)) * count * 7;
    } else if (unit === 'year') {
      day = firstDayOfMonth(Math.max(1900, Math.floor(parts.year / count) * count), 1);
    } else {
      const width = count * (unit === 'quarter' ? 3 : 1);
      const index = (parts.year - 1900) * 12 + parts.month - 1;
      const rounded = Math.floor(index / width) * width + 1900 * 12;
      day = firstDayOfMonth(Math.floor(rounded / 12), ((rounded % 12) + 12) % 12 + 1);
    }
    if (keepsRange(kind)) return day;
    if (kind === 'Date32') return Number(BigInt.asUintN(16, BigInt(day)));
    return Math.max(0, Math.min(65535, day));
  }
  if (fractionalPrecision !== undefined) {
    if (typeof value !== 'bigint') throw new Error('Subsecond intervals require DateTime64');
    const precision = dateTime64PrecisionOf(input) ?? 3;
    const ns = value * 10n ** BigInt(9 - precision);
    const rounded = floorDivide(ns, step! * BigInt(count)) * step! * BigInt(count);
    return rounded / 10n ** BigInt(9 - fractionalPrecision);
  }
  if (kind === 'Date' || kind === 'Date32') {
    const minimumLutDay = dateToDayNumber32('1900-01-01');
    const roundedDay = Math.floor(parts.dayNumber / count) * count;
    const day = kind === 'Date32' && parts.dayNumber >= minimumLutDay ? Math.max(minimumLutDay, roundedDay) : roundedDay;
    const start = wallSeconds(day, 0, 0, 0, effectiveZone);
    return keepsRange(kind) ? BigInt(start) : dateTimeResult(start, kind === 'Date');
  }
  const precision = kind === 'DateTime64' ? dateTime64PrecisionOf(input) ?? 3 : 0;
  const whole = typeof value === 'bigint' ? floorDivide(value, 10n ** BigInt(precision)) : BigInt(value as number);
  const seconds = roundCalendarSeconds(whole, unit as 'day' | 'hour' | 'minute' | 'second', count, effectiveZone);
  return keepsRange(kind) ? BigInt(seconds) : dateTimeResult(seconds, kind === 'DateTime64');
}

function timestampNanoseconds(value: unknown, type: DataType, zone?: string): bigint {
  const kind = dateKind(type);
  if (kind === 'DateTime' && typeof value === 'number') return BigInt(value) * 1000000000n;
  if (kind === 'DateTime64' && typeof value === 'bigint') {
    return value * 10n ** BigInt(9 - (dateTime64PrecisionOf(type) ?? 3));
  }
  if ((kind === 'Date' || kind === 'Date32') && typeof value === 'number') {
    const text = kind === 'Date' ? dayNumberToDate(value) : dayNumberToDate32(value);
    return normalizeDateTime64Value(text + ' 00:00:00', 0, zone) * 1000000000n;
  }
  throw new Error('Expected a Date or DateTime value');
}

function dateDiff(
  values: readonly unknown[], types: readonly (DataType | undefined)[], fullUnits = false,
): bigint {
  const unit = typeof values[0] === 'string' ? units.get(values[0].toLowerCase()) : undefined;
  if (unit === undefined) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Function ${fullUnits ? 'age' : 'dateDiff'} does not support '${String(values[0])}' unit`);
  }
  const startType = types[1]!;
  const endType = types[2]!;
  const explicitZone = values.length === 4 ? values[3] : undefined;
  if (explicitZone !== undefined && !isKnownZoneArgument(explicitZone)) throw new Error('Invalid dateDiff time zone');
  const startZone = explicitZone as string | undefined ?? timeZoneOf(startType);
  const endZone = explicitZone as string | undefined ?? timeZoneOf(endType);
  const start = calendarParts(values[1], startType, startZone);
  const end = calendarParts(values[2], endType, endZone);
  const calendarIndex = (parts: CalendarParts): number => {
    switch (unit) {
      case 'day': return parts.dayNumber;
      case 'week': {
        const start = weekStart(parts.dayNumber, true);
        // The lookup table rounds a negative week index towards zero within its range.
        return parts.year >= 1900 && parts.year <= 2299
          ? Math.trunc(Math.min(start + 7, 120_529) / 7)
          : Math.floor((start + 7) / 7);
      }
      case 'month': return parts.year * 12 + parts.month - 1;
      case 'quarter': return parts.year * 4 + Math.floor((parts.month - 1) / 3);
      case 'year': return parts.year;
      default: throw new Error('Invalid calendar unit');
    }
  };
  const calendarUnit = ['day', 'week', 'month', 'quarter', 'year'].includes(unit);
  if (calendarUnit && !fullUnits) return BigInt(calendarIndex(end) - calendarIndex(start));
  const startNs = timestampNanoseconds(values[1], startType, startZone);
  const endNs = timestampNanoseconds(values[2], endType, endZone);
  let result: bigint;
  if (calendarUnit) {
    result = BigInt(calendarIndex(end) - calendarIndex(start));
  } else {
    const divisor = unit === 'nanosecond' ? 1n : unit === 'microsecond' ? 1000n :
      unit === 'millisecond' ? 1000000n : unit === 'second' ? 1000000000n :
        unit === 'minute' ? 60000000000n : 3600000000000n;
    const index = (value: bigint, zone: string | undefined): bigint => {
      let offset = 0n;
      if (unit === 'hour') {
        const epochText = formatDateTime64Value(0n, 0, zone);
        offset = BigInt(Date.parse(epochText.replace(' ', 'T') + 'Z')) * 1000000n;
      }
      return unit === 'millisecond' || unit === 'microsecond' ? value / divisor : floorDivide(value - offset, divisor);
    };
    result = BigInt.asIntN(64, index(endNs, endZone) - index(startNs, startZone));
  }
  if (!fullUnits || unit === 'nanosecond') return result;

  const components = (parts: CalendarParts, ns: bigint): readonly number[] => {
    const fraction = Number((ns % 1000000000n + 1000000000n) % 1000000000n);
    const ms = Math.floor(fraction / 1000000);
    const us = Math.floor(fraction / 1000) % 1000;
    const nano = fraction % 1000;
    const time = [parts.hour, parts.minute, parts.second, ms, us, nano];
    switch (unit) {
      case 'year': return [parts.month, parts.day, ...time];
      case 'quarter': return [(parts.month - 1) % 3, parts.day, ...time];
      case 'month': return [parts.day, ...time];
      case 'week': return [((parts.dayNumber + 3) % 7 + 7) % 7, ...time];
      case 'day': return time;
      case 'hour': return time.slice(1);
      case 'minute': return time.slice(2);
      case 'second': return time.slice(3);
      case 'millisecond': return time.slice(4);
      case 'microsecond': return time.slice(5);
      default: return [];
    }
  };
  const forward = BigInt.asIntN(64, startNs) <= BigInt.asIntN(64, endNs);
  const earlier = forward ? components(start, startNs) : components(end, endNs);
  const later = forward ? components(end, endNs) : components(start, startNs);
  for (let index = 0; index < earlier.length; index++) {
    if (earlier[index] === later[index]) continue;
    return BigInt.asIntN(64, result + (earlier[index]! > later[index]! ? forward ? -1n : 1n : 0n));
  }
  return result;
}

export function evaluateCalendarFunction(
  name: string,
  values: readonly unknown[],
  types: readonly (DataType | undefined)[],
  dateTimeMode: DateTimeInputMode = 'best_effort',
): unknown {
  if (values.some((value) => value === null)) return null;
  if (isBestEffortDateTime(name) || isDateTimeOrConversion(name)) {
    // With a number of digits the other functions give DateTime64 too.
    const digits = types[1] !== undefined && /^UInt(?:8|16|32|64)$/.test(types[1]);
    const precise = name.startsWith('parsedatetime64') || name.startsWith('todatetime64') || digits && !/^parsedatetime32|besteffortus/.test(name);
    const precision = precise ? Number(values[1] ?? 3) as 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 : undefined;
    const zone = values[precise ? 2 : 1] as string | undefined || defaultCalendarZone();
    const value = values[0];
    try {
      const input = value instanceof Uint8Array ? Buffer.from(value).toString('utf8') : value;
      if (typeof input !== 'string') throw new Error('Expected a date string');
      const type = types[0];
      const fixed = type !== undefined && isFixedStringDataType(baseDataType(type));
      return isDateTimeOrConversion(name)
        ? parseDateTimeString(input, precision, 'basic', zone, fixed)
        : parseBestEffortDateTime(input, precision, name.includes('besteffortus'), zone, fixed);
    } catch (error) {
      if (name.endsWith('ornull')) return null;
      if (name.endsWith('orzero')) return precise ? 0n : 0;
      throw error;
    }
  }
  if (isCalendarParse(name)) {
    const value = values[0];
    const precise = name.startsWith('parsedatetime64');
    const format = values[1] as string | undefined ?? (precise ? '%Y-%m-%d %H:%i:%s.%f' : '%Y-%m-%d %H:%i:%s');
    const zone = values[2] as string | undefined || defaultCalendarZone();
    const parts = calendarFormatParts(format);
    validateCalendarParseFormat(parts);
    try {
      if (typeof value !== 'string') throw new Error('Expected a date string');
      return parseCalendar(value, parts, zone, precise);
    } catch (error) {
      if (name.endsWith('ornull') || name === 'str_to_date') return null;
      if (name.endsWith('orzero')) return precise ? 0n : 0;
      throw error;
    }
  }
  if (isCalendarFormat(name)) {
    const type = types[0];
    const format = values[1];
    if (type === undefined || typeof format !== 'string') throw new Error('Invalid date format');
    const zone = values[2] as string | undefined ?? timeZoneOf(type);
    return formatCalendar(values[0], type, format, zone);
  }
  const fromUnix = unixPrecision(name, 'fromunixtimestamp64');
  const toUnix = unixPrecision(name, 'tounixtimestamp64');
  if (fromUnix !== undefined) {
    const value = values[0];
    if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'boolean') throw new Error(name + ' expects an integer');
    return rescaleDateTime64(BigInt.asIntN(64, BigInt(value)), fromUnix, fromUnix);
  }
  if (toUnix !== undefined) {
    const value = values[0];
    const type = types[0];
    if (typeof value !== 'bigint' || type === undefined) throw new Error(name + ' expects DateTime64');
    return rescaleDateTime64(value, dateTime64PrecisionOf(type) ?? 3, toUnix);
  }
  if (calendarArithmetic(name) !== undefined) return shiftCalendar(values[0], types[0]!, values[1], name);
  if (dateDiffNames.has(name)) return dateDiff(values, types, name === 'age');
  if (name === 'timediff') return dateDiff(['second', ...values], ['String', ...types]);
  const type = types[0];
  const stringWeekInput = weekNumberNames.has(name) && type !== undefined &&
    !isArrayDataType(type) && !isAggregateFunctionDataType(type) && baseDataType(type) === 'String';
  if ((!stringWeekInput && dateKind(type) === undefined) || type === undefined) {
    throw new Error(name + ' expects a Date or DateTime value');
  }
  const mode = weekNames.has(name) && values.length > 1 ? weekMode(values[1]) : 0;
  const zoneIndex = weekNames.has(name) ? 2 : 1;
  const explicitZone = values.length > zoneIndex ? values[zoneIndex] : undefined;
  if (explicitZone !== undefined && !isKnownZoneArgument(explicitZone)) throw new Error('Invalid time zone for ' + name);
  const zone = explicitZone as string | undefined ?? timeZoneOf(type);
  const fraction = fractionNames.get(name.slice(2));
  const fractionStart = name.startsWith('tostartof') ? fractionNames.get(name.slice('tostartof'.length)) : undefined;
  if (fraction !== undefined || fractionStart !== undefined) {
    const value = values[0];
    const precision = dateTime64PrecisionOf(type) ?? 0;
    const scale = 10n ** BigInt(precision);
    const ticks = typeof value === 'bigint' ? value : 0n;
    if (fraction !== undefined) {
      const remainder = ((ticks % scale) + scale) % scale;
      return Number(remainder * 10n ** BigInt(fraction) / scale);
    }
    const target = fractionStart!;
    const resultPrecision = Math.max(precision, target) as 3 | 6 | 7 | 8 | 9;
    const quantum = 10n ** BigInt(Math.max(0, precision - target));
    return rescaleDateTime64(floorDivide(ticks, quantum) * quantum, precision, resultPrecision);
  }
  const parts = stringWeekInput && typeof values[0] === 'string'
    ? calendarParts(normalizeDateTime64Value(values[0], 0, zone), 'DateTime64(0)', zone)
    : calendarParts(values[0], type, zone);
  const { year, month, day, dayNumber, hour, minute, second } = parts;
  const isWide = keepsRange(dateKind(type));
  const fitDate = (result: number): number => isWide ? result : Math.max(0, Math.min(65535, result));
  const relative = relativeUnit(name);
  if (relative !== undefined) return relativeCalendarNumber(relative, parts, values[0], type, zone);
  switch (name) {
    case 'toweek': case 'week': return calendarWeek(dayNumber, mode)[1];
    case 'toyearweek': case 'yearweek': {
      const [weekYear, week] = calendarWeek(dayNumber, mode | 2);
      return weekYear < 0 ? 0 : weekYear * 100 + week;
    }
    case 'toisoweek': case 'week_of_year': return calendarWeek(dayNumber, 3)[1];
    case 'toisoyear': case 'year_of_week': return Math.max(0, Math.min(9999, calendarWeek(dayNumber, 3)[0]));
    case 'tostartofisoyear': {
      const isoYear = calendarWeek(fitDate(dayNumber), 3)[0];
      return fitDate(weekStart(yearStart(isoYear) + 3, true));
    }
    case 'tolastdayofmonth':
      return fitDate(firstDayOfMonth(year, month) + daysInMonth(year, month) - 1);
    case 'tolastdayofweek':
      return fitDate(weekStart(dayNumber, Boolean(mode & 1)) + 6);
    case 'todayofweek': case 'dayofweek': case 'day_of_week': {
      const index = mode & 2 ? sundayIndex(dayNumber) : (sundayIndex(dayNumber) + 6) % 7;
      return index + ((mode & 2 ? mode & 1 : !(mode & 1)) ? 1 : 0);
    }
    case 'todayofyear': case 'dayofyear': case 'day_of_year':
      return calendarDayOfYear(dayNumber, year);
    case 'toquarter': return Math.floor((month - 1) / 3) + 1;
    case 'toyyyymmdd': return year * 10000 + month * 100 + day;
    case 'todaysinmonth': return daysInMonth(year, month);
    case 'tohour': return hour;
    case 'tominute': return minute;
    case 'tosecond': return second;
    case 'tostartofsecond': {
      if (typeof values[0] !== 'bigint') throw new Error(name + ' expects DateTime64');
      const scale = 10n ** BigInt(dateTime64PrecisionOf(type) ?? 3);
      return floorDivide(values[0], scale) * scale;
    }
  }
  if (dateStarts.has(name)) {
    let first: number;
    if (name === 'tostartofyear') first = firstDayOfMonth(year, 1);
    else if (name === 'tostartofquarter') first = firstDayOfMonth(year, Math.floor((month - 1) / 3) * 3 + 1);
    else if (name === 'tostartofmonth') first = firstDayOfMonth(year, month);
    else {
      const monday = name === 'tomonday' || Boolean(mode & 1);
      first = dayNumber - (monday ? (sundayIndex(dayNumber) + 6) % 7 : sundayIndex(dayNumber));
    }
    return fitDate(first);
  }
  const interval = timeStarts.get(name);
  if (interval !== undefined) {
    let seconds: bigint;
    if (name === 'tostartofday') {
      seconds = normalizeDateTime64Value(dateAtDay(dayNumber) + ' 00:00:00', 0, zone);
    } else {
      const value = values[0];
      if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('Invalid DateTime value');
      const whole = typeof value === 'bigint' ? BigInt(dateTime64ToUnixSeconds(value, dateTime64PrecisionOf(type) ?? 3)) :
        BigInt(value);
      seconds = interval === 3600
        ? roundCalendarSeconds(whole, 'hour', 1, zone)
        : roundCalendarSeconds(whole, 'minute', interval / 60, zone);
    }
    if (isWide) return seconds * 10n ** BigInt(dateTime64PrecisionOf(type) ?? 3);
    return Number(seconds < 0n ? 0n : seconds > 4294967295n ? 4294967295n : seconds);
  }
  throw new Error('Unsupported calendar function ' + name);
}

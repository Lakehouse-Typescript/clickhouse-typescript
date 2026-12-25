import { describeError } from '../error-classification.js';
import { ClickHouseError } from '../error-definitions.js';
import { ByteReader } from '../protocol/formats/input/byte-reader.js';
import { plainInputSettings } from '../protocol/formats/input/input-settings.js';
import { createTypeReader } from '../protocol/formats/input/type-input.js';
import { formatClickHouseText } from '../storage/clickhouse-text.js';
import { decodeAddressValue, normalizeAddressValue, type AddressDataType } from '../storage/address-types.js';
import { decimalTypeInfo } from '../storage/decimal.js';
import { isFixedStringDataType, trimFixedStringPadding } from '../storage/fixed-string.js';
import { memoizeByText } from '../storage/memoize.js';
import { parseTimeText, time64PrecisionOf } from '../storage/time-value.js';
import { isArrayDataType, isMapDataType, isTupleDataType, type ColumnValue, type DataType } from '../storage/types.js';
import { parseAccurateDate } from './accurate-date-cast.js';
import { stringLiteralName } from './column-names.js';
import { expressionSetting } from './expression-settings.js';
import { outOfBounds } from './scalar-casts.js';

/** Whether CAST reads text as a value of the type with the rules of the input formats. */
export const readsCastText = memoizeByText((type: DataType): boolean =>
  isArrayDataType(type) || isTupleDataType(type) || isDateTimeFree(type) || decimalTypeInfo(type) !== undefined ||
  isFixedStringDataType(type));

const isDateTimeFree = (type: DataType): boolean =>
  /^(?:Bool|U?Int(?:8|16|32|64|128|256)|Float32|Float64|BFloat16|Date|Date32|Time|Time64\(\d\)|UUID|IPv4|IPv6)$/.test(type);

/** Reads a complete text as a value of the type, as `CAST('...' AS type)` does. */
export function castText(text: string, type: DataType): ColumnValue {
  return textCaster(type)(text);
}

type TextCaster = (text: string) => ColumnValue;

/** The reader for `CAST(text AS type)`. */
export const textCaster = memoizeByText((type: DataType): TextCaster => {
  const cast = strictTextCaster(type);
  if (type !== 'IPv4' && type !== 'IPv6') return cast;
  return (text) => {
    try {
      return cast(text);
    } catch (error) {
      if (expressionSetting('cast_ipv4_ipv6_default_on_conversion_error') !== true &&
          expressionSetting(`input_format_${type.toLowerCase()}_default_on_conversion_error`) !== true) throw error;
      return normalizeAddressValue(type as AddressDataType, type === 'IPv4' ? '0.0.0.0' : '::');
    }
  };
});

const strictTextCaster = memoizeByText((type: DataType): TextCaster => {
  if (type === 'Time' || type.startsWith('Time64(')) return timeCaster(type);
  const decimal = decimalTypeInfo(type);
  // A Decimal takes all digits that its integer holds, whatever its declared precision is.
  const input = createTypeReader(decimal === undefined ? type : `Decimal(${decimal.maxPrecision}, ${decimal.scale})`, plainInputSettings(), true);
  if (isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type)) {
    return (text) => {
      const reader = new ByteReader(Buffer.from(text, 'utf8'));
      const value = input.whole(reader) as ColumnValue;
      if (!reader.eof) {
        const rest = Buffer.from(text, 'utf8').subarray(reader.position, reader.position + 10).toString();
        throw new ClickHouseError('UNEXPECTED_DATA_AFTER_PARSED_VALUE', `Unexpected data '${rest}' after parsed ` +
          `${/^\w+/.exec(type)![0]} value '${formatClickHouseText(value, type, false).toString()}'`);
      }
      return value;
    };
  }
  if (type === 'Date' || type === 'Date32') return dateCaster(type as 'Date' | 'Date32', input);
  if (type === 'Bool') return (text) => readBool(text, input.whole.bind(input), new ByteReader(Buffer.from(text, 'utf8')));
  const isFixed = isFixedStringDataType(type);
  const isFloat = /^(?:Float|BFloat)/.test(type);
  const isAddress = type === 'IPv4' || type === 'IPv6';
  const isUnsigned = type.startsWith('UInt');
  return (text) => {
    if (text === '' && isAddress) throw new ClickHouseError(`CANNOT_PARSE_${type === 'IPv4' ? 'IPV4' : 'IPV6'}`, `Invalid ${type} value`);
    if (isUnsigned && text.startsWith('-')) {
      throw new ClickHouseError('CANNOT_PARSE_NUMBER', `Unsigned type must not contain '-' symbol: Cannot parse ${type} from String`);
    }
    const reader = new ByteReader(Buffer.from(text, 'utf8'));
    let value: unknown;
    try {
      value = input.whole(reader);
    } catch (error) {
      const described = describeError(error);
      if (isFixed && described.name === 'TOO_LARGE_STRING_SIZE') {
        throw new ClickHouseError('TOO_LARGE_STRING_SIZE', `String too long for type ${type}`);
      }
      if (decimal !== undefined && described.name === 'CANNOT_PARSE_NUMBER') throw incompletelyRead(text, type, 0);
      if (isFloat) {
        throw new ClickHouseError('CANNOT_PARSE_NUMBER',
          `Cannot read floating point value here: ${text.slice(0, 100)}: Cannot parse ${type} from String`);
      }
      if (type === 'UUID' && text.length > 36 && UUID_START.test(text)) throw incompletelyRead(text, type, 36);
      throw error;
    }
    if (!reader.eof) throw incompletelyRead(text, type, reader.position);
    return value as ColumnValue;
  };
});

/** The reader for `CAST(text AS Nullable(type))`, where text that is no value of the type gives NULL. */
export const tryTextCaster = memoizeByText((type: DataType): (text: string) => ColumnValue => {
  const cast = strictTextCaster(type);
  if (type === 'Bool' || isArrayDataType(type) || isTupleDataType(type) || isMapDataType(type)) return cast;
  const integer = /^(U?)Int(8|16|32|64)$/.exec(type);
  if (integer !== null) return (text) => integerOrNull(text, integer[1] === '', Number(integer[2]));
  return (text) => {
    try {
      return cast(text);
    } catch {
      return null;
    }
  };
});

function integerOrNull(text: string, signed: boolean, width: number): number | bigint | null {
  if (!(signed ? /^[+-]?\d+$/ : /^\+?\d+$/).test(text)) return null;
  if (width <= 32 && text.length <= 15) {
    const number = Number(text);
    const limit = 2 ** (signed ? width - 1 : width);
    return number < limit && number >= (signed ? -limit : 0) ? number + 0 : null;
  }
  const value = BigInt(text.startsWith('+') ? text.slice(1) : text);
  if ((signed ? BigInt.asIntN(width, value) : BigInt.asUintN(width, value)) !== value) return null;
  return width === 64 ? value : Number(value);
}

const UUID_START = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i;

function dateCaster(type: 'Date' | 'Date32', input: { whole(reader: ByteReader): unknown }): TextCaster {
  return (text) => {
    const day = parseAccurateDate(Buffer.from(text, 'utf8'), type === 'Date32', false);
    if (day !== undefined) {
      if (type === 'Date' && (day === 0 || day === 0xffff) && expressionSetting('date_time_overflow_behavior') === 'throw') {
        const exact = parseAccurateDate(Buffer.from(text, 'utf8'), true, false);
        if (exact !== undefined && exact !== day) throw outOfBounds(exact, 'Date');
      }
      return day;
    }
    const start = /^(?:\d{4}[^\d]\d{1,2}[^\d]\d{1,2}|\d{8})/.exec(text)?.[0].length ?? 0;
    if (start > 0 && start < text.length) throw incompletelyRead(text, type, start);
    return input.whole(new ByteReader(Buffer.from(text, 'utf8'))) as ColumnValue;
  };
}

function timeCaster(type: DataType): TextCaster {
  const precision = time64PrecisionOf(type);
  return (text) => {
    if (!/^-?\d/.test(text)) {
      const reason = text === '' ? 'from empty string' : text === '-' ? ': unexpected end after minus sign'
        : text.startsWith('-') ? ': non-numeric character after minus sign' : ': invalid first character';
      throw new ClickHouseError('CANNOT_PARSE_DATETIME', `Cannot parse time${reason.startsWith(':') ? reason : ` ${reason}`}: Cannot parse ${type} from String`);
    }
    // The longest beginning that is a time.
    const time = (precision === undefined ? /^-?(?:\d{1,3}:\d\d:\d\d|\d{1,2}:\d\d|\d{1,2})/
      : /^-?(?:\d{1,3}:\d\d:\d\d|\d{1,2}:\d\d|\d{1,2})(?:\.\d*)?/).exec(text)![0];
    if (time.length < text.length) throw incompletelyRead(text, type, time.length);
    const ticks = parseTimeText(text, precision);
    return precision === undefined ? Number(ticks) : ticks;
  };
}

/**
 * The text that CAST reads from a FixedString, without the zero bytes at its end. Binary addresses are read here, and the
 * result is undefined for a target that has rules of its own.
 */
export function fixedTextFor(value: string | Uint8Array, source: DataType, target: DataType): string | bigint | undefined {
  if (target === 'IPv4') throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column type ${source}. Expected String`);
  const isEnum = target.startsWith('Enum');
  if (!isEnum && !readsFixedText(target)) return undefined;
  const bytes = Buffer.from(value);
  if (bytes.length === 16 && (target === 'UUID' || target === 'IPv6')) return decodeAddressValue(target as AddressDataType, bytes).value;
  if (isEnum || target === 'Bool' || target === 'IPv6') return bytes.toString('utf8');
  return trimFixedStringPadding(bytes).toString('utf8');
}

const readsFixedText = memoizeByText((type: DataType): boolean =>
  isDateTimeFree(type) || decimalTypeInfo(type) !== undefined || /^(?:DateTime|Interval)/.test(type));

function readBool(text: string, read: (reader: ByteReader) => unknown, reader: ByteReader): boolean {
  if (text === '') throw new ClickHouseError('CANNOT_PARSE_BOOL', 'Expected boolean value but get EOF');
  let value: unknown;
  try {
    value = read(reader);
  } catch {
    value = undefined;
  }
  if (typeof value === 'boolean' && reader.position === Buffer.byteLength(text)) return value;
  const shown = text.slice(0, 10);
  throw new ClickHouseError('CANNOT_PARSE_BOOL', `Cannot parse boolean value here: '${shown}', should be 'true' or 'false' controlled by ` +
    'setting bool_true_representation and bool_false_representation or one of ' +
    'True/False/T/F/Y/N/Yes/No/On/Off/Enable/Disable/Enabled/Disabled/1/0');
}

function incompletelyRead(text: string, type: DataType, position: number): ClickHouseError {
  return new ClickHouseError('CANNOT_PARSE_TEXT', `Cannot parse string ${stringLiteralName(text)} as ${type}: syntax error at ` +
    (position === 0 ? 'begin of string' : `position ${position} (parsed just ${stringLiteralName(Buffer.from(text).subarray(0, position).toString())})`));
}

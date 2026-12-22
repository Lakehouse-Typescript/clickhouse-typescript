import { isUtf8 } from 'node:buffer';
import { decimalTypeInfo, formatDecimalText, formatDecimalValue } from '../storage/decimal.js';
import { formatFloatText } from '../storage/float-text.js';
import { jsonObjectPathParts, jsonObjectPathEntries, type JsonObject, type JsonValue } from '../storage/json-data.js';
import { inferJsonDynamicValue, jsonDynamicValueForType, jsonTypedDynamicValue } from './json-functions.js';
import {
  arrayElementDataType, baseDataType, isAggregateFunctionDataType, isArrayDataType, isDynamicValue,
  isJsonDataType, isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType,
  jsonPathDataType, lowCardinalityElementDataType, mapKeyValueDataTypes,
  simpleAggregateFunctionInfo, tupleFields, type DataType,
} from '../storage/types.js';

export interface JsonOptions {
  readonly quoteIntegers: boolean;
  readonly quoteFloats: boolean;
  readonly quoteDecimals: boolean;
  readonly quoteDenormals: boolean;
  readonly escapeSlashes: boolean;
  readonly validateUtf8: boolean;
  readonly namedTuples: boolean;
  readonly skipNullFields: boolean;
  readonly mapAsTuples: boolean;
  readonly decimalTrailingZeros: boolean;
  readonly inferDates: boolean;
  readonly inferDateTimes: boolean;
  readonly inferDateTime64: boolean;
  readonly inferNumbersFromStrings: boolean;
  readonly escapeDots: boolean;
  readonly skipNullTypedPaths: boolean;
}

type ScalarFormatter = (value: unknown, type: DataType | undefined) => unknown;

export function jsonOptions(settings: ReadonlyMap<string, unknown> | undefined, outputFormat = false): JsonOptions {
  const flag = (name: string, fallback = false): boolean => {
    const value = settings?.get(name);
    return typeof value === 'boolean' ? value : fallback;
  };
  return {
    quoteIntegers: flag('output_format_json_quote_64bit_integers'),
    quoteFloats: flag('output_format_json_quote_64bit_floats'),
    quoteDecimals: flag('output_format_json_quote_decimals'),
    quoteDenormals: flag('output_format_json_quote_denormals'),
    escapeSlashes: flag('output_format_json_escape_forward_slashes', true),
    validateUtf8: outputFormat && flag('output_format_json_validate_utf8'),
    namedTuples: flag('output_format_json_named_tuples_as_objects', true),
    skipNullFields: flag('output_format_json_skip_null_value_in_named_tuples'),
    mapAsTuples: flag('output_format_json_map_as_array_of_tuples'),
    decimalTrailingZeros: flag('output_format_decimal_trailing_zeros'),
    inferDates: flag('input_format_try_infer_dates', true),
    inferDateTimes: flag('input_format_try_infer_datetimes', true),
    inferDateTime64: flag('input_format_try_infer_datetimes_only_datetime64'),
    inferNumbersFromStrings: flag('input_format_json_try_infer_numbers_from_strings'),
    escapeDots: flag('json_type_escape_dots_in_keys'),
    skipNullTypedPaths: flag('type_json_skip_null_typed_paths'),
  };
}

export function serializeSqlJson(
  value: unknown, type: DataType | undefined, options: JsonOptions, formatScalar: ScalarFormatter,
): string | Buffer {
  const quote = (text: string | Uint8Array): Buffer => {
    let bytes = Buffer.from(text);
    if (options.validateUtf8 && !isUtf8(bytes)) bytes = Buffer.from(bytes.toString('utf8'));
    const parts: Buffer[] = [Buffer.from('"')];
    let start = 0;
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index]!;
      const lineSeparator = byte === 0xe2 && bytes[index + 1] === 0x80 &&
        (bytes[index + 2] === 0xa8 || bytes[index + 2] === 0xa9);
      const escaped = byte === 34 ? '\\"' : byte === 92 ? '\\\\' : byte === 47 && options.escapeSlashes ? '\\/' :
        byte === 8 ? '\\b' : byte === 9 ? '\\t' : byte === 10 ? '\\n' : byte === 12 ? '\\f' :
          byte === 13 ? '\\r' : byte < 32 ? '\\u' + byte.toString(16).toUpperCase().padStart(4, '0') :
            lineSeparator ? bytes[index + 2] === 0xa8 ? '\\u2028' : '\\u2029' : undefined;
      if (escaped === undefined) continue;
      if (start !== index) parts.push(bytes.subarray(start, index));
      parts.push(Buffer.from(escaped));
      if (lineSeparator) index += 2;
      start = index + 1;
    }
    if (start !== bytes.length) parts.push(bytes.subarray(start));
    parts.push(Buffer.from('"'));
    return Buffer.concat(parts);
  };
  const join = (parts: readonly Buffer[], opening: string, closing: string): Buffer => {
    const result: Buffer[] = [Buffer.from(opening)];
    parts.forEach((part, index) => {
      if (index !== 0) result.push(Buffer.from(','));
      result.push(part);
    });
    result.push(Buffer.from(closing));
    return Buffer.concat(result);
  };
  const field = (key: string | Uint8Array, item: Buffer): Buffer => Buffer.concat([quote(key), Buffer.from(':'), item]);
  const inferred = (item: JsonValue, isFloat: boolean) => inferJsonDynamicValue(item, isFloat, {
    dates: options.inferDates, datetimes: options.inferDateTimes, onlyDatetime64: options.inferDateTime64,
    numbersFromStrings: options.inferNumbersFromStrings && (Array.isArray(item) || options.inferDates || options.inferDateTimes),
    variants: [],
  });
  const native = (item: unknown, jsonType: DataType, path: string, isFloat = false, fieldType?: string): Buffer => {
    if (item === null || item === undefined) return Buffer.from('null');
    if (fieldType !== undefined) {
      const dynamic = jsonDynamicValueForType(item as JsonValue, fieldType, isFloat);
      return isDynamicValue(dynamic) ? render(dynamic.value, dynamic.type as DataType) : Buffer.from('null');
    }
    if (Array.isArray(item)) {
      const dynamic = inferred(item as JsonValue, false);
      return isDynamicValue(dynamic) ? render(dynamic.value, dynamic.type as DataType) : Buffer.from('null');
    }
    if (typeof item === 'object' && !(item instanceof Uint8Array)) {
      const fullPath = (child: string): string => path === '' ? child : path + '.' + child;
      const typed = (child: string): boolean => jsonPathDataType(jsonType, fullPath(child)) !== undefined;
      const entries = jsonObjectPathEntries(item as JsonObject, typed)
        .filter((entry) => !(options.skipNullTypedPaths && entry.value === null && typed(entry.path)));
      const parts = jsonObjectPathParts(entries, (key, entry) => {
        const childPath = fullPath(entry.path);
        const hint = jsonPathDataType(jsonType, childPath);
        return field(key, hint === undefined
          ? native(entry.value, jsonType, childPath, entry.isFloat, entry.type)
          : hint === 'Dynamic' ? render(jsonTypedDynamicValue(entry.value, entry.isFloat, entry.type), hint)
            : render(entry.value, hint));
      }, options.escapeDots, (key) => Buffer.concat([quote(key), Buffer.from(':{')]));
      return Buffer.concat(parts.map((part) => typeof part === 'string' ? Buffer.from(part) : part));
    }
    const dynamic = inferred(item as JsonValue, isFloat);
    return isDynamicValue(dynamic) ? render(dynamic.value, dynamic.type as DataType) : Buffer.from('null');
  };
  const render = (item: unknown, itemType: DataType | undefined): Buffer => {
    if (item === null || item === undefined) return Buffer.from('null');
    let scalar = itemType === undefined ? undefined : simpleAggregateFunctionInfo(itemType)?.argumentType ?? itemType;
    if (scalar !== undefined && isLowCardinalityDataType(scalar)) scalar = lowCardinalityElementDataType(scalar);
    if (scalar !== undefined && isNullableDataType(scalar)) scalar = scalar.slice(9, -1) as DataType;
    if (isDynamicValue(item)) return render(item.value, item.type as DataType);
    if (scalar !== undefined && isJsonDataType(scalar)) return native(item, scalar, '');
    if (scalar !== undefined && isArrayDataType(scalar) && Array.isArray(item)) {
      const element = arrayElementDataType(scalar);
      return join(item.map((entry) => render(entry, element)), '[', ']');
    }
    if (scalar !== undefined && isTupleDataType(scalar) && Array.isArray(item)) {
      const fields = tupleFields(scalar);
      if (options.namedTuples && fields[0]?.name !== undefined) {
        return join(item.flatMap((entry, index) => {
          const definition = fields[index]!;
          return options.skipNullFields && entry === null ? [] : [field(definition.name!, render(entry, definition.type))];
        }), '{', '}');
      }
      return join(item.map((entry, index) => render(entry, fields[index]?.type)), '[', ']');
    }
    if (scalar !== undefined && isMapDataType(scalar) && Array.isArray(item)) {
      const [keyType, valueType] = mapKeyValueDataTypes(scalar);
      return join(item.map((entry: unknown) => {
        if (!Array.isArray(entry) || entry.length !== 2) throw new Error('Invalid ' + scalar + ' entry');
        if (options.mapAsTuples) {
          return options.namedTuples
            ? join([field('keys', render(entry[0], keyType)), field('values', render(entry[1], valueType))], '{', '}')
            : join([render(entry[0], keyType), render(entry[1], valueType)], '[', ']');
        }
        const key = formatScalar(entry[0], keyType);
        return field(key instanceof Uint8Array ? key : String(key), render(entry[1], valueType));
      }), options.mapAsTuples ? '[' : '{', options.mapAsTuples ? ']' : '}');
    }
    const decimal = scalar === undefined ? undefined : decimalTypeInfo(scalar);
    if (decimal !== undefined && typeof item === 'bigint') {
      const text = options.decimalTrailingZeros ? formatDecimalValue(item, decimal.scale) : formatDecimalText(item, decimal.scale);
      return options.quoteDecimals ? quote(text) : Buffer.from(text);
    }
    const base = scalar === undefined ? undefined : baseDataType(scalar);
    if (base === 'Bool') return Buffer.from(item ? 'true' : 'false');
    if (base === 'Float32' || base === 'Float64' || base === 'BFloat16') {
      const number = Number(item);
      const text = formatFloatText(number, base === 'Float64' ? 64 : 32);
      const json = Number.isFinite(number) ? text : options.quoteDenormals ? text : 'null';
      return base === 'Float64' && options.quoteFloats || !Number.isFinite(number) && options.quoteDenormals
        ? quote(json) : Buffer.from(json);
    }
    if ((typeof item === 'bigint' || typeof item === 'number') &&
        (base === undefined || /^(?:U?Int)\d+$/.test(base))) {
      const text = String(item);
      return options.quoteIntegers && base !== undefined && /^(?:U?Int)(?:64|128|256|512)$/.test(base)
        ? quote(text) : Buffer.from(text);
    }
    if (scalar !== undefined && isAggregateFunctionDataType(scalar) && item instanceof Uint8Array) {
      return quote(item);
    }
    const formatted = formatScalar(item, scalar);
    if (formatted instanceof Uint8Array || typeof formatted === 'string') return quote(formatted);
    if (typeof formatted === 'boolean') return Buffer.from(String(formatted));
    return Buffer.from(String(formatted));
  };
  const result = render(value, type);
  return isUtf8(result) ? result.toString('utf8') : result;
}

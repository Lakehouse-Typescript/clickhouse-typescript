import { blankValueForType } from '../storage/merge-tree.js';
import { enumCodeForValue } from '../storage/enums.js';
import { isFixedStringDataType } from '../storage/fixed-string.js';
import { isJsonFloatField, jsonFieldType, jsonObjectPathEntries, jsonObjectPathParts, markJsonFloatField, parseJsonDataTypeOptions, serializeJsonValue, type JsonObject, type JsonPathLayout, type JsonValue } from '../storage/json-data.js';
import {
  arrayElementDataType, baseDataType, containsBFloat16Type, isArrayDataType, isDataType, isJsonDataType,
  isLowCardinalityDataType, isMapDataType, isNullableDataType, isTupleDataType, isVariantDataType,
  dateTime64PrecisionOf, dayNumberToDate, dayNumberToDate32, formatDateTime64Value, isDynamicValue,
  secondNumberToDateTime, timeZoneOf,
  DynamicValue, lowCardinalityElementDataType, mapKeyValueDataTypes, normalizeValue, tupleFields, variantDataTypes,
  effectiveTimeZone, type ColumnValue, type DataType,
} from '../storage/types.js';
import { parseDataType } from './parser.js';
import { parseDateTimeString } from './date-time-conversion.js';

export type JsonNode =
  | { readonly kind: 'Null' }
  | { readonly kind: 'String'; readonly value: string }
  | { readonly kind: 'Bool'; readonly value: boolean }
  | { readonly kind: 'Int64' | 'UInt64'; readonly value: bigint }
  | { readonly kind: 'Double'; readonly value: number }
  | { readonly kind: 'Array'; readonly values: readonly JsonNode[] }
  | { readonly kind: 'Object'; readonly entries: readonly (readonly [string, JsonNode])[] };

const nullNode: JsonNode = { kind: 'Null' };
const invalid = Symbol('invalid JSON conversion');
const typeCodes: Readonly<Record<JsonNode['kind'], number>> = {
  Null: 0, String: 34, Array: 91, Bool: 98, Double: 100, Int64: 105, UInt64: 117, Object: 123,
};
const jsonType = "Enum8('Null' = 0, 'String' = 34, 'Array' = 91, 'Bool' = 98, 'Double' = 100, 'Int64' = 105, 'UInt64' = 117, 'Object' = 123)" as DataType;

export function isJsonInspectionFunction(name: string): boolean {
  return [
    'jsonallpaths', 'jsonallpathswithtypes', 'jsonallvalues',
    'jsondynamicpaths', 'jsondynamicpathswithtypes', 'jsonshareddatapaths', 'jsonshareddatapathswithtypes',
  ].includes(name);
}

export function jsonInspectionType(name: string, argumentType: DataType | undefined): DataType | undefined {
  if (!isJsonInspectionFunction(name) || argumentType === undefined || !isJsonDataType(argumentType)) return undefined;
  return name.endsWith('withtypes') ? 'Map(String, String)' : 'Array(String)';
}

export interface JsonInspectionField {
  readonly path: string;
  readonly type: DataType;
  readonly value: unknown;
}

export function jsonInspectionFields(
  value: JsonObject, type: DataType, skipNullTyped: boolean,
  mode: 'all' | 'dynamic' | 'shared' = 'all', layout: JsonPathLayout = true,
): JsonInspectionField[] {
  const hints = new Map(parseJsonDataTypeOptions(type)?.typedPaths.map((hint) => [hint.path, hint.type]));
  const entries = jsonObjectPathEntries(value, (path) => hints.has(path));
  const result: JsonInspectionField[] = [];
  for (const entry of entries) {
    const hint = hints.get(entry.path);
    if (mode !== 'all') {
      if (hint !== undefined) continue;
      const dynamic = layout === true || layout.has(entry.path);
      if ((mode === 'dynamic') !== dynamic) continue;
    }
    if (hint !== undefined) {
      if (skipNullTyped && entry.value === null) continue;
      if (!isDataType(hint)) throw new Error('Unsupported JSON path type ' + hint);
      result.push({ path: entry.path, type: parseDataType(hint), value: entry.value });
    } else {
      const dynamic = entry.type === undefined ? inferJsonDynamicValue(entry.value, entry.isFloat) :
        jsonDynamicValueForType(entry.value, entry.type, entry.isFloat);
      if (isDynamicValue(dynamic) && isDataType(dynamic.type)) {
        result.push({ path: entry.path, type: dynamic.type, value: dynamic.value });
      }
    }
  }
  return result;
}

export interface JsonInference {
  readonly dates: boolean;
  readonly datetimes: boolean;
  readonly onlyDatetime64: boolean;
  readonly numbersFromStrings: boolean;
  readonly variants: DataType[];
  readonly jsonMaxDynamicTypes?: number;
  readonly jsonMaxDynamicPaths?: number;
}

/** Values nested more deeply are refused, as in ClickHouse; the outermost value has depth 0. */
const MAX_JSON_DEPTH = 1023;

// Keep object entries and integer values intact, including duplicate keys and 64-bit integers.
export function parseJson(text: string): JsonNode | undefined {
  let position = 0;
  const space = (): void => {
    while (position < text.length && /[ \t\r\n]/.test(text[position]!)) position++;
  };
  const string = (): string => {
    const start = position++;
    while (position < text.length) {
      const character = text[position++]!;
      if (character === '\\') {
        position++;
      } else if (character === '"') {
        const value = JSON.parse(text.slice(start, position)) as string;
        for (let i = 0; i < value.length; i++) {
          const code = value.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = value.charCodeAt(++i);
            if (!(next >= 0xdc00 && next <= 0xdfff)) throw new Error();
          } else if (code >= 0xdc00 && code <= 0xdfff) throw new Error();
        }
        return value;
      }
    }
    throw new Error();
  };
  const value = (depth: number): JsonNode => {
    if (depth > MAX_JSON_DEPTH) throw new Error();
    space();
    const character = text[position];
    if (character === '"') return { kind: 'String', value: string() };
    if (character === '[' || character === '{') {
      position++;
      space();
      const values: JsonNode[] = [];
      const entries: [string, JsonNode][] = [];
      const end = character === '[' ? ']' : '}';
      if (text[position] !== end) {
        while (true) {
          if (character === '{') {
            if (text[position] !== '"') throw new Error();
            const key = string();
            space();
            if (text[position++] !== ':') throw new Error();
            entries.push([key, value(depth + 1)]);
          } else values.push(value(depth + 1));
          space();
          if (text[position] === end) break;
          if (text[position++] !== ',') throw new Error();
          space();
        }
      }
      position++;
      return character === '[' ? { kind: 'Array', values } : { kind: 'Object', entries };
    }
    for (const [token, node] of [
      ['null', nullNode], ['true', { kind: 'Bool', value: true }],
      ['false', { kind: 'Bool', value: false }],
    ] as const) {
      if (text.startsWith(token, position)) {
        position += token.length;
        return node;
      }
    }
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(position));
    if (match === null) throw new Error();
    const token = match[0];
    position += token.length;
    if (!/[.eE]/.test(token)) {
      const integer = BigInt(token);
      if (integer >= -(1n << 63n) && integer < (1n << 63n)) return { kind: 'Int64', value: integer };
      if (integer >= 0n && integer < (1n << 64n)) return { kind: 'UInt64', value: integer };
      return { kind: 'String', value: token };
    }
    const number = Number(token);
    if (!Number.isFinite(number)) throw new Error();
    return { kind: 'Double', value: number };
  };
  try {
    const result = value(0);
    space();
    return position === text.length ? result : undefined;
  } catch {
    return undefined;
  }
}

export function jsonText(node: JsonNode): string {
  switch (node.kind) {
    case 'Null': return 'null';
    case 'String': return JSON.stringify(node.value);
    case 'Bool': return String(node.value);
    case 'Int64':
    case 'UInt64': return String(node.value);
    case 'Double': return Object.is(node.value, -0) ? '-0' : String(node.value).replace('e+', 'e');
    case 'Array': return '[' + node.values.map(jsonText).join(',') + ']';
    case 'Object': return '{' + node.entries.map(([key, value]) => JSON.stringify(key) + ':' + jsonText(value)).join(',') + '}';
  }
}

function stringValue(node: JsonNode): string | typeof invalid {
  if (node.kind === 'Null') return invalid;
  return node.kind === 'String' ? node.value : jsonText(node);
}

function numberValue(node: JsonNode, booleanAllowed: boolean): number | bigint | typeof invalid {
  if (node.kind === 'Int64' || node.kind === 'UInt64' || node.kind === 'Double') return node.value;
  if (node.kind === 'Bool') return booleanAllowed ? Number(node.value) : invalid;
  if (node.kind !== 'String' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(node.value)) return invalid;
  if (/^[+-]?\d+$/.test(node.value)) {
    try { return BigInt(node.value); } catch { return invalid; }
  }
  const number = Number(node.value);
  return Number.isFinite(number) ? number : invalid;
}

function convertNumber(node: JsonNode, type: DataType, booleanAllowed: boolean): ColumnValue | typeof invalid {
  const value = numberValue(node, booleanAllowed);
  if (value === invalid) return invalid;
  if (type === 'Float32' || type === 'Float64') {
    const number = Number(value);
    if (!Number.isFinite(number)) return invalid;
    return type === 'Float32' ? Math.fround(number) : number;
  }
  const match = /^(U?)Int(8|16|32|64|128|256|512)$/.exec(type);
  if (match === null) return invalid;
  const integer = typeof value === 'bigint' ? value : BigInt(Math.trunc(value));
  const width = BigInt(match[2]!);
  const unsigned = match[1] === 'U';
  const min = unsigned ? 0n : -(1n << (width - 1n));
  const max = unsigned ? (1n << width) - 1n : (1n << (width - 1n)) - 1n;
  if (integer < min || integer > max) return invalid;
  return width >= 64n ? integer : Number(integer);
}

function convert(node: JsonNode, type: DataType, inference: JsonInference): ColumnValue | typeof invalid {
  if (isLowCardinalityDataType(type)) return convert(node, lowCardinalityElementDataType(type), inference);
  if (isNullableDataType(type)) {
    return node.kind === 'Null' ? null : convert(node, type.slice(9, -1) as DataType, inference);
  }
  if (isArrayDataType(type)) {
    if (node.kind !== 'Array') return invalid;
    const elementType = arrayElementDataType(type);
    let valid = 0;
    const values = node.values.map((item) => {
      const result = convert(item, elementType, inference);
      if (result !== invalid) valid++;
      return result === invalid ? blankValueForType(elementType) : result;
    });
    return values.length !== 0 && valid === 0 ? invalid : values;
  }
  if (isTupleDataType(type)) {
    if (node.kind !== 'Array' && node.kind !== 'Object') return invalid;
    const fields = tupleFields(type);
    return fields.map((field, index) => {
      const item = node.kind === 'Array' ? node.values[index] :
        field.name === undefined ? node.entries[index]?.[1] : node.entries.find(([key]) => key === field.name)?.[1];
      const result = item === undefined ? invalid : convert(item, field.type, inference);
      return result === invalid ? blankValueForType(field.type) : result;
    });
  }
  if (isMapDataType(type)) {
    if (node.kind !== 'Object') return invalid;
    const [keyType, valueType] = mapKeyValueDataTypes(type);
    if (keyType !== 'String') return invalid;
    return node.entries.map(([key, item]) => {
      const result = convert(item, valueType, inference);
      return [key, result === invalid ? blankValueForType(valueType) : result];
    });
  }
  if (isJsonDataType(type)) {
    if (node.kind !== 'Object') return invalid;
    try { return normalizeValue(type, nodeValue(node)); } catch { return invalid; }
  }
  if (type === 'Dynamic') return dynamicNode(node, inference);
  if (isVariantDataType(type)) {
    if (node.kind === 'Null') return null;
    const variants = [...variantDataTypes(type)].sort((a, b) => Number(a === 'String') - Number(b === 'String'));
    for (const strict of [true, false]) {
      for (const variant of variants) {
        if (strict && ((node.kind === 'Double' && /^(?:U?Int)/.test(variant) && !Number.isInteger(node.value)) ||
            (variant === 'Bool' && node.kind !== 'Bool'))) continue;
        const result = convert(node, variant, inference);
        if (result !== invalid) return result === null ? null : new DynamicValue(variant, result);
      }
    }
    return invalid;
  }
  if (/^(?:U?Int(?:8|16|32|64|128|256|512)|Float32|Float64)$/.test(type)) return convertNumber(node, type, true);
  if (type === 'String') return stringValue(node);
  if (isFixedStringDataType(type)) {
    const value = stringValue(node);
    if (value === invalid) return invalid;
    try { return normalizeValue(type, value); } catch { return invalid; }
  }
  if (type === 'Bool') {
    const result = convertNumber(node, 'UInt8', true);
    return result === invalid ? invalid : Boolean(result);
  }
  if (node.kind === 'Null') return invalid;
  const base = baseDataType(type);
  if (['Date', 'Date32', 'UUID', 'IPv4', 'IPv6'].includes(base) && node.kind !== 'String') return invalid;
  if (base === 'Time' && node.kind === 'Double') return invalid;
  try {
    if (base === 'Enum8' || base === 'Enum16') {
      if (node.kind !== 'String' && node.kind !== 'Int64' && node.kind !== 'UInt64') return invalid;
      return enumCodeForValue(type, node.value);
    }
    let value = node.kind === 'String' || node.kind === 'Int64' || node.kind === 'UInt64' || node.kind === 'Double'
      ? node.value : undefined;
    if (base === 'Time' && typeof value === 'bigint') value = BigInt.asIntN(32, value);
    if (base === 'Time64' && typeof value === 'bigint') value = BigInt.asIntN(64, value);
    return value === undefined ? invalid : normalizeValue(type, value);
  } catch {
    return invalid;
  }
}

function nodeValue(node: JsonNode): unknown {
  switch (node.kind) {
    case 'Null': return null;
    case 'String':
    case 'Bool':
    case 'Int64':
    case 'UInt64':
    case 'Double': return node.value;
    case 'Array': {
      const result = node.values.map(nodeValue);
      node.values.forEach((item, index) => { if (item.kind === 'Double') markJsonFloatField(result, index); });
      return result;
    }
    case 'Object': {
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [key, value] of node.entries) {
        result[key] = nodeValue(value);
        if (value.kind === 'Double') markJsonFloatField(result, key);
        else markJsonFloatField(result, key, false);
      }
      return result;
    }
  }
}

function dynamicNode(node: JsonNode, inference: JsonInference): ColumnValue {
  if (node.kind === 'Null') return null;
  for (const type of inference.variants) {
    const value = dynamicAs(node, type, inference, true);
    if (value !== invalid) return new DynamicValue(type, value);
  }
  const type = inferredNodeType(node, inference);
  const value = dynamicAs(node, type, inference, false);
  if (value === invalid) return null;
  if (!inference.variants.includes(type)) {
    inference.variants.push(type);
    inference.variants.sort(compareDynamicTypes);
  }
  return new DynamicValue(type, value);
}

function nestedJsonType(inference?: JsonInference): string {
  const types = Math.floor((inference?.jsonMaxDynamicTypes ?? 32) / 2);
  const paths = Math.floor((inference?.jsonMaxDynamicPaths ?? 1024) / 4);
  const options = [
    ...(types === 32 ? [] : ['max_dynamic_types=' + types]),
    ...(paths === 1024 ? [] : ['max_dynamic_paths=' + paths]),
  ];
  return options.length === 0 ? 'JSON' : 'JSON(' + options.join(', ') + ')';
}

export function inferJsonDynamicValue(value: JsonValue, isFloat = false, inference?: JsonInference): ColumnValue {
  if (typeof value === 'boolean') return new DynamicValue('Bool', value);
  if (typeof value === 'bigint') {
    if (value >= -(1n << 63n) && value < (1n << 63n)) return new DynamicValue('Int64', value);
    if (value >= 0n && value < (1n << 64n)) return new DynamicValue('UInt64', value);
    return new DynamicValue('String', String(value));
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (isFloat || !Number.isInteger(value)) return new DynamicValue('Float64', value);
    if (Number.isSafeInteger(value)) return new DynamicValue('Int64', BigInt(value));
  }
  const node = parseJson(serializeJsonValue(value, true, isFloat));
  if (node === undefined || node.kind === 'Object') return null;
  const dynamic = dynamicNode(node, inference ?? {
    dates: true, datetimes: true, onlyDatetime64: false, numbersFromStrings: false, variants: [],
  });
  if (dynamic instanceof DynamicValue && dynamic.type.includes('JSON')) {
    return new DynamicValue(dynamic.type.replace(/\bJSON\b/g, nestedJsonType(inference)) as DataType,
      dynamic.value);
  }
  return dynamic;
}

export function jsonTypedDynamicValue(
  value: JsonValue, isFloat = false, type?: string, inference?: JsonInference,
): ColumnValue {
  if (type !== undefined && value !== null) return jsonDynamicValueForType(value, type, isFloat);
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return new DynamicValue('JSON', value);
  const dynamic = inferJsonDynamicValue(value, isFloat, inference);
  if (isDynamicValue(dynamic) && dynamic.type.includes('JSON(')) {
    return new DynamicValue(dynamic.type.replace(/\bJSON\([^)]*\)/g, 'JSON') as DataType, dynamic.value);
  }
  return dynamic;
}

export function inferJsonFieldType(value: JsonValue, isFloat: boolean, inference: JsonInference): string | undefined {
  if (typeof value === 'string') return inferredStringType(value, inference);
  if (Array.isArray(value)) {
    const node = parseJson(serializeJsonValue(value, true, isFloat));
    return node === undefined ? undefined : inferredNodeType(node, inference).replace(/\bJSON\b/g, nestedJsonType(inference));
  }
  const dynamic = inferJsonDynamicValue(value, isFloat, inference);
  return isDynamicValue(dynamic) ? dynamic.type : undefined;
}

export function jsonDynamicValueForType(value: JsonValue, type: string, isFloat = false): ColumnValue {
  if (!isDataType(type)) throw new Error('Unsupported JSON field type ' + type);
  const inference: JsonInference = { dates: true, datetimes: true, onlyDatetime64: false, numbersFromStrings: true, variants: [] };
  const convert = (item: JsonValue, itemType: DataType, float: boolean, parent?: object, key?: string | number): ColumnValue => {
    if (item === null) return null;
    if (itemType === 'String' && typeof item === 'string') return item;
    if (isNullableDataType(itemType)) return convert(item, itemType.slice(9, -1) as DataType, float, parent, key);
    if (isLowCardinalityDataType(itemType)) return convert(item, lowCardinalityElementDataType(itemType), float, parent, key);
    if (isJsonDataType(itemType)) return item;
    if (isArrayDataType(itemType) && Array.isArray(item)) {
      const element = arrayElementDataType(itemType);
      return item.map((child, index) => convert(child, element, false, item, index));
    }
    if (itemType === 'Dynamic') {
      const childType = parent === undefined || key === undefined ? undefined : jsonFieldType(parent, key);
      if (childType === undefined && typeof item === 'object' && !Array.isArray(item)) {
        return new DynamicValue('JSON(max_dynamic_types=16, max_dynamic_paths=256)', item);
      }
      return childType === undefined ? inferJsonDynamicValue(item, float, inference) : jsonDynamicValueForType(item, childType, float);
    }
    const node = parseJson(serializeJsonValue(item, true, float));
    const result = node === undefined ? invalid : dynamicAs(node, itemType, inference, false);
    if (result === invalid) throw new Error('Cannot convert JSON field to ' + itemType);
    return result;
  };
  return new DynamicValue(type, convert(value, type, isFloat));
}

function compareDynamicTypes(left: DataType, right: DataType): number {
  const priority = (type: DataType): readonly [number, number, number] => {
    if (isNullableDataType(type)) {
      const [depth, rank, nullable] = priority(type.slice(9, -1) as DataType);
      return [depth, rank, nullable + 1];
    }
    if (isArrayDataType(type)) {
      const [depth, rank, nullable] = priority(arrayElementDataType(type));
      return [depth + 1, rank + 100, nullable];
    }
    const ranks: Readonly<Record<string, number>> = {
      Bool: 40, Int64: 39, UInt64: 38, Float64: 37,
      Date: 36, DateTime: 35, 'DateTime64(9)': 34, String: 33,
    };
    return [0, ranks[type] ?? 0, 0];
  };
  const a = priority(left);
  const b = priority(right);
  return b[0] - a[0] || b[1] - a[1] || b[2] - a[2] || left.localeCompare(right, 'en');
}

function inferredNodeType(node: JsonNode, inference: JsonInference): DataType {
  if (node.kind === 'Null') return 'Nothing';
  if (node.kind === 'Object') return 'JSON';
  if (node.kind === 'String') return inferredStringType(node.value, inference);
  if (node.kind === 'Double') return 'Float64';
  if (node.kind !== 'Array') return node.kind;
  const element = unifiedNodeType(node.values, inference);
  return ('Array(' + element + ')') as DataType;
}

function unifiedNodeType(nodes: readonly JsonNode[], inference: JsonInference): DataType {
  const present = nodes.filter((node) => node.kind !== 'Null');
  if (present.length === 0) return 'Nullable(String)';
  let inferred = present.map((node) => inferredNodeType(node, inference));
  const isTemporal = (type: DataType): boolean => type === 'Date' || type === 'DateTime' || type === 'DateTime64(9)';
  if (inferred.some(isTemporal) && !inferred.every(isTemporal)) {
    inferred = inferred.map((type) => isTemporal(type) ? 'String' : type);
  }
  if (inference.numbersFromStrings && inferred.includes('String')) {
    inferred = inferred.map((type, index) => present[index]!.kind === 'String' &&
      ['Int64', 'UInt64', 'Float64'].includes(type) ? 'String' : type);
  }
  const types = [...new Set(inferred)];
  let type: DataType;
  if (types.length === 1) type = types[0]!;
  else if (types.every((item) => ['Bool', 'Int64', 'UInt64', 'Float64'].includes(item))) {
    if (types.includes('UInt64') && present.some((node) => node.kind === 'Int64' && node.value < 0n)) return 'Dynamic';
    type = types.includes('Float64') ? 'Float64' : types.includes('UInt64') ? 'UInt64' : 'Int64';
  } else if (types.every((item) => item === 'Date' || item === 'DateTime' || item === 'DateTime64(9)')) {
    type = types.includes('DateTime64(9)') ? 'DateTime64(9)' : 'DateTime';
  } else if (present.every((node) => node.kind === 'Array')) {
    const children = present.flatMap((node) => node.kind === 'Array' ? node.values : []);
    const nested = unifiedNodeType(children, inference);
    if (nested === 'Dynamic') return 'Dynamic';
    type = ('Array(' + nested + ')') as DataType;
  } else return 'Dynamic';
  if (type === 'JSON' && present.length === nodes.length) return type;
  return type === 'Dynamic' || isArrayDataType(type) ? type : ('Nullable(' + type + ')') as DataType;
}

function dateParts(value: string): number | undefined {
  const match = /^(\d{4})[-/:](\d{1,2})[-/:](\d{1,2})$/.exec(value);
  if (match === null || value.length < 8 || value.length > 10) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime() / 86_400_000;
}

function inferredStringType(value: string, inference: JsonInference): DataType {
  const days = dateParts(value);
  if (inference.dates && days !== undefined && days >= 0 && days <= 65535) return 'Date';
  const date = /^(\d{4})[-/:](\d{1,2})[-/:](\d{1,2})(?:$|[ T])/.exec(value);
  if (date !== null && (Number(date[2]) === 0 || Number(date[3]) === 0)) return 'String';
  if (inference.datetimes && value.length <= 50 && /\d/.test(value) &&
      !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) &&
      (/\d{4}[-/:]/.test(value) || /\d[-/:]\d{1,2}[-/:]\d{4}/.test(value) ||
        /[A-Za-z]{3,}/.test(value) && /\d{4}/.test(value))) {
    try {
      const ticks = parseDateTimeString(value, 9, 'best_effort', effectiveTimeZone() ?? 'UTC');
      if (typeof ticks === 'bigint') {
        if (!inference.onlyDatetime64 && !/\d:\d{2}:\d{2}\./.test(value) &&
            ticks >= 0n && ticks <= 4_294_967_295_999_999_999n) return 'DateTime';
        return 'DateTime64(9)';
      }
    } catch { /* The value remains a string when date parsing fails. */ }
  }
  if (inference.numbersFromStrings) {
    if (/^[+-]?\d+$/.test(value)) {
      const integer = BigInt(value);
      if (integer >= -(1n << 63n) && integer < (1n << 63n)) return 'Int64';
      if (integer >= 0n && integer < (1n << 64n)) return 'UInt64';
    } else if (/^[+-]?\d+\.\d+$/.test(value) && Number.isFinite(Number(value))) return 'Float64';
  }
  return 'String';
}

function dynamicAs(
  node: JsonNode, type: DataType, inference: JsonInference, strict: boolean,
): ColumnValue | typeof invalid {
  if (isNullableDataType(type)) {
    return node.kind === 'Null' ? null : dynamicAs(node, type.slice(9, -1) as DataType, inference, strict);
  }
  if (isArrayDataType(type)) {
    if (node.kind !== 'Array') return invalid;
    const nested = arrayElementDataType(type);
    let valid = 0;
    const values = node.values.map((item) => {
      if (item.kind === 'Null' && isArrayDataType(nested)) {
        valid++;
        return [];
      }
      const result = dynamicAs(item, nested, inference, strict);
      if (result !== invalid) valid++;
      return result === invalid ? blankValueForType(nested) : result;
    });
    return values.length !== 0 && valid === 0 ? invalid : values;
  }
  if (type === 'Dynamic') return dynamicNode(node, { ...inference, variants: [] });
  if (type === 'JSON') return node.kind === 'Object' ? normalizeValue('JSON', nodeValue(node)) : invalid;
  if (type === 'String') return node.kind === 'String' ? node.value : invalid;
  if (type === 'Bool') return node.kind === 'Bool' ? node.value : invalid;
  if (type === 'Date') {
    if (node.kind !== 'String') return invalid;
    const days = dateParts(node.value);
    if (days !== undefined) return Math.max(0, Math.min(65535, days));
    return /^\d{4}[-/:]\d{1,2}[-/:]\d{1,2}$/.test(node.value) ? 0 : invalid;
  }
  if (type === 'DateTime' || type === 'DateTime64(9)') {
    if (node.kind !== 'String') return invalid;
    try {
      return parseDateTimeString(node.value, type === 'DateTime' ? undefined : 9,
        'best_effort', effectiveTimeZone() ?? 'UTC');
    } catch { return invalid; }
  }
  if (strict && (node.kind === 'String' || node.kind === 'Bool' ||
      node.kind === 'Double' && type !== 'Float64' && type !== 'Float32')) return invalid;
  return convertNumber(node, type, !strict);
}

const regularNames = [
  'jsonhas', 'jsonkey', 'jsonlength', 'jsontype', 'isvalidjson',
  'jsonextract', 'jsonextractint', 'jsonextractuint', 'jsonextractfloat', 'jsonextractbool',
  'jsonextractstring', 'jsonextractraw', 'jsonextractarrayraw', 'jsonextractkeys',
  'jsonextractkeysandvalues', 'jsonextractkeysandvaluesraw',
] as const;
const names = new Set<string>([
  ...regularNames,
  ...regularNames.filter((name) => name.startsWith('jsonextract')).map((name) => name + 'caseinsensitive'),
  'jsonarraylength', 'json_array_length', 'jsonmergepatch',
  'simplejsonhas', 'simplejsonextractint', 'simplejsonextractuint', 'simplejsonextractfloat',
  'simplejsonextractbool', 'simplejsonextractstring', 'simplejsonextractraw',
]);
const visitAliases: Readonly<Record<string, string>> = {
  visitparamhas: 'simplejsonhas',
  visitparamextractint: 'simplejsonextractint',
  visitparamextractuint: 'simplejsonextractuint',
  visitparamextractfloat: 'simplejsonextractfloat',
  visitparamextractbool: 'simplejsonextractbool',
  visitparamextractstring: 'simplejsonextractstring',
  visitparamextractraw: 'simplejsonextractraw',
};
for (const alias of Object.keys(visitAliases)) names.add(alias);

export function isJsonExtractionFunction(name: string): boolean {
  return names.has(name);
}

function unwrap(type: DataType): DataType {
  if (isLowCardinalityDataType(type)) return unwrap(lowCardinalityElementDataType(type));
  return isNullableDataType(type) ? unwrap(type.slice(9, -1) as DataType) : type;
}

export function jsonExtractionType(
  name: string, types: readonly (DataType | undefined)[], resultTypeName?: string,
): DataType | undefined {
  name = visitAliases[name] ?? name;
  const source = types[0];
  if (name === 'jsonarraylength' || name === 'json_array_length') {
    return types.length === 1 && source !== undefined && unwrap(source) === 'String' ? 'Nullable(UInt64)' : undefined;
  }
  if (name === 'jsonmergepatch') {
    return types.length > 0 && types.every((type) => type !== undefined && unwrap(type) === 'String') ? 'String' : undefined;
  }
  if (source === undefined || (unwrap(source) !== 'String' && !isJsonDataType(unwrap(source)))) return undefined;
  const base = name.replace(/caseinsensitive$/, '');
  const typed = base === 'jsonextract' || base === 'jsonextractkeysandvalues';
  if (base === 'isvalidjson' ? types.length !== 1 : types.length < (typed ? 2 : 1)) return undefined;
  const path = types.slice(1, typed ? -1 : undefined);
  if (path.some((type) => type === undefined ||
      (unwrap(type) !== 'String' && !/^(?:U?Int(?:8|16|32|64))$/.test(unwrap(type))))) return undefined;
  if (isJsonDataType(unwrap(source)) && path.some((type) => type === undefined || unwrap(type) !== 'String')) return undefined;
  if (typed && (types.at(-1) === undefined || unwrap(types.at(-1)!) !== 'String' || resultTypeName === undefined)) return undefined;
  let result: DataType;
  if (typed) {
    const valueType = parseDataType(resultTypeName!);
    if (containsBFloat16Type(valueType)) throw new Error("JSONExtract doesn't support the return type schema: BFloat16");
    result = base === 'jsonextract' ? valueType : ('Array(Tuple(String, ' + valueType + '))') as DataType;
    if (!isDataType(result)) return undefined;
  } else {
    const resultTypes: Readonly<Record<string, DataType>> = {
      jsonhas: 'UInt8', isvalidjson: 'UInt8', jsonkey: 'String', jsonlength: 'UInt64',
      jsontype: jsonType, jsonextractint: 'Int64', jsonextractuint: 'UInt64',
      jsonextractfloat: 'Float64', jsonextractbool: 'UInt8', jsonextractstring: 'String',
      jsonextractraw: 'String', jsonextractarrayraw: 'Array(String)',
      jsonextractkeys: 'Array(String)', jsonextractkeysandvaluesraw: 'Array(Tuple(String, String))',
      simplejsonhas: 'UInt8', simplejsonextractint: 'Int64', simplejsonextractuint: 'UInt64',
      simplejsonextractfloat: 'Float64', simplejsonextractbool: 'UInt8',
      simplejsonextractstring: 'String', simplejsonextractraw: 'String',
    };
    if (base.startsWith('simplejson') && (types.length !== 2 || unwrap(source) !== 'String' ||
        types[1] === undefined || unwrap(types[1]) !== 'String')) return undefined;
    const found = resultTypes[base];
    if (found === undefined) return undefined;
    result = found;
  }
  if (types.some((type) => type !== undefined && (isNullableDataType(type) || type.startsWith('LowCardinality(Nullable(')))) {
    if (isArrayDataType(result) || isMapDataType(result)) return undefined;
    if (!isNullableDataType(result)) {
      const nullable = 'Nullable(' + result + ')';
      if (!isDataType(nullable)) return undefined;
      result = nullable;
    }
  }
  return result;
}

export function evaluateJsonExtraction(
  name: string, values: readonly unknown[], resultTypeName: string | undefined, inference: JsonInference,
  escapeDots = false,
): ColumnValue {
  name = visitAliases[name] ?? name;
  if (name.startsWith('simplejson')) return simpleJson(name, values);
  if (name === 'jsonarraylength' || name === 'json_array_length') {
    const node = typeof values[0] === 'string' ? parseJson(values[0]) : undefined;
    return node?.kind === 'Array' ? BigInt(node.values.length) : null;
  }
  if (name === 'jsonmergepatch') {
    let result: Extract<JsonNode, { kind: 'Object' }> | undefined;
    for (const value of values) {
      if (value === null) return null;
      const node = typeof value === 'string' ? parseJson(value) : undefined;
      if (node === undefined) throw new Error('Wrong JSON string to merge');
      if (node.kind !== 'Object') throw new Error('Wrong JSON string to merge. Expected JSON object');
      result = result === undefined ? node : mergeObjects(result, node);
    }
    return result === undefined ? '' : jsonText(result);
  }
  const insensitive = name.endsWith('caseinsensitive');
  const base = name.replace(/caseinsensitive$/, '');
  const input = values[0];
  if (values.some((value) => value === null)) return null;
  const native = typeof input === 'object' && input !== null && !(input instanceof Uint8Array);
  const text = typeof input === 'string' ? input : native ? nativeJsonText(input, escapeDots) : '';
  let node = parseJson(text);
  if (base === 'isvalidjson') return Number(node !== undefined && !native);
  if (native && node !== undefined) node = nativeJsonNode(node);
  const typed = base === 'jsonextract' || base === 'jsonextractkeysandvalues';
  const path = values.slice(1, typed ? -1 : undefined);
  if (native && path.length === 0) node = undefined;
  let lastKey = '';
  for (const part of path) {
    lastKey = '';
    if (node === undefined) break;
    if (typeof part === 'string') {
      if (node.kind !== 'Object') { node = undefined; break; }
      const key = insensitive ? asciiLower(part) : part;
      const entry = node.entries.find(([candidate]) => (insensitive ? asciiLower(candidate) : candidate) === key);
      node = entry?.[1];
      if (entry !== undefined) lastKey = entry[0];
    } else if (typeof part === 'number' || typeof part === 'bigint') {
      const index = BigInt(part);
      const length = node.kind === 'Array' ? node.values.length : node.kind === 'Object' ? node.entries.length : 0;
      const position = index > 0n ? index - 1n : index < 0n ? BigInt(length) + index : -1n;
      if (position < 0n || position >= BigInt(length)) { node = undefined; break; }
      if (node.kind === 'Array') node = node.values[Number(position)];
      else if (node.kind === 'Object') {
        const entry = node.entries[Number(position)]!;
        lastKey = entry[0];
        node = entry[1];
      } else node = undefined;
    } else node = undefined;
  }
  if (native) return extractNative(base, node, path.length !== 0, resultTypeName, inference);
  switch (base) {
    case 'jsonhas': return Number(node !== undefined);
    case 'jsonkey': return node === undefined ? '' : lastKey;
    case 'jsonlength': return BigInt(node?.kind === 'Array' ? node.values.length : node?.kind === 'Object' ? node.entries.length : 0);
    case 'jsontype': return typeCodes[node?.kind ?? 'Null'];
    case 'jsonextractraw': return node === undefined ? '' : jsonText(node);
    case 'jsonextractstring': {
      const value = node === undefined ? invalid : stringValue(node);
      return value === invalid ? '' : value;
    }
    case 'jsonextractbool':
      return node?.kind === 'Bool' ? Number(node.value) :
        node?.kind === 'Int64' || node?.kind === 'UInt64' ? Number(node.value !== 0n) : 0;
    case 'jsonextractint':
    case 'jsonextractuint':
    case 'jsonextractfloat': {
      const type = base === 'jsonextractint' ? 'Int64' : base === 'jsonextractuint' ? 'UInt64' : 'Float64';
      const result = node === undefined ? invalid : convertNumber(node, type, false);
      return result === invalid ? blankValueForType(type) : result;
    }
    case 'jsonextractarrayraw': return node?.kind === 'Array' ? node.values.map(jsonText) : [];
    case 'jsonextractkeys': return node?.kind === 'Object' ? node.entries.map(([key]) => key) : [];
    case 'jsonextractkeysandvaluesraw':
      return node?.kind === 'Object' ? node.entries.map(([key, value]) => [key, jsonText(value)]) : [];
    case 'jsonextractkeysandvalues': {
      const type = parseDataType(resultTypeName!);
      if (node?.kind !== 'Object') return [];
      const result: ColumnValue[] = [];
      for (const [key, item] of node.entries) {
        const value = convert(item, type, inference);
        if (value !== invalid) result.push([key, value]);
      }
      return result;
    }
    case 'jsonextract': {
      const type = parseDataType(resultTypeName!);
      const result = node === undefined ? invalid : convert(node, type, inference);
      return result === invalid ? blankValueForType(type) : result;
    }
    default: throw new Error('Unknown JSON extraction function ' + name);
  }
}

function nativeJsonNode(node: JsonNode, inArray = false): JsonNode | undefined {
  if (node.kind === 'Null') return inArray ? node : undefined;
  if (node.kind === 'Array') {
    return { kind: 'Array', values: node.values.map((item) => nativeJsonNode(item, true) ?? nullNode) };
  }
  if (node.kind !== 'Object') return node;
  const entries: [string, JsonNode][] = [];
  for (const [key, item] of node.entries) {
    const value = nativeJsonNode(item, inArray);
    if (value !== undefined && (value.kind !== 'Object' || value.entries.length !== 0 || inArray)) entries.push([key, value]);
  }
  entries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return entries.length === 0 && !inArray ? undefined : { kind: 'Object', entries };
}

function nativeNumber(node: JsonNode, type: DataType): ColumnValue | typeof invalid {
  if (node.kind === 'String' && !/^[+-]?\d+$/.test(node.value) && type !== 'Float64' && type !== 'Float32') return invalid;
  if (node.kind === 'Double' && !Number.isInteger(node.value) && type !== 'Float64' && type !== 'Float32') return invalid;
  return convertNumber(node, type, true);
}

function nativeBool(node: JsonNode): boolean | typeof invalid {
  if (node.kind === 'Bool') return node.value;
  if (node.kind === 'Int64' || node.kind === 'UInt64' || node.kind === 'Double') return node.value !== 0 && node.value !== 0n;
  if (node.kind === 'String') {
    if (node.value === 'true' || node.value === '1') return true;
    if (node.value === 'false' || node.value === '0') return false;
  }
  return invalid;
}

function extractNative(
  base: string, node: JsonNode | undefined, hasPath: boolean, typeName: string | undefined, inference: JsonInference,
): ColumnValue {
  if (base === 'jsonhas') return Number(node !== undefined);
  if (base === 'jsonextractraw') return node === undefined ? '' : jsonText(node);
  if (base === 'jsonextractkeys' || base === 'jsonextractarrayraw' ||
      base === 'jsonextractkeysandvaluesraw' || base === 'jsonextractkeysandvalues') {
    if (hasPath) throw new Error('JSON object extraction cannot cast to a nullable complex type');
    return [];
  }
  if (base === 'jsontype') {
    if (node?.kind === 'String') return typeCodes[node.value as JsonNode['kind']] ?? 0;
    if (node?.kind === 'Int64' || node?.kind === 'UInt64') {
      const code = Number(node.value);
      if (Object.values(typeCodes).includes(code)) return code;
      throw new Error('Unexpected value ' + code + ' in enum');
    }
    if (node?.kind === 'Double' || node?.kind === 'Bool') throw new Error('Cannot cast JSON value to Enum8');
    return 0;
  }
  const type = base === 'jsonkey' || base === 'jsonextractstring' ? 'String' :
    base === 'jsonlength' || base === 'jsonextractuint' ? 'UInt64' :
    base === 'jsonextractint' ? 'Int64' : base === 'jsonextractfloat' ? 'Float64' :
    base === 'jsonextractbool' ? 'Bool' : parseDataType(typeName!);
  if (hasPath && (isArrayDataType(type) || isMapDataType(type) || isTupleDataType(type) || isJsonDataType(type))) {
    throw new Error('JSON object extraction cannot cast to a nullable complex type');
  }
  if (node === undefined) return base === 'jsonextractbool' ? 0 : blankValueForType(type);
  const nullable = isNullableDataType(type);
  const target = nullable ? type.slice(9, -1) as DataType : type;
  let result: ColumnValue | typeof invalid;
  if (target === 'Bool') result = nativeBool(node);
  else if (target === 'String') result = stringValue(node);
  else if (/^(?:U?Int(?:8|16|32|64|128|256|512)|Float32|Float64)$/.test(target)) result = nativeNumber(node, target);
  else result = convert(node, target, inference);
  if (base === 'jsonextractbool') return result === invalid ? 0 : Number(result);
  return result === invalid ? blankValueForType(type) : result;
}

function mergeObjects(
  original: Extract<JsonNode, { kind: 'Object' }>, patch: Extract<JsonNode, { kind: 'Object' }>,
): Extract<JsonNode, { kind: 'Object' }> {
  const entries: [string, JsonNode][] = original.entries.map(([key, value]) => [key, value]);
  for (const [key, value] of patch.entries) {
    const index = entries.findIndex(([existing]) => existing === key);
    if (index < 0) entries.push([key, value]);
    else {
      const previous = entries[index]![1];
      entries[index] = [key, previous.kind === 'Object' && value.kind === 'Object' ? mergeObjects(previous, value) : value];
    }
  }
  return { kind: 'Object', entries };
}

function simpleJson(name: string, values: readonly unknown[]): ColumnValue {
  if (values.some((value) => value === null)) return null;
  if (typeof values[0] !== 'string' || typeof values[1] !== 'string') return null;
  const needle = '"' + values[1] + '":';
  const position = values[0].indexOf(needle);
  const tail = position < 0 ? '' : values[0].slice(position + needle.length);
  if (name === 'simplejsonhas') return Number(position >= 0);
  if (name === 'simplejsonextractraw') {
    let depth = 0;
    let quoted = false;
    for (let i = 0; i < tail.length; i++) {
      const character = tail[i]!;
      if (quoted) {
        if (character === '\\') i++;
        else if (character === '"') quoted = false;
      } else if (character === '"') quoted = true;
      else if (character === '[' || character === '{') depth++;
      else if (character === ']' || character === '}') {
        if (depth === 0) return tail.slice(0, i);
        depth--;
      } else if (character === ',' && depth === 0) return tail.slice(0, i);
    }
    return '';
  }
  if (name === 'simplejsonextractstring') {
    if (tail[0] !== '"') return '';
    for (let i = 1; i < tail.length; i++) {
      if (tail[i] === '\\') i++;
      else if (tail[i] === '"') {
        try { return JSON.parse(tail.slice(0, i + 1)) as string; } catch { return ''; }
      }
    }
    return '';
  }
  if (name === 'simplejsonextractbool') return Number(tail.startsWith('true'));
  const number = tail[0] === '"' ? tail.slice(1) : tail;
  if (name === 'simplejsonextractfloat') {
    const match = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(number);
    const value = match === null ? 0 : Number(match[0]);
    return Number.isFinite(value) ? value : 0;
  }
  const match = (name === 'simplejsonextractuint' ? /^\d+/ : /^-?\d+/).exec(number);
  const value = match === null ? 0n : BigInt(match[0]);
  const unsigned = name === 'simplejsonextractuint';
  const min = unsigned ? 0n : -(1n << 63n);
  const max = unsigned ? (1n << 64n) - 1n : (1n << 63n) - 1n;
  return value < min || value > max ? 0n : value;
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function nativeJsonText(value: unknown, escapeDots = false): string {
  const typed = (item: unknown, type: string): string => {
    if (item === null || item === undefined) return 'null';
    if (isDynamicValue(item)) return typed(item.value, item.type);
    if (!isDataType(type)) throw new Error('Unsupported JSON field type ' + type);
    if (isNullableDataType(type)) return typed(item, type.slice(9, -1));
    if (isLowCardinalityDataType(type)) return typed(item, lowCardinalityElementDataType(type));
    if (isJsonDataType(type)) return nativeJsonText(item, escapeDots);
    if (isArrayDataType(type) && Array.isArray(item)) {
      return '[' + item.map((child) => typed(child, arrayElementDataType(type))).join(',') + ']';
    }
    const base = baseDataType(type);
    if (base === 'Date' && typeof item === 'number') return JSON.stringify(dayNumberToDate(item));
    if (base === 'Date32' && typeof item === 'number') return JSON.stringify(dayNumberToDate32(item));
    if (base === 'DateTime' && typeof item === 'number') return JSON.stringify(secondNumberToDateTime(item, timeZoneOf(type)));
    if (base === 'DateTime64' && typeof item === 'bigint') {
      return JSON.stringify(formatDateTime64Value(item, dateTime64PrecisionOf(type) ?? 3, timeZoneOf(type)));
    }
    return serializeJsonValue(item as JsonValue, true, base === 'Float32' || base === 'Float64');
  };
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return serializeJsonValue(value as JsonValue, true);
  if (Array.isArray(value)) return '[' + value.map((item, index) => {
    const type = jsonFieldType(value, index);
    if (type !== undefined) return typed(item, type);
    return typeof item === 'object' && item !== null ? nativeJsonText(item, escapeDots) :
      serializeJsonValue(item, true, isJsonFloatField(value, index));
  }).join(',') + ']';
  const entries = jsonObjectPathEntries(value as JsonObject);
  return jsonObjectPathParts(entries, (key, entry) => {
    let text: string;
    if (entry.type !== undefined) {
      const dynamic = jsonDynamicValueForType(entry.value, entry.type, entry.isFloat);
      if (!isDynamicValue(dynamic)) throw new Error('Invalid JSON field type ' + entry.type);
      text = typed(dynamic.value, entry.type);
    } else {
      text = typeof entry.value === 'object' && entry.value !== null
        ? nativeJsonText(entry.value, escapeDots) : serializeJsonValue(entry.value, true, entry.isFloat);
    }
    return JSON.stringify(key) + ':' + text;
  }, escapeDots).join('');
}

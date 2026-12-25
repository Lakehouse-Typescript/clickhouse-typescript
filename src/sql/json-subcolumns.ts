import {
  arrayElementDataType, isArrayDataType, isDataType, isJsonDataType, isMapDataType, isTupleDataType, isVariantDataType, jsonPathDataType,
  type DataType,
} from '../storage/types.js';
import { parseJsonDataTypeOptions } from '../storage/json-data.js';
import { memoizeByText } from '../storage/memoize.js';
import { jsonTypeWith } from './parser.js';

/** What a query names after a JSON column. The names in it stand as the parser writes them, in backquotes. */
export type JsonSubcolumn =
  /** `json.a.b`: the value at a path. */
  | { readonly kind: 'value'; readonly path: string }
  /** `json.^a.b`: everything below a path. */
  | { readonly kind: 'object'; readonly path: string }
  /** `json.a.:Int64` and `json.a[]`: the value at a path if it has this type, with what is named inside of it. */
  | { readonly kind: 'typed'; readonly path: string; readonly type: string; readonly rest: string };

const unquote = (text: string): string => text.replace(/\\(.)/gs, '$1');

export const parseJsonSubcolumn = memoizeByText((name: string): JsonSubcolumn => {
  const object = /^\^`((?:[^`\\]|\\.)*)`(?:\.(.*))?$/s.exec(name);
  if (object !== null) return { kind: 'object', path: [unquote(object[1]!), ...object[2] === undefined ? [] : [object[2]]].join('.') };
  const typed = /^(.*?)\.:`((?:[^`\\]|\\.)*)`(?:\.(.*))?$/s.exec(name);
  if (typed !== null) return { kind: 'typed', path: typed[1]!, type: unquote(typed[2]!), rest: typed[3] ?? '' };
  return { kind: 'value', path: name };
});

/** The place where the column name and path end and a type or the mark for an object begins. */
export function jsonSubcolumnMark(name: string): number {
  return name.search(/\.(?:\^|:)`/);
}

/** The type of the JSON objects in an array inside of a JSON value. */
export const nestedJsonType = memoizeByText((type: string): DataType => {
  const { maxDynamicTypes, maxDynamicPaths } = parseJsonDataTypeOptions(type)!;
  return `JSON(max_dynamic_types=${Math.floor(maxDynamicTypes / 2)}, max_dynamic_paths=${Math.floor(maxDynamicPaths / 4)})` as DataType;
});

/** The type of everything below a path. It keeps the types given for the paths inside. */
function objectType(type: string, path: string): DataType {
  const options = parseJsonDataTypeOptions(type)!;
  return jsonTypeWith({ ...options, typedPaths: options.typedPaths.filter((hint) => hint.path.startsWith(`${path}.`))
    .map((hint) => ({ ...hint, path: hint.path.slice(path.length + 1) })) });
}

const cannotBeNullable = (type: DataType): boolean =>
  isArrayDataType(type) || isMapDataType(type) || isTupleDataType(type) || isVariantDataType(type) || isJsonDataType(type) || type === 'Dynamic' ||
  type.startsWith('Nullable(') || type.startsWith('LowCardinality(');

/** The type that a query asks for in `json.a.:Type`. */
export function requestedJsonType(jsonType: DataType, text: string): DataType | undefined {
  const type = text.replace(/\bJSON\b(?!\()/g, () => nestedJsonType(jsonType));
  return isDataType(type) ? type : undefined;
}

/** The type of a subcolumn, or `undefined` if the JSON type cannot have it. */
export function jsonSubcolumnType(jsonType: DataType, name: string): DataType | undefined {
  const subcolumn = parseJsonSubcolumn(name);
  if (subcolumn.kind === 'object') return objectType(jsonType, subcolumn.path);
  const declared = jsonPathDataType(jsonType, subcolumn.path);
  if (subcolumn.kind === 'value') return declared ?? 'Dynamic';
  const type = requestedJsonType(jsonType, subcolumn.type);
  if (type === undefined || declared !== undefined && declared !== type) return undefined;
  if (subcolumn.rest === '') return declared !== undefined || cannotBeNullable(type) ? type : `Nullable(${type})` as DataType;
  return insideArrays(type, (element) => isJsonDataType(element) ? jsonSubcolumnType(element, subcolumn.rest) : undefined);
}

function insideArrays(type: DataType, inner: (element: DataType) => DataType | undefined): DataType | undefined {
  if (!isArrayDataType(type)) return inner(type);
  const element = insideArrays(arrayElementDataType(type), inner);
  return element === undefined ? undefined : `Array(${element})` as DataType;
}

/** Whether a value of one type is what a query asks for with the other one; limits of JSON types do not matter. */
export function isRequestedJsonType(actual: string, requested: string): boolean {
  return actual === requested || withoutJsonLimits(actual) === withoutJsonLimits(requested);
}

const withoutJsonLimits = memoizeByText((type: string): string => type.replace(/JSON\(max_dynamic_types=\d+, max_dynamic_paths=\d+\)/g, 'JSON'));

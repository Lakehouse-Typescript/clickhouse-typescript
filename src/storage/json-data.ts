import { ClickHouseError } from '../error-definitions.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { DateTimeInputMode } from './date-time-conversion.js';
import { memoizeByText } from './memoize.js';

// Results of functions that queries call for every row with the same few types and names.
const parseJsonDataTypeOptionsCache = memoizeByText((type: string) => computeParseJsonDataTypeOptions(type));

export type JsonValue =
  | string
  | number
  | bigint
  | boolean
  | null
  | readonly JsonValue[]
  | JsonObject;

export interface JsonObject {
  readonly [key: string]: JsonValue;
}

const jsonFloatFields = new WeakMap<object, Set<string>>();
const jsonFieldTypes = new WeakMap<object, Map<string, string>>();
const jsonObjectKeys = new WeakMap<object, Set<string>>();
const jsonObjectScalars = new WeakMap<object, JsonValue>();
export type JsonPathLayout = true | ReadonlySet<string>;
const jsonPathLayouts = new WeakMap<object, JsonPathLayout>();
const normalizedJsonTypes = new WeakMap<object, string>();
interface JsonInputEntry {
  readonly key: string;
  readonly value: unknown;
  readonly isFloat?: boolean;
  readonly type?: string;
}
const jsonInputEntries = new WeakMap<object, readonly JsonInputEntry[]>();
type JsonFieldInference = (value: JsonValue, isFloat: boolean, options: JsonDataTypeOptions) => string | undefined;
interface JsonInputOptions {
  readonly escapeDots: boolean;
  readonly skipDuplicates: boolean;
  readonly allowLiteralAndNested: boolean;
  readonly skipInvalidTypedPaths?: boolean;
  readonly dateTimeInputFormat?: DateTimeInputMode;
  readonly maxDepth?: number;
}
const jsonFieldInference = new AsyncLocalStorage<{ readonly infer: JsonFieldInference; readonly options: JsonInputOptions }>();

export function withJsonFieldInference<T>(infer: JsonFieldInference, options: JsonInputOptions, action: () => T): T {
  return jsonFieldInference.run({ infer, options }, action);
}

export function rememberJsonInputEntries(value: object, entries: readonly JsonInputEntry[]): void {
  jsonInputEntries.set(value, entries);
}

function rememberJsonObjectKey(value: object, key: string): void {
  let keys = jsonObjectKeys.get(value);
  if (keys === undefined) {
    keys = new Set(Object.keys(value));
    jsonObjectKeys.set(value, keys);
  }
  keys.add(key);
}

export function orderedJsonObjectEntries(value: JsonObject): Array<[string, JsonValue]> {
  const keys = jsonObjectKeys.get(value);
  if (keys === undefined) return Object.entries(value);
  const entries: Array<[string, JsonValue]> = [];
  for (const key of keys) if (Object.hasOwn(value, key)) entries.push([key, value[key]!]);
  for (const [key, item] of Object.entries(value)) if (!keys.has(key)) entries.push([key, item]);
  return entries;
}

export function jsonObjectScalar(value: unknown): JsonValue | undefined {
  return typeof value === 'object' && value !== null ? jsonObjectScalars.get(value) : undefined;
}

export function jsonPathLayout(value: unknown): JsonPathLayout | undefined {
  return typeof value === 'object' && value !== null ? jsonPathLayouts.get(value) : undefined;
}

export function setJsonPathLayout(value: object, layout: JsonPathLayout): void {
  jsonPathLayouts.set(value, layout);
}

export function isNormalizedJsonValue(value: unknown, type: string): value is JsonObject {
  return typeof value === 'object' && value !== null && normalizedJsonTypes.get(value) === type;
}

export function markNormalizedJsonValue(value: JsonObject, type: string): JsonObject {
  normalizedJsonTypes.set(value, type);
  return value;
}

function setJsonObjectScalar(value: object, scalar: JsonValue): void {
  jsonObjectScalars.set(value, scalar);
}

export function jsonDisplayKey(key: string, escapeDots: boolean): string {
  return escapeDots ? key.replaceAll('%2E', '.') : key;
}

export interface JsonPathEntry {
  readonly segments: readonly string[];
  readonly path: string;
  readonly value: JsonValue;
  readonly isFloat: boolean;
  readonly type: string | undefined;
}

export function jsonObjectPathEntries(
  root: JsonObject, isTyped?: (path: string) => boolean, sort = true,
): JsonPathEntry[] {
  const result: JsonPathEntry[] = [];
  const visit = (object: JsonObject, prefix: readonly string[]): void => {
    for (const [key, value] of orderedJsonObjectEntries(object)) {
      const segments = [...prefix, key];
      const path = segments.join('.');
      const isFloat = isJsonFloatField(object, key);
      const type = jsonFieldType(object, key);
      const scalar = jsonObjectScalar(value);
      if (scalar !== undefined) result.push({ segments, path, value: scalar, isFloat, type });
      if (isJsonObject(value)) {
        if (scalar === undefined && isTyped?.(path)) result.push({ segments, path, value, isFloat, type });
        else visit(value, segments);
      } else if (value !== null || isTyped?.(path)) {
        result.push({ segments, path, value, isFloat, type });
      }
    }
  };
  visit(root, []);
  return sort ? result.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path))) : result;
}

export function jsonDynamicPathCandidates(value: JsonObject, options: JsonDataTypeOptions): string[] {
  const typed = new Set(options.typedPaths.map((hint) => hint.path));
  return jsonObjectPathEntries(value, (path) => typed.has(path), false)
    .filter((entry) => !typed.has(entry.path) && entry.value !== null).map((entry) => entry.path);
}

export function assignJsonPathLayouts(
  columns: readonly { readonly name: string; readonly type: string }[],
  rows: readonly Readonly<Record<string, unknown>>[],
  byFrequency = false,
  preserveDynamicPaths = false,
): void {
  for (const column of columns) {
    const type = column.type.startsWith('Nullable(') ? column.type.slice(9, -1) : column.type;
    const options = parseJsonDataTypeOptions(type);
    if (options === undefined) continue;
    const values = rows.map((row) => row[column.name]).filter(isJsonObject);
    if (values.length === 0) continue;
    const counts = new Map<string, number>();
    const candidates = values.map((value) => {
      let paths = jsonDynamicPathCandidates(value, options);
      const layout = jsonPathLayout(value);
      if (preserveDynamicPaths && layout !== undefined && layout !== true) {
        paths = [...paths.filter((path) => layout.has(path)), ...paths.filter((path) => !layout.has(path))];
      }
      for (const path of paths) counts.set(path, (counts.get(path) ?? 0) + 1);
      return paths;
    });
    const paths = [...counts.keys()];
    if (byFrequency && paths.length > options.maxDynamicPaths) {
      paths.sort((left, right) => counts.get(right)! - counts.get(left)! || Buffer.compare(Buffer.from(left), Buffer.from(right)));
    }
    const selected = new Set(paths.slice(0, options.maxDynamicPaths));
    values.forEach((value, index) => {
      const rowPaths = candidates[index]!;
      const dynamic = rowPaths.filter((path) => selected.has(path));
      setJsonPathLayout(value, dynamic.length === rowPaths.length ? true : new Set(dynamic));
    });
  }
}

export function jsonObjectPathParts<T>(
  entries: readonly JsonPathEntry[], field: (key: string, entry: JsonPathEntry) => T, escapeDots: boolean,
  openField: (key: string) => string | T = (key) => JSON.stringify(key) + ':{',
): Array<string | T> {
  const parts: Array<string | T> = ['{'];
  const open: string[] = [];
  const hasField = [false];
  const separator = (): void => {
    const depth = open.length;
    if (hasField[depth]) parts.push(',');
    hasField[depth] = true;
  };
  for (const entry of entries) {
    const parents = entry.segments.slice(0, -1);
    let common = 0;
    while (common < open.length && common < parents.length && open[common] === parents[common]) common++;
    while (open.length > common) {
      parts.push('}');
      open.pop();
      hasField.pop();
    }
    for (const parent of parents.slice(common)) {
      separator();
      parts.push(openField(jsonDisplayKey(parent, escapeDots)));
      open.push(parent);
      hasField.push(false);
    }
    separator();
    parts.push(field(jsonDisplayKey(entry.segments.at(-1)!, escapeDots), entry));
  }
  while (open.length > 0) {
    parts.push('}');
    open.pop();
  }
  parts.push('}');
  return parts;
}

export function jsonFieldType(parent: object, key: string | number): string | undefined {
  return jsonFieldTypes.get(parent)?.get(String(key));
}

export function setJsonFieldType(parent: object, key: string | number, type: string | undefined): void {
  let fields = jsonFieldTypes.get(parent);
  if (type === undefined) {
    fields?.delete(String(key));
    return;
  }
  if (fields === undefined) {
    fields = new Map();
    jsonFieldTypes.set(parent, fields);
  }
  fields.set(String(key), type);
}

export function isJsonFloatField(parent: object, key: string | number): boolean {
  return jsonFloatFields.get(parent)?.has(String(key)) ?? false;
}

export function markJsonFloatField(parent: object, key: string | number, isFloat = true): void {
  const name = String(key);
  let fields = jsonFloatFields.get(parent);
  if (!isFloat) {
    fields?.delete(name);
    return;
  }
  if (fields === undefined) {
    fields = new Set();
    jsonFloatFields.set(parent, fields);
  }
  fields.add(name);
}

export interface JsonPathTypeHint {
  readonly path: string;
  readonly type: string;
  readonly shared: boolean;
}

export interface JsonDataTypeOptions {
  readonly maxDynamicPaths: number;
  readonly maxDynamicTypes: number;
  readonly typedPaths: readonly JsonPathTypeHint[];
  readonly skippedPaths: readonly string[];
  readonly skippedPathRegexps: readonly string[];
}

export const DEFAULT_JSON_DATA_TYPE_OPTIONS: JsonDataTypeOptions = {
  maxDynamicPaths: 1024,
  maxDynamicTypes: 32,
  typedPaths: [],
  skippedPaths: [],
  skippedPathRegexps: [],
};

export function parseJsonDataTypeOptions(type: string): JsonDataTypeOptions | undefined {
  return parseJsonDataTypeOptionsCache(type);
}

function computeParseJsonDataTypeOptions(type: string): JsonDataTypeOptions | undefined {
  if (type === 'JSON') return DEFAULT_JSON_DATA_TYPE_OPTIONS;
  const match = /^JSON\(([\s\S]*)\)$/.exec(type);
  if (match === null) return undefined;
  const arguments_ = splitArguments(match[1] ?? '');
  if (arguments_ === undefined) return undefined;
  if (arguments_.length === 0) return DEFAULT_JSON_DATA_TYPE_OPTIONS;

  let maxDynamicPaths = DEFAULT_JSON_DATA_TYPE_OPTIONS.maxDynamicPaths;
  let maxDynamicTypes = DEFAULT_JSON_DATA_TYPE_OPTIONS.maxDynamicTypes;
  let pathsSettingSeen = false;
  let typesSettingSeen = false;
  const typedPaths: JsonPathTypeHint[] = [];
  const skippedPaths: string[] = [];
  const skippedPathRegexps: string[] = [];
  const seenPaths = new Set<string>();

  for (const argument of arguments_) {
    const setting = /^(max_dynamic_paths|max_dynamic_types)\s*=\s*(\d+)$/i.exec(argument);
    if (setting !== null) {
      const value = Number(setting[2]);
      if (!Number.isSafeInteger(value)) return undefined;
      if (setting[1]?.toLowerCase() === 'max_dynamic_paths') {
        if (pathsSettingSeen || value < 0 || value > 10000) return undefined;
        pathsSettingSeen = true;
        maxDynamicPaths = value;
      } else {
        if (typesSettingSeen || value < 0 || value > 254) return undefined;
        typesSettingSeen = true;
        maxDynamicTypes = value;
      }
      continue;
    }

    const skipRegexp = /^SKIP\s+REGEXP\s+([\s\S]+)$/i.exec(argument);
    if (skipRegexp !== null) {
      const pattern = parseSqlString(skipRegexp[1]?.trim() ?? '');
      if (pattern === undefined) return undefined;
      try {
        new RegExp(`^(?:${pattern})$`);
      } catch {
        return undefined;
      }
      skippedPathRegexps.push(pattern);
      continue;
    }

    const skipPath = /^SKIP\s+([\s\S]+)$/i.exec(argument);
    if (skipPath !== null) {
      const parsed = parsePathPrefix(skipPath[1] ?? '');
      if (parsed === undefined || parsed.rest !== '') return undefined;
      if (seenPaths.has(`skip:${parsed.path}`)) return undefined;
      seenPaths.add(`skip:${parsed.path}`);
      skippedPaths.push(parsed.path);
      continue;
    }

    const shared = /^SHARED\s+([\s\S]+)$/i.exec(argument);
    const pathAndType = parsePathPrefix(shared?.[1] ?? argument);
    if (pathAndType === undefined || pathAndType.rest === '') return undefined;
    const pathType = pathAndType.rest;
    if (!isTypeText(pathType) || seenPaths.has(`type:${pathAndType.path}`)) return undefined;
    seenPaths.add(`type:${pathAndType.path}`);
    typedPaths.push({ path: pathAndType.path, type: pathType, shared: shared !== null });
  }

  return {
    maxDynamicPaths,
    maxDynamicTypes,
    typedPaths,
    skippedPaths,
    skippedPathRegexps,
  };
}

export function isJsonDataType(type: string): boolean {
  return parseJsonDataTypeOptions(type) !== undefined;
}

export function jsonDataTypePathType(type: string, path: string): string | undefined {
  return parseJsonDataTypeOptions(type)?.typedPaths.find((hint) => hint.path === path)?.type;
}

export function jsonPathValue(value: unknown, path: string): unknown {
  const node = jsonPathNode(value, path);
  return jsonObjectScalar(node) ?? node;
}

export function jsonPathNode(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined;
    current = Object.hasOwn(current, segment) ? (current as Record<string, unknown>)[segment] : undefined;
  }
  return current;
}

export function setJsonPathValue(
  root: JsonObject, path: string, value: JsonValue, isFloat = false, type?: string,
  duplicates: 'error' | 'skip' | 'replace' = 'replace',
): void {
  const segments = path.split('.');
  let current = root as Record<string, JsonValue>;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (!isJsonObject(next)) {
      const child = Object.create(null) as JsonObject;
      if (next !== undefined && next !== null) setJsonObjectScalar(child, next);
      rememberJsonObjectKey(current, segment);
      current[segment] = child;
    }
    current = current[segment] as Record<string, JsonValue>;
  }
  const key = segments.at(-1)!;
  rememberJsonObjectKey(current, key);
  const previous = current[key];
  const previousScalar = isJsonObject(previous) ? jsonObjectScalar(previous) : previous;
  if (previousScalar !== undefined && previousScalar !== null && value !== null && duplicates !== 'replace') {
    if (duplicates === 'skip') return;
    throw new Error(`Duplicate path found during parsing JSON object: ${path}`);
  }
  if (isJsonObject(previous) && !isJsonObject(value)) {
    if (value === null) return;
    setJsonObjectScalar(previous, value);
  } else {
    current[key] = value;
    if (isJsonObject(value) && previousScalar !== undefined && previousScalar !== null) {
      setJsonObjectScalar(value, previousScalar);
    }
  }
  markJsonFloatField(current, key, isFloat);
  setJsonFieldType(current, key, type);
}

function expandJsonPaths(
  root: JsonObject, options: JsonInputOptions, visitPath?: (path: string, value: unknown) => void,
): JsonObject {
  const result = Object.create(null) as JsonObject;
  const duplicates = options.skipDuplicates ? 'skip' : 'error';
  const nested = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) {
      const array = value.map(nested);
      value.forEach((_, index) => {
        markJsonFloatField(array, index, isJsonFloatField(value, index));
        setJsonFieldType(array, index, jsonFieldType(value, index));
      });
      return array;
    }
    return isJsonObject(value) ? expandJsonPaths(value, options) : value;
  };
  const visit = (object: JsonObject, prefix: readonly string[]): void => {
    const entries: readonly JsonInputEntry[] = jsonInputEntries.get(object) ??
      orderedJsonObjectEntries(object).map(([key, value]) => ({ key, value }));
    const seen = new Map<string, number>();
    for (const entry of entries) {
      const { key, value } = entry;
      const segments = [...prefix, ...(options.escapeDots ? [key.replaceAll('.', '%2E')] : key.split('.'))];
      const path = segments.join('.');
      const kind = isJsonObject(value) ? 2 : 1;
      const previousKinds = seen.get(key) ?? 0;
      if (previousKinds !== 0 && (!options.allowLiteralAndNested || (previousKinds & kind) !== 0)) {
        if (options.skipDuplicates) continue;
        throw new Error(`Duplicate path found during parsing JSON object: ${path}`);
      }
      seen.set(key, previousKinds | kind);
      visitPath?.(path, value);
      const isFloat = entry.isFloat ?? isJsonFloatField(object, key);
      const type = entry.type ?? jsonFieldType(object, key);
      if (isJsonObject(value)) {
        const scalar = jsonObjectScalar(value);
        if (scalar !== undefined) setJsonPathValue(result, path, nested(scalar), isFloat, type, duplicates);
        visit(value, segments);
      } else if (value !== null && value !== undefined) {
        setJsonPathValue(result, path, nested(value as JsonValue), isFloat, type, duplicates);
      }
    }
  };
  visit(root, []);
  return result;
}

export function normalizeJsonValue(
  value: unknown,
  type: string,
  normalizeTypedPath: (type: string, value: unknown, fromJsonText: boolean, dateTimeMode: DateTimeInputMode) => unknown,
): JsonObject {
  if (isNormalizedJsonValue(value, type)) return value;
  const document = typeof value === 'string' ? parseJsonDocument(value) : value;
  const fromJsonText = typeof value === 'string' ||
    typeof value === 'object' && value !== null && jsonInputEntries.has(value);
  const options = parseJsonDataTypeOptions(type);
  if (options === undefined) throw new Error(`Invalid JSON data type ${type}`);
  const input = normalizeJsonObject(document, '$');
  const context = jsonFieldInference.getStore();
  const dateTimeMode = context?.options.dateTimeInputFormat ?? 'best_effort';
  const typedInputs = new Map(options.typedPaths
    .filter((hint) => hint.type !== 'Dynamic' && !/^JSON(?:\(|$)/.test(hint.type))
    .map((hint) => [hint.path, hint.type]));
  const pathInputs = new Map<string, unknown>();
  // Scalar types read the literal when a key also contains a nested object.
  const mixedScalarPaths = new Set<string>();
  const normalized = expandJsonPaths(input, context?.options ?? {
    escapeDots: false, skipDuplicates: false, allowLiteralAndNested: true,
  }, (path, item) => {
    const type = typedInputs.get(path);
    if (type === undefined) return;
    if (!pathInputs.has(path)) {
      pathInputs.set(path, item);
    } else if (!/^(?:(?:Nullable|LowCardinality)\()*(?:Tuple|Map)\(/.test(type) &&
        isJsonObject(pathInputs.get(path)) !== isJsonObject(item)) {
      mixedScalarPaths.add(path);
      if (isJsonObject(pathInputs.get(path))) pathInputs.set(path, item);
    }
  });
  for (const hint of options.typedPaths) {
    const segments = hint.path.split('.');
    const originalParent = segments.length === 1 ? normalized : jsonPathNode(normalized, segments.slice(0, -1).join('.'));
    const dynamicFloat = hint.type === 'Dynamic' && isJsonObject(originalParent) && isJsonFloatField(originalParent, segments.at(-1)!);
    const dynamicType = hint.type === 'Dynamic' && isJsonObject(originalParent) ? jsonFieldType(originalParent, segments.at(-1)!) : undefined;
    const current = jsonPathValue(normalized, hint.path);
    const inputValue = pathInputs.has(hint.path) ? pathInputs.get(hint.path) : current;
    let converted: unknown;
    let skipped = false;
    try {
      converted = normalizeTypedPath(hint.type, inputValue, fromJsonText, dateTimeMode);
    } catch (error) {
      if (context?.options.skipInvalidTypedPaths !== true) throw error;
      converted = normalizeTypedPath(hint.type, undefined, false, dateTimeMode);
      skipped = true;
    }
    const pathValue = converted instanceof Uint8Array
      ? Buffer.from(converted).toString('utf8')
      : normalizeJsonValueAt(converted, hint.path);
    if (!mixedScalarPaths.has(hint.path) && (skipped || (
      (/^(?:Array|Tuple|Map)\(/.test(hint.type) || typeof pathValue !== 'object') && isJsonObject(current) &&
      !options.typedPaths.some((other) => other.path.startsWith(hint.path + '.'))
    ))) {
      const parent = segments.length === 1 ? normalized : jsonPathNode(normalized, segments.slice(0, -1).join('.'));
      if (isJsonObject(parent)) delete (parent as Record<string, JsonValue>)[segments.at(-1)!];
    }
    setJsonPathValue(normalized, hint.path, pathValue, dynamicFloat, dynamicType);
    const parent = segments.length === 1 ? normalized : jsonPathNode(normalized, segments.slice(0, -1).join('.'));
    if (isJsonObject(parent)) {
      const scalarType = hint.type.replace(/^(?:Nullable|LowCardinality)\((.*)\)$/, '$1');
      markJsonFloatField(parent, segments.at(-1)!, dynamicFloat || scalarType === 'Float32' || scalarType === 'Float64');
      if (hint.type !== 'Dynamic') setJsonFieldType(parent, segments.at(-1)!, undefined);
    }
  }
  removeSkippedPaths(normalized, options);
  const infer = context?.infer;
  if (infer !== undefined) inferJsonFields(normalized, '', new Set(options.typedPaths.map((hint) => hint.path)), infer, options);
  const layout = jsonPathLayout(document);
  if (layout !== undefined) setJsonPathLayout(normalized, layout);
  return markNormalizedJsonValue(normalized, type);
}

/** An array has no NULL: next to other arrays it is an empty one. */
function fillNullArrays(items: JsonValue[], type: string): void {
  if (!type.startsWith('Array(Array(')) return;
  const elementType = type.slice('Array('.length, -1);
  items.forEach((item, index) => {
    if (item === null) items[index] = [];
    else if (Array.isArray(item)) fillNullArrays(item, elementType);
  });
}

function inferJsonFields(
  value: JsonValue, path: string | undefined, typed: ReadonlySet<string>, infer: JsonFieldInference, options: JsonDataTypeOptions,
): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, item] of Array.isArray(value) ? Object.entries(value) : orderedJsonObjectEntries(value as JsonObject)) {
    const childPath = path === undefined || Array.isArray(value) ? undefined : path === '' ? key : path + '.' + key;
    if (childPath !== undefined && typed.has(childPath)) continue;
    const scalar = jsonObjectScalar(item) ?? item;
    if (scalar !== null && (typeof scalar !== 'object' || Array.isArray(scalar)) && jsonFieldType(value, key) === undefined &&
        (typeof scalar === 'string' || Array.isArray(scalar))) {
      const type = infer(scalar, isJsonFloatField(value, key), options);
      if (Array.isArray(scalar) && type !== undefined) fillNullArrays(scalar as JsonValue[], type);
      setJsonFieldType(value, key, type);
    }
    inferJsonFields(item, childPath, typed, infer, options);
  }
}

export function serializeStoredJson(value: JsonValue): string {
  const data = serializeJsonValue(value, true);
  const types: Array<readonly [readonly string[], string]> = [];
  const scalars: Array<readonly [readonly string[], string]> = [];
  const visit = (item: JsonValue, path: readonly string[]): void => {
    if (item === null || typeof item !== 'object') return;
    const scalar = jsonObjectScalar(item);
    if (scalar !== undefined) scalars.push([path, serializeJsonValue(scalar, true,
      path.length > 0 && isJsonFloatField(parentAtPath(value, path), path.at(-1)!))]);
    for (const [key, child] of Object.entries(item)) {
      const next = [...path, key];
      const type = jsonFieldType(item, key);
      if (type !== undefined) types.push([next, type]);
      visit(child, next);
    }
  };
  visit(value, []);
  const layout = jsonPathLayout(value);
  const dynamicPaths = layout !== undefined && layout !== true ? [...layout] : undefined;
  return types.length === 0 && scalars.length === 0 && dynamicPaths === undefined ? data :
    '\0json-v1:' + JSON.stringify([data, types, scalars, dynamicPaths]);
}

function parentAtPath(value: JsonValue, path: readonly string[]): object {
  let current: unknown = value;
  for (const key of path.slice(0, -1)) {
    if (current === null || typeof current !== 'object') throw new Error('Invalid stored JSON field path');
    current = (current as Record<string, unknown>)[key];
  }
  if (current === null || typeof current !== 'object') throw new Error('Invalid stored JSON field path');
  return current;
}

export function parseStoredJson(source: string): JsonObject {
  if (!source.startsWith('\0json-v1:')) {
    const value = parseJsonDocument(source);
    setJsonPathLayout(value, true);
    return value;
  }
  const decoded: unknown = JSON.parse(source.slice(9));
  if (!Array.isArray(decoded) || typeof decoded[0] !== 'string' || !Array.isArray(decoded[1])) {
    throw new Error('Invalid stored JSON data');
  }
  const value = parseJsonDocument(decoded[0]);
  const layout = decoded[3];
  if (layout !== undefined && layout !== null && (!Array.isArray(layout) || !layout.every((path) => typeof path === 'string'))) {
    throw new Error('Invalid stored JSON path layout');
  }
  setJsonPathLayout(value, Array.isArray(layout) ? new Set(layout as string[]) : true);
  if (decoded[2] !== undefined) {
    if (!Array.isArray(decoded[2])) throw new Error('Invalid stored JSON scalar paths');
    for (const entry of decoded[2] as unknown[]) {
      if (!Array.isArray(entry) || !Array.isArray(entry[0]) || entry[0].length === 0 ||
          !entry[0].every((part: unknown) => typeof part === 'string') || typeof entry[1] !== 'string') {
        throw new Error('Invalid stored JSON scalar path');
      }
      const path = entry[0] as string[];
      const parent = parentAtPath(value, path);
      const child = (parent as Record<string, unknown>)[path.at(-1)!];
      if (!isJsonObject(child)) throw new Error('Invalid stored JSON scalar value');
      const scalar = parseJsonDocument('{"value":' + entry[1] + '}').value;
      if (scalar === undefined) throw new Error('Invalid stored JSON scalar value');
      setJsonObjectScalar(child, scalar);
    }
  }
  for (const entry of decoded[1] as unknown[]) {
    if (!Array.isArray(entry) || !Array.isArray(entry[0]) || typeof entry[1] !== 'string' ||
        !entry[0].every((part: unknown) => typeof part === 'string') || entry[0].length === 0) {
      throw new Error('Invalid stored JSON field type');
    }
    const path = entry[0] as string[];
    let parent: unknown = value;
    for (const key of path.slice(0, -1)) {
      if (parent === null || typeof parent !== 'object') throw new Error('Invalid stored JSON field path');
      parent = (parent as Record<string, unknown>)[key];
    }
    if (parent === null || typeof parent !== 'object') throw new Error('Invalid stored JSON field path');
    setJsonFieldType(parent, path.at(-1)!, entry[1]);
  }
  return value;
}

export function serializeJsonValue(value: JsonValue, preserveNumberTypes = false, isFloat = false): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('JSON values must contain finite numbers');
    const text = JSON.stringify(value);
    if (preserveNumberTypes && isFloat) {
      if (Object.is(value, -0)) return '-0.0';
      if (!/[.eE]/.test(text)) return text + '.0';
    }
    return text;
  }
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return `[${value.map((item, index) =>
    serializeJsonValue(item, preserveNumberTypes, isJsonFloatField(value, index)),
  ).join(',')}]`;
  return `{${orderedJsonObjectEntries(value as JsonObject).map(([key, item]) =>
    `${JSON.stringify(key)}:${serializeJsonValue(item, preserveNumberTypes, isJsonFloatField(value, key))}`,
  ).join(',')}}`;
}

export function parseJsonDocument(source: string): JsonObject {
  const value = new LosslessJsonValueParser(source, jsonFieldInference.getStore()?.options.maxDepth ?? 1000).parse();
  return normalizeJsonObject(value, '$');
}

export function parseNativeJsonDocument(source: string): JsonObject {
  return expandJsonPaths(parseJsonDocument(source), { escapeDots: false, skipDuplicates: false, allowLiteralAndNested: true });
}

function normalizeJsonObject(value: unknown, path: string): JsonObject {
  const normalized = normalizeJsonValueAt(value, path);
  if (!isJsonObject(normalized)) {
    throw new ClickHouseError('INCORRECT_DATA', 'Cannot insert data into JSON column: Cannot read JSON object from JSON element: ' +
      serializeJsonValue(normalized));
  }
  return normalized;
}

function normalizeJsonValueAt(value: unknown, path: string): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`JSON number at ${path} must be finite`);
    return value;
  }
  if (isExactNumericLiteral(value)) {
    if (/^-?(?:0|[1-9]\d*)$/.test(value.text)) return BigInt(value.text);
    const number = Number(value.text);
    if (!Number.isFinite(number)) throw new Error(`JSON number at ${path} is outside the supported range`);
    return number;
  }
  const normalizeChild = (parent: object, key: string | number, item: unknown, childPath: string): JsonValue => {
    const normalized = normalizeJsonValueAt(item, childPath);
    if (isJsonFloatField(value as object, key) ||
        isExactNumericLiteral(item) && /[.eE]/.test(item.text)) markJsonFloatField(parent, key);
    setJsonFieldType(parent, key, jsonFieldType(value as object, key));
    return normalized;
  };
  if (Array.isArray(value)) {
    const output: JsonValue[] = [];
    value.forEach((item, index) => output.push(normalizeChild(output, index, item, `${path}[${index}]`)));
    return output;
  }
  if (isJsonObject(value)) {
    const output: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    const entries = jsonInputEntries.get(value);
    if (entries === undefined) {
      for (const [key, item] of orderedJsonObjectEntries(value)) {
        rememberJsonObjectKey(output, key);
        output[key] = normalizeChild(output, key, item, `${path}.${key}`);
      }
    } else {
      const normalizedEntries = entries.map((entry): JsonInputEntry => {
        const item = normalizeChild(output, entry.key, entry.value, `${path}.${entry.key}`);
        rememberJsonObjectKey(output, entry.key);
        output[entry.key] = item;
        return {
          key: entry.key, value: item,
          isFloat: entry.isFloat ?? (isJsonFloatField(value, entry.key) ||
            isExactNumericLiteral(entry.value) && /[.eE]/.test(entry.value.text)),
          ...(entry.type === undefined ? {} : { type: entry.type }),
        };
      });
      rememberJsonInputEntries(output, normalizedEntries);
    }
    const scalar = jsonObjectScalar(value);
    if (scalar !== undefined) setJsonObjectScalar(output, normalizeJsonValueAt(scalar, path));
    return output;
  }
  throw new Error(`Value at ${path} is not valid JSON`);
}

function removeSkippedPaths(root: JsonObject, options: JsonDataTypeOptions): void {
  const skipRegexps = options.skippedPathRegexps.map((pattern) => new RegExp(`^(?:${pattern})$`));
  const visit = (value: JsonValue, prefix: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${prefix}[${index}]`));
      return;
    }
    if (!isJsonObject(value)) return;
    for (const [key, item] of Object.entries(value)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      const explicitlySkipped = options.skippedPaths.some((skip) =>
        path === skip || path.startsWith(`${skip}.`),
      );
      const matchesRegexp = skipRegexps.some((regexp) => regexp.test(path));
      if (explicitlySkipped || matchesRegexp) {
        delete (value as Record<string, JsonValue>)[key];
      } else {
        visit(item, path);
      }
    }
  };
  visit(root, '');
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function isExactNumericLiteral(value: unknown): value is { readonly kind: 'exactNumericLiteral'; readonly text: string } {
  return isJsonObject(value) && value.kind === 'exactNumericLiteral' && typeof value.text === 'string';
}

function parsePathPrefix(source: string): { readonly path: string; readonly rest: string } | undefined {
  let position = 0;
  const segments: string[] = [];
  const skipSpaces = () => {
    while (/\s/.test(source[position] ?? '')) position += 1;
  };
  while (true) {
    skipSpaces();
    const quote = source[position];
    let segment = '';
    if (quote === '`' || quote === '"') {
      position += 1;
      let closed = false;
      while (position < source.length) {
        const character = source[position]!;
        if (character === '\\') {
          const escaped = source[position + 1];
          if (escaped === undefined) return undefined;
          if (escaped === 'x') {
            const hex = source.slice(position + 2, position + 4);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) return undefined;
            segment += String.fromCharCode(Number.parseInt(hex, 16));
            position += 4;
            continue;
          }
          const escapes: Readonly<Record<string, string>> = {
            '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', N: '', r: '\r', t: '\t', v: '\v',
            '\\': '\\', '`': '`', '"': '"', "'": "'",
          };
          segment += escapes[escaped] ?? '\\' + escaped;
          position += 2;
          continue;
        }
        if (character === quote) {
          if (source[position + 1] === quote) {
            segment += quote;
            position += 2;
            continue;
          }
          position += 1;
          closed = true;
          break;
        }
        segment += character;
        position += 1;
      }
      if (!closed || segment === '') return undefined;
    } else {
      const start = position;
      if (!/[A-Za-z_]/.test(source[position] ?? '')) return undefined;
      position += 1;
      while (/[A-Za-z0-9_$]/.test(source[position] ?? '')) position += 1;
      segment = source.slice(start, position);
    }
    segments.push(segment);
    if (source[position] !== '.') break;
    position += 1;
  }
  return { path: segments.join('.'), rest: source.slice(position).trim() };
}

function parseSqlString(value: string): string | undefined {
  if (value.length < 2 || value[0] !== "'" || value.at(-1) !== "'") return undefined;
  return value.slice(1, -1)
    .replaceAll("''", "'")
    .replace(/\\([\\'"0abefnrtvN])/g, (_match, escaped: string) => {
      const escapes: Readonly<Record<string, string>> = {
        '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', N: '',
        r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"',
      };
      return escapes[escaped] ?? escaped;
    });
}

function isTypeText(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\([\s\S]*\))?$/.test(value.trim());
}

function splitArguments(source: string): string[] | undefined {
  if (source.trim() === '') return [];
  const arguments_: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote !== undefined) {
      if (character === '\\') {
        index += 1;
      } else if (character === quote) {
        if (source[index + 1] === quote) index += 1;
        else quote = undefined;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') quote = character;
    else if (character === '(') depth += 1;
    else if (character === ')') {
      depth -= 1;
      if (depth < 0) return undefined;
    } else if (character === ',' && depth === 0) {
      const argument = source.slice(start, index).trim();
      if (argument === '') return undefined;
      arguments_.push(argument);
      start = index + 1;
    }
  }
  if (quote !== undefined || depth !== 0) return undefined;
  const finalArgument = source.slice(start).trim();
  if (finalArgument === '') return undefined;
  arguments_.push(finalArgument);
  return arguments_;
}

class LosslessJsonValueParser {
  private position = 0;
  private depth = 0;

  constructor(private readonly source: string, private readonly maxDepth: number) {}

  parse(): unknown {
    const value = this.parseValue();
    this.skipSpace();
    if (this.position !== this.source.length) throw new Error('Unexpected trailing JSON input');
    return value;
  }

  private nested(parse: () => unknown): unknown {
    this.requireDepth(this.depth += 1);
    const value = parse();
    this.depth -= 1;
    return value;
  }

  private requireDepth(depth: number): void {
    if (depth <= this.maxDepth) return;
    throw new ClickHouseError('INCORRECT_DATA', `Cannot insert data into JSON column: Maximum JSON depth (${this.maxDepth}) exceeded. ` +
      'Consider raising input_format_json_max_depth setting');
  }

  private parseValue(): unknown {
    this.skipSpace();
    const character = this.source[this.position];
    if (character === '{') return this.nested(() => this.parseObject());
    if (character === '[') return this.nested(() => this.parseArray());
    if (character === '"') return this.parseString();
    if (character === 't' && this.source.startsWith('true', this.position)) {
      this.position += 4;
      return true;
    }
    if (character === 'f' && this.source.startsWith('false', this.position)) {
      this.position += 5;
      return false;
    }
    if (character === 'n' && this.source.startsWith('null', this.position)) {
      this.position += 4;
      return null;
    }
    if (character === '-' || (character !== undefined && /\d/.test(character))) return this.parseNumber();
    throw new Error(`Invalid JSON value at position ${this.position}`);
  }

  private parseObject(): Record<string, unknown> {
    this.position += 1;
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    const entries: JsonInputEntry[] = [];
    this.skipSpace();
    if (this.consume('}')) return result;
    while (true) {
      this.skipSpace();
      if (this.source[this.position] !== '"') throw new ClickHouseError('INCORRECT_DATA', `Cannot parse JSON object here: ${this.source}`);
      const key = this.parseString();
      this.skipSpace();
      this.expect(':');
      this.requireDepth(this.depth + 1);
      const value = this.parseValue();
      result[key] = value;
      entries.push({ key, value });
      this.skipSpace();
      if (this.consume('}')) {
        rememberJsonInputEntries(result, entries);
        return result;
      }
      this.expect(',');
    }
  }

  private parseArray(): unknown[] {
    this.position += 1;
    const result: unknown[] = [];
    this.skipSpace();
    if (this.consume(']')) return result;
    while (true) {
      result.push(this.parseValue());
      this.skipSpace();
      if (this.consume(']')) return result;
      this.expect(',');
    }
  }

  private parseString(): string {
    const start = this.position;
    this.position += 1;
    while (this.position < this.source.length) {
      const character = this.source[this.position];
      if (character === '\\') {
        this.position += 2;
        continue;
      }
      this.position += 1;
      if (character === '"') return JSON.parse(this.source.slice(start, this.position)) as string;
    }
    throw new Error('Unterminated JSON string');
  }

  private parseNumber(): number | bigint | { readonly kind: 'exactNumericLiteral'; readonly text: string } {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(this.source.slice(this.position));
    if (match === null) throw new Error(`Invalid JSON number at position ${this.position}`);
    this.position += match[0].length;
    if (/[.eE]/.test(match[0])) {
      if (!Number.isFinite(Number(match[0]))) throw new Error('JSON number is outside the supported range');
      return { kind: 'exactNumericLiteral', text: match[0] };
    }
    const integer = BigInt(match[0]);
    return integer <= BigInt(Number.MAX_SAFE_INTEGER) && integer >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(integer)
      : integer;
  }

  private skipSpace(): void {
    while (/\s/.test(this.source[this.position] ?? '')) this.position += 1;
  }

  private consume(character: string): boolean {
    if (this.source[this.position] !== character) return false;
    this.position += 1;
    return true;
  }

  private expect(character: string): void {
    if (!this.consume(character)) throw new Error(`Expected '${character}' at position ${this.position}`);
  }
}


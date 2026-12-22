import {
  arrayElementDataType, isArrayDataType, isDataType, isNullableDataType, isTupleDataType,
  tupleDataType, tupleFields, type ColumnValue, type DataType,
} from '../storage/types.js';
import { jsonText, parseJson, type JsonNode } from './json-functions.js';

type PathStep =
  | { readonly kind: 'key'; readonly key: string }
  | { readonly kind: 'indices'; readonly ranges?: readonly (readonly [number, number])[] };

const pathCache = new Map<string, readonly PathStep[]>();
const pathFunctions = new Set(['json_exists', 'json_query', 'json_value']);

export function isSqlJsonPathFunction(name: string): boolean {
  return pathFunctions.has(name);
}

function parsePath(path: string): readonly PathStep[] {
  const cached = pathCache.get(path);
  if (cached !== undefined) return cached;
  let position = 0;
  const steps: PathStep[] = [];
  const fail = (): never => { throw new Error('Unable to parse JSONPath'); };
  const space = (): void => {
    while (position < path.length && /\s/.test(path[position]!)) position++;
  };
  const quoted = (quote: string): string => {
    position++;
    let result = '';
    while (position < path.length) {
      const character = path[position++]!;
      if (character === quote) {
        if (path[position] === quote) { result += quote; position++; }
        else return result;
      } else if (character === '\\') {
        if (position === path.length) return fail();
        const escaped = path[position++]!;
        const escapes: Readonly<Record<string, string>> = {
          n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '0': '\0',
        };
        result += escapes[escaped] ?? escaped;
      } else result += character;
    }
    return fail();
  };
  const word = (): string => {
    const match = /^[A-Za-z0-9_]+/.exec(path.slice(position));
    if (match === null) return fail();
    position += match[0].length;
    return match[0];
  };
  space();
  if (path[position++] !== '$') return fail();
  while (true) {
    space();
    if (position === path.length) break;
    const operator = path[position++];
    if (operator === '.') {
      space();
      const quote = path[position];
      const key = quote === '"' || quote === '\x60' ? quoted(quote) : word();
      steps.push({ kind: 'key', key });
    } else if (operator === '[') {
      space();
      const quote = path[position];
      if (quote === '"' || quote === "'" || quote === '\x60') {
        const key = quoted(quote);
        space();
        if (path[position++] !== ']') return fail();
        steps.push({ kind: 'key', key });
        continue;
      }
      const close = path.indexOf(']', position);
      if (close < 0) return fail();
      const content = path.slice(position, close).trim();
      position = close + 1;
      if (content === '*') {
        steps.push({ kind: 'indices' });
      } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(content)) {
        steps.push({ kind: 'key', key: content });
      } else {
        const ranges: [number, number][] = [];
        for (const part of content.split(',')) {
          const match = /^(\d+)(?:\s+to\s+(\d+))?$/i.exec(part.trim());
          if (match === null) return fail();
          const start = Number(match[1]);
          const end = match[2] === undefined ? start + 1 : Number(match[2]);
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > 0xffffffff || end > 0x100000000) return fail();
          if (start >= end) throw new Error('Start of range must be less than end of range');
          ranges.push([start, end]);
        }
        steps.push({ kind: 'indices', ranges });
      }
    } else return fail();
  }
  if (pathCache.size >= 256) pathCache.delete(pathCache.keys().next().value!);
  pathCache.set(path, steps);
  return steps;
}

function selectPath(root: JsonNode | undefined, path: string): readonly JsonNode[] {
  const steps = parsePath(path);
  let nodes: readonly JsonNode[] = root === undefined ? [] : [root];
  for (const step of steps) {
    const selected: JsonNode[] = [];
    for (const node of nodes) {
      if (step.kind === 'key') {
        if (node.kind === 'Object') {
          const item = node.entries.find(([key]) => key === step.key);
          if (item !== undefined) selected.push(item[1]);
        }
      } else if (node.kind === 'Array') {
        if (step.ranges === undefined) selected.push(...node.values);
        else for (const [start, end] of step.ranges) {
          for (let i = start; i < Math.min(end, node.values.length); i++) selected.push(node.values[i]!);
        }
      }
    }
    nodes = selected;
  }
  return nodes;
}

function pathResultType(pathType: DataType, leaf: DataType): DataType | undefined {
  if (pathType === 'String') return leaf;
  if (isArrayDataType(pathType)) {
    const nested = pathResultType(arrayElementDataType(pathType), leaf);
    if (nested === undefined) return undefined;
    const type = 'Array(' + nested + ')';
    return isDataType(type) ? type : undefined;
  }
  if (isTupleDataType(pathType)) {
    const fields = tupleFields(pathType);
    const result: { name?: string; type: DataType }[] = [];
    for (const field of fields) {
      const type = pathResultType(field.type, leaf);
      if (type === undefined) return undefined;
      result.push(field.name === undefined ? { type } : { name: field.name, type });
    }
    return tupleDataType(result);
  }
  return undefined;
}

export function sqlJsonPathType(
  name: string, types: readonly (DataType | undefined)[], allowNullable: boolean,
): DataType | undefined {
  const source = types[0];
  const path = types[1];
  if (types.length < 2 || source === undefined || path === undefined ||
      (source !== 'String' && source !== 'Nullable(String)')) return undefined;
  const leaf = name === 'json_exists' ? 'UInt8' :
    name === 'json_value' && allowNullable ? 'Nullable(String)' : 'String';
  const result = pathResultType(path, leaf);
  if (result === undefined || source === 'String') return result;
  if (result === 'String') return 'Nullable(String)';
  if (result === 'UInt8') return 'Nullable(UInt8)';
  return result;
}

export function evaluateSqlJsonPath(
  name: string, input: unknown, paths: unknown, allowNullable: boolean, allowComplex: boolean,
): ColumnValue {
  const root = typeof input === 'string' ? parseJson(input) : undefined;
  const evaluate = (path: unknown): ColumnValue => {
    if (Array.isArray(path)) return path.map(evaluate);
    if (typeof path !== 'string') throw new Error('JSONPath must be a constant string');
    const matches = selectPath(root, path);
    if (name === 'json_exists') return Number(matches.length !== 0);
    if (name === 'json_query') return matches.length === 0 ? '' : '[' + matches.map(jsonText).join(', ') + ']';
    const first = matches.find((node) => allowComplex || (node.kind !== 'Array' && node.kind !== 'Object'));
    if (first === undefined) return allowNullable ? null : '';
    return first.kind === 'String' ? first.value : jsonText(first);
  };
  if (input === null) return null;
  return evaluate(paths);
}

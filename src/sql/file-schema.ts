import { parseJson, type JsonNode } from './json-functions.js';
import { parseDataType } from './parser.js';
import type { ColumnDefinition } from '../storage/types.js';

type Shape =
  | { readonly kind: 'null' | 'string' | 'bool' | 'int' | 'uint' | 'float' | 'date' | 'datetime' }
  | { readonly kind: 'array'; readonly element: Shape }
  | { readonly kind: 'object'; readonly fields: ReadonlyMap<string, Shape> };

const empty: Shape = { kind: 'null' };

function textShape(value: string): Shape {
  if (value === '\\N') return empty;
  if (/^(true|false)$/i.test(value)) return { kind: 'bool' };
  if (/^[+-]?\d+$/.test(value)) {
    const number = BigInt(value);
    if (number >= -(1n << 63n) && number < 1n << 63n) return { kind: 'int' };
    if (number >= 0n && number < 1n << 64n) return { kind: 'uint' };
    return { kind: 'string' };
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return { kind: 'float' };
  if (/^\d{4}-\d\d-\d\d$/.test(value)) return { kind: 'date' };
  if (/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d$/.test(value)) return { kind: 'datetime' };
  return { kind: 'string' };
}

function nodeShape(node: JsonNode): Shape {
  switch (node.kind) {
    case 'Null': return empty;
    case 'Bool': return { kind: 'bool' };
    case 'Int64': return { kind: 'int' };
    case 'UInt64': return { kind: node.value < 1n << 63n ? 'int' : 'uint' };
    case 'Double': return { kind: 'float' };
    case 'String': {
      const shape = textShape(node.value);
      return shape.kind === 'date' || shape.kind === 'datetime' ? shape : { kind: 'string' };
    }
    case 'Array': return { kind: 'array', element: node.values.map(nodeShape).reduce(merge, empty) };
    case 'Object': return { kind: 'object', fields: new Map(node.entries.map(([key, value]) => [key, nodeShape(value)])) };
  }
}

function merge(left: Shape, right: Shape): Shape {
  if (left.kind === 'null') return right;
  if (right.kind === 'null') return left;
  if (left.kind === 'array' && right.kind === 'array') return { kind: 'array', element: merge(left.element, right.element) };
  if (left.kind === 'object' && right.kind === 'object') {
    const fields = new Map(left.fields);
    for (const [name, value] of right.fields) fields.set(name, merge(fields.get(name) ?? empty, value));
    return { kind: 'object', fields };
  }
  if (left.kind === right.kind) return left;
  if (['int', 'uint', 'float'].includes(left.kind) && ['int', 'uint', 'float'].includes(right.kind)) {
    return { kind: left.kind === 'float' || right.kind === 'float' ? 'float' : 'uint' };
  }
  if (['date', 'datetime'].includes(left.kind) && ['date', 'datetime'].includes(right.kind)) return { kind: 'datetime' };
  return { kind: 'string' };
}

function shapeType(shape: Shape): string {
  const scalars = { null: 'String', string: 'String', bool: 'Bool', int: 'Int64', uint: 'UInt64',
    float: 'Float64', date: 'Date', datetime: 'DateTime' } as const;
  if (shape.kind === 'array') return 'Array(' + shapeType(shape.element) + ')';
  if (shape.kind === 'object') {
    const fields = [...shape.fields].map(([name, value]) => '`' + name.replaceAll('`', '\\`') + '` ' + shapeType(value));
    return 'Nullable(Tuple(' + fields.join(', ') + '))';
  }
  return 'Nullable(' + scalars[shape.kind] + ')';
}

export function jsonFileSchema(
  rows: readonly (readonly { readonly name: string; readonly raw: string }[])[],
): readonly ColumnDefinition[] {
  const fields = new Map<string, Shape>();
  for (const row of rows) {
    for (const field of row) {
      const node = parseJson(field.raw);
      if (node === undefined) throw new Error('Cannot infer JSON file schema');
      fields.set(field.name, merge(fields.get(field.name) ?? empty, nodeShape(node)));
    }
  }
  if (fields.size === 0) throw new Error('Cannot infer the schema of an empty file');
  return [...fields].map(([name, shape]) => ({ name, type: parseDataType(shapeType(shape)) }));
}

export function delimitedFileSchema(
  rows: readonly (readonly string[])[], format: string,
): readonly ColumnDefinition[] {
  const first = rows[0];
  if (first === undefined || first.length === 0) throw new Error('Cannot infer the schema of an empty file');
  const hasTypes = format.endsWith('WITHNAMESANDTYPES');
  const explicitNames = hasTypes || format.endsWith('WITHNAMES');
  const next = rows[1];
  const inferredNames = !explicitNames && next !== undefined && next.length === first.length &&
    first.every((value) => /^[A-Za-z_][A-Za-z_0-9]*$/.test(value)) &&
    first.some((value, index) => textShape(value).kind === 'string' && textShape(next[index]!).kind !== 'string');
  const names = explicitNames || inferredNames ? first : first.map((_value, index) => 'c' + (index + 1));
  if (new Set(names).size !== names.length) throw new Error('File schema contains duplicate columns');
  if (hasTypes) {
    const types = rows[1];
    if (types === undefined || types.length !== names.length) throw new Error('Invalid file type header');
    return names.map((name, index) => ({ name, type: parseDataType(types[index]!) }));
  }
  const data = rows.slice(explicitNames || inferredNames ? 1 : 0);
  return names.map((name, index) => {
    const shape = data.map((row) => row[index] === undefined || row[index] === '' ? empty : textShape(row[index]!))
      .reduce(merge, empty);
    return { name, type: parseDataType(shapeType(shape)) };
  });
}

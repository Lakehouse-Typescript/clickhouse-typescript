import type { ColumnDefinition } from '../storage/types.js';
import { Pcg64, randomSeed } from './generate-random.js';
import { parseColumnStructure } from './parser.js';

const SIMPLE_TYPES = [
  'Int8', 'UInt8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64',
  'Int128', 'UInt128', 'Int256', 'UInt256', 'Float32', 'Float64',
  'Decimal32', 'Decimal64', 'Decimal128', 'Decimal256', 'Date', 'Date32',
  'DateTime', 'DateTime64', 'String', 'FixedString', 'Enum8', 'Enum16', 'IPv4', 'IPv6', 'UUID',
] as const;
const COMPLEX_TYPES = [...SIMPLE_TYPES, 'Nullable', 'LowCardinality', 'Array', 'Tuple', 'Map'] as const;
const MAP_KEYS = [
  'Int8', 'UInt8', 'Int16', 'UInt16', 'Int32', 'UInt32', 'Int64', 'UInt64', 'Int128', 'UInt128',
  'Int256', 'UInt256', 'Date', 'Date32', 'DateTime', 'String', 'FixedString', 'IPv4', 'Enum8', 'Enum16',
  'UUID', 'LowCardinality',
] as const;
const MAX_STRUCTURE_LENGTH = 1_000_000;

function uniform(rng: Pcg64, limit: number): number {
  if (limit === 1) return 0;
  const mask = (1 << Math.ceil(Math.log2(limit))) - 1;
  let value: number;
  do { value = Number(rng.next() & BigInt(mask)); } while (value >= limit);
  return value;
}

function enumType(name: 'Enum8' | 'Enum16', column: string, rng: Pcg64): string {
  const maximum = name === 'Enum8' ? 127 : 32767;
  const count = rng.below(16) + 1;
  const values = Array.from({ length: count }, () => rng.below(2 * maximum + 3 - count) - maximum - 1)
    .sort((a, b) => a - b).map((value, index) => value + index);
  for (let index = 0; index + 1 < count; index++) {
    const other = index + uniform(rng, count - index);
    [values[index], values[other]] = [values[other]!, values[index]!];
  }
  return name + '(' + values.map((value, index) => `'${column}V${index}' = ${value}`).join(', ') + ')';
}

function lowCardinality(rng: Pcg64): string {
  const nullable = rng.below(2) !== 0;
  const type = rng.below(2) !== 0 ? 'String' : `FixedString(${rng.below(256) + 1})`;
  return `LowCardinality(${nullable ? 'Nullable(' + type + ')' : type})`;
}

function mapKey(column: string, rng: Pcg64): string {
  const type = MAP_KEYS[rng.below(MAP_KEYS.length)]!;
  if (type === 'FixedString') return `FixedString(${rng.below(256) + 1})`;
  if (type === 'LowCardinality') {
    return `LowCardinality(${rng.below(2) !== 0 ? 'String' : 'FixedString(' + (rng.below(256) + 1) + ')'})`;
  }
  if (type === 'Enum8' || type === 'Enum16') return enumType(type, column, rng);
  return type;
}

function randomType(column: string, rng: Pcg64, depth: number, complex = true): string {
  const types = complex && depth <= 16 ? COMPLEX_TYPES : SIMPLE_TYPES;
  const type = types[rng.below(types.length)]!;
  switch (type) {
    case 'UInt8': return rng.below(2) !== 0 ? 'UInt8' : 'Bool';
    case 'FixedString': return `FixedString(${rng.below(256) + 1})`;
    case 'DateTime64': return `DateTime64(${rng.below(9) + 1})`;
    case 'Decimal32': return `Decimal32(${rng.below(9) + 1})`;
    case 'Decimal64': return `Decimal64(${rng.below(18) + 1})`;
    case 'Decimal128': return `Decimal128(${rng.below(38) + 1})`;
    case 'Decimal256': return `Decimal256(${rng.below(76) + 1})`;
    case 'Enum8': case 'Enum16': return enumType(type, column, rng);
    case 'LowCardinality': return lowCardinality(rng);
    case 'Nullable': return `Nullable(${randomType(column, rng, depth + 1, false)})`;
    case 'Array': return `Array(${randomType(column, rng, depth + 1)})`;
    case 'Map': return `Map(${mapKey(column, rng)}, ${randomType(column, rng, depth + 1)})`;
    case 'Tuple': {
      const count = rng.below(16) + 1;
      const nested = rng.below(2) !== 0;
      const named = rng.below(2) !== 0;
      const fields = Array.from({ length: count }, (_, index) => {
        const name = 'e' + (index + 1);
        return (nested || named ? name + ' ' : '') + randomType(name, rng, depth + 1);
      });
      return (nested ? 'Nested(' : 'Tuple(') + fields.join(', ') + ')';
    }
    default: return type;
  }
}

export function generateRandomStructure(count = 0, seed = randomSeed()): string {
  if (!Number.isSafeInteger(count) || count < 0 || count > 128) {
    throw new Error('generateRandomStructure requires a column count between 0 and 128');
  }
  const rng = new Pcg64(seed);
  const size = count || rng.below(128) + 1;
  const columns: string[] = [];
  let length = 0;
  for (let index = 1; index <= size; index++) {
    const name = 'c' + index;
    const column = name + ' ' + randomType(name, rng, 0);
    length += column.length + 2;
    if (length > MAX_STRUCTURE_LENGTH) throw new Error('Generated structure is too large');
    columns.push(column);
  }
  return columns.join(', ');
}

function splitFields(text: string): string[] {
  const fields: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote !== '') {
      if (char === '\\') index++;
      else if (char === quote) {
        if (text[index + 1] === quote) index++;
        else quote = '';
      }
    } else if (char === "'" || char === '`' || char === '"') quote = char;
    else if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === ',' && depth === 0) { fields.push(text.slice(start, index).trim()); start = index + 1; }
  }
  fields.push(text.slice(start).trim());
  return fields;
}

function expandNested(text: string): string {
  let result = '';
  let position = 0;
  while (position < text.length) {
    const match = /\bNested\s*\(/i.exec(text.slice(position));
    if (match === null) return result + text.slice(position);
    const start = position + match.index;
    const opening = start + match[0].length - 1;
    let depth = 1;
    let end = opening + 1;
    let quote = '';
    for (; end < text.length && depth > 0; end++) {
      const char = text[end]!;
      if (quote !== '') {
        if (char === '\\') end++;
        else if (char === quote) quote = '';
      } else if (char === "'" || char === '`' || char === '"') quote = char;
      else if (char === '(') depth++;
      else if (char === ')') depth--;
    }
    if (depth !== 0) throw new Error('Invalid Nested type');
    result += text.slice(position, start) + 'Array(Tuple(' + expandNested(text.slice(opening + 1, end - 1)) + '))';
    position = end;
  }
  return result;
}

export function randomTableColumns(structure: string): readonly ColumnDefinition[] {
  const columns: ColumnDefinition[] = [];
  for (const field of splitFields(structure)) {
    const nested = /^(\w+|\x60[^\x60]+\x60)\s+Nested\s*\(([\s\S]*)\)$/i.exec(field);
    if (nested === null) {
      columns.push(...parseColumnStructure(expandNested(field)));
      continue;
    }
    const name = nested[1]!.replace(/^\x60|\x60$/g, '');
    for (const child of splitFields(nested[2]!)) {
      const parsed = parseColumnStructure(expandNested(child));
      const column = parsed[0]!;
      columns.push({ name: name + '.' + column.name, type: `Array(${column.type})` });
    }
  }
  if (columns.length === 0 || new Set(columns.map((column) => column.name)).size !== columns.length) {
    throw new Error('GenerateRandom requires a structure with unique column names');
  }
  if (columns.some((column) => column.defaultKind !== undefined)) {
    throw new Error('GenerateRandom structures contain column names and types only');
  }
  return columns;
}

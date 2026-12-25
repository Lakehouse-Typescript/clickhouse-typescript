import { editDistance } from '../edit-distance.js';
import { ClickHouseError } from '../error-definitions.js';
import { memoizeByText } from './memoize.js';

// Results of functions that queries call for every row with the same few types and names.
const enumTypeInfoCache = memoizeByText((type: string) => computeEnumTypeInfo(type));
export type EnumTypeName = 'Enum8' | 'Enum16';
export type EnumDataType = `${EnumTypeName}(${string})`;

export interface EnumValueDefinition {
  readonly name: string;
  readonly value: number;
}

export interface EnumTypeInfo {
  readonly name: EnumTypeName;
  readonly width: 8 | 16;
  readonly values: readonly EnumValueDefinition[];
  readonly byName: ReadonlyMap<string, number>;
  readonly byValue: ReadonlyMap<number, string>;
}

export function isEnumDataType(value: string): value is EnumDataType {
  return enumTypeInfo(value) !== undefined;
}

export function enumDataType(
  name: EnumTypeName,
  values: readonly EnumValueDefinition[],
): EnumDataType {
  const type = `${name}(${[...values].sort((left, right) => left.value - right.value).map(({ name: label, value }) =>
    `'${escapeEnumLabel(label)}' = ${value}`,
  ).join(', ')})`;
  if (enumTypeInfo(type) === undefined) throw new Error(`Invalid ${name} definition`);
  return type as EnumDataType;
}

export function enumTypeInfo(type: string): EnumTypeInfo | undefined {
  return enumTypeInfoCache(type);
}

function computeEnumTypeInfo(type: string): EnumTypeInfo | undefined {
  const opening = /^(Enum8|Enum16)\(/.exec(type);
  if (opening === null || !type.endsWith(')')) return undefined;

  const name = opening[1] as EnumTypeName;
  const width = name === 'Enum8' ? 8 : 16;
  const minimum = width === 8 ? -128 : -32_768;
  const maximum = width === 8 ? 127 : 32_767;
  const limit = type.length - 1;
  let position = opening[0].length;
  const values: EnumValueDefinition[] = [];
  const byName = new Map<string, number>();
  const byValue = new Map<number, string>();

  const skipWhitespace = (): void => {
    while (position < limit && /\s/.test(type[position] ?? '')) position += 1;
  };

  skipWhitespace();
  if (position === limit) return undefined;
  while (position < limit) {
    skipWhitespace();
    const parsedLabel = parseEnumLabel(type, position, limit);
    if (parsedLabel === undefined) return undefined;
    const label = parsedLabel.value;
    position = parsedLabel.position;
    skipWhitespace();
    if (type[position] !== '=') return undefined;
    position += 1;
    skipWhitespace();

    const valueStart = position;
    if (type[position] === '-' || type[position] === '+') position += 1;
    const digitsStart = position;
    while (position < limit && /[0-9]/.test(type[position] ?? '')) position += 1;
    if (position === digitsStart) return undefined;
    const value = Number(type.slice(valueStart, position));
    if (
      !Number.isSafeInteger(value) || value < minimum || value > maximum ||
      byName.has(label) || byValue.has(value)
    ) return undefined;
    values.push({ name: label, value });
    byName.set(label, value);
    byValue.set(value, label);

    skipWhitespace();
    if (position === limit) break;
    if (type[position] !== ',') return undefined;
    position += 1;
    skipWhitespace();
    if (position === limit) break;
  }
  if (values.length === 0 || position !== limit) return undefined;
  return { name, width, values, byName, byValue };
}

export function enumCodeForValue(type: string, value: unknown): number {
  const info = enumTypeInfo(enumTypeDefinition(type));
  if (info === undefined) throw new Error(`Invalid Enum type ${type}`);
  if (typeof value === 'string') {
    // Text that is not a name can also be a number that the type has.
    const named = info.byName.get(value) ?? (/^[+-]?\d+$/.test(value) ? Number(value) : undefined);
    if (named !== undefined && info.byValue.has(named)) return named;
    throw unknownEnumElement(value, info);
  }
  const code = typeof value === 'bigint' || typeof value === 'number' ? Math.trunc(Number(value)) : undefined;
  if (code !== undefined && info.byValue.has(code)) return code;
  if (code === undefined || BigInt.asIntN(info.width, BigInt(Number.isFinite(code) ? code : 0)) !== BigInt(Number.isFinite(code) ? code : 1)) {
    throw new ClickHouseError('CANNOT_CONVERT_TYPE', `Value ${String(value)} cannot be converted to enum type`);
  }
  throw new ClickHouseError('UNKNOWN_ELEMENT_OF_ENUM', `Unexpected value ${code} in enum`);
}

const changedEnumElements = memoizeByText((types: string): string | undefined => {
  const [source, target] = types.split('\0') as [string, string];
  const from = enumTypeInfo(source)!;
  const to = enumTypeInfo(target)!;
  for (const [name, code] of from.byName) {
    const changed = to.byName.get(name);
    if (changed !== undefined && changed !== code) return `Enum conversion changes value for element '${name}' from ${code} to ${changed}`;
  }
  return undefined;
});

/** An Enum can only become another Enum when the names that both have keep their numbers. */
export function assertCompatibleEnums(source: string, target: string): void {
  if (source === target) return;
  const problem = changedEnumElements(`${source}\0${target}`);
  if (problem !== undefined) throw new ClickHouseError('CANNOT_CONVERT_TYPE', problem);
}

export function unknownEnumElement(value: string, info: EnumTypeInfo): ClickHouseError {
  const wanted = value.toLowerCase();
  const [hint] = [...info.byName.keys()]
    .map((name) => ({ name, distance: editDistance(wanted, name.toLowerCase()) }))
    .filter(({ name, distance }) => distance <= Math.floor((value.length + 2) / 3) &&
      Math.abs(name.length - value.length) <= Math.floor(value.length / 3))
    .sort((left, right) => left.distance - right.distance);
  return new ClickHouseError('UNKNOWN_ELEMENT_OF_ENUM',
    `Unknown element '${value}' for enum${hint === undefined ? '' : `, maybe you meant: ['${hint.name}']`}`);
}

export function enumLabelForValue(type: string, value: unknown): string {
  const info = enumTypeInfo(enumTypeDefinition(type));
  if (info === undefined) throw new Error(`Invalid Enum type ${type}`);
  const code = enumCodeForValue(type, value);
  const label = info.byValue.get(code);
  if (label === undefined) throw new Error(`Value ${code} is not defined by ${type}`);
  return label;
}

export function enumDefaultValue(type: string): number {
  const info = enumTypeInfo(enumTypeDefinition(type));
  if (info === undefined) throw new Error(`Invalid Enum type ${type}`);
  return info.values[0]!.value;
}

function enumTypeDefinition(type: string): string {
  let definition = type;
  while (
    (definition.startsWith('Nullable(') || definition.startsWith('LowCardinality(')) &&
    definition.endsWith(')')
  ) definition = definition.slice(definition.indexOf('(') + 1, -1);
  return definition;
}

function parseEnumLabel(
  type: string,
  start: number,
  limit: number,
): { readonly value: string; readonly position: number } | undefined {
  if (type[start] !== "'") return undefined;
  let position = start + 1;
  let value = '';
  while (position < limit) {
    const character = type[position];
    if (character === '\\') {
      const escaped = type[position + 1];
      if (escaped === undefined || position + 1 >= limit) return undefined;
      if (escaped === 'x') {
        const hex = type.slice(position + 2, position + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          value += String.fromCharCode(Number.parseInt(hex, 16));
          position += 4;
          continue;
        }
      }
      const escapes: Readonly<Record<string, string>> = {
        '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', N: '', r: '\r', t: '\t', v: '\v',
        '\\': '\\', "'": "'",
      };
      value += escapes[escaped] ?? escaped;
      position += 2;
      continue;
    }
    if (character === "'") {
      if (type[position + 1] === "'") {
        value += "'";
        position += 2;
        continue;
      }
      return { value, position: position + 1 };
    }
    value += character;
    position += 1;
  }
  return undefined;
}

function escapeEnumLabel(value: string): string {
  return value.replace(/[\\'\0-\x1f\x7f]/g, (character) => {
    switch (character) {
      case '\0': return '\\0';
      case '\x07': return '\\a';
      case '\b': return '\\b';
      case '\x1b': return '\\e';
      case '\f': return '\\f';
      case '\n': return '\\n';
      case '\r': return '\\r';
      case '\t': return '\\t';
      case '\v': return '\\v';
      case '\\': return '\\\\';
      case "'": return "\\'";
      default: return `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`;
    }
  });
}

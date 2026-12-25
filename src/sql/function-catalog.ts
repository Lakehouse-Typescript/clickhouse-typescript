import { readFileSync } from 'node:fs';
import type { ColumnValue } from '../storage/types.js';

export const FUNCTION_CATALOG_SCHEMA = [
  { name: 'name', type: 'String' },
  { name: 'is_aggregate', type: 'UInt8' },
  { name: 'case_insensitive', type: 'UInt8' },
  { name: 'alias_to', type: 'String' },
  { name: 'create_query', type: 'String' },
  { name: 'origin', type: "Enum8('System' = 0, 'SQLUserDefined' = 1, 'ExecutableUserDefined' = 2, 'WasmUserDefined' = 3)" },
  { name: 'description', type: 'String' },
  { name: 'syntax', type: 'String' },
  { name: 'arguments', type: 'String' },
  { name: 'parameters', type: 'String' },
  { name: 'returned_value', type: 'String' },
  { name: 'examples', type: 'String' },
  { name: 'introduced_in', type: 'String' },
  { name: 'categories', type: 'String' },
  { name: 'deterministic', type: 'Nullable(UInt8)' },
  { name: 'higher_order', type: 'Nullable(UInt8)' },
] as const;

const origins: Readonly<Record<string, number>> = {
  System: 0, SQLUserDefined: 1, ExecutableUserDefined: 2, WasmUserDefined: 3,
};

let cachedRows: readonly Readonly<Record<string, ColumnValue>>[] | undefined;
let builtinNames: { readonly exact: ReadonlySet<string>; readonly insensitive: ReadonlySet<string> } | undefined;

export function isBuiltinFunctionName(name: string, exactOnly = false): boolean {
  if (builtinNames === undefined) {
    const names = JSON.parse(readFileSync(new URL('./function-names.json', import.meta.url), 'utf8')) as {
      exact: string[]; insensitive: string[];
    };
    builtinNames = { exact: new Set(names.exact), insensitive: new Set(names.insensitive) };
  }
  return builtinNames.exact.has(name) || !exactOnly && builtinNames.insensitive.has(name.toLowerCase());
}

const COMBINATORS = ['If', 'Array', 'Distinct', 'OrDefault', 'OrNull', 'Resample', 'SimpleState', 'State', 'Merge', 'MergeState',
  'ForEach', 'ArgMin', 'ArgMax', 'Map', 'Null'];
let loweredNames: ReadonlySet<string> | undefined;
let writtenNames: ReadonlyMap<string, string> | undefined;

/** The name of a function as the documentation writes it. */
export function writtenFunctionName(name: string): string {
  if (writtenNames === undefined) {
    isBuiltinFunctionName('');
    writtenNames = new Map([...builtinNames!.exact].map((item) => [item.toLowerCase(), item]));
  }
  return writtenNames.get(name.toLowerCase()) ?? name;
}

/**
 * True for a name such as TOSTRING that differs only in letter case from a function whose name needs the exact spelling.
 * The parser accepts all functions in lower case, so this keeps such names from working here but not on another server.
 */
export function isMisspelledFunctionName(name: string): boolean {
  const known = (item: string): boolean => isBuiltinFunctionName(item) ||
    COMBINATORS.some((suffix) => item.length > suffix.length && item.endsWith(suffix) && known(item.slice(0, -suffix.length)));
  if (known(name)) return false;
  if (loweredNames === undefined) {
    isBuiltinFunctionName('');
    loweredNames = new Set([...builtinNames!.exact].map((item) => item.toLowerCase()));
  }
  const similar = (item: string): boolean => loweredNames!.has(item) || builtinNames!.insensitive.has(item) ||
    COMBINATORS.some((suffix) => item.length > suffix.length && item.endsWith(suffix.toLowerCase()) && similar(item.slice(0, -suffix.length)));
  return similar(name.toLowerCase());
}

export function functionCatalogRows(): readonly Readonly<Record<string, ColumnValue>>[] {
  if (cachedRows === undefined) {
    const entries = JSON.parse(readFileSync(new URL('./function-catalog.json', import.meta.url), 'utf8')) as
      Array<Record<string, ColumnValue>>;
    cachedRows = entries.map((entry) => {
      const origin = typeof entry.origin === 'string' ? origins[entry.origin] : undefined;
      if (origin === undefined) throw new Error('Invalid function catalog origin');
      return { ...entry, origin };
    });
    const types = ['UInt8', 'UInt16', 'UInt32', 'UInt64', 'Int8', 'Int16', 'Int32', 'Int64',
      'Float32', 'Float64', 'String', 'Date', 'DateTime', 'IPv4', 'IPv6', 'UUID'];
    const hierarchy = ['dictGetHierarchy', 'dictGetRoot', 'dictIsIn', 'dictGetChildren', 'dictGetDescendants'];
    const names = ['dictGet', 'dictGetOrDefault', 'dictGetOrNull', 'dictGetKeys', 'dictHas', ...hierarchy,
      ...types.flatMap((type) => ['dictGet' + type, 'dictGet' + type + 'OrDefault'])];
    const existing = new Set(cachedRows.map((row) => row.name));
    cachedRows = [...cachedRows, ...names.filter((name) => !existing.has(name)).map((name) => ({
      name, is_aggregate: 0, case_insensitive: 0, alias_to: '', create_query: '', origin: 0,
      description: name === 'dictGetKeys' ? 'Returns keys matching an attribute value.' :
        hierarchy.includes(name) ? 'Reads a hierarchical dictionary relationship.' :
        name === 'dictHas' ? 'Checks whether a key exists in a dictionary.' :
        'Reads an attribute from a dictionary by key.',
      syntax: name + (name === 'dictGetKeys' ? '(dict_name, attribute, value)' :
        name === 'dictIsIn' ? '(dict_name, key, ancestor)' :
        name === 'dictGetDescendants' ? '(dict_name, key[, level])' :
        name === 'dictHas' || hierarchy.includes(name) ? '(dict_name, key)' : '(dict_name, attribute, key)'),
      arguments: '', parameters: '', returned_value: '', examples: '', introduced_in: '',
      categories: 'Other', deterministic: 0, higher_order: 0,
    }))];
  }
  return cachedRows;
}

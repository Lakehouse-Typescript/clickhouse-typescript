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

const textFunctions = [
  ['hasAllToken', 'hasAllTokens', '', '', ''],
  ['hasAllTokens', '', 'hasAllTokens(input, needles[, tokenizer])', '25.10.0', 'String Search'],
  ['hasAnyToken', 'hasAnyTokens', '', '', ''],
  ['hasAnyTokens', '', 'hasAnyTokens(input, needles[, tokenizer])', '25.10.0', 'String Search'],
  ['hasPhrase', '', 'hasPhrase(input, phrase[, tokenizer])', '26.4.0', 'String Search'],
  ['hasToken', '', 'hasToken(haystack, token)', '20.1.0', 'String Search'],
  ['hasTokenCaseInsensitive', '', 'hasTokenCaseInsensitive(haystack, token)', '20.1.0', 'String Search'],
  ['hasTokenCaseInsensitiveOrNull', '', 'hasTokenCaseInsensitiveOrNull(haystack, token)', '23.1.0', 'String Search'],
  ['hasTokenOrNull', '', 'hasTokenOrNull(haystack, token)', '20.1.0', 'String Search'],
  ['sparseGrams', '', 'sparseGrams(s[, min_ngram_length[, max_ngram_length[, min_cutoff_length]]])', '', 'String Splitting'],
  ['sparseGramsUTF8', '', 'sparseGramsUTF8(s[, min_ngram_length[, max_ngram_length[, min_cutoff_length]]])', '', 'String Splitting'],
  ['splitByNonAlpha', '', 'splitByNonAlpha(s[, max_substrings])', '21.9.0', 'String Splitting'],
  ['tokens', '', 'tokens(value[, tokenizer[, options...]])', '21.11.0', 'String Splitting'],
] as const;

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

export function functionCatalogRows(): readonly Readonly<Record<string, ColumnValue>>[] {
  if (cachedRows === undefined) {
    const entries = JSON.parse(readFileSync(new URL('./function-catalog.json', import.meta.url), 'utf8')) as
      Array<Record<string, ColumnValue>>;
    cachedRows = entries.map((entry) => {
      const origin = typeof entry.origin === 'string' ? origins[entry.origin] : undefined;
      if (origin === undefined) throw new Error('Invalid function catalog origin');
      return { ...entry, origin };
    });
    const catalogNames = new Set(cachedRows.map((row) => row.name));
    cachedRows = [...cachedRows, ...textFunctions.filter(([name]) => !catalogNames.has(name)).map(
      ([name, alias, syntax, introduced, category]) => ({
        name, is_aggregate: 0, case_insensitive: Number(name.startsWith('hasTokenCaseInsensitive')),
        alias_to: alias, create_query: '', origin: 0, description: '', syntax, arguments: '', parameters: '',
        returned_value: '', examples: '', introduced_in: introduced, categories: category,
        deterministic: 1, higher_order: 0,
      }),
    )];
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

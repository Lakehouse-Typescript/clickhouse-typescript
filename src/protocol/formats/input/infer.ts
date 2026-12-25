import { parseDateTimeString } from '../../../sql/date-time-conversion.js';
import type { FormatSettings } from '../settings.js';
import { fail } from './byte-reader.js';

/** What is known about the type of a value from its text. */
export type Inferred =
  | { readonly kind: 'null' }
  | { readonly kind: 'scalar'; readonly type: string; readonly negative?: boolean }
  | { readonly kind: 'array'; readonly element: Inferred }
  | { readonly kind: 'tuple'; readonly items: readonly Inferred[] }
  | { readonly kind: 'object'; readonly fields: ReadonlyMap<string, Inferred> }
  | { readonly kind: 'map'; readonly key: Inferred; readonly value: Inferred }
  /** Elements of one JSON array without a common type; later rows can still give them one. */
  | { readonly kind: 'mixed'; readonly items: readonly Inferred[] }
  | { readonly kind: 'variant'; readonly types: readonly Inferred[] };

/** Text values, values of one column in two JSON rows, or values within one JSON value: the rules for a common type differ. */
export type MergeRule = 'text' | 'rows' | 'elements';

export const UNKNOWN: Inferred = { kind: 'null' };
const STRING: Inferred = { kind: 'scalar', type: 'String' };
const BOOL: Inferred = { kind: 'scalar', type: 'Bool' };
const FLOAT: Inferred = { kind: 'scalar', type: 'Float64' };

const INT64_LIMIT = 1n << 63n;

export interface InferenceOptions {
  readonly integers: boolean;
  readonly dates: boolean;
  readonly datetimes: boolean;
  readonly onlyDatetime64: boolean;
  readonly exponents: boolean;
  readonly numbersFromStrings: boolean;
  readonly namedTuples: boolean;
  readonly nullable: boolean;
  readonly nullableTuples: boolean;
  readonly variants: boolean;
  readonly mixedArrays: boolean;
  readonly quotedTuplesAsText: boolean;
  readonly incompleteAsText: boolean;
  readonly objectsAsText: boolean;
  readonly csvNull: string;
  readonly tsvNull: string;
  readonly csvBestEffort: boolean;
  readonly csvNumbersFromStrings: boolean;
  readonly tsvBestEffort: boolean;
}

const optionCache = new WeakMap<FormatSettings, InferenceOptions>();

export function inferenceOptions(settings: FormatSettings): InferenceOptions {
  let options = optionCache.get(settings);
  if (options === undefined) {
    options = {
      integers: settings.flag('input_format_try_infer_integers', true),
      dates: settings.flag('input_format_try_infer_dates', true),
      datetimes: settings.flag('input_format_try_infer_datetimes', true),
      onlyDatetime64: settings.flag('input_format_try_infer_datetimes_only_datetime64'),
      exponents: settings.flag('input_format_try_infer_exponent_floats'),
      numbersFromStrings: settings.flag('input_format_json_try_infer_numbers_from_strings'),
      namedTuples: settings.flag('input_format_json_try_infer_named_tuples_from_objects', true),
      nullable: settings.text('schema_inference_make_columns_nullable', '3') !== '0',
      nullableTuples: settings.flag('enable_nullable_tuple_type', true),
      variants: settings.flag('input_format_try_infer_variants'),
      mixedArrays: settings.flag('input_format_json_infer_array_of_dynamic_from_array_of_different_types', true),
      quotedTuplesAsText: settings.flag('input_format_csv_try_infer_strings_from_quoted_tuples', true),
      incompleteAsText: settings.flag('input_format_json_infer_incomplete_types_as_strings', true),
      objectsAsText: settings.flag('input_format_json_read_objects_as_strings', true),
      csvNull: settings.text('format_csv_null_representation', '\\N'),
      tsvNull: settings.text('format_tsv_null_representation', '\\N'),
      csvNumbersFromStrings: settings.flag('input_format_csv_try_infer_numbers_from_strings'),
      csvBestEffort: settings.flag('input_format_csv_use_best_effort_in_schema_inference', true),
      tsvBestEffort: settings.flag('input_format_tsv_use_best_effort_in_schema_inference', true),
    };
    optionCache.set(settings, options);
  }
  return options;
}

function integerType(text: string): Inferred | undefined {
  const value = BigInt(text.startsWith('+') ? text.slice(1) : text);
  if (value >= -INT64_LIMIT && value < INT64_LIMIT) return { kind: 'scalar', type: 'Int64', negative: value < 0n };
  if (value >= 0n && value < 2n * INT64_LIMIT) return { kind: 'scalar', type: 'UInt64' };
  return undefined;
}

function numberType(text: string, options: InferenceOptions, exponents: boolean): Inferred | undefined {
  if (/^[+-]?\d+$/.test(text)) return options.integers ? integerType(text) : FLOAT;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text) || /^[+-]?(?:nan|inf(?:inity)?)$/i.test(text)) return FLOAT;
  return exponents && /^[+-]?(?:\d+\.?\d*|\.\d+)e[+-]?\d+$/i.test(text) ? FLOAT : undefined;
}

const INT64_MAX = 2n ** 63n - 1n;

/** A year, a month and a day are all there; the best-effort parser itself accepts less. */
function hasFullDate(text: string): boolean {
  return /(?<!\d)\d{1,4}[-/]\d{1,2}[-/]\d{1,4}(?!\d)/.test(text) ||
    (/[a-z]{3}/i.test(text) && /(?<!\d)\d{4}(?!\d)/.test(text) && /(?<!\d)\d{1,2}(?!\d)/.test(text));
}

/** Dates that fit Date become Date; everything else that the best-effort parser reads becomes DateTime or DateTime64(9). */
function dateType(text: string, options: InferenceOptions): Inferred | undefined {
  if (text.length > 40 || !/^(?:\d|[a-z]{3})/i.test(text) || !hasFullDate(text)) return undefined;
  const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (options.dates && date !== null) {
    const [month, day] = [Number(date[2]), Number(date[3])];
    if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
    const number = Date.UTC(Number(date[1]), month - 1, day) / 86_400_000;
    if (Number(date[1]) >= 1970 && number <= 65_535) return { kind: 'scalar', type: 'Date' };
  }
  if (!options.datetimes) return undefined;
  let ticks: bigint;
  try {
    ticks = BigInt(parseDateTimeString(text, 9, 'best_effort'));
  } catch {
    return undefined;
  }
  if (ticks > INT64_MAX || ticks < -INT64_MAX) return undefined;
  const plain = !options.onlyDatetime64 && !text.includes('.') && ticks >= 0n && ticks < (1n << 32n) * 1_000_000_000n;
  return { kind: 'scalar', type: plain ? 'DateTime' : 'DateTime64(9)' };
}

const isNumber = (value: Inferred): value is Extract<Inferred, { kind: 'scalar' }> =>
  value.kind === 'scalar' && (value.type === 'Int64' || value.type === 'UInt64' || value.type === 'Float64');
const isDate = (value: Inferred): value is Extract<Inferred, { kind: 'scalar' }> =>
   value.kind === 'scalar' && value.type.startsWith('Date');

function mergeAll(items: readonly Inferred[], rule: MergeRule): Inferred | undefined {
  let result: Inferred | undefined = UNKNOWN;
  for (const item of items) {
    result = mergeInferred(result, item, rule);
    if (result === undefined) return undefined;
  }
  return result;
}

const itemsOf = (value: Inferred): readonly Inferred[] => value.kind === 'mixed' ? value.items : value.kind === 'null' ? [] : [value];

/** Gives the mixed arrays of a value the type that all of their elements can be read as, if there is one. */
function settled(value: Inferred): Inferred {
  switch (value.kind) {
    case 'array': return { kind: 'array', element: settled(value.element) };
    case 'mixed': return mergeAll(value.items, 'rows') ?? value;
    case 'object': return { kind: 'object', fields: new Map([...value.fields].map(([name, field]) => [name, settled(field)])) };
    default: return value;
  }
}

function mergeMixed(left: Inferred, right: Inferred, rule: MergeRule): Inferred {
  if (inferredTypeName(left, true) === inferredTypeName(right, true)) return left;
  const names = new Set<string>();
  const items = [...itemsOf(left), ...itemsOf(right)].filter((item) => {
    const name = inferredTypeName(item, true);
    return !names.has(name) && names.add(name) !== undefined;
  });
  return (rule === 'rows' ? mergeAll(items, rule) : undefined) ?? { kind: 'mixed', items };
}

/** The type for both values, or undefined when there is none. */
export function mergeInferred(left: Inferred, right: Inferred, rule: MergeRule): Inferred | undefined {
  const json = rule !== 'text';
  if (left === right) return left;
  if (left.kind === 'mixed' || right.kind === 'mixed') return mergeMixed(left, right, rule);
  if (right.kind === 'null') return rule === 'rows' ? settled(left) : left;
  if (left.kind === 'null') return rule === 'rows' ? settled(right) : right;
  if (left.kind === 'array' && right.kind === 'array') {
    const element = mergeInferred(left.element, right.element, rule);
    return element === undefined ? undefined : { kind: 'array', element };
  }
  if (left.kind === 'tuple' && right.kind === 'tuple') {
    if (left.items.length !== right.items.length) return undefined;
    const items = left.items.map((item, index) => mergeInferred(item, right.items[index]!, rule));
    return items.includes(undefined) ? undefined : { kind: 'tuple', items: items as Inferred[] };
  }
  if (left.kind === 'map' && right.kind === 'map') {
    const key = mergeInferred(left.key, right.key, rule);
    const value = mergeInferred(left.value, right.value, rule);
    return key === undefined || value === undefined ? undefined : { kind: 'map', key, value };
  }
  if (left.kind === 'object' && right.kind === 'object') {
    const fields = new Map(left.fields);
    for (const [name, value] of right.fields) {
      const known = fields.get(name);
      const merged = known === undefined ? value : mergeInferred(known, value, rule);
      if (merged === undefined) return undefined;
      fields.set(name, merged);
    }
    return { kind: 'object', fields };
  }
  if (left.kind !== 'scalar' || right.kind !== 'scalar') return undefined;
  if (left.type === right.type) return left.negative === true ? left : right;
  if (isNumber(left) && isNumber(right)) {
    if (left.type === 'Float64' || right.type === 'Float64') return FLOAT;
    return json && (left.negative === true || right.negative === true) ? undefined : { kind: 'scalar', type: 'UInt64' };
  }
  if (isDate(left) && isDate(right)) {
    return { kind: 'scalar', type: left.type === 'DateTime64(9)' || right.type === 'DateTime64(9)' ? 'DateTime64(9)' : 'DateTime' };
  }
  if (json && left.type === 'Bool' && isNumber(right)) return right;
  if (json && right.type === 'Bool' && isNumber(left)) return left;
  if (left.type === 'String' || right.type === 'String') {
    const other = left.type === 'String' ? right : left;
    return json || isDate(other) ? STRING : undefined;
  }
  return json && (isDate(left) || isDate(right)) ? STRING : undefined;
}

/** The type for both values; without a common one it is a Variant, if the settings allow that. */
export function mergeOrVariant(left: Inferred, right: Inferred, rule: MergeRule, options: InferenceOptions): Inferred | undefined {
  if (left.kind === 'variant' || right.kind === 'variant') {
    const hasText = (value: Inferred): boolean => value.kind === 'variant' && value.types.some((type) => type.kind === 'scalar' && type.type === 'String');
    if (hasText(left) && isDate(right)) return left;
    const names = new Set<string>();
    const types = [left, right].flatMap((value) => value.kind === 'variant' ? value.types : value.kind === 'null' ? [] : [value]);
    return { kind: 'variant', types: types.filter((type) => {
      const name = inferredTypeName(type, true);
      return !names.has(name) && names.add(name) !== undefined;
    }) };
  }
  return mergeInferred(left, right, rule) ?? (options.variants ? { kind: 'variant', types: [left, right] } : undefined);
}

/** The type of the elements of one array; elements of different types make it an array of Dynamic. */
function mergeItems(items: readonly Inferred[], options: InferenceOptions): Inferred {
  let result: Inferred = UNKNOWN;
  for (const item of items) {
    const merged = mergeElements(result, item);
    if (merged === undefined) {
      return options.variants ? items.reduce((known, next) => known.kind === 'null' || next.kind === 'null' ? mergeElements(known, next)! :
        mergeOrVariant({ kind: 'variant', types: itemsOf(known).flatMap((type) => type.kind === 'variant' ? type.types : [type]) }, next, 'elements', options)!, UNKNOWN) :
        { kind: 'mixed', items: items.filter((other) => other.kind !== 'null') };
    }
    result = merged;
  }
  return result;
}

/** Parses the text of a value without a schema: SQL-like literals or JSON. */
class ValueText {
  position = 0;

  constructor(private readonly text: string, private readonly options: InferenceOptions, private readonly json: boolean) {}

  get finished(): boolean {
    this.spaces();
    return this.position === this.text.length;
  }

  spaces(): void {
    while (this.position < this.text.length && /\s/.test(this.text[this.position]!)) this.position += 1;
  }

  private take(character: string): boolean {
    if (this.text[this.position] !== character) return false;
    this.position += 1;
    return true;
  }

  private string(quote: string): string | undefined {
    if (!this.take(quote)) return undefined;
    let value = '';
    while (this.position < this.text.length) {
      const character = this.text[this.position++]!;
      if (character === quote) {
        if (this.json || !this.take(quote)) return value;
        value += quote;
      } else if (character === '\\') {
        const escaped = this.text[this.position++] ?? '';
        if (this.json && escaped === 'u') {
          value += String.fromCharCode(Number.parseInt(this.text.slice(this.position, this.position + 4), 16));
          this.position += 4;
        } else value += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' } as Record<string, string>)[escaped] ?? escaped;
      } else value += character;
    }
    return undefined;
  }

  private sequence(close: string, item: () => boolean): boolean {
    this.position += 1;
    for (let count = 0; ; count += 1) {
      this.spaces();
      if (this.take(close)) return true;
      if (count > 0) {
        if (!this.take(',')) return false;
        this.spaces();
        if (!this.json && this.take(close)) return true;
      }
      if (!item()) return false;
    }
  }

  value(depth = 0): Inferred | undefined {
    if (depth > 1000) fail('TOO_DEEP_RECURSION', 'Maximum depth of value nesting is 1000');
    this.spaces();
    const first = this.text[this.position];
    if (first === '[') {
      const items: Inferred[] = [];
      const complete = this.sequence(']', () => {
        const item = this.value(depth + 1);
        if (item !== undefined) items.push(item);
        return item !== undefined;
      });
      const element = !complete ? undefined : this.json ? mergeItems(items, this.options) : mergeAll(items, 'text');
      return element === undefined ? undefined : { kind: 'array', element };
    }
    if (first === '(' && !this.json) {
      const items: Inferred[] = [];
      const complete = this.sequence(')', () => {
        const item = this.value(depth + 1);
        if (item !== undefined) items.push(item);
        return item !== undefined;
      });
      return complete ? { kind: 'tuple', items } : undefined;
    }
    if (first === '{') return this.json ? this.object(depth) : this.map(depth);
    const quote = this.json ? '"' : '\'';
    if (first === quote) {
      const text = this.string(quote);
      if (text === undefined) return undefined;
      return dateType(text, this.options) ??
        (this.json && this.options.numbersFromStrings ? numberType(text, this.options, true) : undefined) ?? STRING;
    }
    const word = /^[+-]?[\w.]+(?:(?<=\d\.?e)[+-]\d+)?/i.exec(this.text.slice(this.position, this.position + 400))?.[0];
    if (word === undefined) return undefined;
    this.position += word.length;
    const lower = this.json ? word : word.toLowerCase();
    if (lower === 'null') return UNKNOWN;
    if (lower === 'true' || lower === 'false') return BOOL;
    return numberType(word, this.options, this.json || this.options.exponents) ??
      (this.json && /^-?\d+$/.test(word) ? STRING : undefined);
  }

  private map(depth: number): Inferred | undefined {
    const keys: Inferred[] = [];
    const values: Inferred[] = [];
    const complete = this.sequence('}', () => {
      const key = this.value(depth + 1);
      this.spaces();
      if (key === undefined || !this.take(':')) return false;
      const value = this.value(depth + 1);
      if (value === undefined) return false;
      keys.push(key);
      values.push(value);
      return true;
    });
    const key = complete ? mergeAll(keys, this.json ? 'elements' : 'text') : undefined;
    const value = complete ? mergeAll(values, this.json ? 'elements' : 'text') : undefined;
    return key === undefined || value === undefined ? undefined : { kind: 'map', key, value };
  }

  private object(depth: number): Inferred | undefined {
    const fields = new Map<string, Inferred>();
    const complete = this.sequence('}', () => {
      const name = this.string('"');
      this.spaces();
      if (name === undefined || !this.take(':')) return false;
      const value = this.value(depth + 1);
      if (value === undefined) return false;
      fields.set(name, value);
      return true;
    });
    if (!complete || this.options.namedTuples || fields.size === 0) return complete ? { kind: 'object', fields } : undefined;
    if (this.options.objectsAsText) return STRING;
    const value = mergeAll([...fields.values()], 'elements');
    return value === undefined ? undefined : { kind: 'map', key: STRING, value };
  }
}

/** Elements of one JSON array: text next to numbers is not turned into String. */
function mergeElements(left: Inferred, right: Inferred): Inferred | undefined {
  const text = (value: Inferred): boolean => value.kind === 'scalar' && value.type === 'String';
  if (((isDate(left) || text(left)) && isNumber(right)) || (isNumber(left) && (isDate(right) || text(right)))) return undefined;
  if (left.kind === 'array' && right.kind === 'array') {
    const element = mergeElements(left.element, right.element);
    return element === undefined ? undefined : { kind: 'array', element };
  }
  return mergeInferred(left, right, 'elements');
}

export function inferJsonValue(text: string, options: InferenceOptions): Inferred | undefined {
  const parser = new ValueText(text, options, true);
  const result = parser.value();
  return result !== undefined && parser.finished ? result : undefined;
}

export function inferLiteral(text: string, options: InferenceOptions): Inferred | undefined {
  const parser = new ValueText(text, options, false);
  const result = parser.value();
  return result !== undefined && parser.finished ? result : undefined;
}

export function inferEscapedField(text: string, options: InferenceOptions): Inferred {
  if (!options.tsvBestEffort) return STRING;
  if (text === '' || text === options.tsvNull) return UNKNOWN;
  // Such a text is rather a code than a number.
  if (options.integers && /^0\d+$/.test(text)) return STRING;
  return dateType(text, options) ?? inferLiteral(text, options) ?? STRING;
}

/** A nested value in a TabSeparated field keeps its escapes: they belong to its quoted strings. */
export function inferRawField(raw: string, text: string, options: InferenceOptions): Inferred {
  const nested = options.tsvBestEffort && /^[[({]/.test(raw) ? inferLiteral(raw, options) : undefined;
  return nested ?? inferEscapedField(text, options);
}

export function inferCsvField(text: string, quoted: boolean, options: InferenceOptions): Inferred {
  if (!options.csvBestEffort) return STRING;
  if (!quoted) {
    if (text === '' || text === options.csvNull) return UNKNOWN;
    if (text === 'true' || text === 'false') return BOOL;
    return numberType(text, options, options.exponents) ?? (/^-?\d{19,}$/.test(text) ? FLOAT : dateType(text, options)) ?? STRING;
  }
  const inner = dateType(text, options) ?? inferLiteral(text, options);
  if (inner !== undefined && isNumber(inner)) return options.csvNumbersFromStrings ? inner : STRING;
  return inner === undefined || inner === BOOL || inner.kind === 'null' || (inner.kind === 'tuple' && options.quotedTuplesAsText) ? STRING : inner;
}

function tupleName(name: string): string {
  return /^[A-Za-z_]\w*$/.test(name) ? name : `\`${name.replace(/[\\`]/g, '\\$&')}\``;
}

export function hasUnknown(value: Inferred): boolean {
  switch (value.kind) {
    case 'null': return true;
    case 'array': return hasUnknown(value.element);
    case 'tuple': return value.items.some(hasUnknown);
    case 'object': return value.fields.size === 0 || [...value.fields.values()].some(hasUnknown);
    case 'map': return hasUnknown(value.key) || hasUnknown(value.value);
    case 'mixed': return value.items.some(hasUnknown);
    case 'variant': return value.types.some(hasUnknown);
    default: return false;
  }
}

/** The type name; what is unknown becomes String. */
export function inferredTypeName(value: Inferred, nullable: boolean, nullableTuples = true): string {
  const wrap = (type: string): string => nullable ? `Nullable(${type})` : type;
  const wrapTuple = nullableTuples ? wrap : (type: string): string => type;
  const nameOf = (item: Inferred): string => inferredTypeName(item, nullable, nullableTuples);
  switch (value.kind) {
    case 'null': return wrap('String');
    case 'scalar': return wrap(value.type);
    case 'mixed': return 'Dynamic';
    case 'variant': return `Variant(${[...new Set(value.types.map((type) => withoutNullable(nameOf(type))))].sort().join(', ')})`;
    case 'array': return `Array(${nameOf(value.element)})`;
    case 'tuple': return wrapTuple(`Tuple(${value.items.map(nameOf).join(', ')})`);
    case 'object':
      return value.fields.size === 0 ? wrap('String') :
        wrapTuple(`Tuple(${[...value.fields].map(([name, item]) => `${tupleName(name)} ${nameOf(item)}`).join(', ')})`);
    case 'map': return `Map(${inferredTypeName(value.key, false, nullableTuples)}, ${nameOf(value.value)})`;
  }
}

/** The final form of a type: what the settings do not allow to be an array of Dynamic becomes a Tuple. */
export function finalInferred(value: Inferred, options: InferenceOptions): Inferred {
  switch (value.kind) {
    case 'array': {
      const element = value.element.kind === 'mixed' && !options.mixedArrays ? settled(value.element) : value.element;
      return element.kind === 'mixed' && !options.mixedArrays ? { kind: 'tuple', items: element.items.map((item) => finalInferred(item, options)) } :
        { kind: 'array', element: finalInferred(element, options) };
    }
    case 'object': return { kind: 'object', fields: new Map([...value.fields].map(([name, field]) => [name, finalInferred(field, options)])) };
    case 'tuple': return { kind: 'tuple', items: value.items.map((item) => finalInferred(item, options)) };
    case 'map': return { kind: 'map', key: value.key, value: finalInferred(value.value, options) };
    default: return value;
  }
}

/** The names of the setting `column_names_for_schema_inference`, for data without names. */
export function givenColumnNames(settings: FormatSettings, count: number): readonly string[] | undefined {
  const text = settings.text('column_names_for_schema_inference', '');
  if (text.trim() === '') return undefined;
  const names = text.split(',').map((name) => name.trim());
  if (names.length !== count) {
    fail('CANNOT_EXTRACT_TABLE_STRUCTURE', 'The table structure cannot be extracted: ' +
      `The number of column names ${names.length} differs with the number of types ${count}`);
  }
  return names;
}

function withoutNullable(type: string): string {
  return type.startsWith('Nullable(') ? type.slice(9, -1) : type;
}

/** The type of a Dynamic value in JSON input; undefined when it is a plain String. */
export function inferJsonType(text: string, settings: FormatSettings): string | undefined {
  const options = inferenceOptions(settings);
  if (/^\{\s*\}$/.test(text)) return undefined;
  const value = inferJsonValue(text, options);
  return value === undefined || value.kind === 'null' ? undefined : withoutNullable(inferredTypeName(value, options.nullable, options.nullableTuples));
}

/** The type of a Dynamic value in a text field. */
export function inferTextType(
  text: string, settings: FormatSettings, source: 'field' | 'csv' | 'csvQuoted' | 'quoted',
): string | undefined {
  const options = inferenceOptions(settings);
  const value = source === 'quoted' ? inferLiteral(text, options) :
    source === 'field' ? inferEscapedField(text, options) : inferCsvField(text, source === 'csvQuoted', options);
  return value === undefined || hasUnknown(value) ? undefined : withoutNullable(inferredTypeName(value, options.nullable, options.nullableTuples));
}

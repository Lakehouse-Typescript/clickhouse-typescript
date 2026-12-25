import { ClickHouseError } from '../error-definitions.js';
import {
  arrayElementDataType, isArrayDataType, isLowCardinalityDataType, isNullableDataType, isTupleDataType, lowCardinalityElementDataType,
  tupleFields, type DataType,
} from '../storage/types.js';
import { constantSystemRows } from './system-catalog.js';

export type TextComparator = (left: string, right: string) => number;

/** The names that ICU had for some collations before they had to fit into a language tag. */
const COLLATION_NAMES: Readonly<Record<string, string>> = { dictionary: 'dict', gb2312han: 'gb2312', phonebook: 'phonebk', traditional: 'trad' };

let locales: ReadonlySet<string> | undefined;
const comparators = new Map<string, TextComparator>();
const decoder = new TextDecoder();

/** The order of texts in a language, for `ORDER BY … COLLATE`. */
export function collationComparator(name: string): TextComparator {
  const known = comparators.get(name);
  if (known !== undefined) return known;
  locales ??= new Set((constantSystemRows('collations') ?? []).map((row) => String(row.name).toLowerCase()));
  const [locale = '', keywords] = name.toLowerCase().replaceAll('-', '_').split('@', 2);
  if (!locales.has(locale)) throw new ClickHouseError('UNSUPPORTED_COLLATION_LOCALE', `Unsupported collation locale: ${name.toLowerCase()}`);
  let comparator: TextComparator;
  if (locale === 'en_us_posix') comparator = (left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right));
  else {
    const collation = /(?:^|;)collation=(\w+)/.exec(keywords ?? '')?.[1];
    const tag = locale.replaceAll('_', '-') + (collation === undefined ? '' : `-u-co-${COLLATION_NAMES[collation] ?? collation}`);
    try {
      comparator = new Intl.Collator(tag).compare;
    } catch {
      throw new ClickHouseError('UNSUPPORTED_COLLATION_LOCALE', `Unsupported collation locale: ${name.toLowerCase()}`);
    }
  }
  comparators.set(name, comparator);
  return comparator;
}

function hasCollatedText(type: DataType): boolean {
  if (isLowCardinalityDataType(type)) return hasCollatedText(lowCardinalityElementDataType(type) as DataType);
  if (isNullableDataType(type)) return hasCollatedText(type.slice('Nullable('.length, -1) as DataType);
  if (isArrayDataType(type)) return hasCollatedText(arrayElementDataType(type));
  return isTupleDataType(type) ? tupleFields(type).some((field) => hasCollatedText(field.type)) : type === 'String';
}

/** Reports a COLLATE clause that names no language, or that belongs to values without text. */
export function checkCollation(name: string, type: DataType | undefined): void {
  collationComparator(name);
  if (type !== undefined && !hasCollatedText(type)) {
    throw new ClickHouseError('BAD_COLLATION', 'Collations could be specified only for String, LowCardinality(String), Nullable(String) ' +
      'or for Array or Tuple, containing them.');
  }
}

/** Compares values with the text in them in the order of a language, and all else with `compare`. */
export function compareCollated(
  left: unknown, right: unknown, comparator: TextComparator, compare: (left: unknown, right: unknown) => number,
): number {
  const isText = (value: unknown): value is string | Uint8Array => typeof value === 'string' || value instanceof Uint8Array;
  if (isText(left) && isText(right)) {
    return comparator(typeof left === 'string' ? left : decoder.decode(left), typeof right === 'string' ? right : decoder.decode(right));
  }
  if (!Array.isArray(left) || !Array.isArray(right)) return compare(left, right);
  for (let index = 0; index < left.length && index < right.length; index += 1) {
    const result = compareCollated(left[index], right[index], comparator, compare);
    if (result !== 0) return result;
  }
  return left.length - right.length;
}

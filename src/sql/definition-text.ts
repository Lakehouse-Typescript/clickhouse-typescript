import { splitTupleArguments } from '../storage/types.js';
import { functionCatalogRows } from './function-catalog.js';
import { tokenize } from './lexer.js';
import { StatementFormatter } from './query-format-definitions.js';
import { quoteName, quoteText } from '../storage/quote-name.js';
import { INDENT, singleLineQuery } from './query-format.js';
import { parseQueries } from './query-source.js';
import { typeText } from './type-text.js';

export { forceQuoteName, quoteName, quoteText } from '../storage/quote-name.js';
export { INDENT } from './query-format.js';

const MAXIMUM_CACHED_TEXTS = 10_000;
const cachedTexts = new Map<string, string>();

function cached(key: string, format: () => string): string {
  const known = cachedTexts.get(key);
  if (known !== undefined) return known;
  if (cachedTexts.size >= MAXIMUM_CACHED_TEXTS) cachedTexts.clear();
  const text = format();
  cachedTexts.set(key, text);
  return text;
}

/** Texts that the server prints as they are. They need no formatter, which takes long to load. */
const PLAIN = /^(?:[A-Za-z_]\w*|-?\d{1,15}|'[^'\\\n\t]*'|(?:to(?:YYYYMM|YYYYMMDD|Date|DateTime|StartOf[A-Z][a-z]+|Monday|Year|String)|lower|upper|now|today|cityHash64|intHash32|xxHash64|rand|tuple|generateUUIDv4)\((?:[a-z]\w*)?\))$/;
const PLAIN_TUPLE = /^\([A-Za-z_]\w*(?:, [A-Za-z_]\w*)*\)$/;

/** An expression as the server writes it in a table definition, on one line. */
export function expressionText(sql: string): string {
  if ((PLAIN.test(sql) || PLAIN_TUPLE.test(sql)) && !/^(?:true|false|null|inf|nan|all|distinct|select|values|top|table|from|case)$/i.test(sql)) return sql;
  return cached('e' + sql, () => singleLineQuery(selectText(`SELECT ${withFunctionNames(sql)}`)).slice('SELECT '.length));
}

/** A query with the line breaks and the indentation of the server. */
export function selectText(sql: string): string {
  return cached('s' + sql, () => {
    const { statements, details } = parseQueries(sql);
    return new StatementFormatter(details).format(statements[0]!);
  });
}

export function selectLineText(sql: string): string {
  return singleLineQuery(selectText(sql));
}

export function indented(text: string, levels: number): string {
  return text.split('\n').map((line) => INDENT.repeat(levels) + line).join('\n');
}

let functionNames: ReadonlyMap<string, string> | undefined;

function canonicalFunctionName(name: string): string | undefined {
  functionNames ??= new Map(functionCatalogRows().filter((row) => row.case_insensitive === 1 && row.alias_to === '')
    .map((row) => [String(row.name).toLowerCase(), String(row.name)]));
  return functionNames.get(name.toLowerCase());
}

/** Function names whose letter case does not matter get the letter case of their definition. */
function withFunctionNames(sql: string): string {
  let result = '';
  let position = 0;
  const tokens = tokenize(sql);
  tokens.forEach((token, index) => {
    if (token.kind !== 'word' || tokens[index + 1]?.text !== '(' || tokens[index + 1]?.kind !== 'symbol') return;
    const name = canonicalFunctionName(token.text);
    if (name === undefined || name === token.text) return;
    result += sql.slice(position, token.position) + name;
    position = token.end;
  });
  return result + sql.slice(position);
}

/** The query of a projection. Its ORDER BY is a list of expressions, or a tuple of them, without directions. */
export function projectionText(sql: string): string {
  const text = selectText(sql);
  const start = /^ORDER BY[ \n]/m.exec(text)?.index;
  if (start === undefined) return text;
  const order = text.slice(start).replace(/ ASC(?=,?$)/gm, '');
  const only = /^ORDER BY (.*)$/.exec(order)?.[1];
  const elements = only === undefined ? [] : keyElements(only);
  return text.slice(0, start) + (elements.length > 1 ? `ORDER BY\n${indented(elements.join(',\n'), 1)}` : order);
}

/** The elements of a key such as `(a, b)`, `tuple(a, b)` or `a DESC`, formatted. */
export function keyElements(sql: string): readonly string[] {
  const list = /^(?:tuple\s*)?\(([\s\S]*)\)$/i.exec(sql.trim());
  // `(a) + (b)` also starts and ends with parentheses.
  const elements = list === null || !isBalanced(list[1]!) ? undefined : splitTupleArguments(list[1]!);
  if (elements === undefined) return [directedText(sql.trim())];
  return elements.filter((element) => element.trim() !== '').map((element) => directedText(element.trim()));
}

/** The elements of a key as the user wrote them. */
export function rawKeyElements(sql: string): readonly { readonly sql: string; readonly descending: boolean }[] {
  const text = sql.trim();
  const list = /^(?:tuple\s*)?\(([\s\S]*)\)$/i.exec(text)?.[1];
  const elements = list === undefined || !isBalanced(list) ? undefined : splitTupleArguments(list);
  return (elements ?? [text]).map((element) => element.trim()).filter((element) => element !== '').map((element) => {
    const direction = DIRECTION.exec(element)?.[1]?.toUpperCase();
    return { sql: element.replace(DIRECTION, ''), descending: direction?.startsWith('DESC') === true };
  });
}

function isBalanced(text: string): boolean {
  let depth = 0;
  for (const token of tokenize(text)) {
    if (token.kind !== 'symbol') continue;
    if (token.text === '(') depth += 1;
    else if (token.text === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

const DIRECTION = /\s+(ASC|DESC|ASCENDING|DESCENDING)$/i;

function directedText(sql: string): string {
  const direction = DIRECTION.exec(sql)?.[1]?.toUpperCase();
  return expressionText(sql.replace(DIRECTION, '')) + (direction?.startsWith('DESC') === true ? ' DESC' : '');
}

/** A sorting key, primary key or partition key as SHOW CREATE TABLE prints it. */
export function keyText(sql: string): string {
  const text = sql.trim();
  const elements = keyElements(text);
  if (elements.length === 0) return 'tuple()';
  if (/^tuple\s*\(/i.test(text)) return isBalanced(text.replace(/^tuple\s*\(([\s\S]*)\)$/i, '$1')) ? `tuple(${elements.join(', ')})` : expressionText(text);
  return /^\([\s\S]*\)$/.test(text) && isBalanced(text.slice(1, -1)) ? `(${elements.join(', ')})` : directedText(text);
}

/** The key as the columns of system.tables print it: without parentheses and directions. */
export function keyColumnsText(sql: string): string {
  return keyElements(sql).map((element) => element.replace(/ DESC$/, '')).join(', ');
}

const NAMED_ELEMENT = /^(`(?:[^`\\]|\\.)*`|[A-Za-z_]\w*) ([\s\S]+)$/;

/** A data type with a line for each element of its tuples, as SHOW CREATE TABLE prints it. */
export function multilineTypeText(type: string, indent = 0): string {
  return cached(`t${indent} ${type}`, () => multilineType(typeText(type), indent));
}

/** A data type as DESCRIBE prints it: with a line for each named element of its tuples. */
export function prettyTypeText(type: string): string {
  return cached(`p ${type}`, () => multilineType(typeText(type), 0, true));
}

function multilineType(type: string, indent: number, namedOnly = false): string {
  const match = /^(\w+)\(([\s\S]*)\)$/.exec(type);
  if (match === null) return type;
  const [, family = '', content = ''] = match;
  if (family === 'Enum8' || family === 'Enum16' || family === 'JSON' || (namedOnly && family === 'Nullable')) return type;
  const elements = splitTupleArguments(content);
  if (elements === undefined) return type;
  const hasLines = family === 'Tuple' && (namedOnly ? elements.some((element) => NAMED_ELEMENT.test(element.trim())) : elements.length > 1);
  if (!hasLines) return `${family}(${elements.map((element) => namedElement(element, indent, namedOnly)).join(', ')})`;
  const pad = '\n' + INDENT.repeat(indent + 1);
  return `Tuple(${elements.map((element) => pad + namedElement(element, indent + 1, namedOnly)).join(',')})`;
}

function namedElement(element: string, indent: number, namedOnly: boolean): string {
  const named = NAMED_ELEMENT.exec(element.trim());
  return named === null ? multilineType(element.trim(), indent, namedOnly) : `${named[1]!} ${multilineType(named[2]!, indent, namedOnly)}`;
}

/** A name in a statement such as `CREATE TABLE db.t`. */
export function qualifiedNameText(database: string, name: string): string {
  return `${quoteName(database)}.${quoteName(name)}`;
}

export function commentText(comment: string | undefined): string | undefined {
  return comment === undefined || comment === '' ? undefined : `COMMENT ${quoteText(comment)}`;
}

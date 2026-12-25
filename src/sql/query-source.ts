import { createRequire } from 'node:module';
import { ClickHouseError } from '../error-definitions.js';
import { type QueryToken, type QueryTokenType, queryTokens } from './query-tokens.js';

/** A node of the syntax tree from @clickhouse/parser. The tree closely follows the server's own tree. */
export interface QueryNode {
  readonly type?: string;
  readonly [key: string]: unknown;
}

export type Parser = typeof import('@clickhouse/parser');

let loadedParser: Parser | undefined;

/** The parser package is large, so it is only loaded for the functions that need it. */
export function queryParser(): Parser {
  loadedParser ??= createRequire(import.meta.url)('@clickhouse/parser') as Parser;
  return loadedParser;
}

export function isQueryNode(value: unknown): value is QueryNode {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function nodeList(value: unknown): readonly QueryNode[] {
  return Array.isArray(value) ? value.filter(isQueryNode) : isQueryNode(value) &&
    Array.isArray(value.children) ? nodeList(value.children) : [];
}

export function childNode(value: unknown): QueryNode | undefined {
  return isQueryNode(value) ? value : undefined;
}

/** The server checks this while it parses. */
export function checkTies(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  const node = value as QueryNode;
  if (node.limit_with_ties === true && node.order_by === undefined && node.order_by_all !== true) {
    throw new ClickHouseError('WITH_TIES_WITHOUT_ORDER_BY', 'Can not use WITH TIES without ORDER BY');
  }
  for (const item of Object.values(value)) checkTies(item);
}

/** What the parser does not keep from the source, but the server does. */
export interface SourceDetails {
  /** The expressions that are in parentheses. */
  readonly grouped: ReadonlySet<QueryNode>;
  /** The text of literals. */
  readonly literals: ReadonlyMap<QueryNode, string>;
  /** How the queries of UNION, INTERSECT and EXCEPT are connected. */
  readonly sets: ReadonlyMap<QueryNode, SetGroup>;
  /** The values of settings. The parser does not keep the difference between 10 and '10'. */
  readonly settings: ReadonlyMap<QueryNode, ReadonlyMap<string, QueryNode>>;
}

/** The literal for the text of a number, with the type that the server uses. */
function numberLiteral(text: string): QueryNode {
  const digits = text.replace(/^[+-]|_/g, '');
  const sign = text.startsWith('-') ? '-' : '';
  if (/^(?:\d+|0x[\da-f]+|0b[01]+)$/i.test(digits)) {
    const value = BigInt(digits);
    if (value <= (sign === '' ? 0xffffffffffffffffn : 0x8000000000000000n)) {
      return { type: 'Literal', value_type: sign === '' ? 'UInt64' : 'Int64', value: `${sign}${value}` };
    }
  }
  return { type: 'Literal', value_type: 'Float64', value: Number(`${sign}${digits}`) };
}

export interface SetGroup {
  readonly items: (QueryNode | SetGroup)[];
  /** The operators between the items. */
  readonly operators: string[];
}

const LITERAL_TOKENS: ReadonlySet<QueryTokenType> = new Set([
  'Number', 'Minus', 'StringLiteral', 'Comma', 'OpeningRoundBracket', 'ClosingRoundBracket', 'OpeningSquareBracket',
  'ClosingSquareBracket',
]);

export interface SourceText {
  readonly sql: string;
  readonly tokens: readonly QueryToken[];
  readonly text: string;
  /** Index of the matching bracket for each round bracket. */
  readonly partner: ReadonlyMap<number, number>;
  readonly byBegin: ReadonlyMap<number, number>;
  readonly byEnd: ReadonlyMap<number, number>;
}

export function sourceText(sql: string): SourceText {
  // The positions of the parser count UTF-16 units. One byte for each unit gives the same positions for the tokens.
  const text = sql.replace(/[^\0-\x7f]/g, (character) => /\s/.test(character) ? ' ' : '\u0001');
  const tokens = queryTokens(Buffer.from(text, 'latin1')).filter(({ type }) => type !== 'Whitespace' && type !== 'Comment');
  const partner = new Map<number, number>();
  const open: number[] = [];
  tokens.forEach(({ type }, index) => {
    if (type === 'OpeningRoundBracket') open.push(index);
    else if (type === 'ClosingRoundBracket') {
      const begin = open.pop();
      if (begin === undefined) return;
      partner.set(begin, index);
      partner.set(index, begin);
    }
  });
  return {
    sql, tokens, text, partner, byBegin: new Map(tokens.map(({ begin }, index) => [begin, index])),
    byEnd: new Map(tokens.map(({ end }, index) => [end, index])),
  };
}

const GROUPED_TYPES = new Set([
  'Literal', 'Identifier', 'Function', 'Subquery', 'QueryParameter', 'Asterisk', 'QualifiedAsterisk', 'ColumnsRegexpMatcher',
  'ColumnsListMatcher', 'QualifiedColumnsRegexpMatcher', 'QualifiedColumnsListMatcher',
]);

/** The parser drops parentheses around expressions, so they are found again with the positions of the nodes. */
class ParenthesesFinder {
  readonly grouped = new Set<QueryNode>();
  readonly literals = new Map<QueryNode, string>();
  readonly sets = new Map<QueryNode, SetGroup>();
  readonly settings = new Map<QueryNode, ReadonlyMap<string, QueryNode>>();
  /** Opening brackets of calls. */
  readonly owned = new Set<number>();
  /** Commas behind the last expression of a SELECT, and if the server allows them. */
  readonly selectCommas = new Map<number, boolean>();

  constructor(private readonly source: SourceText) {}

  private range(value: QueryNode): readonly [number, number] | undefined {
    const location = childNode(value.location);
    const first = Number(childNode(location?.start)?.offset);
    const last = Number(childNode(location?.end)?.offset);
    const { tokens, byBegin, byEnd } = this.source;
    // Some positions include white space or comments.
    const begin = byBegin.get(first) ?? tokens.findIndex((token) => token.begin >= first);
    const end = byEnd.get(last) ?? tokens.findLastIndex((token) => token.end <= last);
    return begin < 0 || end < begin ? undefined : [begin, end];
  }

  visit(value: unknown): void {
    if (Array.isArray(value)) {
      for (const item of value) this.visit(item);
      return;
    }
    if (!isQueryNode(value)) return;
    if (value.type !== undefined && GROUPED_TYPES.has(value.type)) this.mark(value);
    if (value.type === 'Literal') this.keepText(value);
    if (value.type === 'SelectQuery') this.findLastComma(value);
    if (value.type === 'SelectWithUnionQuery' || value.type === 'SelectIntersectExceptQuery') this.connect(value);
    if (value.type === 'TableExpression') this.addColumnAliases(value);
    if (value.type === 'Settings') {
      this.addParameters(value);
      this.keepSettings(value);
    }
    if (value.type === 'DictionaryLayout' && /\blayout\s*\(\s*\w+\s*\)/i.test(this.source.text)) {
      (value as Record<string, unknown>).no_parens = true;
    }
    for (const [key, item] of Object.entries(value)) {
      if (key !== 'location' && item !== null && typeof item === 'object') this.visit(item);
    }
  }

  /** Numbers, and arrays and tuples of numbers and strings. White space stays only behind commas. */
  private keepText(value: QueryNode): void {
    const range = this.range(value);
    if (range === undefined) return;
    const { tokens, sql } = this.source;
    let result = '';
    for (let index = range[0]; index <= range[1]; index += 1) {
      const { type, begin, end } = tokens[index]!;
      if (!LITERAL_TOKENS.has(type)) return;
      if (tokens[index - 1]?.type === 'Comma' && index > range[0] && tokens[index - 1]!.end < begin) result += ' ';
      result += sql.slice(begin, end);
    }
    const isNumber = value.value_type === 'Array' || value.value_type === 'Tuple' || /^-?[\w.]+(?:[+-]\d+)?$/.test(result);
    if (isNumber && !result.startsWith("'")) this.literals.set(value, result);
  }

  private findLastComma(query: QueryNode): void {
    const last = nodeList(query.select).at(-1);
    const range = last === undefined ? undefined : this.range(last);
    if (range === undefined) return;
    let index = range[1] + 1;
    while (this.source.tokens[index]?.type === 'ClosingRoundBracket' && this.grouped.has(last!)) index += 1;
    if (this.source.tokens[index]?.type === 'Comma') this.selectCommas.set(index, typeof last!.alias !== 'string');
  }

  /** The parser accepts "SET a = {name:Type}" but drops the parameter. */
  private addParameters(settings: QueryNode): void {
    const changes = childNode(settings.changes) as Record<string, unknown> | undefined;
    for (const [name, value] of Object.entries(changes ?? {})) {
      if (value !== '') continue;
      const parameter = new RegExp(`\\b${name}\\s*=\\s*\\{\\s*(\\w+)\\s*:\\s*([^}]+?)\\s*\\}`).exec(this.source.sql);
      if (parameter !== null) changes![name] = { type: 'QueryParameter', name: parameter[1], param_type: parameter[2] };
    }
  }

  private keepSettings(settings: QueryNode): void {
    const range = this.range(settings);
    if (range === undefined) return;
    const { tokens, sql } = this.source;
    const values = new Map<string, QueryNode>();
    for (let index = range[0]; index <= range[1]; index += 1) {
      const isNegative = tokens[index + 2]?.type === 'Minus';
      const value = tokens[index + (isNegative ? 3 : 2)];
      if (tokens[index + 1]?.type !== 'Equals' || value === undefined) continue;
      const name = sql.slice(tokens[index]!.begin, tokens[index]!.end).replace(/^[`"]|[`"]$/g, '');
      const text = childNode(settings.changes)?.[name];
      if (value.type === 'StringLiteral' && !isNegative) values.set(name, { type: 'Literal', value_type: 'String', value: text });
      else if (value.type === 'Number') values.set(name,
        numberLiteral(`${isNegative ? '-' : ''}${sql.slice(value.begin, value.end)}`));
    }
    this.settings.set(settings, values);
  }

  /** The parser accepts "FROM t AS a(x, y)" but drops the names of the columns. */
  private addColumnAliases(table: QueryNode): void {
    const source = childNode(table.subquery) ?? childNode(table.table_function) ?? childNode(table.database_and_table_name);
    const range = source === undefined ? undefined : this.range(source);
    if (range === undefined || typeof source?.alias !== 'string' || isQueryNode(table.column_aliases)) return;
    const { tokens, partner, sql } = this.source;
    const text = (index: number): string => {
      const token = tokens[index];
      return token === undefined ? '' : sql.slice(token.begin, token.end).replace(/^[`"]|[`"]$/g, '');
    };
    // Some positions of tables include the alias or the names of the columns.
    let first = range[0] + 1;
    while (first <= range[1] + 3 && !(tokens[first]?.type === 'OpeningRoundBracket' &&
        text(first - 1) === source.alias)) first += 1;
    const last = first > range[1] + 3 ? undefined : partner.get(first);
    if (last === undefined) return;
    const children = tokens.slice(first + 1, last).filter(({ type }) => type !== 'Comma')
      .map((token) => ({ type: 'Identifier', name: text(tokens.indexOf(token)) }));
    (table as Record<string, unknown>).column_aliases = { type: 'ExpressionList', children };
  }

  private connect(query: QueryNode): void {
    const selects: QueryNode[] = [];
    const collect = (item: QueryNode): void => {
      if (item.type === 'SelectQuery') selects.push(item);
      else nodeList(item.selects).forEach(collect);
    };
    collect(query);
    if (selects.length < 2) return;
    const { tokens, text } = this.source;
    const groups: SetGroup[] = [{ items: [], operators: [] }];
    let position = this.range(query)?.[0] ?? Infinity;
    const readTo = (end: number): void => {
      for (; position < end; position += 1) {
        const { type, begin, end: tokenEnd } = tokens[position]!;
        const group = groups.at(-1)!;
        if (type === 'OpeningRoundBracket') groups.push({ items: [], operators: [] });
        else if (type === 'ClosingRoundBracket') {
          if (groups.length === 1) return;
          groups.pop();
          groups.at(-1)!.items.push(group.items.length === 1 ? group.items[0]! : group);
        } else {
          const word = text.slice(begin, tokenEnd).toUpperCase();
          if (word === 'ALL' || word === 'DISTINCT') group.operators.push(`${group.operators.pop() ?? ''} ${word}`);
          else group.operators.push(word);
        }
      }
    };
    for (const select of selects) {
      const range = this.range(select);
      if (range === undefined) return;
      readTo(range[0]);
      groups.at(-1)!.items.push(select);
      position = range[1] + 1;
    }
    let end = position;
    while (groups.length > 1 && tokens[end]?.type === 'ClosingRoundBracket' && end - position < groups.length - 1) end += 1;
    readTo(end);
    const [root] = groups;
    const [only] = root!.items;
    this.sets.set(query, root!.items.length === 1 && only !== undefined && 'operators' in only ? only as SetGroup : root!);
  }

  private mark(value: QueryNode): void {
    const range = this.range(value);
    if (range === undefined) return;
    const { tokens, partner, text } = this.source;
    let [begin, end] = range;
    let depth = 0;
    if (typeof value.alias === 'string' && tokens[begin]?.type === 'OpeningRoundBracket') {
      // The position of "(a) AS x" has the parentheses and the alias.
      const last = partner.get(begin);
      const word = last === undefined ? undefined : tokens[last + 1];
      const hasAs = word !== undefined && /^as$/i.test(text.slice(word.begin, word.end));
      if (last !== undefined && last + (hasAs ? 2 : 1) === end) {
        let inside = begin;
        let insideEnd = last;
        depth = 1;
        while (tokens[inside + 1]?.type === 'OpeningRoundBracket' && partner.get(inside + 1) === insideEnd - 1) {
          inside += 1;
          insideEnd -= 1;
          depth += 1;
        }
        const ownBrackets = value.type === 'Subquery' || value.type === 'Literal' && value.value_type === 'Tuple' ||
          value.type === 'Function' && value.name === 'tuple' && value.is_operator === true;
        if (ownBrackets) depth -= 1;
        else this.own(value, inside + 1);
      }
    } else this.own(value, begin);
    while (tokens[begin - 1]?.type === 'OpeningRoundBracket' && partner.get(begin - 1) === end + 1 &&
        !this.owned.has(begin - 1)) {
      const before = tokens[begin - 2];
      if (before !== undefined && /^(?:using|rollup|cube)$/i.test(text.slice(before.begin, before.end))) break;
      begin -= 1;
      end += 1;
      depth += 1;
    }
    // The server reads a literal tuple and a subquery with any number of parentheses in one step.
    const collapses = value.type === 'Subquery' || value.type === 'Literal' && value.value_type === 'Tuple' &&
      typeof value.alias !== 'string';
    if (depth > 0 && !collapses) this.grouped.add(value);
  }

  /** Remembers the brackets around the arguments of a call. */
  private own(value: QueryNode, first: number): void {
    if (value.type === 'Identifier' || value.type === 'Literal') return;
    if (value.type === 'Function' && value.is_operator === true) return;
    const { tokens, partner, text } = this.source;
    const name = tokens[first];
    if (name === undefined || name.type !== 'BareWord' && name.type !== 'QuotedIdentifier' ||
        /^(?:interval|case|not)$/i.test(text.slice(name.begin, name.end))) return;
    let index = first + 1;
    while (tokens[index]?.type === 'OpeningRoundBracket') {
      this.owned.add(index);
      index = (partner.get(index) ?? tokens.length) + 1;
    }
  }
}

/** Removes what formatting must not see: comments and positions. The nodes stay the same objects. */
function removeDetails(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) removeDetails(item);
    return;
  }
  if (!isQueryNode(value)) return;
  const record = value as Record<string, unknown>;
  delete record.leadingComments;
  delete record.trailingComments;
  delete record.location;
  for (const item of Object.values(record)) if (item !== null && typeof item === 'object') removeDetails(item);
}

export interface ParsedQueries {
  readonly statements: readonly QueryNode[];
  readonly details: SourceDetails;
  /** Position of a comma behind the last argument of a call, which the parser accepts but the server does not. */
  readonly extraComma: number | undefined;
}

const OPERAND_ENDS: ReadonlySet<string> = new Set([
  'BareWord', 'QuotedIdentifier', 'Number', 'StringLiteral', 'ClosingRoundBracket', 'ClosingSquareBracket', 'ClosingCurlyBrace',
  'Dot', 'Asterisk',
]);
const WORDS_BEFORE_EXPRESSIONS =
  /^(?:select|distinct|all|and|or|not|when|then|else|case|between|where|prewhere|having|qualify|by|limit|offset|in|like|ilike|on|set|with|is|div|mod)$/i;

/** Spellings that the server knows and the parser package does not. The positions stay the same. */
function plainNumbers(sql: string): string {
  const { tokens, text } = sourceText(sql);
  const word = (index: number): string => tokens[index]?.type === 'BareWord'
    ? text.slice(tokens[index]!.begin, tokens[index]!.end) : '';
  const startsOperand = (index: number): boolean => tokens[index - 1] === undefined ||
    !OPERAND_ENDS.has(tokens[index - 1]!.type) ||
    WORDS_BEFORE_EXPRESSIONS.test(word(index - 1));
  let result = sql;
  tokens.forEach(({ type, begin }, index) => {
    if (type === 'Plus' && startsOperand(index)) {
      let next = index + 1;
      if (tokens[next]?.type !== 'Number') return;
      do next += 1; while (tokens[next]?.type === 'ClosingRoundBracket');
      if (tokens[next]?.type === 'DoubleColon' || tokens[index - 1]?.type === 'Minus') {
        throw new ClickHouseError('NOT_IMPLEMENTED', 'Formatting "+" before a number in a cast is not supported');
      }
    }
    if (!/^(?:infinity|nan)$/i.test(word(index)) || ['Dot', 'OpeningRoundBracket'].includes(tokens[index + 1]?.type ?? '')) {
      return;
    }
    if (word(index).length > 3 && startsOperand(index)) result = `${result.slice(0, begin)}inf     ${result.slice(begin + 8)}`;
    const minus = tokens[index - 1];
    if (word(index).length === 3 && minus?.type === 'Minus' && startsOperand(index - 1)) {
      result = `${result.slice(0, minus.begin)} ${result.slice(minus.end)}`;
    }
  });
  return result;
}

export function parseQueries(source: string): ParsedQueries {
  const sql = plainNumbers(source);
  const statements = queryParser().parse(sql) as unknown as readonly QueryNode[];
  const tokenized = sourceText(sql);
  const finder = new ParenthesesFinder(tokenized);
  finder.visit(statements);
  removeDetails(statements);
  const { tokens, partner } = tokenized;
  let extraComma: number | undefined;
  tokens.forEach(({ type }, index) => {
    const next = tokens[index + 1];
    const allowed = finder.selectCommas.get(index);
    if (type !== 'Comma' || extraComma !== undefined || allowed === true && next?.type !== 'ClosingRoundBracket') return;
    const afterCall = next?.type === 'ClosingRoundBracket' && finder.owned.has(partner.get(index + 1) ?? -1);
    if (next === undefined || next.type === 'Semicolon' || next.type === 'ClosingSquareBracket' || afterCall ||
        allowed !== undefined) {
      extraComma = next?.begin ?? sql.length;
    }
  });
  return { statements, extraComma, details: { grouped: finder.grouped, literals: finder.literals, sets: finder.sets,
    settings: finder.settings } };
}

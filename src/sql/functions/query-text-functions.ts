import { ClickHouseError } from '../../error-definitions.js';
import type { DataType } from '../../storage/types.js';
import { parseStatement } from '../parser.js';
import { randomSeed } from '../generate-random.js';
import { StatementFormatter } from '../query-format-definitions.js';
import { serializeQueryJson } from '../query-json.js';
import { StatementJsonWriter } from '../query-json-definitions.js';
import { QueryJsonReader } from '../query-json-reader.js';
import { obfuscateQuery } from '../query-obfuscate.js';
import { checkTies, parseQueries, type ParsedQueries } from '../query-source.js';
import { QUERY_TOKEN_TYPES, type QueryToken, queryTokens } from '../query-tokens.js';
import { ANY_COUNT, STRING_RULE, wrongArgument } from './argument-errors.js';
import { HIGHLIGHT_TYPES, highlightQuery as queryHighlights } from './query-highlight.js';
import { normalizedQueryHash, normalizeQuery, unorderedQueryHash } from './query-normalize.js';
import { illegalType, type ScalarFunction } from './registry.js';
import { bytesOf, integerType, isStringLike, stringFromBytes } from './support.js';

const TOKEN_ERRORS: Readonly<Record<string, string>> = {
  Error: 'Unrecognized token',
  ErrorMultilineCommentIsNotClosed: 'Multiline comment is not closed',
  ErrorSingleQuoteIsNotClosed: 'Single quoted string is not closed',
  ErrorDoubleQuoteIsNotClosed: 'Double quoted string is not closed',
  ErrorBackQuoteIsNotClosed: 'Back quoted string is not closed',
  ErrorSingleExclamationMark: 'Exclamation mark can only occur in != operator',
  ErrorSinglePipeMark: 'Pipe symbol could only occur in || operator',
  ErrorWrongNumber: 'Wrong number',
};

/** Bytes of the query that an error message shows. */
const ERROR_TEXT_LENGTH = 160;

function syntaxError(bytes: Buffer, begin: number, reason = ''): ClickHouseError {
  const token = queryTokens(bytes).find((item) => item.end > begin && item.type !== 'Whitespace' && item.type !== 'Comment');
  const position = token?.begin ?? bytes.length;
  const name = token === undefined || token.type === 'Semicolon' ? 'end of query'
    : bytes.toString('utf8', token.begin, token.end);
  const lines = bytes.toString('latin1', 0, position).split('\n');
  const line = bytes.includes(10) ? ` (line ${lines.length}, col ${lines.at(-1)!.length + 1})` : '';
  const rest = bytes.toString('utf8', position, position + ERROR_TEXT_LENGTH);
  const more = bytes.length > position + ERROR_TEXT_LENGTH ? '... ' : '. ';
  return new ClickHouseError('SYNTAX_ERROR', `Syntax error${reason}: failed at position ${position +
    1} (${name})${line}: ${rest}${more}`);
}

/** The engine's own parser knows some queries that the parser package does not. */
function isKnownQuery(sql: string): boolean {
  try {
    parseStatement(sql);
    return true;
  } catch {
    return false;
  }
}

const isWord = (bytes: Buffer, token: QueryToken | undefined, pattern: RegExp): boolean =>
  token?.type === 'BareWord' && pattern.test(bytes.toString('latin1', token.begin, token.end));

/** Number of tokens before the data of an INSERT. The data can be any text. */
function insertHeadLength(bytes: Buffer, tokens: readonly QueryToken[]): number | undefined {
  if (!isWord(bytes, tokens[0], /^insert$/i)) return undefined;
  let depth = 0;
  for (let index = 3; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type === 'OpeningRoundBracket') depth += 1;
    else if (token.type === 'ClosingRoundBracket') depth -= 1;
    if (depth > 0) continue;
    if (isWord(bytes, token, /^(?:select|with)$/i)) return undefined;
    if (isWord(bytes, token, /^values$/i)) return index + 1;
    if (isWord(bytes, token, /^format$/i) && tokens[index + 1]?.type !== 'OpeningRoundBracket') return index + 2;
  }
  return undefined;
}

/** The parser package reads these escape sequences in another way than the server. */
const UNSURE_ESCAPE = /\\x(?![0-9a-f]{2})/i;

function parseOne(source: Buffer, text: string, name: string): ParsedQueries {
  let bytes = source;
  let sql = text;
  let tokens = queryTokens(bytes).filter(({ type }) => type !== 'Whitespace' && type !== 'Comment');
  const head = insertHeadLength(bytes, tokens);
  if (head !== undefined) {
    tokens = tokens.slice(0, head);
    const isText = bytes.length !== sql.length;
    bytes = bytes.subarray(0, tokens.at(-1)!.end);
    sql = isText ? bytes.toString('utf8') : bytes.toString('latin1');
  }
  if (tokens.every(({ type }) => type === 'Semicolon')) throw new ClickHouseError('SYNTAX_ERROR', 'Empty query');
  const broken = tokens.find(({ type }) => type.startsWith('Error'));
  if (broken !== undefined) {
    const { message } = syntaxError(bytes, broken.begin);
    throw new ClickHouseError('SYNTAX_ERROR', `${TOKEN_ERRORS[broken.type] ?? ''}: ${message}`);
  }
  const end = tokens.findIndex(({ type }) => type === 'Semicolon');
  if (end >= 0 && tokens.slice(end).some(({ type }) => type !== 'Semicolon')) {
    throw syntaxError(bytes, tokens[end]!.begin, ' (Multi-statements are not allowed)');
  }
  if (UNSURE_ESCAPE.test(sql)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${name} does not support this escape sequence`);
  }
  const byteAt = (position: number): number => Buffer.byteLength(sql.slice(0, position),
    bytes.length === sql.length ? 'latin1' : 'utf8');
  let parsed: ParsedQueries;
  try {
    parsed = parseQueries(sql);
  } catch (error) {
    if (error instanceof ClickHouseError) throw error;
    if (isKnownQuery(sql)) {
      throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${name} does not support the syntax of this query`);
    }
    const offset = (error as { readonly location?: { readonly start?: { readonly offset?: number } } }).location?.start?.offset;
    throw syntaxError(bytes, offset === undefined ? 0 : byteAt(offset));
  }
  if (parsed.extraComma !== undefined) throw syntaxError(bytes, byteAt(parsed.extraComma));
  const [statement] = parsed.statements;
  const isIncomplete = statement?.type === 'Explain' && statement.query === undefined ||
    statement?.type === 'InsertQuery' && statement.select === undefined && statement.infile === undefined && head === undefined;
  if (statement === undefined || isIncomplete) throw syntaxError(bytes, bytes.length);
  return parsed;
}

/** A result with characters that are not valid text. The bytes of the query are lost then. */
function checkText(sql: string, result: string, name: string): void {
  if (!result.includes('\uFFFD') || sql.includes('\uFFFD')) return;
  throw new ClickHouseError('NOT_IMPLEMENTED',
    `Function ${name} does not support strings that are not valid UTF-8 in this query`);
}

const WORD_TOKENS: ReadonlySet<string> = new Set(['BareWord', 'QuotedIdentifier', 'Number', 'StringLiteral']);

/**
 * The parser package writes the statements that have no layout of their own here, and it does not know every clause of them.
 * A result without a word of the query is an error, not a result.
 */
function checkComplete(bytes: Buffer, result: string, name: string): void {
  const words = (text: Buffer): string[] => queryTokens(text).filter(({ type }) => WORD_TOKENS.has(type))
    .map(({ begin, end }) => text.toString('utf8', begin, end).toLowerCase().replace(/^[`"]|[`"]$/g, ''));
  const written = new Set(words(Buffer.from(result)));
  const lost = words(bytes).find((word) => !written.has(word) && word !== 'table' && word !== 'as');
  if (lost !== undefined) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${name} does not support "${lost.toUpperCase()}" in this query`);
  }
}

/** These statements have their own layout in StatementFormatter. */
const OWN_LAYOUT = new Set([
  'SelectWithUnionQuery', 'SelectIntersectExceptQuery', 'Explain', 'InsertQuery', 'CreateQuery', 'CreateFunctionQuery',
  'AlterQuery',
  'Settings', 'DescribeQuery', 'ExecuteAsQuery',
]);

function formatQuery(value: unknown, name: string): string | Uint8Array {
  const bytes = Buffer.from(bytesOf(value));
  // The parser needs text. One character for each byte keeps text that is not UTF-8.
  const sql = typeof value === 'string' ? value : bytes.toString('latin1');
  const { statements, details } = parseOne(bytes, sql, name);
  const [statement] = statements;
  checkTies(statement);
  const result = new StatementFormatter(details).format(statement!, name.includes('SingleLine'));
  if (!OWN_LAYOUT.has(statement!.type ?? '')) checkComplete(bytes, result, name);
  checkText(sql, result, name);
  return typeof value === 'string' ? result : stringFromBytes(Buffer.from(result, 'latin1')) as string | Uint8Array;
}

function formatFunction(name: string): ScalarFunction {
  const orNull = name.endsWith('OrNull');
  return {
    name, arguments: 1,
    result: (args, context) => {
      if (args[0]!.type !== 'String') throw wrongArgument(args, 0, 'query', STRING_RULE.expected, context);
      return orNull ? 'Nullable(String)' : 'String';
    },
    prepare: () => ([value]) => {
      try {
        return formatQuery(value, name);
      } catch (error) {
        if (orNull && error instanceof ClickHouseError && error.errorName !== 'NOT_IMPLEMENTED') return null;
        throw error;
      }
    },
  };
}

function normalizeFunction(name: string, result: DataType, evaluate: (bytes: Uint8Array) => unknown): ScalarFunction {
  return {
    name, arguments: 1,
    result: ([argument], context) => {
      if (!isStringLike(argument!.type) || result !== 'String' && argument!.type !== 'String') {
        throw illegalType(context, argument!.declaredType);
      }
      if (argument!.type !== 'String') {
        throw new ClickHouseError('ILLEGAL_COLUMN', `Cannot apply function ${name} to fixed string`);
      }
      return result;
    },
    prepare: () => ([value]) => evaluate(bytesOf(value)),
  };
}

function enumType(names: readonly string[]): string {
  return `Enum8(${names.map((name, index) => `'${name}' = ${index}`).join(', ')})`;
}

const TOKEN_TUPLE = `Array(Tuple(begin UInt64, end UInt64, type ${enumType(QUERY_TOKEN_TYPES)}))` as DataType;

const tokenizeQuery: ScalarFunction = {
  name: 'tokenizeQuery', arguments: 1,
  result: (args, context) => {
    if (args[0]!.type !== 'String') throw wrongArgument(args, 0, 'query', STRING_RULE.expected, context);
    return TOKEN_TUPLE;
  },
  prepare: () => ([value]) => queryTokens(bytesOf(value))
    .map(({ begin, end, type }: QueryToken) => [BigInt(begin), BigInt(end), type]),
};

function obfuscateFunction(name: string, hasSeed: boolean): ScalarFunction {
  return {
    name, arguments: ANY_COUNT, ...(hasSeed ? {} : { volatile: true as const, lowCardinality: 'full' as const }),
    result: ([query, seed, ...others]) => {
      const count = (expected: string): ClickHouseError =>
        new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Function ${name} requires ${expected}`);
      if (hasSeed && (seed === undefined || others.length > 0)) throw count('exactly 2 arguments');
      if (query === undefined) throw count('at least 1 argument');
      if (others.length > 0) throw count('at most 2 arguments');
      if (query.type !== 'String') {
        throw new ClickHouseError('ILLEGAL_COLUMN', `First argument of function ${name} must be String`);
      }
      if (hasSeed && seed!.type !== 'String' && seed!.type !== 'Bool' && integerType(seed!.type) === undefined) {
        throw new ClickHouseError('ILLEGAL_COLUMN', `Second argument of function ${name} must be an integer type or String`);
      }
      return 'String';
    },
    prepare: (args) => ([query, seed]) => {
      const key = !hasSeed ? randomSeed() : args[1]!.type === 'String' ? bytesOf(seed)
        : BigInt(seed as number | bigint | boolean);
      return stringFromBytes(obfuscateQuery(bytesOf(query), key));
    },
  };
}

const fuzzQuery: ScalarFunction = {
  name: 'fuzzQuery', arguments: ANY_COUNT, nulls: 'custom', volatile: true,
  result: (args, context) => {
    if (context.setting('allow_fuzz_query_functions') !== true) {
      throw new ClickHouseError('SUPPORT_IS_DISABLED',
        'Function `fuzzQuery` is disabled. Set `allow_fuzz_query_functions` to 1 to enable it');
    }
    if (args.length !== 1) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Number of arguments for function fuzzQuery doesn't match: passed ${args.length}, should be 1`);
    }
    if (args[0]!.type !== 'String') throw wrongArgument(args, 0, 'query', 'String', context);
    throw new ClickHouseError('NOT_IMPLEMENTED', 'Function fuzzQuery is not supported');
  },
  prepare: () => () => '',
};

function queryToJson(value: unknown, name: string): string | Uint8Array {
  const bytes = Buffer.from(bytesOf(value));
  const sql = typeof value === 'string' ? value : bytes.toString('latin1');
  const { statements: [statement], details } = parseOne(bytes, sql, name);
  if (statement!.type === 'InsertQuery' && statement!.select === undefined && statement!.infile === undefined) {
    const tokens = queryTokens(bytes).filter(({ type }) => type !== 'Whitespace' && type !== 'Comment');
    const data = bytes.toString('latin1', tokens[insertHeadLength(bytes, tokens)! - 1]!.end).trim();
    if (data.startsWith(';')) {
      throw new ClickHouseError('SYNTAX_ERROR', 'You have excessive \';\' symbol before data for INSERT.\nExample:\n\n' +
        'INSERT INTO t (x, y) FORMAT TabSeparated\n;\tHello\n2\tWorld\n\nNote that there is no \';\' just after format name, ' +
        'you need to put at least one whitespace symbol before the data.');
    }
    if (data !== '') {
      throw new ClickHouseError('BAD_ARGUMENTS',
        `INSERT with inline data is not supported by ${name} during AST JSON deserialization`);
    }
  }
  checkTies(statement);
  const json = serializeQueryJson(new StatementJsonWriter(details).statement(statement!));
  const isIncomplete = statement!.type === 'SYSTEM' && /\bif\s+exists\b/i.test(sql) && !json.includes('"if_exists":true');
  checkText(sql, json, name);
  if (isIncomplete) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${name} does not support the syntax of this query`);
  }
  return typeof value === 'string' ? json : stringFromBytes(Buffer.from(json, 'latin1')) as string | Uint8Array;
}

const parseQueryToJSON: ScalarFunction = {
  name: 'parseQueryToJSON', arguments: 1,
  result: ([argument], { name }) => {
    if (argument!.type !== 'String') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Argument of function ${name} must be String, got ${argument!.type}`);
    }
    return 'String';
  },
  prepare: (_, { name }) => ([value]) => queryToJson(value, name),
};

const formatQueryFromJSON: ScalarFunction = {
  name: 'formatQueryFromJSON', arguments: ANY_COUNT,
  result: (args, { name }) => {
    if (args.length < 1 || args.length > 2) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Function ${name} takes 1 or 2 arguments, got ${args.length}`);
    }
    const wrong = args.findIndex(({ type }) => type !== 'String');
    if (wrong >= 0) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `${wrong === 0 ? 'First' : 'Second'} argument of function ${name} must be String, got ${args[wrong]!.type}`);
    }
    if (args.length === 2) throw new ClickHouseError('NOT_IMPLEMENTED', `Function ${name} does not support the original query`);
    return 'String';
  },
  prepare: () => ([value]) => {
    const reader = new QueryJsonReader();
    const isText = typeof value === 'string';
    const query = reader.read(isText ? value : Buffer.from(bytesOf(value)).toString('latin1'));
    const text = new StatementFormatter(reader.details).format(query, true);
    return isText ? text : stringFromBytes(Buffer.from(text, 'latin1'));
  },
};

const highlightQuery: ScalarFunction = {
  name: 'highlightQuery', arguments: 1,
  result: (args, context) => {
    if (args[0]!.type !== 'String') throw wrongArgument(args, 0, 'query', STRING_RULE.expected, context);
    return `Array(Tuple(begin UInt64, end UInt64, type ${enumType(HIGHLIGHT_TYPES)}))` as DataType;
  },
  prepare: () => ([value]) => {
    const isText = typeof value === 'string';
    const sql = isText ? value : Buffer.from(bytesOf(value)).toString('latin1');
    const byteAt = (position: number): bigint => BigInt(isText ? Buffer.byteLength(sql.slice(0, position)) : position);
    return queryHighlights(sql).map(({ begin, end, type }) => [byteAt(begin), byteAt(end), type]);
  },
};

export const QUERY_TEXT_FUNCTIONS: readonly ScalarFunction[] = [
  formatFunction('formatQuery'),
  formatFunction('formatQueryOrNull'),
  formatFunction('formatQuerySingleLine'),
  formatFunction('formatQuerySingleLineOrNull'),
  normalizeFunction('normalizeQuery', 'String', (bytes) => stringFromBytes(normalizeQuery(bytes, false))),
  normalizeFunction('normalizeQueryKeepNames', 'String', (bytes) => stringFromBytes(normalizeQuery(bytes, true))),
  normalizeFunction('normalizedQueryHash', 'UInt64', (bytes) => normalizedQueryHash(bytes, false)),
  normalizeFunction('normalizedQueryHashKeepNames', 'UInt64', (bytes) => normalizedQueryHash(bytes, true)),
  normalizeFunction('normalizedQueryHashUnordered', 'UInt64', unorderedQueryHash),
  tokenizeQuery,
  highlightQuery,
  fuzzQuery,
  parseQueryToJSON,
  formatQueryFromJSON,
  obfuscateFunction('obfuscateQuery', false),
  obfuscateFunction('obfuscateQueryWithSeed', true),
];

import { lexicalError } from './syntax-error.js';
import { decodeByteString } from '../storage/byte-string.js';

export type TokenKind =
  | 'word'
  | 'quotedIdentifier'
  | 'string'
  | 'number'
  | 'symbol'
  | 'operator'
  | 'eof';

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly position: number;
  readonly end: number;
  readonly literalValue?: string | Buffer;
}

const BLANKS = /[\s\u200b\u200c\u200d\u2060]+/y;
const WORD = /[A-Za-z0-9_$]+/y;
const HEREDOC = /\$[A-Za-z0-9_]*\$/y;
const DECIMAL_NUMBER = /\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?(?:[eE][+-]?(?:\d+(?:_\d+)*)?)?/y;
const BINARY_NUMBER = /0[bB][01]\d*(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?/y;
const HEXADECIMAL_NUMBER = /0[xX][\da-fA-F]+(?:_[\da-fA-F]+)*(?:\.(?:[\da-fA-F]+(?:_[\da-fA-F]+)*)?)?(?:[pP][+-]?(?:\d+(?:_\d+)*)?)?/y;
const POINT_NUMBER = /\.\d+(?:_\d+)*(?:[eE][+-]?(?:\d+(?:_\d+)*)?)?/y;
const TUPLE_INDEX = /\d+(?:_\d+)*/y;
/** Longer operators come before the ones that they start with. */
const OPERATOR = /<=>|!~\*|->|::|<=|>=|!=|<>|==|\|\||~\*|!~|@@|[=<>+\-*/%?|~^@]/y;

function matchAt(pattern: RegExp, sql: string, position: number): string | undefined {
  pattern.lastIndex = position;
  return pattern.exec(sql)?.[0];
}

export function tokenize(sql: string): Token[] {
  try {
    return readTokens(sql);
  } catch (error) {
    if (error instanceof LexicalProblem) throw lexicalError(sql, error.position, error.message);
    throw error;
  }
}

function readTokens(sql: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  const push = (kind: TokenKind, end: number, text = sql.slice(position, end)): void => {
    tokens.push({ kind, text, position, end });
    position = end;
  };

  while (position < sql.length) {
    const blanks = matchAt(BLANKS, sql, position);
    if (blanks !== undefined) {
      position += blanks.length;
      continue;
    }
    const char = sql[position]!;
    const next = sql[position + 1];

    if (char === '-' && next === '-' || char === '#' && (next === ' ' || next === '!')) {
      position = skipLine(sql, position + 2);
      continue;
    }
    if (char === '/' && next === '*') {
      position = skipBlockComment(sql, position);
      continue;
    }

    if (char === '\'' || char === '`' || char === '"') {
      const quoted = readQuoted(sql, position, char, char === '\'' ? 'string' : 'quotedIdentifier');
      tokens.push(quoted.token);
      position = quoted.nextPosition;
      continue;
    }
    if ((char === '\u2018' || char === '\u201c')) {
      const end = sql.indexOf(char === '\u2018' ? '\u2019' : '\u201d', position + 1);
      if (end < 0) throw new LexicalProblem('Quoted text is not closed', position);
      push(char === '\u2018' ? 'string' : 'quotedIdentifier', end + 1, sql.slice(position + 1, end));
      continue;
    }
    if (char === '$') {
      const delimiter = matchAt(HEREDOC, sql, position);
      const end = delimiter === undefined ? -1 : sql.indexOf(delimiter, position + delimiter.length);
      if (delimiter !== undefined && end >= 0) {
        push('string', end + delimiter.length, sql.slice(position + delimiter.length, end));
        continue;
      }
    }
    if (next === '\'' && /[xXbB]/.test(char)) {
      const closing = sql.indexOf('\'', position + 2);
      const digits = closing < 0 ? undefined : sql.slice(position + 2, closing);
      const value = digits === undefined ? undefined : /[xX]/.test(char) ? hexadecimalBytes(digits) : binaryBytes(digits);
      if (value === undefined) throw new LexicalProblem('Single quoted string is not closed or has invalid digits', position);
      const decoded = decodeByteString(value);
      tokens.push({
        kind: 'string', text: typeof decoded === 'string' ? decoded : value.toString('latin1'),
        position, end: closing + 1, literalValue: decoded,
      });
      position = closing + 1;
      continue;
    }

    if (isDigit(char)) {
      const previous = tokens.at(-1);
      const afterDot = previous?.kind === 'symbol' && previous.text === '.';
      const number = afterDot ? matchAt(TUPLE_INDEX, sql, position)! :
        matchAt(HEXADECIMAL_NUMBER, sql, position) ?? matchAt(BINARY_NUMBER, sql, position) ?? matchAt(DECIMAL_NUMBER, sql, position)!;
      const end = position + number.length;
      if (!isWordPart(sql.charCodeAt(end))) {
        if (/[^\da-fA-F][eEpP][+-]?$|^[\d_.]+[eE][+-]?$/.test(number)) throw new LexicalProblem(`Wrong number ${number}`, position);
        push('number', end);
        continue;
      }
      // Digits that run into letters are an identifier, such as 1_table. With a point inside they are an error.
      const word = matchAt(WORD, sql, position)!;
      if (word.length < number.length) throw new LexicalProblem(`Wrong number ${sql.slice(position, end + 1)}`, position);
      push('word', position + word.length);
      continue;
    }
    if (char === '.' && isDigit(next ?? '')) {
      const previous = tokens.at(-1);
      const continuesValue = previous !== undefined && (previous.kind === 'word' || previous.kind === 'quotedIdentifier' ||
        previous.kind === 'number' || previous.kind === 'symbol' && /[)\]]/.test(previous.text));
      if (!continuesValue) {
        push('number', position + matchAt(POINT_NUMBER, sql, position)!.length);
        continue;
      }
    }
    if (isWordPart(char.charCodeAt(0)) || char === '$') {
      push('word', position + matchAt(WORD, sql, position)!.length);
      continue;
    }

    if (char === '\u2212') {
      push('operator', position + 1, '-');
      continue;
    }
    const operator = matchAt(OPERATOR, sql, position);
    if (operator !== undefined) {
      push('operator', position + operator.length);
      continue;
    }
    if ('(),.;[]{}:'.includes(char)) {
      push('symbol', position + 1);
      continue;
    }

    throw new LexicalProblem(`Unrecognized token ${JSON.stringify(char)}`, position);
  }

  tokens.push({ kind: 'eof', text: '', position: sql.length, end: sql.length });
  return tokens;
}

function hexadecimalBytes(digits: string): Buffer | undefined {
  if (!/^[\da-fA-F]*$/.test(digits)) return undefined;
  return Buffer.from(digits.length % 2 === 0 ? digits : `0${digits}`, 'hex');
}

function binaryBytes(digits: string): Buffer | undefined {
  if (!/^[01]*$/.test(digits)) return undefined;
  const padded = digits.padStart(Math.ceil(digits.length / 8) * 8, '0');
  return Buffer.from(Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2)));
}

/** Block comments nest, as they do in ClickHouse. */
function skipBlockComment(sql: string, start: number): number {
  let depth = 1;
  let position = start + 2;
  while (depth > 0) {
    const close = sql.indexOf('*/', position);
    if (close < 0) throw new LexicalProblem('Multiline comment is not closed', start);
    const open = sql.indexOf('/*', position);
    if (open >= 0 && open < close) {
      depth += 1;
      position = open + 2;
    } else {
      depth -= 1;
      position = close + 2;
    }
  }
  return position;
}

function readQuoted(
  sql: string,
  start: number,
  quote: string,
  kind: 'string' | 'quotedIdentifier',
): { readonly token: Token; readonly nextPosition: number } {
  let position = start + 1;
  let value = '';
  let byteParts: Buffer[] | undefined;
  let textOffset = 0;
  while (position < sql.length) {
    const char = sql[position];
    if (char === undefined) break;
    if (char === quote) {
      if (sql[position + 1] === quote) {
        value += quote;
        position += 2;
        continue;
      }
      const decoded = byteParts === undefined ? undefined :
        decodeByteString(Buffer.concat([...byteParts, Buffer.from(value.slice(textOffset))]));
      return {
        token: {
          kind, text: typeof decoded === 'string' ? decoded : value, position: start, end: position + 1,
          ...(kind === 'string' && decoded !== undefined ? { literalValue: decoded } : {}),
        },
        nextPosition: position + 1,
      };
    }
    if (char === '\\') {
      const escaped = sql[position + 1];
      if (escaped === undefined) throw new LexicalProblem('Unterminated escape sequence', position);
      if (escaped === 'x') {
        const hex = sql.slice(position + 2, position + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new LexicalProblem('Invalid hexadecimal escape', position);
        const byte = Number.parseInt(hex, 16);
        if (byte >= 128 || byteParts !== undefined) {
          byteParts ??= [];
          byteParts.push(Buffer.from(value.slice(textOffset)), Buffer.from([byte]));
          value += String.fromCharCode(byte);
          textOffset = value.length;
        } else {
          value += String.fromCharCode(byte);
        }
        position += 4;
        continue;
      }
      const escapes: Record<string, string> = {
        '0': '\0',
        a: '\x07',
        b: '\b',
        e: '\x1b',
        f: '\f',
        n: '\n',
        N: '',
        r: '\r',
        t: '\t',
        v: '\v',
        '\\': '\\',
        '\'': '\'',
        '"': '"',
        '`': '`',
        '/': '/',
        '=': '=',
      };
      value += escapes[escaped] ?? '\\' + escaped;
      position += 2;
      continue;
    }
    value += char;
    position += 1;
  }
  throw new LexicalProblem(quote === '"' ? 'Double quoted string is not closed' : quote === '`' ? 'Back quoted string is not closed'
    : 'Single quoted string is not closed', start);
}

function skipLine(sql: string, start: number): number {
  const end = sql.indexOf('\n', start);
  return end < 0 ? sql.length : end + 1;
}

function isWordPart(code: number): boolean {
  return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

/** A problem at a place in the query. tokenize() adds the text around it. */
class LexicalProblem extends Error {
  constructor(message: string, readonly position: number) {
    super(message);
  }
}

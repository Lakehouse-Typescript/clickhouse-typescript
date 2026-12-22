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

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;

  while (position < sql.length) {
    const char = sql[position];
    if (char === undefined) break;
    if (/\s/.test(char)) {
      position += 1;
      continue;
    }

    if (char === '-' && sql[position + 1] === '-') {
      position = skipLine(sql, position + 2);
      continue;
    }
    if (char === '/' && sql[position + 1] === '*') {
      const end = sql.indexOf('*/', position + 2);
      if (end < 0) throw syntaxError('Unterminated block comment', position);
      position = end + 2;
      continue;
    }

    if (char === '\'') {
      const token = readQuoted(sql, position, '\'', 'string');
      tokens.push(token.token);
      position = token.nextPosition;
      continue;
    }
    if (char === '$') {
      const delimiter = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(position))?.[0];
      const end = delimiter === undefined ? -1 : sql.indexOf(delimiter, position + delimiter.length);
      if (delimiter !== undefined && end >= 0) {
        tokens.push({ kind: 'string', text: sql.slice(position + delimiter.length, end), position, end: end + delimiter.length });
        position = end + delimiter.length;
        continue;
      }
    }
    if (char === '`' || char === '"') {
      const token = readQuoted(sql, position, char, 'quotedIdentifier');
      tokens.push(token.token);
      position = token.nextPosition;
      continue;
    }
    if (isDigit(char) || (char === '.' && isDigit(sql[position + 1] ?? ''))) {
      const token = readNumber(sql, position);
      tokens.push(token.token);
      position = token.nextPosition;
      continue;
    }
    if (isIdentifierStart(char)) {
      const start = position;
      position += 1;
      while (position < sql.length && isIdentifierPart(sql[position] ?? '')) {
        position += 1;
      }
      tokens.push({ kind: 'word', text: sql.slice(start, position), position: start, end: position });
      continue;
    }

    const twoCharacter = sql.slice(position, position + 2);
    if (twoCharacter === '->' || twoCharacter === '::') {
      tokens.push({ kind: 'operator', text: twoCharacter, position, end: position + 2 });
      position += 2;
      continue;
    }
    if (['<=', '>=', '!=', '<>', '=='].includes(twoCharacter)) {
      tokens.push({ kind: 'operator', text: twoCharacter, position, end: position + 2 });
      position += 2;
      continue;
    }
    if ('=<>+-*/%'.includes(char)) {
      tokens.push({ kind: 'operator', text: char, position, end: position + 1 });
      position += 1;
      continue;
    }
    if ('(),.;[]{}:'.includes(char)) {
      tokens.push({ kind: 'symbol', text: char, position, end: position + 1 });
      position += 1;
      continue;
    }

    throw syntaxError(`Unexpected character ${JSON.stringify(char)}`, position);
  }

  tokens.push({ kind: 'eof', text: '', position: sql.length, end: sql.length });
  return tokens;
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
      if (escaped === undefined) throw syntaxError('Unterminated escape sequence', position);
      if (escaped === 'x') {
        const hex = sql.slice(position + 2, position + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw syntaxError('Invalid hexadecimal escape', position);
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
  throw syntaxError(`Unterminated ${kind === 'string' ? 'string' : 'identifier'}`, start);
}

function readNumber(
  sql: string,
  start: number,
): { readonly token: Token; readonly nextPosition: number } {
  let position = start;
  let hasDigits = false;
  while (isDigit(sql[position] ?? '')) {
    position += 1;
    hasDigits = true;
  }
  if (sql[position] === '.') {
    position += 1;
    while (isDigit(sql[position] ?? '')) {
      position += 1;
      hasDigits = true;
    }
  }
  if (!hasDigits) throw syntaxError('Invalid number', start);

  if (sql[position] === 'e' || sql[position] === 'E') {
    const exponentStart = position;
    position += 1;
    if (sql[position] === '+' || sql[position] === '-') position += 1;
    const digitsStart = position;
    while (isDigit(sql[position] ?? '')) position += 1;
    if (digitsStart === position) throw syntaxError('Invalid numeric exponent', exponentStart);
  }

  return {
    token: { kind: 'number', text: sql.slice(start, position), position: start, end: position },
    nextPosition: position,
  };
}

function skipLine(sql: string, start: number): number {
  const end = sql.indexOf('\n', start);
  return end < 0 ? sql.length : end + 1;
}

function isIdentifierStart(char: string): boolean {
  return /[A-Za-z_$]/.test(char);
}

function isIdentifierPart(char: string): boolean {
  return /[A-Za-z0-9_$]/.test(char);
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function syntaxError(message: string, position: number): Error {
  return new Error(`${message} at position ${position}`);
}

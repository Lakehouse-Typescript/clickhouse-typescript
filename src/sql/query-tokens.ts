/**
 * The token boundaries and token types of ClickHouse queries, like tokenizeQuery shows them.
 * The rules follow the server's Lexer (Apache-2.0). Unlike lexer.ts, nothing is an error here: comments, white space and
 * characters that are not SQL are tokens as well, so the tokens cover the whole text.
 */

/** The names in the order of their Enum8 values. */
export const QUERY_TOKEN_TYPES = [
  'Whitespace', 'Comment', 'BareWord', 'Number', 'StringLiteral', 'QuotedIdentifier', 'OpeningRoundBracket',
  'ClosingRoundBracket', 'OpeningSquareBracket', 'ClosingSquareBracket', 'OpeningCurlyBrace', 'ClosingCurlyBrace', 'Comma',
  'Semicolon', 'VerticalDelimiter', 'Dot', 'Asterisk', 'HereDoc', 'DollarSign', 'Plus', 'Minus', 'Slash', 'Percent', 'Arrow',
  'QuestionMark', 'Colon', 'Caret', 'DoubleColon', 'Equals', 'NotEquals', 'Less', 'Greater', 'LessOrEquals',
  'GreaterOrEquals', 'Spaceship', 'PipeMark', 'PipeOperator', 'Concatenation', 'Tilde', 'TildeAsterisk', 'NotTilde',
  'NotTildeAsterisk', 'At', 'DoubleAt', 'EndOfStream', 'Error', 'ErrorMultilineCommentIsNotClosed',
  'ErrorSingleQuoteIsNotClosed', 'ErrorDoubleQuoteIsNotClosed', 'ErrorBackQuoteIsNotClosed', 'ErrorSingleExclamationMark',
  'ErrorSinglePipeMark', 'ErrorWrongNumber', 'ErrorMaxQuerySizeExceeded',
] as const;

export type QueryTokenType = typeof QUERY_TOKEN_TYPES[number];

export interface QueryToken {
  readonly type: QueryTokenType;
  /** Byte positions. */
  readonly begin: number;
  readonly end: number;
}

/** Longer symbols first. */
const SYMBOLS: readonly (readonly [string, QueryTokenType])[] = [
  ['<=>', 'Spaceship'], ['!~*', 'NotTildeAsterisk'], ['->', 'Arrow'], ['::', 'DoubleColon'], ['==', 'Equals'],
  ['!=', 'NotEquals'], ['<>', 'NotEquals'], ['<=', 'LessOrEquals'], ['>=', 'GreaterOrEquals'], ['||', 'Concatenation'],
  ['|>', 'PipeOperator'], ['!~', 'NotTilde'], ['~*', 'TildeAsterisk'], ['@@', 'DoubleAt'], ['\\G', 'VerticalDelimiter'],
  ['(', 'OpeningRoundBracket'], [')', 'ClosingRoundBracket'], ['[', 'OpeningSquareBracket'], [']', 'ClosingSquareBracket'],
  ['{', 'OpeningCurlyBrace'], ['}', 'ClosingCurlyBrace'], [',', 'Comma'], [';', 'Semicolon'], ['*', 'Asterisk'],
  ['+', 'Plus'], ['-', 'Minus'], ['/', 'Slash'], ['%', 'Percent'], ['?', 'QuestionMark'], [':', 'Colon'], ['^', 'Caret'],
  ['=', 'Equals'], ['<', 'Less'], ['>', 'Greater'], ['|', 'PipeMark'], ['~', 'Tilde'], ['@', 'At'],
  ['!', 'ErrorSingleExclamationMark'],
];

const SYMBOLS_BY_FIRST = new Map<number, (readonly [Buffer, QueryTokenType])[]>();
for (const [text, type] of SYMBOLS) {
  const code = text.charCodeAt(0);
  let list = SYMBOLS_BY_FIRST.get(code);
  if (list === undefined) SYMBOLS_BY_FIRST.set(code, list = []);
  list.push([Buffer.from(text), type]);
}

const isDigit = (code: number | undefined): boolean => code !== undefined && code >= 0x30 && code <= 0x39;
const isHexDigit = (code: number | undefined): boolean =>
  isDigit(code) || code !== undefined && ((code | 0x20) >= 0x61 && (code | 0x20) <= 0x66);
const isWord = (code: number | undefined): boolean =>
  isDigit(code) || code === 0x5f || code !== undefined && (code | 0x20) >= 0x61 && (code | 0x20) <= 0x7a;
const isLetter = (code: number | undefined, letter: string): boolean =>
  code !== undefined && (code | 0x20) === letter.charCodeAt(0);
const isAsciiSpace = (code: number | undefined): boolean => code === 0x20 || code !== undefined && code >= 9 && code <= 13;

/** Length of a white space character outside ASCII, 0 for other characters. */
function wideSpaceLength(bytes: Uint8Array, position: number): number {
  const first = bytes[position];
  if (first === 0xc2) return bytes[position + 1] === 0x85 || bytes[position + 1] === 0xa0 ? 2 : 0;
  if (first !== 0xe1 && first !== 0xe2 && first !== 0xe3 && first !== 0xef) return 0;
  const second = bytes[position + 1];
  const third = bytes[position + 2];
  if (second === undefined || third === undefined) return 0;
  const code = (first & 15) << 12 | (second & 63) << 6 | third & 63;
  if (second >> 6 !== 2 || third >> 6 !== 2) return 0;
  return code === 0x180e || code >= 0x2000 && code <= 0x200d || code === 0x2028 || code === 0x2029 || code === 0x202f ||
    code === 0x205f || code === 0x2060 || code === 0x3000 || code === 0xfeff ? 3 : 0;
}

class QueryLexer {
  private position = 0;
  private previous: QueryTokenType | undefined;

  constructor(private readonly bytes: Buffer) {}

  tokens(): QueryToken[] {
    const result: QueryToken[] = [];
    while (this.position < this.bytes.length) {
      const begin = this.position;
      const type = this.next();
      if (type !== 'Whitespace' && type !== 'Comment') this.previous = type;
      result.push({ type, begin, end: this.position });
    }
    return result;
  }

  private at(offset = 0): number | undefined {
    return this.bytes[this.position + offset];
  }

  private next(): QueryTokenType {
    const { bytes } = this;
    const first = bytes[this.position]!;
    if (isAsciiSpace(first)) {
      while (isAsciiSpace(this.at())) this.position += 1;
      return 'Whitespace';
    }
    if (isDigit(first)) return this.number();
    if ((isLetter(first, 'x') || isLetter(first, 'b')) && this.at(1) === 0x27 && this.at(2) !== undefined) {
      return this.binaryString(isLetter(first, 'x'));
    }
    if (isWord(first)) return this.word();
    switch (first) {
      case 0x27: return this.quoted(first, 'StringLiteral', 'ErrorSingleQuoteIsNotClosed');
      case 0x22: return this.quoted(first, 'QuotedIdentifier', 'ErrorDoubleQuoteIsNotClosed');
      case 0x60: return this.quoted(first, 'QuotedIdentifier', 'ErrorBackQuoteIsNotClosed');
      case 0x2e: return this.dot();
      case 0x24: return this.dollar();
      default:
    }
    if (first === 0x2d && this.at(1) === 0x2d || first === 0x2f && this.at(1) === 0x2f ||
        first === 0x23 && (this.at(1) === 0x20 || this.at(1) === 0x21)) {
      const end = bytes.indexOf(10, this.position);
      this.position = end < 0 ? bytes.length : end;
      return 'Comment';
    }
    if (first === 0x2f && this.at(1) === 0x2a) return this.blockComment();
    for (const [symbol, type] of SYMBOLS_BY_FIRST.get(first) ?? []) {
      if (!symbol.equals(bytes.subarray(this.position, this.position + symbol.length))) continue;
      this.position += symbol.length;
      return type;
    }
    return this.other(first);
  }

  private word(): QueryTokenType {
    while (isWord(this.at()) || this.at() === 0x24) this.position += 1;
    return 'BareWord';
  }

  /** An underscore between two digits belongs to the number. */
  private digits(hex: boolean, blockStart: boolean): void {
    let start = blockStart;
    const digit = hex ? isHexDigit : isDigit;
    while (digit(this.at()) || !start && this.at() === 0x5f && digit(this.at(1))) {
      this.position += 1;
      start = false;
    }
  }

  private exponent(hex: boolean): void {
    if (!isLetter(this.at(), hex ? 'p' : 'e') || this.at(1) === undefined) return;
    this.position += 1;
    if ((this.at() === 0x2d || this.at() === 0x2b) && this.at(1) !== undefined) this.position += 1;
    this.digits(false, true);
  }

  private number(): QueryTokenType {
    const begin = this.position;
    if (this.previous === 'Dot') {
      // Only a simple integer is possible here, so that x.1.1 is an element of an element.
      this.digits(false, false);
    } else {
      const prefix = this.at() === 0x30 && (isLetter(this.at(1), 'x') && isHexDigit(this.at(2)) ? 'x' :
        isLetter(this.at(1), 'b') && (this.at(2) === 0x30 || this.at(2) === 0x31) ? 'b' : undefined);
      const hex = prefix === 'x';
      this.position += prefix === 'x' || prefix === 'b' ? 2 : 1;
      this.digits(hex, prefix === 'x' || prefix === 'b');
      if (this.at() === 0x2e) {
        this.position += 1;
        this.digits(hex, true);
      }
      this.exponent(hex);
    }
    if (!isWord(this.at())) return 'Number';
    while (isWord(this.at())) this.position += 1;
    for (let index = begin; index < this.position; index += 1) {
      if (!isWord(this.bytes[index])) return 'ErrorWrongNumber';
    }
    return 'BareWord';
  }

  private dot(): QueryTokenType {
    const { previous } = this;
    if (this.position > 0 && (!isDigit(this.at(1)) || previous === 'ClosingRoundBracket' || previous === 'ClosingSquareBracket' ||
        previous === 'BareWord' || previous === 'QuotedIdentifier' || previous === 'Number')) {
      this.position += 1;
      return 'Dot';
    }
    this.position += 1;
    this.digits(false, true);
    this.exponent(false);
    return 'Number';
  }

  private quoted(quote: number, type: QueryTokenType, error: QueryTokenType): QueryTokenType {
    const { bytes } = this;
    this.position += 1;
    while (this.position < bytes.length) {
      const code = bytes[this.position]!;
      this.position += 1;
      if (code === quote) {
        if (this.at() !== quote) return type;
        this.position += 1;
      } else if (code === 0x5c) this.position += 1;
    }
    this.position = bytes.length;
    return error;
  }

  /** x'41' and b'101'. */
  private binaryString(hex: boolean): QueryTokenType {
    this.position += 2;
    while (hex ? isHexDigit(this.at()) : this.at() === 0x30 || this.at() === 0x31) this.position += 1;
    if (this.at() === 0x27) {
      this.position += 1;
      return 'StringLiteral';
    }
    this.position = this.bytes.length;
    return 'ErrorSingleQuoteIsNotClosed';
  }

  private blockComment(): QueryTokenType {
    const { bytes } = this;
    this.position += 2;
    let depth = 1;
    while (this.position + 1 < bytes.length) {
      const code = bytes[this.position];
      const following = bytes[this.position + 1];
      if (code === 0x2f && following === 0x2a) depth += 1;
      else if (code === 0x2a && following === 0x2f) depth -= 1;
      else {
        this.position += 1;
        continue;
      }
      this.position += 2;
      if (depth === 0) return 'Comment';
    }
    this.position = bytes.length;
    return 'ErrorMultilineCommentIsNotClosed';
  }

  /** $name$ text $name$, a lone dollar sign, or a word that starts with one. */
  private dollar(): QueryTokenType {
    const { bytes, position } = this;
    const nameEnd = bytes.indexOf(0x24, position + 1);
    if (nameEnd > 0) {
      const delimiter = bytes.subarray(position, nameEnd + 1);
      const end = bytes.indexOf(delimiter, nameEnd + 1);
      if (end >= 0) {
        this.position = end + delimiter.length;
        return 'HereDoc';
      }
    }
    if (isWord(this.at(1))) return this.word();
    this.position += 1;
    return 'DollarSign';
  }

  private other(first: number): QueryTokenType {
    const { bytes } = this;
    let length = wideSpaceLength(bytes, this.position);
    if (length > 0) {
      while (length > 0) {
        this.position += length;
        while (isAsciiSpace(this.at())) this.position += 1;
        length = wideSpaceLength(bytes, this.position);
      }
      return 'Whitespace';
    }
    if (first === 0xe2 && this.at(1) === 0x80 && (this.at(2) === 0x98 || this.at(2) === 0x9c) && this.at(5) !== undefined) {
      const single = this.at(2) === 0x98;
      const end = bytes.indexOf(Buffer.from([0xe2, 0x80, single ? 0x99 : 0x9d]), this.position + 3);
      this.position = end < 0 ? bytes.length : end + 3;
      if (single) return end < 0 ? 'ErrorSingleQuoteIsNotClosed' : 'StringLiteral';
      return end < 0 ? 'ErrorDoubleQuoteIsNotClosed' : 'QuotedIdentifier';
    }
    if (first === 0xe2 && this.at(1) === 0x88 && this.at(2) === 0x92) {
      this.position += 3;
      return 'Minus';
    }
    this.position += 1;
    while (first >= 0x80 && this.at() !== undefined && this.at()! >> 6 === 2) this.position += 1;
    return 'Error';
  }
}

export function queryTokens(bytes: Uint8Array): QueryToken[] {
  return new QueryLexer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)).tokens();
}

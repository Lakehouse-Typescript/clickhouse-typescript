import { isUtf8 } from 'node:buffer';
import type { ErrorName } from '../../../error-codes.js';
import { ClickHouseError } from '../../../error-definitions.js';

const SHOWN_BYTES = 160;

const NEWLINE = 10;
const RETURN = 13;
const BACKSLASH = 92;

/** The byte that follows a backslash → the byte that it stands for; 0 when the backslash is kept. */
const ESCAPED_BYTES = new Uint8Array(256);
for (const [character, byte] of [
  ['a', 7], ['b', 8], ['e', 27], ['f', 12], ['n', 10], ['r', 13], ['t', 9], ['v', 11],
  ['\\', 92], ['\'', 39], ['"', 34], ['`', 96], ['/', 47], ['=', 61],
] as const) ESCAPED_BYTES[character.charCodeAt(0)] = byte;

export function isSpace(byte: number): boolean {
  return byte === 32 || (byte >= 9 && byte <= 13);
}

export function isDigit(byte: number): boolean {
  return byte >= 48 && byte <= 57;
}

function hexValue(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48;
  const lower = byte | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

export function fail(name: ErrorName, message: string): never {
  throw new ClickHouseError(name, message);
}

/** Text as it appears in ClickHouse error messages. */
export function quoteForError(text: string): string {
  return `'${text.replace(/[\0\b\t\n\f\r\\']/g, (character) =>
    `\\${{ '\0': '0', '\b': 'b', '\t': 't', '\n': 'n', '\f': 'f', '\r': 'r' }[character] ?? character}`)}'`;
}

/** Reads format input from one buffer. Fields are returned through `field`, `start` and `stop`, without a copy when possible. */
export class ByteReader {
  position: number;
  /** The last field: the bytes from `start` to `stop` of `field`. */
  field: Buffer;
  start = 0;
  stop = 0;
  private scratch = Buffer.alloc(0);

  constructor(readonly data: Buffer, start = 0, readonly end = data.length) {
    this.position = start;
    this.field = data;
  }

  get eof(): boolean {
    return this.position >= this.end;
  }

  /** The next byte, or -1 at the end. */
  peek(ahead = 0): number {
    const index = this.position + ahead;
    return index < this.end ? this.data[index]! : -1;
  }

  requireByte(): number {
    if (this.position >= this.end) fail('ATTEMPT_TO_READ_AFTER_EOF', 'Attempt to read after eof');
    return this.data[this.position]!;
  }

  skipSpaces(): void {
    const { data, end } = this;
    let { position } = this;
    while (position < end && isSpace(data[position]!)) position += 1;
    this.position = position;
  }

  /** Skips spaces and SQL comments. */
  skipComments(): void {
    this.skipSpaces();
    while (this.startsWith('--') || this.startsWith('# ') || this.startsWith('#!') || this.startsWith('/*')) {
      const block = this.peek() === 47;
      const close = this.data.indexOf(block ? '*/' : '\n', this.position + 2);
      if (block && (close < 0 || close >= this.end)) fail('SYNTAX_ERROR', "Unterminated block comment: expected '*/' before end of input");
      this.position = close < 0 ? this.end : Math.min(this.end, close + (block ? 2 : 1));
      this.skipSpaces();
    }
  }

  skipBlanks(): void {
    while (this.position < this.end && (this.data[this.position] === 32 || this.data[this.position] === 9)) this.position += 1;
  }

  take(byte: number): boolean {
    if (this.position >= this.end || this.data[this.position] !== byte) return false;
    this.position += 1;
    return true;
  }

  /** Whether the text comes next. Case is ignored for ASCII letters on request; the text is lower case then. */
  startsWith(text: string, ignoreCase = false): boolean {
    if (this.position + text.length > this.end) return false;
    for (let index = 0; index < text.length; index += 1) {
      const byte = this.data[this.position + index]!;
      if ((ignoreCase && byte >= 65 && byte <= 90 ? byte + 32 : byte) !== text.charCodeAt(index)) return false;
    }
    return true;
  }

  takeText(text: string, ignoreCase = false): boolean {
    if (!this.startsWith(text, ignoreCase)) return false;
    this.position += text.length;
    return true;
  }

  takeBytes(bytes: Buffer): boolean {
    if (this.position + bytes.length > this.end) return false;
    if (bytes.compare(this.data, this.position, this.position + bytes.length) !== 0) return false;
    this.position += bytes.length;
    return true;
  }

  unexpected(expected: string): never {
    const shown = this.data.toString('utf8', this.position, Math.min(this.end, this.position + SHOWN_BYTES));
    fail('CANNOT_PARSE_INPUT_ASSERTION_FAILED', this.eof
      ? `Cannot parse input: expected ${quoteForError(expected)} at end of stream`
      : `Cannot parse input: expected ${quoteForError(expected)} before: ${quoteForError(shown)}`);
  }

  expect(text: string): void {
    if (text.length === 1 ? !this.take(text.charCodeAt(0)) : !this.takeText(text)) this.unexpected(text);
  }

  expectBytes(bytes: Buffer): void {
    if (!this.takeBytes(bytes)) this.unexpected(bytes.toString('utf8'));
  }

  setField(start: number, stop: number): void {
    this.field = this.data;
    this.start = start;
    this.stop = stop;
  }

  /** The last field as a String value: text, or bytes when they are not valid UTF-8. */
  stringValue(): string | Buffer {
    const { field, start, stop } = this;
    if (stop - start < 48) {
      let index = start;
      while (index < stop && field[index]! < 128) index += 1;
      if (index === stop) return field.toString('latin1', start, stop);
    }
    const bytes = field.subarray(start, stop);
    return isUtf8(bytes) ? field.toString('utf8', start, stop) : Buffer.from(bytes);
  }

  /** The last field as text, for names and values that are parsed further. */
  text(): string {
    return this.field.toString('utf8', this.start, this.stop);
  }

  fieldReader(): ByteReader {
    return new ByteReader(this.field === this.scratch ? Buffer.from(this.field.subarray(this.start, this.stop)) : this.field,
      this.field === this.scratch ? 0 : this.start, this.field === this.scratch ? this.stop - this.start : this.stop);
  }

  private startScratch(capacity: number): Buffer {
    if (this.scratch.length < capacity) this.scratch = Buffer.allocUnsafe(Math.max(256, capacity * 2));
    this.field = this.scratch;
    this.start = 0;
    return this.scratch;
  }

  /** Decodes the escape after a backslash at `index`; writes to `output` and returns the next input index. */
  private unescape(index: number, output: Buffer): number {
    const { data, end } = this;
    if (index + 1 >= end) fail('CANNOT_PARSE_ESCAPE_SEQUENCE', 'Cannot parse escape sequence');
    const code = data[index + 1]!;
    if (code === 120 /* x */) {
      if (index + 3 >= end) fail('CANNOT_PARSE_ESCAPE_SEQUENCE', 'Cannot parse escape sequence');
      const high = hexValue(data[index + 2]!);
      const low = hexValue(data[index + 3]!);
      output[this.stop++] = ((high < 0 ? 15 : high) << 4) | (low < 0 ? 15 : low);
      return index + 4;
    }
    if (code === 78 /* N */) return index + 2;
    if (code === 48) output[this.stop++] = 0;
    else if (ESCAPED_BYTES[code] !== 0) output[this.stop++] = ESCAPED_BYTES[code]!;
    else {
      output[this.stop++] = BACKSLASH;
      output[this.stop++] = code;
    }
    return index + 2;
  }

  /** Reads to an unescaped tab or newline and resolves backslash escapes. */
  readEscaped(delimiter = 9, crlf = false): void {
    const { data, end, position: from } = this;
    let index = from;
    while (index < end) {
      const byte = data[index]!;
      if (byte === delimiter || byte === NEWLINE || byte === BACKSLASH ||
        (byte === RETURN && crlf && data[index + 1] === NEWLINE)) break;
      index += 1;
    }
    if (index >= end || data[index] !== BACKSLASH) {
      this.setField(from, index);
      this.position = index;
      return;
    }
    let limit = index;
    while (limit < end && data[limit] !== NEWLINE) limit += data[limit] === BACKSLASH ? 2 : 1;
    const output = this.startScratch(Math.min(limit, end) - from + 2);
    data.copy(output, 0, from, index);
    this.stop = index - from;
    while (index < end) {
      const byte = data[index]!;
      if (byte === delimiter || byte === NEWLINE || (byte === RETURN && crlf && data[index + 1] === NEWLINE)) break;
      if (byte === BACKSLASH) index = this.unescape(index, output);
      else {
        output[this.stop++] = byte;
        index += 1;
      }
    }
    this.position = index;
  }

  /** Reads to a tab or newline without escapes. */
  readRaw(delimiter = 9, crlf = false): void {
    const { data, end, position: from } = this;
    let index = from;
    while (index < end) {
      const byte = data[index]!;
      if (byte === delimiter || byte === NEWLINE || (byte === RETURN && crlf && data[index + 1] === NEWLINE)) break;
      index += 1;
    }
    this.setField(from, index);
    this.position = index;
  }

  /** Reads a string in quotes; both backslash escapes and doubled quotes are accepted. */
  readQuoted(quote = 39): void {
    const { data, end } = this;
    if (this.position >= end || data[this.position] !== quote) {
      const found = this.eof ? '' : `, got '${String.fromCharCode(data[this.position]!)}'`;
      const name = String.fromCharCode(quote);
      fail('CANNOT_PARSE_QUOTED_STRING', `Cannot parse quoted string: expected opening quote '${name}'${found}`);
    }
    const from = this.position + 1;
    let index = from;
    while (index < end && data[index] !== quote && data[index] !== BACKSLASH) index += 1;
    if (index < end && data[index] === quote && data[index + 1] !== quote) {
      this.setField(from, index);
      this.position = index + 1;
      return;
    }
    let limit = index;
    while (limit < end) {
      if (data[limit] === BACKSLASH) limit += 2;
      else if (data[limit] !== quote) limit += 1;
      else if (data[limit + 1] === quote) limit += 2;
      else break;
    }
    const output = this.startScratch(Math.min(limit, end) - from + 2);
    data.copy(output, 0, from, index);
    this.stop = index - from;
    while (index < end) {
      const byte = data[index]!;
      if (byte === quote) {
        if (index + 1 < end && data[index + 1] === quote) {
          output[this.stop++] = quote;
          index += 2;
          continue;
        }
        this.position = index + 1;
        return;
      }
      if (byte === BACKSLASH) index = this.unescape(index, output);
      else {
        output[this.stop++] = byte;
        index += 1;
      }
    }
    this.position = end;
    fail('CANNOT_PARSE_QUOTED_STRING', `Cannot parse quoted string: expected closing quote '${String.fromCharCode(quote)}'`);
  }

  /** Reads a JSON string in double quotes. */
  readJsonString(badEscapes = true): void {
    const { data, end } = this;
    if (this.position >= end || data[this.position] !== 34) {
      const found = this.eof ? '' : `, got '${String.fromCharCode(data[this.position]!)}'`;
      fail('CANNOT_PARSE_QUOTED_STRING', `Cannot parse JSON string: expected opening quote${found}`);
    }
    const from = this.position + 1;
    let index = from;
    while (index < end && data[index] !== 34 && data[index] !== BACKSLASH) index += 1;
    if (index < end && data[index] === 34) {
      this.setField(from, index);
      this.position = index + 1;
      return;
    }
    let limit = index;
    while (limit < end && data[limit] !== 34) limit += data[limit] === BACKSLASH ? 2 : 1;
    const output = this.startScratch(Math.min(limit, end) - from + 8);
    data.copy(output, 0, from, index);
    this.stop = index - from;
    while (index < end) {
      const byte = data[index]!;
      if (byte === 34) {
        this.position = index + 1;
        return;
      }
      if (byte === BACKSLASH) index = this.jsonEscape(index, output, badEscapes);
      else {
        output[this.stop++] = byte;
        index += 1;
      }
    }
    this.position = end;
    fail('CANNOT_PARSE_QUOTED_STRING', 'Cannot parse JSON string: expected closing quote');
  }

  private unicodeUnit(index: number): number {
    let unit = 0;
    for (let offset = 0; offset < 4; offset += 1) {
      const digit = index + offset < this.end ? hexValue(this.data[index + offset]!) : -1;
      if (digit < 0) return -1;
      unit = unit * 16 + digit;
    }
    return unit;
  }

  private jsonEscape(index: number, output: Buffer, badEscapes: boolean): number {
    const { data, end } = this;
    if (index + 1 >= end) fail('CANNOT_PARSE_ESCAPE_SEQUENCE', 'Cannot parse escape sequence: unexpected eof');
    const code = data[index + 1]!;
    if (code !== 117 /* u */) {
      const byte = ESCAPED_BYTES[code]!;
      output[this.stop++] = code === 48 ? 0 : byte === 0 ? code : byte;
      return index + 2;
    }
    const bad = (message: string): number => {
      if (badEscapes) fail('CANNOT_PARSE_ESCAPE_SEQUENCE', message);
      output[this.stop++] = BACKSLASH;
      output[this.stop++] = code;
      return index + 2;
    };
    const unit = this.unicodeUnit(index + 2);
    if (unit < 0) return bad('Cannot parse escape sequence: less than four bytes after \\u');
    let next = index + 6;
    let codePoint = unit;
    if (unit >= 0xd800 && unit < 0xdc00) {
      const low = data[next] === BACKSLASH && data[next + 1] === 117 ? this.unicodeUnit(next + 2) : -1;
      if (low < 0xdc00 || low > 0xdfff) return bad('Incorrect surrogate pair of unicode escape sequences in JSON');
      codePoint = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
      next += 6;
    } else if (unit >= 0xdc00 && unit < 0xe000) return bad('Incorrect surrogate pair of unicode escape sequences in JSON');
    this.stop += output.write(String.fromCodePoint(codePoint), this.stop, 'utf8');
    return next;
  }

  /** Skips one JSON value and leaves its raw text as the current field. */
  skipJson(depth = 0): void {
    if (depth > 1000) fail('TOO_DEEP_RECURSION', 'JSON is too deep: maximum depth is 1000');
    this.skipSpaces();
    const from = this.position;
    const byte = this.requireByte();
    if (byte === 34) this.skipJsonString();
    else if (byte === 91 || byte === 123) {
      const close = byte === 91 ? 93 : 125;
      this.position += 1;
      this.skipSpaces();
      while (!this.take(close)) {
        if (this.peek() === 44) this.position += 1;
        this.skipSpaces();
        if (close === 125) {
          if (this.peek() === 34) this.skipJsonString();
          else while (!this.eof && this.peek() !== 58) this.position += 1;
          this.skipSpaces();
          this.expect(':');
        }
        this.skipJson(depth + 1);
        this.skipSpaces();
        if (this.peek() !== 44 && this.peek() !== close) this.unexpected(String.fromCharCode(close));
      }
    } else {
      while (this.position < this.end) {
        const next = this.data[this.position]!;
        if (next === 44 || next === 125 || next === 93 || isSpace(next)) break;
        this.position += 1;
      }
      if (this.position === from) {
        fail('INCORRECT_DATA', `Unexpected symbol '${String.fromCharCode(byte)}' for key`);
      }
    }
    this.setField(from, this.position);
  }

  private skipJsonString(): void {
    const { data, end } = this;
    let index = this.position + 1;
    while (index < end && data[index] !== 34) index += data[index] === BACKSLASH ? 2 : 1;
    if (index >= end) fail('CANNOT_PARSE_QUOTED_STRING', 'Cannot parse JSON string: expected closing quote');
    this.position = index + 1;
  }

  /** Moves behind the next newline, also inside quotes when `quote` is given. */
  skipLine(quote?: number): void {
    const { data, end } = this;
    let index = this.position;
    let quoted = false;
    while (index < end && (data[index] !== NEWLINE || quoted)) {
      if (data[index] === quote) quoted = !quoted;
      index += 1;
    }
    this.position = Math.min(end, index + 1);
  }
}

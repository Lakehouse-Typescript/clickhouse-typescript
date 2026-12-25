import { isUtf8 } from 'node:buffer';

const FLUSH_SIZE = 1 << 20;

function escapeTable(entries: Readonly<Record<string, string>>): Uint8Array {
  const table = new Uint8Array(256);
  for (const [character, escape] of Object.entries(entries)) table[character.charCodeAt(0)] = escape.charCodeAt(0);
  return table;
}

/** Backslash escapes of TabSeparated values: the byte after the backslash, or 0 when the byte is written as is. */
export const TSV_ESCAPES = escapeTable({
  '\0': '0', '\b': 'b', '\t': 't', '\n': 'n', '\f': 'f', '\r': 'r', "'": "'", '\\': '\\',
});
export const TSKV_NAME_ESCAPES = escapeTable({
  '\0': '0', '\b': 'b', '\t': 't', '\n': 'n', '\f': 'f', '\r': 'r', '=': '=', '\\': '\\',
});
export const BACKTICK_ESCAPES = escapeTable({
  '\0': '0', '\b': 'b', '\t': 't', '\n': 'n', '\f': 'f', '\r': 'r', '`': '`', '\\': '\\',
});

const UNICODE_ESCAPE = 1;
const JSON_ESCAPES = escapeTable({ '\b': 'b', '\t': 't', '\n': 'n', '\f': 'f', '\r': 'r', '"': '"', '\\': '\\', '/': '/' });
for (let byte = 0; byte < 32; byte += 1) if (JSON_ESCAPES[byte] === 0) JSON_ESCAPES[byte] = UNICODE_ESCAPE;
const JSON_ESCAPES_PLAIN_SLASH = Uint8Array.from(JSON_ESCAPES);
JSON_ESCAPES_PLAIN_SLASH[47] = 0;

const HEX = '0123456789ABCDEF';

/** Replaces every run of invalid UTF-8 bytes with one U+FFFD, like ClickHouse's validating output buffer. */
export function sanitizeUtf8(input: Uint8Array): Uint8Array {
  if (isUtf8(input)) return input;
  const output = Buffer.allocUnsafe(input.length * 3);
  let size = 0;
  let replaced = false;
  for (let index = 0; index < input.length;) {
    const length = validSequenceLength(input, index);
    if (length !== 0) {
      for (let end = index + length; index < end; index += 1) output[size++] = input[index]!;
      replaced = false;
      continue;
    }
    if (!replaced) {
      output[size++] = 0xef;
      output[size++] = 0xbf;
      output[size++] = 0xbd;
    }
    replaced = true;
    index += 1;
  }
  return output.subarray(0, size);
}

function validSequenceLength(input: Uint8Array, index: number): number {
  const byte = input[index]!;
  const length = byte < 0x80 ? 1 : byte >= 0xc0 && byte < 0xe0 ? 2
    : byte >= 0xe0 && byte < 0xf0 ? 3 : byte >= 0xf0 && byte < 0xf8 ? 4 : 0;
  if (length < 2) return length;
  return index + length <= input.length && isUtf8(input.subarray(index, index + length)) ? length : 0;
}

/** Decodes any bytes to a string: a byte that is not valid UTF-8 becomes the lone surrogate U+DC00 + byte. */
export function decodeAnyBytes(input: Buffer): string {
  if (isUtf8(input)) return input.toString('utf8');
  let text = '';
  for (let index = 0; index < input.length;) {
    const length = validSequenceLength(input, index);
    if (length === 0) text += String.fromCharCode(0xdc00 + input[index]!);
    else text += input.toString('utf8', index, index + length);
    index += Math.max(1, length);
  }
  return text;
}

/** Append-only byte buffer for the output formats. Complete chunks leave the buffer only at `boundary`. */
export class ByteSink {
  buffer: Buffer = Buffer.allocUnsafe(1 << 14);
  position = 0;
  private readonly chunks: Buffer[] = [];
  private flushed = 0;

  constructor(private readonly onChunk?: (chunk: Buffer) => void) {}

  get size(): number {
    return this.flushed + this.position;
  }

  reserve(count: number): void {
    if (this.position + count <= this.buffer.length) return;
    const next = Buffer.allocUnsafe(Math.max(this.buffer.length * 2, this.position + count));
    this.buffer.copy(next, 0, 0, this.position);
    this.buffer = next;
  }

  /** Marks a point (between two rows) where the written bytes are final. */
  boundary(): void {
    if (this.position >= FLUSH_SIZE) this.flush();
  }

  flush(): void {
    if (this.position === 0) return;
    const chunk = Buffer.from(this.buffer.subarray(0, this.position));
    this.flushed += this.position;
    this.position = 0;
    if (this.onChunk === undefined) this.chunks.push(chunk);
    else this.onChunk(chunk);
  }

  finish(): Buffer {
    if (this.chunks.length === 0) return this.buffer.subarray(0, this.position);
    this.flush();
    return Buffer.concat(this.chunks);
  }

  byte(value: number): void {
    if (this.position === this.buffer.length) this.reserve(1);
    this.buffer[this.position++] = value;
  }

  /** Writes a string that contains only ASCII characters. */
  ascii(text: string): void {
    const length = text.length;
    this.reserve(length);
    const { buffer } = this;
    let position = this.position;
    for (let index = 0; index < length; index += 1) buffer[position++] = text.charCodeAt(index);
    this.position = position;
  }

  utf8(text: string): void {
    const length = text.length;
    this.reserve(length * 3);
    const { buffer } = this;
    let position = this.position;
    let index = 0;
    if (length < 64) {
      for (; index < length; index += 1) {
        const code = text.charCodeAt(index);
        if (code >= 128) break;
        buffer[position++] = code;
      }
    }
    if (index < length) position += buffer.write(index === 0 ? text : text.slice(index), position, 'utf8');
    this.position = position;
  }

  /** Writes a string made by `decodeAnyBytes`: lone low surrogates are single bytes. */
  anyText(text: string): void {
    if (!/[\ud800-\udfff]/u.test(text)) {
      this.utf8(text);
      return;
    }
    for (const character of text) {
      const code = character.charCodeAt(0);
      if (character.length === 1 && code >= 0xdc80 && code <= 0xdcff) this.byte(code - 0xdc00);
      else this.utf8(character);
    }
  }

  bytes(value: Uint8Array): void {
    this.reserve(value.length);
    this.buffer.set(value, this.position);
    this.position += value.length;
  }

  raw(value: string | Uint8Array): void {
    if (typeof value === 'string') this.utf8(value);
    else this.bytes(value);
  }

  repeat(byte: number, count: number): void {
    if (count <= 0) return;
    this.reserve(count);
    this.buffer.fill(byte, this.position, this.position + count);
    this.position += count;
  }

  integer(value: number): void {
    this.reserve(24);
    const { buffer } = this;
    if (value < 0) {
      buffer[this.position++] = 45;
      value = -value;
    } else if (value < 10) {
      buffer[this.position++] = 48 + value;
      return;
    }
    if (value > 4_294_967_295) {
      this.ascii(value.toString());
      return;
    }
    let digits = value < 10 ? 1 : value < 100 ? 2 : value < 1000 ? 3 : value < 10_000 ? 4 : value < 100_000 ? 5 :
      value < 1_000_000 ? 6 : value < 10_000_000 ? 7 : value < 100_000_000 ? 8 : value < 1_000_000_000 ? 9 : 10;
    const end = this.position + digits;
    let rest = value;
    while (digits > 0) {
      const next = Math.floor(rest / 10);
      digits -= 1;
      buffer[this.position + digits] = 48 + (rest - next * 10);
      rest = next;
    }
    this.position = end;
  }

  /** Writes the value with backslash escapes and returns nothing around it. */
  escaped(value: string | Uint8Array, table: Uint8Array): void {
    this.escape(value, table);
  }

  /** Writes `'value'`. With quoteWithQuote the quote is doubled and the backslash itself is not escaped. */
  quoted(value: string | Uint8Array, quoteWithQuote = false): void {
    this.byte(39);
    if (quoteWithQuote) {
      for (const byte of typeof value === 'string' ? Buffer.from(value) : value) {
        const escape = TSV_ESCAPES[byte]!;
        if (escape !== 0 && byte !== 92) this.byte(byte === 39 ? 39 : 92);
        this.byte(escape === 0 ? byte : escape);
      }
      this.byte(39);
      return;
    }
    this.escape(value, TSV_ESCAPES);
    this.byte(39);
  }

  backticked(value: string): void {
    this.byte(96);
    this.escape(value, BACKTICK_ESCAPES);
    this.byte(96);
  }

  private escape(value: string | Uint8Array, table: Uint8Array): void {
    const length = value.length;
    this.reserve(length * 3);
    const { buffer } = this;
    let position = this.position;
    if (typeof value === 'string') {
      for (let index = 0; index < length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 128) {
          this.position = position;
          // Bytes above 127 never need an escape, so the rest can go through the byte loop.
          this.escape(Buffer.from(value.slice(index)), table);
          return;
        }
        const escape = table[code]!;
        if (escape !== 0) {
          buffer[position++] = 92;
          buffer[position++] = escape;
        } else buffer[position++] = code;
      }
    } else {
      for (let index = 0; index < length; index += 1) {
        const code = value[index]!;
        const escape = table[code]!;
        if (escape !== 0) {
          buffer[position++] = 92;
          buffer[position++] = escape;
        } else buffer[position++] = code;
      }
    }
    this.position = position;
  }

  /** Writes the value in quotes with every inner quote doubled (CSV). */
  doubled(value: string | Uint8Array, quote = 34): void {
    const length = value.length;
    this.reserve(length * 3 + 2);
    const { buffer } = this;
    let position = this.position;
    buffer[position++] = quote;
    if (typeof value === 'string') {
      for (let index = 0; index < length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 128) {
          const rest = Buffer.from(value.slice(index));
          for (let offset = 0; offset < rest.length; offset += 1) {
            const byte = rest[offset]!;
            if (byte === quote) buffer[position++] = quote;
            buffer[position++] = byte;
          }
          break;
        }
        if (code === quote) buffer[position++] = quote;
        buffer[position++] = code;
      }
    } else {
      for (let index = 0; index < length; index += 1) {
        const byte = value[index]!;
        if (byte === quote) buffer[position++] = quote;
        buffer[position++] = byte;
      }
    }
    buffer[position++] = quote;
    this.position = position;
  }

  jsonString(value: string | Uint8Array, escapeSlashes = true): void {
    this.reserve(value.length * 6 + 2);
    this.buffer[this.position++] = 34;
    this.jsonCharacters(value, escapeSlashes ? JSON_ESCAPES : JSON_ESCAPES_PLAIN_SLASH);
    this.byte(34);
  }

  private jsonCharacters(value: string | Uint8Array, table: Uint8Array): void {
    const { buffer } = this;
    let position = this.position;
    const length = value.length;
    if (typeof value === 'string') {
      for (let index = 0; index < length; index += 1) {
        const code = value.charCodeAt(index);
        if (code >= 128) {
          this.position = position;
          this.jsonCharacters(Buffer.from(value.slice(index)), table);
          return;
        }
        const escape = table[code]!;
        if (escape === 0) buffer[position++] = code;
        else position = this.jsonEscape(position, code, escape);
      }
      this.position = position;
      return;
    }
    for (let index = 0; index < length; index += 1) {
      const code = value[index]!;
      const escape = table[code]!;
      if (escape !== 0) position = this.jsonEscape(position, code, escape);
      else if (code === 0xe2 && value[index + 1] === 0x80 && (value[index + 2] === 0xa8 || value[index + 2] === 0xa9)) {
        // The Unicode line separators are not valid inside JavaScript string literals.
        position += buffer.write(value[index + 2] === 0xa8 ? '\\u2028' : '\\u2029', position, 'latin1');
        index += 2;
      } else buffer[position++] = code;
    }
    this.position = position;
  }

  private jsonEscape(position: number, code: number, escape: number): number {
    const { buffer } = this;
    buffer[position++] = 92;
    if (escape !== UNICODE_ESCAPE) {
      buffer[position++] = escape;
      return position;
    }
    buffer[position++] = 117;
    buffer[position++] = 48;
    buffer[position++] = 48;
    buffer[position++] = HEX.charCodeAt(code >> 4);
    buffer[position++] = HEX.charCodeAt(code & 15);
    return position;
  }

  /** Runs `write`, removes what it wrote from the output, and returns a copy of those bytes. */
  capture(write: () => void): Buffer {
    const start = this.position;
    write();
    const bytes = Buffer.from(this.buffer.subarray(start, this.position));
    this.position = start;
    return bytes;
  }
}

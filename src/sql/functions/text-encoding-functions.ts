import { ClickHouseError } from '../../error-definitions.js';
import { htmlEntities } from '../../storage/html-entities.js';
import { domainToAscii, domainToText } from '../../storage/idna.js';
import { decodePunycodeCodes, encodePunycode, isScalarValue } from '../../storage/punycode.js';
import { illegalArgument } from './argument-checks.js';
import type { ScalarFunction } from './registry.js';
import { bytesOf, isStringLike, isValidText, stringFromBytes, textOf } from './support.js';

function textFunction(
  name: string, fixedString: (name: string) => ClickHouseError, convert: (value: unknown) => unknown,
): ScalarFunction {
  return {
    name,
    arguments: 1,
    result(args, context) {
      const { type } = args[0]!;
      if (type === 'String') return 'String';
      throw isStringLike(type) ? fixedString(context.name) : illegalArgument(args[0]!, context);
    },
    prepare: () => ([value]) => convert(value),
  };
}

const markupError = (name: string): ClickHouseError =>
  new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Function ${name} cannot work with FixedString argument`);

const XML_ESCAPES: Readonly<Record<string, string>> = { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' };
const XML_ENTITIES: ReadonlyMap<string, string> = new Map([['lt', '<'], ['gt', '>'], ['amp', '&'], ['quot', '"'], ['apos', "'"]]);

/** Applies a text replacement to a String value. Bytes that are not valid UTF-8 pass through unchanged. */
function replaceText(value: unknown, replace: (text: string) => string): unknown {
  if (typeof value === 'string') return replace(value);
  return stringFromBytes(Buffer.from(replace(bytesOf(value).toString('latin1')), 'latin1'));
}

function encodeXml(value: unknown): unknown {
  return replaceText(value, (text) => text.replace(/[<>&"']/g, (character) => XML_ESCAPES[character]!));
}

/** UTF-8 bytes of a code point. Like ClickHouse, this accepts surrogates. */
function codePointBytes(code: number): Buffer {
  if (code < 0xd800 || code > 0xdfff) return Buffer.from(String.fromCodePoint(code), 'utf8');
  return Buffer.from([0xe0 | code >>> 12, 0x80 | code >>> 6 & 0x3f, 0x80 | code & 0x3f]);
}

const ENTITY = /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([A-Za-z0-9]+));/g;
/** ClickHouse gives up on longer numbers, even when they start with zeros. */
const MAXIMUM_DIGITS = 8;

function decodeEntities(value: unknown, names: () => ReadonlyMap<string, string>): unknown {
  const bytes = bytesOf(value);
  if (!bytes.includes(0x26)) return value;
  const text = bytes.toString('latin1');
  const parts: Buffer[] = [];
  let end = 0;
  for (const match of text.matchAll(ENTITY)) {
    const [whole, decimal, hexadecimal, name] = match;
    let replacement: Buffer | undefined;
    if (name !== undefined) {
      const named = names().get(name);
      if (named !== undefined) replacement = Buffer.from(named, 'utf8');
    } else {
      const digits = decimal ?? hexadecimal!;
      const code = digits.length > MAXIMUM_DIGITS ? Infinity : Number.parseInt(digits, decimal === undefined ? 16 : 10);
      if (code <= 0x10ffff) replacement = codePointBytes(code);
    }
    if (replacement === undefined) continue;
    parts.push(bytes.subarray(end, match.index), replacement);
    end = match.index + whole.length;
  }
  if (parts.length === 0) return value;
  parts.push(bytes.subarray(end));
  return stringFromBytes(Buffer.concat(parts));
}

const quotedPrintableError = (): ClickHouseError =>
  new ClickHouseError('ILLEGAL_COLUMN', 'Column of type FixedString is not supported by Quoted-Printable functions');

const LINE_LIMIT = 76;
const CARRIAGE_RETURN = 13;
const LINE_FEED = 10;
const EQUALS = 0x3d;
const QUOTED = Array.from({ length: 256 }, (_, byte) => '=' + byte.toString(16).toUpperCase().padStart(2, '0'));

function encodeQuotedPrintable(value: unknown): unknown {
  const bytes = bytesOf(value);
  let result = '';
  let column = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte === CARRIAGE_RETURN && bytes[index + 1] === LINE_FEED) {
      result += '\r\n';
      column = 0;
      index += 1;
      continue;
    }
    const lineEnds = index + 1 === bytes.length || bytes[index + 1] === CARRIAGE_RETURN && bytes[index + 2] === LINE_FEED;
    const plain = byte === 0x20 || byte === 9 ? !lineEnds : byte > 0x20 && byte < 0x7f && byte !== EQUALS;
    const width = plain ? 1 : 3;
    // A line that continues needs room for the soft break.
    if (column + width > (lineEnds ? LINE_LIMIT : LINE_LIMIT - 1)) {
      result += '=\r\n';
      column = 0;
    }
    result += plain ? String.fromCharCode(byte) : QUOTED[byte]!;
    column += width;
  }
  return result;
}

const hexDigit = (byte: number | undefined): number => {
  if (byte === undefined) return -1;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const letter = byte | 0x20;
  return letter >= 0x61 && letter <= 0x66 ? letter - 0x57 : -1;
};

/** Like Python's quopri.decodestring, but it keeps the spaces and tabs at the end of a line. */
function decodeQuotedPrintable(value: unknown): unknown {
  const bytes = bytesOf(value);
  if (!bytes.includes(EQUALS)) return value;
  const result = Buffer.allocUnsafe(bytes.length);
  let length = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte !== EQUALS) {
      result[length++] = byte;
      continue;
    }
    const next = bytes[index + 1];
    if (next === undefined) break;
    if (next === CARRIAGE_RETURN || next === LINE_FEED) {
      const line = bytes.indexOf(LINE_FEED, index + 1);
      if (line < 0) break;
      index = line;
      continue;
    }
    const upper = hexDigit(next);
    const lower = hexDigit(bytes[index + 2]);
    if (upper < 0 || lower < 0) {
      result[length++] = byte;
      if (next === EQUALS) index += 1;
      continue;
    }
    result[length++] = upper << 4 | lower;
    index += 2;
  }
  return stringFromBytes(result.subarray(0, length));
}

const domainError = (): ClickHouseError =>
  new ClickHouseError('NOT_IMPLEMENTED', 'Arguments of type FixedString are not allowed');

const invalid = (value: unknown, reason: string): ClickHouseError =>
  new ClickHouseError('BAD_ARGUMENTS', `'${textOf(value)}' ${reason}`);

/**
 * ClickHouse reserves room for all code points, and stops to write at the first one that is not valid in Unicode. The
 * rest of the text stays zero.
 */
function decodePunycodeValue(value: unknown): unknown {
  const codes = isValidText(value) ? decodePunycodeCodes(textOf(value)) : undefined;
  if (codes === undefined) return undefined;
  const end = codes.findIndex((code) => !isScalarValue(code));
  const text = codes.slice(0, end < 0 ? codes.length : end).map((code) => String.fromCodePoint(code)).join('');
  if (end < 0) return text;
  const rest = codes.slice(end).reduce((sum, code) => sum + (code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4), 0);
  return text + '\0'.repeat(rest);
}

function encodeDomainValue(value: unknown): string | undefined {
  return isValidText(value) ? domainToAscii(textOf(value)) : undefined;
}

export const TEXT_ENCODING_FUNCTIONS: readonly ScalarFunction[] = [
  textFunction('encodeXMLComponent', () => markupError('encodeXML'), encodeXml),
  textFunction('decodeXMLComponent', markupError, (value) => decodeEntities(value, () => XML_ENTITIES)),
  textFunction('decodeHTMLComponent', markupError, (value) => decodeEntities(value, htmlEntities)),
  textFunction('encodeQuotedPrintable', quotedPrintableError, encodeQuotedPrintable),
  textFunction('decodeQuotedPrintable', quotedPrintableError, decodeQuotedPrintable),
  textFunction('punycodeEncode', domainError, (value) => isValidText(value) ? encodePunycode(textOf(value)) : ''),
  textFunction('punycodeDecode', domainError, (value) => {
    const text = decodePunycodeValue(value);
    if (text === undefined) throw invalid(value, 'is not a valid Punycode-encoded string');
    return text;
  }),
  textFunction('tryPunycodeDecode', domainError, (value) => decodePunycodeValue(value) ?? ''),
  textFunction('idnaEncode', domainError, (value) => {
    const domain = encodeDomainValue(value);
    if (domain === undefined) throw invalid(value, 'cannot be converted to ASCII');
    return domain;
  }),
  textFunction('tryIdnaEncode', domainError, (value) => encodeDomainValue(value) ?? ''),
  textFunction('idnaDecode', domainError, (value) => isValidText(value) ? domainToText(textOf(value)) : value),
];

import { ClickHouseError } from '../../error-definitions.js';

/** Converts text between the encodings that Node's ICU library can read. The names and aliases are those of ICU. */
export type CharsetConverter = (bytes: Buffer) => Uint8Array;

/** Names without punctuation and leading zeros, because ICU ignores them. */
const ALIASES: Readonly<Record<string, string>> = {
  'utf-8': 'utf8 cp1208 ibm1208 ibm1209 windows65001 unicode11utf8',
  'utf-16': 'utf16 iso10646ucs2 ucs2 csunicode ibm1204 ibm1205 unicode',
  'utf-16be': 'utf16be xutf16be unicodebigunmarked ibm1200 ibm1201 ibm13488 ibm13489 ibm17584 cp1200 cp1201 utf16bigendian',
  'utf-16le': 'utf16le xutf16le utf16littleendian ibm1202 ibm1203 unicodelittleunmarked',
  'utf-32': 'utf32 ucs4 iso10646ucs4 csucs4 ibm1236 ibm1237',
  'utf-32be': 'utf32be utf32bigendian ibm1232 ibm1233',
  'utf-32le': 'utf32le utf32littleendian ibm1234 ibm1235',
  'iso-8859-1': 'iso88591 iso885911987 isoir100 latin1 l1 ibm819 cp819 csisolatin1 88591 819',
  'us-ascii': 'usascii ascii ansix3.41968 iso646us iso646.irv1991 ascii7 646 us ibm367 cp367 isoir6 csascii',
  'iso-8859-2': 'iso88592 iso885921987 ibm912 latin2 csisolatin2 isoir101 l2 88592 cp912 912',
  'iso-8859-3': 'iso88593 iso885931988 ibm913 latin3 csisolatin3 isoir109 l3 88593 cp913 913',
  'iso-8859-4': 'iso88594 iso885941988 ibm914 latin4 csisolatin4 isoir110 l4 88594 cp914 914',
  'iso-8859-5': 'iso88595 iso885951988 ibm915 cyrillic csisolatincyrillic isoir144 88595 cp915 915',
  'iso-8859-6': 'iso88596 iso885961987 ibm1089 arabic csisolatinarabic isoir127 ecma114 asmo708 88596 cp1089 1089',
  'iso-8859-7': 'iso88597 iso885971987 ibm9005 greek greek8 elot928 ecma118 csisolatingreek isoir126 88597 suneugreek',
  'iso-8859-8': 'iso88598 iso885981988 ibm5012 hebrew csisolatinhebrew isoir138 88598 hebrew8 iso88598i iso88598e',
  'windows-1254-9': 'iso88599 iso885991989 ibm920 latin5 csisolatin5 isoir148 l5 88599 cp920 920 ecma128 turkish8 turkish',
  'iso-8859-10': 'iso885910 iso8859101992 latin6 l6 isoir157 csisolatin6',
  'iso-8859-13': 'iso885913 ibm921 885913 windows28603 cp921 921',
  'iso-8859-14': 'iso885914 iso8859141998 isoir199 latin8 l8 isoceltic',
  'iso-8859-15': 'iso885915 ibm923 latin9 l9 885915 latin0 csisolatin0 csisolatin9 iso885915fdis cp923 923 windows28605',
  'koi8-r': 'koi8r ibm878 koi8 cskoi8r windows20866 cp878',
  'koi8-u': 'koi8u ibm1168 windows21866',
  macintosh: 'macintosh mac macroman csmacintosh windows10000 xmacroman',
  'x-mac-cyrillic': 'xmaccyrillic windows10007 maccy maccyrillic',
  ibm866: 'ibm866 cp866 866 csibm866',
  'windows-874': 'windows874 tis620 ms874',
  'windows-1250': 'windows1250 ibm5346 cp1250',
  'windows-1251': 'windows1251 ibm5347 cp1251 ansi1251',
  'windows-1252': 'windows1252 ibm5348 cp1252',
  'windows-1253': 'windows1253 ibm5349 cp1253',
  'windows-1254': 'windows1254 ibm5350 cp1254',
  'windows-1255': 'windows1255 ibm9447 cp1255',
  'windows-1256': 'windows1256 ibm9448 cp1256',
  'windows-1257': 'windows1257 ibm9449 cp1257',
  'windows-1258': 'windows1258 ibm5354 cp1258',
  gbk: 'gbk cp936 windows936 ms936',
  gb18030: 'gb18030 ibm1392 windows54936',
  big5: 'big5 csbig5 windows950 xbig5 ms950',
  'euc-jp': 'eucjp xeucjp eucjis cseucpkdfmtjapanese extendedunixcodepackedformatforjapanese ujis eucjp2007',
  shift_jis: 'shiftjis sjis csshiftjis mskanji xsjis windows31j cswindows31j windows932 cp932 ms932 xmscp932 pck',
  'euc-kr': 'euckr ibm970 cp970 970 5601 cseuckr',
};

/** Encodings that ICU has but Node cannot read. */
const UNSUPPORTED = new RegExp(`^(?:${[
  '(?:cp|x?ibm|windows|dos)?\\d{2,5}', 'e?hz(?:gb2312)?', 'x?mac\\w+', 'gb2312\\w*', 'chinese', 'isoir58', 'gb231280', 'csgb2312',
  'csiso58gb231280', 'euc(?:cn|tw|th)', 'big5hk(?:scs)?', 'hkscsbig5', 'ksc(?:5601\\d*)?', 'korean', 'isoir149',
  '(?:cs)?iso2022\\w+',
  'jis[78]?', 'utf7', 'unicode11utf7', 'cesu8', 'scsu', '(?:cs)?bocu1', 'imapmailboxname', 'x?iscii\\w*', 'lmbcs\\d*', 'gsm0?338',
  'x?compoundtext', '(?:hp)?roman8', 'r8', 'ebcdiccp\\w+', 'ebcdicxmlus', 'adobestandardencoding', 'cspc8codepage437',
  'cspc850multilingual',
].join('|')})$`);

const names =
  new Map(Object.entries(ALIASES).flatMap(([charset, aliases]) => aliases.split(' ').map((alias) => [alias, charset])));

const REPLACEMENT = 0xfffd;
const SUBSTITUTE = 0x1a;

/** Differences between ICU's tables and those behind TextDecoder, as `byte` and code point. -1 removes the byte. */
const SINGLE_BYTE_PATCHES: Readonly<Record<string, readonly (readonly [byte: number, codePoint: number])[]>> = {
  ibm866: [[0x1a, 0x1c], [0x1c, 0x7f], [0x7f, 0x1a]],
  'koi8-u': [[0xae, 0x255d], [0xbe, 0x256c]],
  'windows-1253': [[0xaa, 0xaa]],
  'windows-1255': [[0xca, -1]],
  'windows-874': [0xdb, 0xdc, 0xdd, 0xde, 0xfc, 0xfd, 0xfe, 0xff].map((byte, index) => [byte, 0xf8c1 + index]),
};
/** The byte for a character that a single-byte encoding does not have, when it is not 0x1A. */
const SINGLE_BYTE_SUBSTITUTES: Readonly<Record<string, number>> = {
  ibm866: 0x7f, macintosh: 0x3f, 'x-mac-cyrillic': 0x3f, 'windows-874': 0x3f,
};

/** Invisible characters that ICU leaves out when the target encoding does not have them. */
const IGNORABLE =
  new RegExp('^[\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f' +
  '\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufff8\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}]$', 'u');

/** Encodes one character after the other with a table. */
function encodeWith(
  text: string, table: ReadonlyMap<string, Uint8Array>, substitute: Uint8Array, narrow?: RegExp,
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const character of text) {
    const bytes = table.get(character) ?? (IGNORABLE.test(character) ? undefined :
      narrow?.test(character) === true ? Uint8Array.of(SUBSTITUTE) : substitute);
    if (bytes !== undefined) parts.push(bytes);
  }
  return Buffer.concat(parts);
}

interface Charset {
  decode(bytes: Buffer): string;
  encode(text: string): Uint8Array;
}

function singleByteCharset(name: string): Charset {
  const decoder = name === 'iso-8859-1' || name === 'us-ascii' ? undefined :
    new TextDecoder(name === 'windows-1254-9' ? 'windows-1254' : name);
  const characters = Array.from({ length: 256 }, (_, byte) => {
    if (decoder === undefined || name === 'windows-1254-9' && byte >= 0x80 && byte < 0xa0) return String.fromCharCode(byte);
    return decoder.decode(Uint8Array.of(byte));
  });
  if (name === 'us-ascii') characters.fill('\ufffd', 128);
  for (const [byte, codePoint] of SINGLE_BYTE_PATCHES[name] ?? []) {
    characters[byte] = codePoint < 0 ? '\ufffd' : String.fromCharCode(codePoint);
  }
  const bytes = new Map(characters.map((character, byte) => [character, Uint8Array.of(byte)]));
  bytes.delete('\ufffd');
  const substitute = Uint8Array.of(SINGLE_BYTE_SUBSTITUTES[name] ?? SUBSTITUTE);
  return {
    decode: (input) => {
      let text = '';
      for (const byte of input) text += characters[byte]!;
      return text;
    },
    encode: (text) => encodeWith(text, bytes, substitute),
  };
}

interface MultiByteRules {
  readonly substitute: readonly number[];
  /** Length of the sequence that starts here. A sequence with a wrong second byte has length 1. -1 is the end of the text. */
  length(first: number, second: number, third: number): number;
  /** The byte sequences to try for the encoding table. The first sequence for a character wins. */
  readonly leads: readonly (readonly number[])[];
  readonly trails: readonly [first: number, last: number];
  /** Sequences that only work in the direction to Unicode. */
  skip?(bytes: readonly number[]): boolean;
  readonly patches?: typeof GBK_PRIVATE;
  /** Characters of one byte in other encodings. The server replaces them with 0x1A. */
  readonly narrow?: RegExp;
  /** Characters that only work in the direction from Unicode. */
  readonly extra?: readonly (readonly [character: string, bytes: readonly number[]])[];
}

function range(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

function between(value: number, first: number, last: number): boolean {
  return value >= first && value <= last;
}

/**
 * Windows code page 936 keeps the characters of GB18030 at their old places in the private use area. Each entry is the
 * first byte pair, the number of pairs and the first character.
 */
const GBK_PRIVATE: readonly (readonly [pair: number, count: number, codePoint: number])[] = [
  [0xff, 1, 0xf8f5], [0xa2e3, 1, 0xe76c], [0xa3a0, 1, 0xe5e5], [0xa6d9, 7, 0xe78d], [0xa6ec, 2, 0xe794], [0xa6f3, 1, 0xe796],
  [0xa8bc, 1, 0xe7c7], [0xa8bf, 1, 0xe7c8], [0xa989, 13, 0xe7e7], [0xfe50, 47, 0xe815], [0xfe80, 33, 0xe844],
];

const RULES: Readonly<Record<string, MultiByteRules>> = {
  shift_jis: {
    substitute: [0xfc, 0xfc], trails: [0x40, 0xfc], leads: [...range(0x81, 0x9f), ...range(0xe0, 0xfc)].map((lead) => [lead]),
    length: (first, second) => (between(first, 0x81, 0x9f) || between(first, 0xe0, 0xfc)) &&
      between(second, 0x40, 0xfc) && second !== 0x7f ? 2 : 1,
    skip: ([first]) => first === 0xed || first === 0xee, extra: [['\uf86f', [0x87, 0x82]]],
  },
  'euc-jp': {
    substitute: [0xf4, 0xfe], trails: [0xa1, 0xfe],
    leads: [[0x8e], ...range(0xa1, 0xfe).map((lead) => [lead]), ...range(0xa1, 0xfe).map((lead) => [0x8f, lead])],
    length: (first, second, third) => !between(second, 0xa0, 0xff) ? 1 : first === 0x8e ? between(second, 0xe5, 0xfe) ? 1 : 2 :
      between(first, 0xa1, 0xfe) ? 2 : first !== 0x8f ? 1 : !between(second, 0xa1, 0xfe) ||
        third < 0 ? 2 : between(third, 0xa1, 0xfe) ? 3 : 1,
    skip: (bytes) => bytes[0] === 0x8e && bytes[1]! >= 0xe0 || bytes[0] === 0x8f && bytes[1] === 0xa2 && bytes[2] === 0xc3,
  },
  'euc-kr': {
    substitute: [0xaf, 0xfe], trails: [0xa1, 0xfe], leads: range(0xa1, 0xfe).map((lead) => [lead]),
    length: (first, second) => between(first, 0xa1, 0xfe) && between(second, 0xa0, 0xff) ? 2 : 1,
    narrow: /[\x80-\xff\u203e\uffa1-\uffbe\uffc2-\uffc7\uffca-\uffcf\uffd2-\uffd7\uffda-\uffdc]/,
  },
  gbk: {
    substitute: [0x3f], trails: [0x40, 0xfe], leads: range(0x81, 0xfe).map((lead) => [lead]), patches: GBK_PRIVATE,
    length: (first, second) => between(first, 0x81, 0xfe) && between(second, 0x40, 0xfe) && second !== 0x7f ? 2 : 1,
  },
  big5: {
    substitute: [0x3f], trails: [0x40, 0xfe], leads: range(0x81, 0xfe).map((lead) => [lead]),
    length: (first, second) => between(first, 0x81, 0xfe) &&
      (between(second, 0x40, 0x7e) || between(second, 0x80, 0xfe)) ? 2 : 1,
    skip: ([first, second]) => first === 0xa2 && [0xa4, 0xa5, 0xa6, 0xa7, 0xcc, 0xce].includes(second!),
  },
};

function multiByteCharset(name: string, rules: MultiByteRules): Charset {
  const decoder = new TextDecoder(name);
  const patches = new Map((rules.patches ?? []).flatMap(([pair, count, codePoint]) =>
    range(0, count - 1).map((offset) => [pair + offset, String.fromCharCode(codePoint + offset)] as const)));
  const decodeOne = (bytes: Uint8Array): string =>
    patches.get(bytes.length === 1 ? bytes[0]! : bytes[0]! * 256 + bytes[1]!) ?? decoder.decode(bytes);
  const sequences = new Map<string, Uint8Array>();
  const add = (bytes: readonly number[]): void => {
    if (rules.skip?.(bytes) === true) return;
    const text = decodeOne(Uint8Array.from(bytes));
    if (text !== '\ufffd' && text.match(/./gsu)?.length === 1 && !sequences.has(text)) {
      sequences.set(text, Uint8Array.from(bytes));
    }
  };
  for (let byte = 0; byte < 256; byte += 1) add([byte]);
  for (const lead of rules.leads) for (const trail of range(...rules.trails)) add([...lead, trail]);
  for (const [character, bytes] of rules.extra ?? []) sequences.set(character, Uint8Array.from(bytes));
  const substitute = Uint8Array.from(rules.substitute);
  return {
    decode: (input) => {
      let text = '';
      for (let position = 0; position < input.length;) {
        const length = Math.min(rules.length(input[position]!, input[position + 1] ?? -1, input[position + 2] ?? -1),
          input.length - position);
        const part = decodeOne(input.subarray(position, position + length));
        // ICU reports a single wrong byte as SUBSTITUTE.
        text += part.startsWith('\ufffd') ? length === 1 && name !== 'gbk' && name !== 'big5' ? '\x1a' : '\ufffd' : part;
        position += length;
      }
      return text;
    },
    encode: (text) => encodeWith(text, sequences, substitute, rules.narrow),
  };
}

/** GB18030 covers all of Unicode: two-byte sequences from the table and four-byte sequences in code point order. */
function gb18030Charset(): Charset {
  const decoder = new TextDecoder('gb18030');
  const table = new Map<string, Uint8Array>();
  const add = (...bytes: number[]): void => {
    const text = decoder.decode(Uint8Array.from(bytes));
    if (text !== '\ufffd' && text.length === 1 && !table.has(text)) table.set(text, Uint8Array.from(bytes));
  };
  for (let byte = 0; byte < 128; byte += 1) add(byte);
  for (const lead of range(0x81, 0xfe)) for (const trail of range(0x40, 0xfe)) add(lead, trail);
  for (let index = 0; index < 4 * 12_600; index += 1) add(...fourBytes(index));
  table.set('\ufffd', Uint8Array.of(0x84, 0x31, 0xa4, 0x37));
  // Characters with a new place in GB18030-2022 still have their old code in this direction.
  for (const [pair, count, codePoint] of GBK_PRIVATE) {
    for (let offset = 0; offset < count; offset += 1) {
      const character = String.fromCharCode(codePoint + offset);
      if (!table.has(character)) table.set(character, Uint8Array.of(pair + offset >> 8, pair + offset & 0xff));
    }
  }
  return {
    decode: (input) => decoder.decode(input),
    encode: (text) => Buffer.concat((text.match(/./gsu) ?? []).map((character) => {
      const codePoint = character.codePointAt(0)!;
      if (codePoint > 0xffff) return Uint8Array.from(fourBytes(15 * 12_600 + codePoint - 0x10000));
      return table.get(character) ?? unsupportedCharacter(codePoint);
    })),
  };
}

function fourBytes(index: number): number[] {
  return [0x81 + Math.floor(index / 12_600), 0x30 + Math.floor(index / 1_260) % 10, 0x81 + Math.floor(index / 10) % 126, 0x30 +
    index % 10];
}

function unsupportedCharacter(codePoint: number): never {
  throw new ClickHouseError('NOT_IMPLEMENTED',
    `Conversion of the character U+${codePoint.toString(16).toUpperCase()} to GB18030`);
}

function utf8Charset(): Charset {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  return { decode: (input) => decoder.decode(input), encode: (text) => Buffer.from(text, 'utf8') };
}

/** UTF-16 and UTF-32. Without a byte order in the name, a mark in the text gives the order and the output gets one. */
function wideCharset(width: 2 | 4, order: 'be' | 'le' | undefined): Charset {
  const read = (input: Buffer, position: number, little: boolean): number => {
    if (width === 2) return little ? input.readUInt16LE(position) : input.readUInt16BE(position);
    return little ? input.readUInt32LE(position) : input.readUInt32BE(position);
  };
  return {
    decode: (input) => {
      let little = order === 'le';
      let position = 0;
      if (order === undefined && input.length >= width) {
        const mark = 0xfeff;
        if (read(input, 0, false) === mark || read(input, 0, true) === mark) {
          little = read(input, 0, true) === mark;
          position = width;
        }
      }
      let text = '';
      for (; position + width <= input.length; position += width) {
        const unit = read(input, position, little);
        text += width === 2 ? String.fromCharCode(unit) :
          String.fromCodePoint(unit > 0x10ffff || between(unit, 0xd800, 0xdfff) ? REPLACEMENT : unit);
      }
      const complete = position < input.length ? `${text.replace(/[\ud800-\udbff]$/, '')}\ufffd` : text;
      return complete.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
    },
    encode: (text) => {
      const units = width === 2 ? Array.from({ length: text.length }, (_, index) => text.charCodeAt(index)) :
        Array.from(text, (character) => character.codePointAt(0)!);
      if (order === undefined && units.length > 0) units.unshift(0xfeff);
      const output = Buffer.alloc(units.length * width);
      units.forEach((unit, index) => {
        if (width === 2) output[order === 'be' ? 'writeUInt16BE' : 'writeUInt16LE'](unit, index * 2);
        else output[order === 'be' ? 'writeUInt32BE' : 'writeUInt32LE'](unit, index * 4);
      });
      return output;
    },
  };
}

const loaded = new Map<string, Charset>();

function charset(name: string): Charset {
  const key = name.toLowerCase().replace(/[-_ :]/g, '').replace(/(?<!\d)0+(?=\d)/g, '');
  const known = names.get(key);
  if (known === undefined) {
    if (UNSUPPORTED.test(key)) throw new ClickHouseError('NOT_IMPLEMENTED', `Charset ${name} is not supported`);
    throw new ClickHouseError('CANNOT_CREATE_CHARSET_CONVERTER', `Cannot create UConverter with charset ${name}, error: ` +
      `${name === '' ? 'U_ILLEGAL_ARGUMENT_ERROR' : 'U_FILE_ACCESS_ERROR'}`);
  }
  let result = loaded.get(known);
  if (result === undefined) {
    const wide = /^utf-(16|32)(be|le)?$/.exec(known);
    result = known === 'utf-8' ? utf8Charset() : known === 'gb18030' ? gb18030Charset() :
      wide !== null ? wideCharset(wide[1] === '16' ? 2 : 4, wide[2] as 'be' | 'le' | undefined) :
        RULES[known] === undefined ? singleByteCharset(known) : multiByteCharset(known, RULES[known]);
    loaded.set(known, result);
  }
  return result;
}

export function charsetConverter(from: string, to: string): CharsetConverter {
  const source = charset(from);
  const target = charset(to);
  return (bytes) => target.encode(source.decode(bytes));
}

import { ClickHouseError } from '../error-definitions.js';
import { SipHashStream } from '../storage/siphash-stream.js';
import { dayNumberToDate } from '../storage/types.js';
import { isBuiltinFunctionName } from './function-catalog.js';
import { Pcg64 } from './generate-random.js';
import {
  AGGREGATE_NAMES, CASE_INSENSITIVE_AGGREGATE_NAMES, KEYWORD_NAMES, KNOWN_NAMES, NOUNS, TABLE_FUNCTION_NAMES,
} from './obfuscation-words.js';
import { type QueryToken, queryTokens } from './query-tokens.js';
import { settingsCatalog } from './settings-catalog.js';

// The algorithm and the noun table are from ClickHouse (src/Parsers/obfuscateQueries.cpp), Apache License 2.0.

let knownNames: ReadonlySet<string> | undefined;

/** Names that stay as they are, in lower case. */
function keptNames(): ReadonlySet<string> {
  knownNames ??= new Set([
    ...KNOWN_NAMES,
    ...[...settingsCatalog('query'), ...settingsCatalog('mergeTree')].filter((entry) => entry.alias_for === '').map(({ name }) =>
      name),
  ]);
  return knownNames;
}

/** Words inside a longer name that stay as they are, in lower case, upper case or with a capital. */
const KEPT_WORDS = /^(?:id|name|value|num|(?:nano|micro|milli)?second|minute|hour|day|week|month|quarter|year)$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const IPV4 = /^(?:0{0,2}\d|0?\d\d|1\d\d|2[0-4]\d|25[0-5])(?:\.(?:0{0,2}\d|0?\d\d|1\d\d|2[0-4]\d|25[0-5])){3}(?![\d.])/;
const COMBINATORS =
  /(?:SimpleState|MergeState|OrDefault|Distinct|Resample|ForEach|ArgMax|ArgMin|OrNull|Array|Merge|State|Map|If)$/;

const aggregateNames = new Set(AGGREGATE_NAMES);
const caseInsensitiveAggregateNames = new Set(CASE_INSENSITIVE_AGGREGATE_NAMES);

function isAggregateName(name: string): boolean {
  if (aggregateNames.has(name) || caseInsensitiveAggregateNames.has(name.toLowerCase())) return true;
  const base = name.replace(COMBINATORS, '');
  return base !== name && base !== '' && isAggregateName(base);
}

const keywordNames = new Set(KEYWORD_NAMES);
const tableFunctionNames = new Set(TABLE_FUNCTION_NAMES);

function isKnownName(name: string): boolean {
  if (keptNames().has(name.toLowerCase()) || isBuiltinFunctionName(name) || tableFunctionNames.has(name)) return true;
  return isAggregateName(name);
}

function isKeptWord(word: string): boolean {
  const lower = word.toLowerCase();
  return KEPT_WORDS.test(lower) && (word === lower || word === word.toUpperCase() || word.slice(1) === lower.slice(1));
}

const isUpper = (code: number | undefined): boolean => code !== undefined && code >= 0x41 && code <= 0x5a;
const isLower = (code: number | undefined): boolean => code !== undefined && code >= 0x61 && code <= 0x7a;
const isLetter = (code: number | undefined): boolean => isUpper(code) || isLower(code);
const isDigit = (code: number | undefined): boolean => code !== undefined && code >= 0x30 && code <= 0x39;
const isHexDigit = (code: number | undefined): boolean => code !== undefined && /[0-9a-f]/i.test(String.fromCharCode(code));

/** The server saturates later dates, and earlier or wrong dates are zero. */
function dayNumber(text: string): number {
  const [year, month, day] = text.split('-').map(Number) as [number, number, number];
  if (year < 1970 || month < 1 || month > 12 || day < 1 || day > 31) return 0;
  return Math.min(Date.UTC(year, month - 1, day) / 86_400_000, 0xffff);
}

/** Finds the tokens that stay because of their position. */
class ObfuscationContext {
  private settings: 'start' | 'name' | 'equals' | 'value' | 'comma' | undefined;
  private afterInterval = false;
  /** The open brackets of `SOURCE(...)` or `LAYOUT(...)`: in a key list, keys and values alternate. */
  private brackets: ('outer' | 'keys' | 'call')[] | undefined;
  private expectsValue = false;

  keeps(token: QueryToken, text: string): boolean {
    if (token.type === 'Whitespace' || token.type === 'Comment') return false;
    const isInterval = this.afterInterval && token.type === 'StringLiteral';
    this.afterInterval = token.type === 'BareWord' && text.toLowerCase() === 'interval';
    const isSetting = this.isSettingValue(token, text);
    return this.isDictionaryKey(token, text) || isSetting || isInterval;
  }

  /** Follows `SETTINGS name = value, ...`. */
  private isSettingValue({ type }: QueryToken, text: string): boolean {
    const { settings: state } = this;
    if (state === 'equals' && (type === 'BareWord' || type === 'Number' || type === 'StringLiteral')) {
      this.settings = 'value';
      return true;
    }
    if (state === 'start' && type === 'OpeningRoundBracket') return false;
    if ((state === 'start' || state === 'comma') && type === 'BareWord') this.settings = 'name';
    else if (state === 'name' && type === 'Equals') this.settings = 'equals';
    else if (state === 'value' && type === 'Comma') this.settings = 'comma';
    else this.settings = type === 'BareWord' && /^set(?:tings)?$/i.test(text) ? 'start' : undefined;
    return false;
  }

  private isDictionaryKey({ type }: QueryToken, text: string): boolean {
    const { brackets } = this;
    if (brackets === undefined || (brackets.length === 0 && type !== 'OpeningRoundBracket')) {
      this.brackets = type === 'BareWord' && /^(?:source|layout)$/i.test(text) ? [] : undefined;
      return false;
    }
    const current = brackets.at(-1);
    if (type === 'OpeningRoundBracket') {
      brackets.push(current === undefined ? 'outer' : current === 'outer' ||
        (current === 'keys' && this.expectsValue) ? 'keys' : 'call');
      this.expectsValue = false;
    } else if (type === 'ClosingRoundBracket') {
      brackets.pop();
      if (brackets.length === 0) this.brackets = undefined;
      this.expectsValue = false;
    } else if (current === 'keys') {
      if (type === 'BareWord') {
        this.expectsValue = !this.expectsValue;
        return this.expectsValue;
      }
      if (type === 'Number' || type === 'StringLiteral') this.expectsValue = false;
    }
    return false;
  }
}

class Obfuscator {
  private readonly replacements = new Map<string, string>();
  private readonly usedNouns = new Set<string>();
  private readonly output: Buffer[] = [];
  private readonly context = new ObfuscationContext();

  constructor(private readonly hash: SipHashStream) {}

  private write(...parts: readonly (string | Uint8Array)[]): void {
    for (const part of parts) this.output.push(Buffer.from(part as Uint8Array));
  }

  private replacement(word: Buffer): string {
    const key = word.toString('latin1');
    const known = this.replacements.get(key);
    if (known !== undefined) return known;
    if (this.replacements.size * 2 > NOUNS.length) {
      throw new ClickHouseError('TOO_MANY_TEMPORARY_COLUMNS', 'Too many unique identifiers in queries');
    }
    const hash = this.hash.clone().update(word);
    let noun = NOUNS[Number(hash.digest() % BigInt(NOUNS.length))]!;
    while (this.usedNouns.has(noun)) noun = NOUNS[Number(hash.update(Buffer.alloc(1)).digest() % BigInt(NOUNS.length))]!;
    this.usedNouns.add(noun);
    this.replacements.set(key, noun);
    return noun;
  }

  private word(word: Buffer): void {
    if (isKeptWord(word.toString('latin1'))) {
      this.write(word);
      return;
    }
    const noun = this.replacement(word);
    if (!isUpper(word[0])) this.write(noun);
    else this.write(isUpper(word[1]) ? noun.toUpperCase() : noun[0]!.toUpperCase() + noun.slice(1));
  }

  /** Replaces the words of `snake_case`, `CamelCase` and `ALL_CAPS`. */
  private identifier(name: Buffer): void {
    let begin = 0;
    let hasContent = false;
    const append = (end: number): void => {
      this.word(name.subarray(begin, end));
      begin = end;
      hasContent = false;
    };
    for (let position = 0; position < name.length; position += 1) {
      const code = name[position];
      if (code !== 0x5f) hasContent = true;
      if (hasContent && code === 0x5f) {
        append(position);
        this.write('_');
        begin += 1;
      } else if (isUpper(code) && isLower(name[position - 1])) {
        append(position);
        hasContent = true;
      }
    }
    if (begin < name.length) append(name.length);
  }

  /** Hexadecimal numbers can have a fraction and a decimal exponent after `p`. */
  private digits(source: Buffer, begin: number, base: 2 | 16, hash: SipHashStream): number {
    let position = begin;
    let limit: 2 | 10 | 16 = base;
    const accepts = (code: number | undefined): boolean =>
      limit === 16 ? isHexDigit(code) : limit === 10 ? isDigit(code) : code === 0x30 || code === 0x31;
    for (; position < source.length; position += 1) {
      const code = source[position]!;
      if (accepts(code)) {
        const digit = new Pcg64(hash.update(source.subarray(position, position + 1)).digest()).next() % BigInt(limit);
        this.write(digit.toString(16).toUpperCase());
      } else if (limit === 16 && code === 0x2e) {
        this.write('.');
      } else {
        const exponent = limit === 16 ? /^p[+-]?(?=\d)/i.exec(source.toString('latin1', position, position + 3))?.[0] : undefined;
        if (exponent === undefined) break;
        this.write(exponent);
        limit = 10;
        position += exponent.length - 1;
      }
    }
    return position;
  }

  private date(source: Buffer, begin: number, hash: SipHashStream): number {
    const dateHash = hash.clone();
    let day = dayNumber(source.toString('latin1', begin, begin + 10));
    if (day !== 0) day = (day + Number(dateHash.digest() % 256n)) & 0xffff;
    this.write(dayNumberToDate(day));
    const time = begin + 10;
    if (!/^.\d\d:\d\d:\d\d/s.test(source.toString('latin1', time, time + 9))) return time;
    let value = dateHash.update(source.subarray(time + 1, time + 9)).digest();
    const parts = [24n, 60n, 60n].map((limit) => {
      const part = value % limit;
      value /= limit;
      return String(part).padStart(2, '0');
    });
    this.write(source.subarray(time, time + 1), parts.join(':'));
    return time + 9;
  }

  /** Keeps the punctuation and the magnitude of numbers. */
  private literal(source: Buffer): void {
    const hash = this.hash.clone();
    let position = 0;
    const prefix = /^0(?:[xX](?=[0-9a-fA-F])|[bB](?=[01]))/.exec(source.toString('latin1', 0, 3))?.[0];
    if (prefix !== undefined) {
      this.write(prefix);
      position = this.digits(source, prefix.length, prefix.toLowerCase() === '0x' ? 16 : 2, hash);
    }
    while (position < source.length) {
      const code = source[position]!;
      const next = source[position + 1];
      if (UUID.test(source.toString('latin1', position, position + 36))) {
        const random = new Pcg64(hash.clone().update(source.subarray(position, position + 36)).digest());
        for (const character of source.toString('latin1', position, position + 36)) {
          const code = character.charCodeAt(0);
          const [first, count] = isDigit(code) ? [0x30, 10n] : isUpper(code) ? [0x41, 6n] : [0x61, 6n];
          this.write(character === '-' ? '-' : String.fromCharCode(first + Number(random.next() % count)));
        }
        position += 36;
      } else if (IPV4.test(source.toString('latin1', position, position + 16))) {
        const [address] = IPV4.exec(source.toString('latin1', position, position + 16))!;
        const random = new Pcg64(hash.clone().update(Buffer.from(address)).digest());
        const parts = address.split('.').map(Number);
        this.write(parts.map((part) => part <= 1 || part === 255 ? part : random.next() % 254n + 2n).join('.'));
        position += address.length;
      } else if (/^\d{4}-\d\d-\d\d$/.test(source.toString('latin1', position, position + 10))) {
        position = this.date(source, position, hash);
      } else if (code === 0x30 || code === 0x31) {
        this.write(source.subarray(position, position + 1));
        position += 1;
      } else if (isDigit(code)) {
        const [digits] = /^\d+/.exec(source.toString('latin1', position))!;
        const number = BigInt.asUintN(64, BigInt(digits));
        const range = 1n << BigInt(Math.max(number.toString(2).length - 1, 0));
        this.write(String(range + hash.clone().update(Buffer.from(digits)).digest() % range));
        position += digits.length;
      } else if ((code === 0x65 || code === 0x45) && (isDigit(next) || next === 0x2d && isDigit(source[position + 2]))) {
        const [digits] = /^-?\d+/.exec(source.toString('latin1', position + 1))!;
        this.write(source.subarray(position, position + 1), String(BigInt.asIntN(16, BigInt(digits))));
        position += 1 + digits.length;
      } else if (isLetter(code)) {
        let end = position + 1;
        while (isLetter(source[end])) end += 1;
        const letters = source.toString('latin1', position, end);
        if (isKnownName(letters) || isKeptWord(letters)) {
          this.write(letters);
          position = end;
          continue;
        }
        const random = new Pcg64(hash.update(source.subarray(position, end)).digest());
        for (; position < end; position += 1) {
          this.write(Buffer.from([(isLower(source[position]) ? 0x61 : 0x41) + Number(random.next() % 26n)]));
        }
      } else if (code < 0x80) {
        this.write(source.subarray(position, position + 1));
        position += 1;
      } else {
        // One byte of a longer character. The kind of the byte stays the same.
        const [first, count] = code <= 0xbf ? [0x80, 64n] : code <= 0xdf ? [0xc0, 32n] : code <= 0xef ? [0xe0, 16n] : [0xf0, 8n];
        this.write(Buffer.from([first + Number(hash.update(source.subarray(position, position + 1)).digest() % count)]));
        position += 1;
      }
    }
  }

  run(source: Buffer): Buffer {
    for (const item of queryTokens(source)) {
      const { type, begin, end } = item;
      const token = source.subarray(begin, end);
      if (this.context.keeps(item, token.toString('latin1'))) {
        this.write(token);
      } else if (type === 'BareWord') {
        if (isKnownName(token.toString('latin1')) || keywordNames.has(token.toString('latin1').toLowerCase())) this.write(token);
        else this.identifier(token);
      } else if (type === 'QuotedIdentifier' || type === 'StringLiteral') {
        const quote = token.findIndex((code) => code === 0x27 || code === 0x22 || code === 0x60);
        const content = token.subarray(quote + 1, -1);
        this.write(token.subarray(0, quote + 1));
        if (type === 'QuotedIdentifier') this.identifier(content);
        else if (quote === 0) this.literal(content);
        else this.digits(content, 0, /^x/i.test(token.toString('latin1', 0, 1)) ? 16 : 2, this.hash.clone());
        this.write(token.subarray(-1));
      } else if (type === 'Number') {
        this.literal(token);
      } else if (type === 'Comment') {
        // A comment can contain anything, so it does not stay.
        this.write(' ');
      } else {
        this.write(token);
      }
    }
    return Buffer.concat(this.output);
  }
}

/** Replaces names and literals of a query. The same seed always gives the same result. */
export function obfuscateQuery(source: Uint8Array, seed: bigint | Uint8Array): Buffer {
  const hash = new SipHashStream();
  hash.updateInteger(typeof seed === 'bigint' ? seed : new SipHashStream().update(seed).digest());
  return new Obfuscator(hash).run(Buffer.from(source));
}

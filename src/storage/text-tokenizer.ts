import { isUtf8 } from 'node:buffer';
import { RE2 } from 're2-wasm';
import { chineseTextTokens, type ChineseGranularity } from './chinese-tokenizer.js';
import { currentJapaneseTokenizer, type JapaneseTokenizer } from './japanese-tokenizer.js';

export type TextTokenizer =
  | { readonly kind: 'splitByNonAlpha' | 'array' | 'asciiCJK' }
  | { readonly kind: 'ngrams'; readonly size: number }
  | { readonly kind: 'sparseGrams'; readonly min: number; readonly max: number; readonly cutoff?: number }
  | { readonly kind: 'splitByString'; readonly separators: readonly string[] }
  | { readonly kind: 'splitByRegexp'; readonly pattern: string; readonly matchTokens: boolean }
  | { readonly kind: 'icu'; readonly locale: string }
  | { readonly kind: 'chinese'; readonly granularity: ChineseGranularity }
  | { readonly kind: 'japanese' };

export function textBytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

export function isWordByte(byte: number): boolean {
  return byte >= 128 || byte >= 48 && byte <= 57 || byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122;
}

export function splitNonAlpha(input: Buffer): { readonly token: Buffer; readonly start: number }[] {
  const result: { token: Buffer; start: number }[] = [];
  let position = 0;
  while (position < input.length) {
    while (position < input.length && !isWordByte(input[position]!)) position++;
    const start = position;
    while (position < input.length && isWordByte(input[position]!)) position++;
    if (position > start) result.push({ token: input.subarray(start, position), start });
  }
  return result;
}

function utf8Width(first: number): number {
  return first < 0xc0 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : first < 0xf8 ? 4 : 1;
}

function asciiAlpha(byte: number): boolean {
  return byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122;
}

function asciiDigit(byte: number): boolean {
  return byte >= 48 && byte <= 57;
}

function asciiCjkTokens(input: Buffer): Buffer[] {
  const result: Buffer[] = [];
  let position = 0;
  while (position < input.length) {
    const start = position;
    const first = input[position]!;
    if (first >= 128) {
      const width = utf8Width(first);
      if (position + width > input.length) break;
      position += width;
      result.push(input.subarray(start, position));
    } else if (asciiAlpha(first) || asciiDigit(first) || first === 95) {
      let alphanumeric = false;
      while (position < input.length) {
        const byte = input[position]!;
        if (asciiAlpha(byte) || asciiDigit(byte) || byte === 95) {
          if (byte !== 95) alphanumeric = true;
          position++;
          continue;
        }
        const previous = position > 0 ? input[position - 1]! : 0;
        const next = input[position + 1] ?? 0;
        if ((byte === 58 && asciiAlpha(previous) && asciiAlpha(next)) ||
            ((byte === 46 || byte === 39) &&
              (asciiAlpha(previous) && asciiAlpha(next) || asciiDigit(previous) && asciiDigit(next)))) {
          position++;
          continue;
        }
        break;
      }
      if (alphanumeric) result.push(input.subarray(start, position));
    } else {
      position++;
    }
  }
  return result;
}

const regexCache = new Map<string, RE2>();
function tokenRegex(pattern: string): RE2 {
  let regex = regexCache.get(pattern);
  if (regex === undefined) {
    regex = new RE2(pattern, 'gsu');
    if (regexCache.size >= 64) regexCache.delete(regexCache.keys().next().value!);
    regexCache.set(pattern, regex);
  }
  regex.lastIndex = 0;
  return regex;
}

function integerOption(value: unknown, name: string): number {
  if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error(name + ' must be an integer');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(name + ' must be a nonnegative integer');
  return number;
}

function tokenizerArguments(source: string, allowIdentifiers: boolean): unknown[] {
  let position = 0;
  const whitespace = (): void => { while (/\s/.test(source[position] ?? '') && position < source.length) position++; };
  const value = (): unknown => {
    whitespace();
    const first = source[position++];
    if (first === '[') {
      const items: unknown[] = [];
      whitespace();
      if (source[position] === ']') { position++; return items; }
      for (;;) {
        items.push(value());
        whitespace();
        const separator = source[position++];
        if (separator === ']') return items;
        if (separator !== ',') throw new Error('Invalid tokenizer argument list');
      }
    }
    if (first === "'" || first === '"') {
      let result = '';
      while (position < source.length) {
        const character = source[position++]!;
        if (character === first) {
          if (source[position] === first) { result += first; position++; continue; }
          return result;
        }
        if (character !== '\\') { result += character; continue; }
        const escaped = source[position++];
        if (escaped === undefined) break;
        if (escaped === 'x' && /^[0-9a-fA-F]{2}$/.test(source.slice(position, position + 2))) {
          result += String.fromCharCode(parseInt(source.slice(position, position + 2), 16));
          position += 2;
        } else {
          const escapes: Readonly<Record<string, string>> = { n: '\n', r: '\r', t: '\t', '0': '\0', b: '\b', f: '\f' };
          result += escapes[escaped] ?? escaped;
        }
      }
      throw new Error('Unterminated tokenizer string');
    }
    position--;
    const match = (allowIdentifiers ? /^-?\d+|^[A-Za-z_][A-Za-z_0-9-]*/ : /^-?\d+/).exec(source.slice(position));
    if (match === null) throw new Error('Invalid tokenizer argument');
    position += match[0].length;
    return /^-?\d+$/.test(match[0]) ? Number(match[0]) : match[0];
  };
  const result: unknown[] = [];
  whitespace();
  while (position < source.length) {
    result.push(value());
    whitespace();
    if (position === source.length) break;
    if (source[position++] !== ',') throw new Error('Invalid tokenizer argument list');
    whitespace();
    if (position === source.length) throw new Error('Invalid tokenizer argument list');
  }
  return result;
}

const crc32cTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit++) crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  return crc >>> 0;
});

function weakGramHash(input: Buffer, start: number, end: number): number {
  const length = end - start;
  let hash = 0;
  const add = (byte: number): void => { hash = (crc32cTable[(hash ^ byte) & 255]! ^ (hash >>> 8)) >>> 0; };
  if (length < 8) {
    for (let i = 0; i < 7; i++) add(i < length ? input[start + i]! : 0);
    add(length);
    return hash;
  }
  const complete = length - length % 8;
  for (let i = 0; i < complete; i++) add(input[start + i]!);
  const tail = length % 8;
  if (tail > 0) {
    add(tail);
    for (let i = 1; i < 8 - tail; i++) add(0);
    for (let i = end - tail; i < end; i++) add(input[i]!);
  }
  return hash;
}

export function sparseGramTokens(
  input: Buffer, min: number, max: number, cutoff?: number, utf8 = true,
): Buffer[] {
  const offsets = [0];
  for (let position = 0; position < input.length;) {
    position += utf8 ? Math.min(utf8Width(input[position]!), input.length - position) : 1;
    offsets.push(position);
  }
  const hull: { readonly left: number; readonly right: number; readonly hash: number }[] = [];
  const result: Buffer[] = [];
  for (let right = min - 2; right < offsets.length - 1; right++) {
    const left = right - min + 2;
    const hash = weakGramHash(input, offsets[left]!, offsets[right + 1]!);
    const add = (entry: { readonly left: number; readonly right: number }): void => {
      const size = right - entry.right + min - 1;
      if (size <= max && size >= (cutoff ?? min)) result.push(input.subarray(offsets[entry.left]!, offsets[right + 1]!));
    };
    while (hull.length > 0 && hull[hull.length - 1]!.hash < hash) {
      const entry = hull.pop()!;
      if (right - entry.right + min - 1 > max) { hull.length = 0; break; }
      add(entry);
    }
    if (hull.length > 0) add(hull[hull.length - 1]!);
    while (hull.length > 0 && hull[hull.length - 1]!.hash === hash) hull.pop();
    hull.push({ left, right, hash });
  }
  return result;
}

export function parseTextTokenizer(name = 'splitByNonAlpha', args: readonly unknown[] = []): TextTokenizer {
  const call = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(name);
  if (call === null) throw new Error('Invalid tokenizer ' + name);
  const kind = call[1]!;
  if (call[2] !== undefined) {
    if (args.length > 0) throw new Error('Tokenizer arguments are specified twice');
    return parseTextTokenizer(kind, tokenizerArguments(call[2], kind === 'chinese' || kind === 'icu'));
  }
  if (kind === 'splitByNonAlpha' && args.length === 0) return { kind };
  if ((kind === 'array' || kind === 'keyword') && args.length === 0) return { kind: 'array' };
  if (kind === 'asciiCJK' && args.length === 0) return { kind };
  if (kind === 'ngrams') {
    const size = args.length === 0 ? 3 : integerOption(args[0], 'ngram size');
    if (args.length > 1 || !Number.isSafeInteger(size) || size < 1) {
      throw new Error('ngrams requires a positive size');
    }
    return { kind, size };
  }
  if (kind === 'sparseGrams') {
    if (args.length > 3) throw new Error('sparseGrams accepts at most three options');
    const min = args[0] === undefined ? 3 : integerOption(args[0], 'minimum gram length');
    const max = args[1] === undefined ? 100 : integerOption(args[1], 'maximum gram length');
    const cutoff = args[2] === undefined ? undefined : integerOption(args[2], 'minimum cutoff length');
    if (min < 3 || max < min || cutoff !== undefined && (cutoff < min || cutoff > max)) {
      throw new Error('Invalid sparseGrams lengths');
    }
    return { kind, min, max, ...(cutoff === undefined ? {} : { cutoff }) };
  }
  if (kind === 'splitByString') {
    const separators = args.length === 0 ? [' '] : args[0];
    if (args.length > 1 || !Array.isArray(separators) || separators.length === 0) {
      throw new Error('splitByString requires a nonempty array of separators');
    }
    const encoded = separators.map((item: unknown) => textBytes(item)).map((item) => {
      if (item.length === 0) throw new Error('splitByString separators cannot be empty');
      return item.toString('base64');
    });
    return { kind, separators: encoded };
  }
  if (kind === 'splitByRegexp') {
    const pattern = args[0];
    if (args.length < 1 || args.length > 2 || typeof pattern !== 'string' || pattern.length === 0) {
      throw new Error('splitByRegexp requires a nonempty regular expression');
    }
    const matchTokens = args.length === 2 && integerOption(args[1], 'match_tokens') !== 0;
    const regex = tokenRegex(pattern);
    if (matchTokens && regex.exec('')?.[0] === '') throw new Error('splitByRegexp cannot match an empty string in match mode');
    return { kind, pattern, matchTokens };
  }
  if (kind === 'japanese' && args.length === 0) return { kind };
  if (kind === 'chinese') {
    const granularity = args.length === 0 ? 'coarse_grained' : args[0];
    if (args.length > 1 || granularity !== 'coarse_grained' && granularity !== 'fine_grained') {
      throw new Error('chinese requires coarse_grained or fine_grained');
    }
    return { kind, granularity };
  }
  if (kind === 'icu') {
    const locale = args[0];
    if (args.length !== 1 || typeof locale !== 'string' || locale.length === 0) {
      throw new Error('icu requires a nonempty locale');
    }
    return { kind, locale };
  }
  throw new Error('Unknown tokenizer: ' + name);
}

function regexpTokens(input: Buffer, tokenizer: Extract<TextTokenizer, { kind: 'splitByRegexp' }>): Buffer[] {
  const encoding = isUtf8(input) ? 'utf8' : 'latin1';
  const value = input.toString(encoding);
  const regex = tokenRegex(tokenizer.pattern);
  const result: Buffer[] = [];
  let start = 0;
  for (;;) {
    const match = regex.exec(value);
    if (match === null) break;
    const index = match.index ?? 0;
    const matched = match[0];
    if (matched === undefined) break;
    if (matched.length === 0) {
      if (tokenizer.matchTokens) throw new Error('splitByRegexp matched an empty string');
      break;
    }
    if (tokenizer.matchTokens) {
      const token = match.length > 1 ? match[1] : match[0];
      if (token !== undefined && token.length > 0) result.push(Buffer.from(token, encoding));
    } else if (index > start) {
      result.push(Buffer.from(value.slice(start, index), encoding));
    }
    start = index + matched.length;
  }
  if (!tokenizer.matchTokens && start < value.length) result.push(Buffer.from(value.slice(start), encoding));
  return result;
}

const segmenterCache = new Map<string, Intl.Segmenter>();
function icuTokens(input: Buffer, locale: string): Buffer[] {
  let segmenter = segmenterCache.get(locale);
  if (segmenter === undefined) {
    try {
      segmenter = new Intl.Segmenter(locale.replaceAll('_', '-'), { granularity: 'word' });
    } catch {
      segmenter = new Intl.Segmenter('und', { granularity: 'word' });
    }
    if (segmenterCache.size >= 32) segmenterCache.delete(segmenterCache.keys().next().value!);
    segmenterCache.set(locale, segmenter);
  }
  return [...segmenter.segment(input.toString('utf8'))]
    .filter((part) => part.isWordLike).map((part) => Buffer.from(part.segment, 'utf8'));
}

export function tokenizeText(
  input: Buffer, tokenizer: TextTokenizer, japanese?: JapaneseTokenizer | null,
): Buffer[] {
  switch (tokenizer.kind) {
    case 'splitByNonAlpha': return splitNonAlpha(input).map((part) => part.token);
    case 'array': return input.length === 0 ? [] : [input];
    case 'asciiCJK': return asciiCjkTokens(input);
    case 'sparseGrams': return sparseGramTokens(input, tokenizer.min, tokenizer.max, tokenizer.cutoff);
    case 'splitByRegexp': return regexpTokens(input, tokenizer);
    case 'icu': return icuTokens(input, tokenizer.locale);
    case 'chinese': return chineseTextTokens(input, tokenizer.granularity);
    case 'japanese': {
      const model = japanese === undefined ? currentJapaneseTokenizer() : japanese;
      if (model === null) throw new Error('Japanese tokenizer requires a configured MeCab dictionary');
      return model.tokenize(input);
    }
    case 'ngrams': {
      const starts: number[] = [];
      for (let position = 0; position < input.length;) {
        starts.push(position);
        position += Math.min(utf8Width(input[position]!), input.length - position);
      }
      starts.push(input.length);
      const result: Buffer[] = [];
      for (let i = 0; i + tokenizer.size < starts.length; i++) {
        result.push(input.subarray(starts[i]!, starts[i + tokenizer.size]!));
      }
      return result;
    }
    case 'splitByString': {
      const separators = tokenizer.separators.map((part) => Buffer.from(part, 'base64'));
      const result: Buffer[] = [];
      let start = 0;
      let position = 0;
      while (position < input.length) {
        const separator = separators.find((part) => input.subarray(position, position + part.length).equals(part));
        if (separator === undefined) { position++; continue; }
        if (position > start) result.push(input.subarray(start, position));
        position += separator.length;
        start = position;
      }
      if (position > start) result.push(input.subarray(start, position));
      return result;
    }
  }
}

export function isValidTextTokenizer(value: unknown): value is TextTokenizer {
  if (typeof value !== 'object' || value === null) return false;
  const tokenizer = value as Record<string, unknown>;
  switch (tokenizer.kind) {
    case 'splitByNonAlpha':
    case 'array':
    case 'asciiCJK':
    case 'japanese': return true;
    case 'ngrams': return Number.isSafeInteger(tokenizer.size) && (tokenizer.size as number) > 0;
    case 'sparseGrams': return Number.isSafeInteger(tokenizer.min) && (tokenizer.min as number) >= 3 &&
      Number.isSafeInteger(tokenizer.max) && (tokenizer.max as number) >= (tokenizer.min as number) &&
      (tokenizer.cutoff === undefined || Number.isSafeInteger(tokenizer.cutoff) &&
        (tokenizer.cutoff as number) >= (tokenizer.min as number) && (tokenizer.cutoff as number) <= (tokenizer.max as number));
    case 'splitByString': return Array.isArray(tokenizer.separators) && tokenizer.separators.length > 0 &&
      tokenizer.separators.every((part: unknown) => typeof part === 'string' && part.length > 0 &&
        Buffer.from(part, 'base64').toString('base64') === part);
    case 'splitByRegexp':
      if (typeof tokenizer.pattern !== 'string' || tokenizer.pattern.length === 0 || typeof tokenizer.matchTokens !== 'boolean') return false;
      try {
        const regex = tokenRegex(tokenizer.pattern);
        return !tokenizer.matchTokens || regex.exec('')?.[0] !== '';
      } catch { return false; }
    case 'icu': return typeof tokenizer.locale === 'string' && tokenizer.locale.length > 0;
    case 'chinese': return tokenizer.granularity === 'coarse_grained' || tokenizer.granularity === 'fine_grained';
    default: return false;
  }
}

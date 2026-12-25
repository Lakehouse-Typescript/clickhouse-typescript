/**
 * Parser for the regular expression dialects of ClickHouse: RE2 (match, extract, regexpPosition) and Hyperscan
 * (multiMatchAny and its fuzzy variants), which follows PCRE. The error texts of the second dialect are Hyperscan's.
 */
export type RegexDialect = 're2' | 'hyperscan';
export type Assertion = 'textStart' | 'textEnd' | 'textEndOrNewline' | 'lineStart' | 'lineEnd' | 'word' | 'notWord';

/** Sorted, disjoint, inclusive ranges: [low, high, low, high, ...]. */
export type CharacterSet = readonly number[];

export type RegexNode =
  | { readonly kind: 'empty' }
  | { readonly kind: 'set'; readonly set: CharacterSet }
  | { readonly kind: 'concat' | 'alternate'; readonly items: readonly RegexNode[] }
  | { readonly kind: 'repeat'; readonly item: RegexNode; readonly min: number; readonly max: number; readonly greedy: boolean }
  | { readonly kind: 'capture'; readonly index: number; readonly item: RegexNode }
  | { readonly kind: 'assert'; readonly type: Assertion };

export interface ParsedRegex {
  readonly node: RegexNode;
  readonly captures: number;
}

export interface RegexOptions {
  readonly dialect: RegexDialect;
  /** Reads the pattern and the text as code points. Otherwise both are bytes. */
  readonly utf8: boolean;
  readonly ignoreCase?: boolean;
  readonly dotAll?: boolean;
  readonly multiline?: boolean;
}

/** Internal: `Pattern` and the multiMatch functions turn it into the error of the function. */
class RegexSyntaxError extends Error {}

export function isRegexSyntaxError(error: unknown): error is Error {
  return error instanceof RegexSyntaxError;
}

interface Flags {
  ignoreCase: boolean;
  dotAll: boolean;
  multiline: boolean;
  extended: boolean;
  lazy: boolean;
}

const EMPTY: RegexNode = { kind: 'empty' };
const DIGIT: CharacterSet = [48, 57];
const WORD: CharacterSet = [48, 57, 65, 90, 95, 95, 97, 122];
const HORIZONTAL: CharacterSet = [9, 9, 32, 32, 0xa0, 0xa0, 0x1680, 0x1680, 0x180e, 0x180e, 0x2000, 0x200a, 0x202f, 0x202f,
  0x205f, 0x205f, 0x3000, 0x3000];
const VERTICAL: CharacterSet = [10, 13, 0x85, 0x85, 0x2028, 0x2029];
const POSIX: Readonly<Record<string, CharacterSet>> = {
  alnum: [48, 57, 65, 90, 97, 122], alpha: [65, 90, 97, 122], ascii: [0, 127], blank: [9, 9, 32, 32], cntrl: [0, 31, 127, 127],
  digit: DIGIT, graph: [33, 126], lower: [97, 122], print: [32, 126], punct: [33, 47, 58, 64, 91, 96, 123, 126],
  space: [9, 13, 32, 32], upper: [65, 90], word: WORD, xdigit: [48, 57, 65, 70, 97, 102],
};

export function normalizeSet(ranges: readonly number[]): CharacterSet {
  const pairs: [number, number][] = [];
  for (let index = 0; index < ranges.length; index += 2) pairs.push([ranges[index]!, ranges[index + 1]!]);
  pairs.sort((left, right) => left[0] - right[0]);
  const result: number[] = [];
  for (const [low, high] of pairs) {
    if (result.length > 0 && low <= result.at(-1)! + 1) result[result.length - 1] = Math.max(result.at(-1)!, high);
    else result.push(low, high);
  }
  return result;
}

function invertSet(set: CharacterSet, maximum: number): CharacterSet {
  const result: number[] = [];
  let next = 0;
  for (let index = 0; index < set.length; index += 2) {
    if (set[index]! > next) result.push(next, set[index]! - 1);
    next = set[index + 1]! + 1;
  }
  if (next <= maximum) result.push(next, maximum);
  return result;
}

export function setContains(set: CharacterSet, symbol: number): boolean {
  let low = 0;
  let high = set.length / 2 - 1;
  while (low <= high) {
    const middle = low + high >> 1;
    if (symbol < set[middle * 2]!) high = middle - 1;
    else if (symbol > set[middle * 2 + 1]!) low = middle + 1;
    else return true;
  }
  return false;
}

/** Characters that differ only by case, without the ones whose case mapping depends on the language. */
let caseGroups: ReadonlyMap<number, readonly number[]> | undefined;

function caseVariants(): ReadonlyMap<number, readonly number[]> {
  if (caseGroups !== undefined) return caseGroups;
  const single = (text: string): number | undefined => {
    const code = text.codePointAt(0)!;
    return text.length === (code > 0xffff ? 2 : 1) ? code : undefined;
  };
  const groups = new Map<number, number[]>();
  for (let code = 0x41; code < 0x1ea00; code += 1) {
    if (code === 0x130 || code === 0x131 || code >= 0x3000 && code < 0xa640 || code >= 0xac00 && code < 0xfb00) continue;
    const character = String.fromCodePoint(code);
    const upper = single(character.toUpperCase());
    const key = single((upper === undefined ? character : String.fromCodePoint(upper)).toLowerCase()) ?? code;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [code]);
    else group.push(code);
  }
  const result = new Map<number, readonly number[]>();
  for (const group of groups.values()) if (group.length > 1) for (const code of group) result.set(code, group);
  caseGroups = result;
  return result;
}

function foldSet(set: CharacterSet, utf8: boolean): CharacterSet {
  const result = [...set];
  if (!utf8) {
    for (let code = 65; code <= 90; code += 1) {
      if (setContains(set, code)) result.push(code + 32, code + 32);
      if (setContains(set, code + 32)) result.push(code, code);
    }
    return normalizeSet(result);
  }
  const variants = caseVariants();
  for (let index = 0; index < set.length; index += 2) {
    const [low, high] = [set[index]!, set[index + 1]!];
    if (high - low > variants.size) {
      for (const [code, group] of variants) {
        if (code >= low && code <= high) for (const other of group) result.push(other, other);
      }
    } else {
      for (let code = low; code <= high; code += 1) for (const other of variants.get(code) ?? []) result.push(other, other);
    }
  }
  return normalizeSet(result);
}

const propertySets = new Map<string, CharacterSet | undefined>();

function propertySet(name: string): CharacterSet | undefined {
  if (propertySets.has(name)) return propertySets.get(name);
  let result: number[] | undefined;
  if (name === 'Any') result = [0, 0x10ffff];
  else if (/^[A-Za-z_&]+$/.test(name)) {
    let test: RegExp | undefined;
    const expression = name === 'L&' ? '[\\p{Lu}\\p{Ll}\\p{Lt}]'
      : /^(?:C[cfnos]?|L[lmotu]?|M[cen]?|N[dlo]?|P[cdefios]?|S[ckmo]?|Z[lps]?)$/.test(name)
      ? `\\p{${name}}` : `\\p{Script=${name}}`;
    try { test = new RegExp(`^${expression}$`, 'u'); } catch { /* The property does not exist. */ }
    if (test !== undefined) {
      result = [];
      for (let code = 0; code <= 0x10ffff; code += 1) {
        if (code >= 0xd800 && code <= 0xdfff) { code = 0xdfff; continue; }
        if (!test.test(String.fromCodePoint(code))) continue;
        if (result.at(-1) === code - 1) result[result.length - 1] = code;
        else result.push(code, code);
      }
    }
  }
  propertySets.set(name, result);
  return result;
}

class RegexParser {
  private position = 0;
  private captures = 0;
  private readonly names = new Set<string>();
  private readonly symbols: readonly number[];
  private readonly offsets: number[] = [];
  private flags: Flags;
  private readonly maximum: number;
  /** Highest numbered reference, checked when the number of groups is known. */
  private references: { readonly label: string; readonly found: () => boolean }[] = [];

  constructor(pattern: string, private readonly options: RegexOptions) {
    const symbols: number[] = [];
    let offset = 0;
    for (const character of pattern) {
      const code = character.codePointAt(0)!;
      symbols.push(code);
      this.offsets.push(offset);
      offset += !options.utf8 || code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
    this.offsets.push(offset);
    this.symbols = symbols;
    this.maximum = options.utf8 ? 0x10ffff : 0xff;
    this.flags = {
      ignoreCase: options.ignoreCase ?? false, dotAll: options.dotAll ?? false, multiline: options.multiline ?? false,
      extended: false, lazy: false,
    };
  }

  parse(): ParsedRegex {
    while (this.hyperscan && this.text(this.position, 2) === '(*') this.verb();
    const node = this.alternation(0);
    if (this.position < this.symbols.length) this.fail(`Unmatched parentheses at index ${this.at()}.`);
    for (const reference of this.references) {
      this.fail(reference.found() ? 'Back-references are unsupported.' : `Invalid back reference to ${reference.label}.`);
    }
    return { node, captures: this.captures };
  }

  private get hyperscan(): boolean { return this.options.dialect === 'hyperscan'; }

  private fail(message: string): never { throw new RegexSyntaxError(message); }

  private at(position = this.position): number { return this.offsets[position]!; }

  private text(start: number, length: number): string {
    let result = '';
    for (let index = start; index < Math.min(start + length, this.symbols.length); index += 1) {
      result += String.fromCodePoint(this.symbols[index]!);
    }
    return result;
  }

  private peek(offset = 0): string {
    const symbol = this.symbols[this.position + offset];
    return symbol === undefined ? '' : String.fromCodePoint(symbol);
  }

  /** Reads up to a terminator and moves behind it, or returns undefined when there is none. */
  private until(terminator: string): string | undefined {
    let result = '';
    for (let index = this.position; index < this.symbols.length; index += 1) {
      const character = String.fromCodePoint(this.symbols[index]!);
      if (character === terminator) {
        this.position = index + 1;
        return result;
      }
      result += character;
    }
    return undefined;
  }

  private verb(): void {
    const start = this.at();
    this.position += 2;
    const name = this.until(')');
    if (name === undefined) this.fail(`Missing close parenthesis for control verb at index ${start}.`);
    if (!['UTF8', 'UTF', 'UCP'].includes(name)) this.fail(`Unknown control verb (*${name}) at index ${start}.`);
  }

  private alternation(depth: number): RegexNode {
    if (depth > 1000) this.fail('Pattern is too complex.');
    const saved = { ...this.flags };
    const branches = [this.sequence(depth)];
    while (this.peek() === '|') {
      this.position += 1;
      branches.push(this.sequence(depth));
    }
    this.flags = saved;
    return branches.length === 1 ? branches[0]! : { kind: 'alternate', items: branches };
  }

  private sequence(depth: number): RegexNode {
    const items: RegexNode[] = [];
    while (this.position < this.symbols.length) {
      const character = this.peek();
      if (character === '|' || character === ')') break;
      if (this.flags.extended && /[\s#]/.test(character)) {
        if (character === '#') while (this.position < this.symbols.length && this.peek() !== '\n') this.position += 1;
        this.position += 1;
        continue;
      }
      const atom = this.atom(depth);
      if (atom.length === 0) continue;
      items.push(...atom.slice(0, -1), this.quantified(atom.at(-1)!));
    }
    return items.length === 0 ? EMPTY : items.length === 1 ? items[0]! : { kind: 'concat', items };
  }

  /** Reads `{n}`, `{n,}` or `{n,m}` (and `{,m}` never) without moving, or returns undefined. */
  private bounds(): { readonly min: number; readonly max: number; readonly length: number } | undefined {
    const match = /^\{(\d+)(?:(,)(\d*))?\}/.exec(this.text(this.position, 32));
    if (match === null) return undefined;
    const min = Number(match[1]);
    const max = match[2] === undefined ? min : match[3] === '' ? Infinity : Number(match[3]);
    return { min, max, length: match[0].length };
  }

  private quantifier(): { readonly min: number; readonly max: number } | undefined {
    const character = this.peek();
    if (character === '*' || character === '+' || character === '?') {
      this.position += 1;
      return { min: character === '+' ? 1 : 0, max: character === '?' ? 1 : Infinity };
    }
    if (character !== '{') return undefined;
    const bounds = this.bounds();
    if (bounds === undefined) return undefined;
    if (bounds.min > bounds.max) this.fail(`Invalid repeat at index ${this.at()}.`);
    if (this.hyperscan && (bounds.min > 32_767 || bounds.max !== Infinity && bounds.max > 32_767)) {
      this.fail('Bounded repeat is too large.');
    }
    this.position += bounds.length;
    return bounds;
  }

  private quantified(atom: RegexNode): RegexNode {
    const position = this.position;
    const quantifier = this.quantifier();
    if (quantifier === undefined) return atom;
    if (this.hyperscan && atom.kind === 'assert') this.fail(`Invalid repeat at index ${this.at(position)}.`);
    let greedy = !this.flags.lazy;
    if (this.peek() === '?') {
      this.position += 1;
      greedy = !greedy;
    } else if (this.hyperscan && this.peek() === '+') this.fail('Possessive quantifiers are not supported.');
    const next = this.position;
    if (this.quantifier() !== undefined) this.fail(`Invalid repeat at index ${this.at(next)}.`);
    return { kind: 'repeat', item: atom, ...quantifier, greedy };
  }

  private literal(code: number): RegexNode {
    const set = [code, code];
    return { kind: 'set', set: this.flags.ignoreCase ? foldSet(set, this.options.utf8) : set };
  }

  /** Usually one node, but none for a comment or a flag group, and several for a quoted sequence. */
  private atom(depth: number): readonly RegexNode[] {
    const code = this.symbols[this.position]!;
    switch (this.peek()) {
      case '(': return this.group(depth);
      case '[': return [this.bracket()];
      case '\\': return this.escape();
      case '.':
        this.position += 1;
        return [{ kind: 'set', set: this.flags.dotAll ? [0, this.maximum] : [0, 9, 11, this.maximum] }];
      case '^':
        this.position += 1;
        return [{ kind: 'assert', type: this.flags.multiline ? 'lineStart' : 'textStart' }];
      case '$':
        this.position += 1;
        return [{ kind: 'assert', type: this.flags.multiline ? 'lineEnd' : this.hyperscan ? 'textEndOrNewline' : 'textEnd' }];
      case '*': case '+': case '?':
        return this.fail(`Invalid repeat at index ${this.at()}.`);
      case '{':
        if (this.bounds() !== undefined) this.fail(`Invalid repeat at index ${this.at()}.`);
        break;
      default:
    }
    this.position += 1;
    return [this.literal(code)];
  }

  private group(depth: number): readonly RegexNode[] {
    const start = this.position;
    const missing = (): never => this.fail(`Missing close parenthesis for group started at index ${this.at(start)}.`);
    const close = (node: RegexNode): RegexNode => {
      if (this.peek() !== ')') missing();
      this.position += 1;
      return node;
    };
    const capture = (): readonly RegexNode[] => {
      const index = this.captures += 1;
      return [close({ kind: 'capture', index, item: this.alternation(depth + 1) })];
    };
    this.position += 1;
    if (this.peek() !== '?') return capture();
    this.position += 1;
    const rest = this.text(this.position, 3);
    if (rest.startsWith('#') && this.hyperscan) {
      if (this.until(')') === undefined) this.fail(`Unterminated comment at index ${this.at(start)}.`);
      return [];
    }
    if (/^(?:=|!|<=|<!)/.test(rest)) this.fail('Zero-width assertions are not supported.');
    if (rest.startsWith('>')) this.fail('Atomic groups are unsupported.');
    if (/^[+-]?\d/.test(rest)) this.fail(`Subpattern reference unsupported at index ${this.at(start)}.`);
    if (rest.startsWith('P=')) {
      this.position += 2;
      const name = this.until(')') ?? missing();
      this.references.push({ label: `label '${name}'`, found: () => this.names.has(name) });
      return [EMPTY];
    }
    if (rest.startsWith('(')) {
      this.position += 1;
      const name = this.until(')') ?? missing();
      if (/^\d+$/.test(name)) this.fail(`Invalid conditional reference to expression ${name}.`);
      this.fail(`Invalid conditional reference to label '${name}'.`);
    }
    const quote = /^(?:P?<|')/.exec(rest)?.[0];
    if (quote !== undefined) {
      this.position += quote.length;
      const name = this.until(quote === "'" ? "'" : '>');
      if (name === undefined || !/^[A-Za-z_]\w*$/.test(name)) this.fail(`Invalid group name at index ${this.at(start)}.`);
      if (this.names.has(name)) this.fail(`Two named subpatterns use the name '${name}' at index ${this.at(start)}.`);
      this.names.add(name);
      return capture();
    }
    let enabled = true;
    const outer = { ...this.flags };
    for (;;) {
      const flag = this.peek();
      this.position += 1;
      if (flag === ')') return [];
      if (flag === ':') {
        const node = close(this.alternation(depth + 1));
        this.flags = outer;
        return [node];
      }
      if (flag === '-') enabled = false;
      else if (flag === 'i') this.flags.ignoreCase = enabled;
      else if (flag === 's') this.flags.dotAll = enabled;
      else if (flag === 'm') this.flags.multiline = enabled;
      else if (flag === 'x' && this.hyperscan) this.flags.extended = enabled;
      else if (flag === 'U' && !this.hyperscan) this.flags.lazy = enabled;
      else if (flag === '') missing();
      else this.fail(`Unrecognised character after (? at index ${this.at(start)}.`);
    }
  }

  /** A class such as \d, or undefined. The position is on the letter behind the backslash. */
  private shorthand(letter: string, start: number): CharacterSet | undefined {
    const base = letter === 'd' || letter === 'D' ? DIGIT : letter === 'w' || letter === 'W' ? WORD :
      letter === 's' || letter === 'S' ? this.hyperscan ? POSIX.space! : [9, 10, 12, 13, 32, 32] :
        !this.hyperscan ? undefined : letter === 'h' || letter === 'H' ? HORIZONTAL :
          letter === 'v' || letter === 'V' ? VERTICAL : undefined;
    if (base !== undefined) {
      this.position += 1;
      const clipped = normalizeSet(base.flatMap((_, index) => index % 2 === 1 || base[index]! > this.maximum ? [] :
        [base[index]!, Math.min(base[index + 1]!, this.maximum)]));
      return letter >= 'a' ? clipped : invertSet(clipped, this.maximum);
    }
    if (letter !== 'p' && letter !== 'P') return undefined;
    this.position += 1;
    let name = this.peek();
    const nameStart = this.position;
    this.position += 1;
    if (name === '{') name = this.until('}') ?? this.fail(`Malformed property at index ${this.at(start)}.`);
    let negated = letter === 'P';
    if (name.startsWith('^')) {
      negated = !negated;
      name = name.slice(1);
    }
    const set = propertySet(name);
    if (set === undefined) this.fail(`Unknown property at index ${this.at(nameStart) + (name.length > 1 ? 1 : 0)}.`);
    return negated ? invertSet(set, this.maximum) : set;
  }

  /** A character escape such as \n or \x41. The position is on the letter behind the backslash. */
  private character(start: number, inClass: boolean): number {
    const letter = this.peek();
    const control: Readonly<Record<string, number>> =
      { a: 7, e: 27, f: 12, n: 10, r: 13, t: 9, ...this.hyperscan ? {} : { v: 11 } };
    this.position += 1;
    if (Object.hasOwn(control, letter)) return control[letter]!;
    if (letter === 'x') {
      if (this.peek() === '{') {
        this.position += 1;
        const digits = this.until('}');
        const value = digits === undefined || !/^[0-9A-Fa-f]+$/.test(digits) ? NaN : Number.parseInt(digits, 16);
        if (Number.isNaN(value) || value > this.maximum) {
          this.fail(`Value in \\x{...} sequence is too large at index ${this.at(start)}.`);
        }
        return value;
      }
      const digits = /^[0-9A-Fa-f]{0,2}/.exec(this.text(this.position, 2))![0];
      this.position += digits.length;
      return digits === '' ? 0 : Number.parseInt(digits, 16);
    }
    if (letter === 'o' && this.hyperscan && this.peek() === '{') {
      this.position += 1;
      return Number.parseInt(this.until('}') ?? '0', 8) || 0;
    }
    if (letter === 'c' && this.hyperscan) {
      const next = this.peek().toUpperCase();
      this.position += 1;
      return (next.codePointAt(0) ?? 0) ^ 64;
    }
    if (letter >= '0' && letter <= '7' && (letter === '0' || inClass || /^[0-7]{2}/.test(this.text(this.position, 2)))) {
      const digits = /^[0-7]{0,2}/.exec(this.text(this.position, 2))![0];
      this.position += digits.length;
      return Number.parseInt(letter + digits, 8) & this.maximum;
    }
    return this.symbols[this.position - 1]!;
  }

  private escape(): readonly RegexNode[] {
    const start = this.position;
    const index = this.at(start);
    if (start + 1 >= this.symbols.length) this.fail(`Unescaped \\ at end of input, index ${index}.`);
    this.position += 1;
    const letter = this.peek();
    const assertion: Readonly<Record<string, Assertion>> = {
      A: 'textStart', b: 'word', B: 'notWord', z: 'textEnd', ...this.hyperscan ? { Z: 'textEndOrNewline' as const } : {},
    };
    if (Object.hasOwn(assertion, letter)) {
      this.position += 1;
      return [{ kind: 'assert', type: assertion[letter]! }];
    }
    if (letter === 'Q') {
      this.position += 1;
      const items: RegexNode[] = [];
      while (this.position < this.symbols.length && this.text(this.position, 2) !== '\\E') {
        items.push(this.literal(this.symbols[this.position]!));
        this.position += 1;
      }
      if (this.position < this.symbols.length) this.position += 2;
      return items;
    }
    if (letter === 'E') {
      this.position += 1;
      return [];
    }
    if (letter === 'C' && !(this.hyperscan && this.options.utf8)) {
      this.position += 1;
      return [{ kind: 'set', set: [0, this.maximum] }];
    }
    if (this.hyperscan) {
      if (letter === 'C') this.fail(`\\C is unsupported in UTF8 at index ${index}.`);
      if (letter === 'X') this.fail(`\\X unsupported at index ${index}.`);
      if ('RKG'.includes(letter)) this.fail(`\\${letter} at index ${index} not supported.`);
      if ('NuULl'.includes(letter)) this.fail(`'\\${letter}' at index ${index} not supported.`);
      const reference = /^(?:k(?:\{(\w+)\}|<(\w+)>|'(\w+)')|g\{?(-?\w+)\}?)/.exec(this.text(this.position, 200));
      if (reference !== null) {
        this.position += reference[0].length;
        this.reference(reference[1] ?? reference[2] ?? reference[3] ?? reference[4]!);
        return [EMPTY];
      }
      const number = /^[1-9]\d*/.exec(this.text(this.position, 10))?.[0];
      if (number !== undefined && (number.length === 1 || Number(number) <= this.captures)) {
        this.position += number.length;
        this.reference(number);
        return [EMPTY];
      }
    }
    const shorthand = this.shorthand(letter, start);
    return [shorthand === undefined ? this.literal(this.character(start, false)) : { kind: 'set', set: shorthand }];
  }

  private reference(name: string): void {
    this.references.push(/^\d+$/.test(name)
      ? { label: `expression ${name}`, found: () => Number(name) <= this.captures }
      : { label: `label '${name}'`, found: () => this.names.has(name) });
  }

  private bracket(): RegexNode {
    const start = this.position;
    const unterminated = (): never => this.fail(`Unterminated character class starting at index ${this.at(start)}.`);
    this.position += 1;
    const negated = this.peek() === '^';
    if (negated) this.position += 1;
    const ranges: number[] = [];
    let first = true;
    for (;;) {
      if (this.position >= this.symbols.length) unterminated();
      if (this.peek() === ']' && !first) break;
      first = false;
      const item = this.bracketItem(start);
      if (item === undefined) continue;
      if (typeof item !== 'number') {
        ranges.push(...item);
        continue;
      }
      if (this.peek() !== '-' || this.peek(1) === ']' || this.peek(1) === '') {
        ranges.push(item, item);
        continue;
      }
      this.position += 1;
      const highStart = this.position;
      const high = this.bracketItem(start);
      if (typeof high !== 'number') this.fail(`Invalid range in character class at index ${this.at(highStart)}.`);
      if (high < item) this.fail(`Range out of order in character class at index ${this.at(highStart)}.`);
      ranges.push(item, high);
    }
    this.position += 1;
    let set = normalizeSet(ranges);
    if (this.flags.ignoreCase) set = foldSet(set, this.options.utf8);
    return { kind: 'set', set: negated ? invertSet(set, this.maximum) : set };
  }

  private bracketItem(classStart: number): number | CharacterSet | undefined {
    const start = this.position;
    const character = this.peek();
    if (character === '[' && this.peek(1) === ':') {
      const match = /^\[:(\^?)(\w*):\]/.exec(this.text(this.position, 20));
      if (match !== null) {
        const set = POSIX[match[2]!];
        if (set === undefined) this.fail(`Invalid POSIX named class at index ${this.at(start)}.`);
        this.position += match[0].length;
        return match[1] === '^' ? invertSet(set, this.maximum) : set;
      }
    }
    if (character !== '\\') {
      this.position += 1;
      return this.symbols[start]!;
    }
    this.position += 1;
    if (this.position >= this.symbols.length) this.fail(`Unterminated character class starting at index ${this.at(classStart)}.`);
    const letter = this.peek();
    if (letter === 'b' && this.hyperscan) {
      this.position += 1;
      return 8;
    }
    if (letter === 'E' && this.hyperscan) {
      this.position += 1;
      return undefined;
    }
    return this.shorthand(letter, start) ?? this.character(start, true);
  }
}

export function parseRegex(pattern: string, options: RegexOptions): ParsedRegex {
  return new RegexParser(pattern, options).parse();
}

/** The smallest number of characters that a match takes. */
export function minimumLength(node: RegexNode): number {
  switch (node.kind) {
    case 'empty': case 'assert': return 0;
    case 'set': return 1;
    case 'capture': return minimumLength(node.item);
    case 'repeat': return node.min * minimumLength(node.item);
    case 'concat': return node.items.reduce((sum, item) => sum + minimumLength(item), 0);
    case 'alternate': return Math.min(...node.items.map(minimumLength));
  }
}

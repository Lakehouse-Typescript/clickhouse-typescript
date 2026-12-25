import { ClickHouseError } from '../../error-definitions.js';
import { RegularExpression } from '../../regular-expression.js';
import { CapturingMatcher } from '../regex-matcher.js';
import { parseRegex } from '../regex-syntax.js';
import { bytesOf, isValidText, stringFromBytes, textOf } from './support.js';

export interface PatternOptions {
  readonly ignoreCase?: boolean;
  readonly multiline?: boolean;
  /** ClickHouse lets the dot match a newline unless a function says otherwise. */
  readonly dotAll?: boolean;
}

function compileError(pattern: string, reason: string): ClickHouseError {
  return new ClickHouseError('CANNOT_COMPILE_REGEXP',
    `OptimizedRegularExpression: cannot compile re2: ${pattern}, error: ${reason}. ` +
    'Look at https://github.com/google/re2/wiki/Syntax for reference. Please note that if you specify regex as an SQL ' +
    'string literal, the slashes have to be additionally escaped. For example, to match an opening brace, write \'\\(\' ' +
    '-- the first slash is for SQL and the second one is for regex');
}

/** The text of a pattern without special characters, or undefined. ClickHouse stops reading at an unbalanced `)`. */
function literalPattern(pattern: string): { readonly text: string; readonly unbalanced: boolean } | undefined {
  let result = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === ')') return { text: result, unbalanced: true };
    if ('^$.[|(?*+{\0'.includes(character)) return undefined;
    if (character === '\\') {
      index += 1;
      const next = pattern[index];
      if (next === undefined || !'|()^$.[]?*+{}-\\/'.includes(next)) return undefined;
      result += next;
    } else result += character;
  }
  return { text: result, unbalanced: false };
}

/**
 * A compiled RE2 pattern that also handles texts with bytes that are not valid UTF-8, and knows byte positions. A
 * pattern that is not valid UTF-8 itself works on bytes, so then the pattern and the text are read as Latin-1.
 */
export class Pattern {
  readonly source: string;
  private readonly re2: RegularExpression | undefined;
  private readonly needle: string | undefined;
  private readonly utf8: boolean;
  private groups: number | undefined;
  private capturing: CapturingMatcher | undefined;

  constructor(pattern: unknown, private readonly options: PatternOptions = {}) {
    this.utf8 = isValidText(pattern);
    this.source = bytesOf(pattern).toString(this.utf8 ? 'utf8' : 'latin1');
    const literal = literalPattern(this.source);
    if (literal !== undefined) {
      this.needle = literal.text;
      if (literal.unbalanced) return;
    }
    const unsupported = /^(?:[^\\]|\\[^uc])*\\([uc])/.exec(this.source);
    if (unsupported !== null) throw compileError(textOf(pattern), `invalid escape sequence: \\${unsupported[1]!}`);
    try {
      this.re2 = new RegularExpression(this.source, { dotAll: true, ...options });
    } catch (error) {
      throw compileError(textOf(pattern), (error as Error).message);
    }
  }

  /** Number of capturing groups. */
  get groupCount(): number {
    this.groups ??= this.re2 === undefined ? 0 : new RegularExpression(`(?:${this.source})|`).exec('')!.groups.length - 1;
    return this.groups;
  }

  test(value: unknown): boolean {
    const text = this.utf8 ? value : bytesOf(value).toString('latin1');
    if (this.re2 === undefined || this.needle !== undefined && this.options.ignoreCase !== true) {
      return typeof text === 'string' ? text.includes(this.needle!) : bytesOf(text).includes(this.needle!);
    }
    return this.re2.test(typeof text === 'string' ? text : bytesOf(text));
  }

  /** Byte positions [start, end) of the match and of every group. It is slower than `forEachMatch`. */
  locate(bytes: Buffer, start: number): readonly number[] | undefined {
    if (this.re2 === undefined) {
      const index = bytes.indexOf(this.needle!, start, this.utf8 ? 'utf8' : 'latin1');
      return index < 0 ? undefined : [index, index + Buffer.byteLength(this.needle!, this.utf8 ? 'utf8' : 'latin1')];
    }
    if (this.capturing === undefined) {
      const { ignoreCase = false, multiline = false, dotAll = true } = this.options;
      const parsed = parseRegex(this.source, { dialect: 're2', utf8: this.utf8, ignoreCase, multiline, dotAll });
      this.capturing = new CapturingMatcher(parsed.node, parsed.captures, this.utf8);
    }
    return this.capturing.exec(bytes, start);
  }

  /**
   * Calls `visit` with the text of the whole match and of every group for each match, until it returns true. Like
   * ClickHouse, the search moves one byte ahead after an empty match.
   */
  forEachMatch(value: unknown, visit: (groups: readonly unknown[]) => boolean | void): void {
    if (typeof value !== 'string' || this.re2 === undefined || !this.utf8) {
      this.visitBytes(bytesOf(value), 0, visit);
      return;
    }
    const wide = /[\ud800-\udfff]/.test(value);
    let text = value;
    let start = 0;
    for (;;) {
      const match = this.re2.exec(text, start);
      if (match === null || visit(match.groups.map((group) => group ?? '')) === true) return;
      // The module counts code points.
      let position = match.index;
      if (wide) {
        position = 0;
        for (let count = 0; count < match.index; count += 1) position += text.codePointAt(position)! > 0xffff ? 2 : 1;
      }
      const end = position + match.groups[0]!.length;
      if (match.groups[0] === '' && end < text.length && text.charCodeAt(end) > 0x7f) {
        const bytes = Buffer.from(value);
        this.visitBytes(bytes, bytes.length - Buffer.byteLength(text.slice(end)) + 1, visit);
        return;
      }
      const next = Math.max(end, position + 1);
      if (next >= text.length) return;
      // One character stays in front of the rest, because ^ and \b look at it.
      text = text.slice(wide && next >= 2 && text.codePointAt(next - 2)! > 0xffff ? next - 2 : next - 1);
      start = 1;
    }
  }

  private visitBytes(bytes: Buffer, start: number, visit: (groups: readonly unknown[]) => boolean | void): void {
    for (let position = start; position === 0 || position < bytes.length;) {
      const match = this.locate(bytes, position);
      if (match === undefined) return;
      const groups: unknown[] = [];
      for (let index = 0; index < match.length; index += 2) {
        groups.push(match[index]! < 0 ? '' : stringFromBytes(bytes.subarray(match[index]!, match[index + 1]!)));
      }
      if (visit(groups) === true) return;
      position = Math.max(match[1]!, match[0]! + 1);
    }
  }
}

/** Remembers the last patterns, for calls in which the pattern is a column. */
export function cached<T>(create: (key: string) => T, limit = 256): (key: string) => T {
  const values = new Map<string, T>();
  return (key) => {
    const known = values.get(key);
    if (known !== undefined) return known;
    const value = create(key);
    if (values.size >= limit) values.clear();
    values.set(key, value);
    return value;
  };
}

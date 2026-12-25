import { isUtf8 } from 'node:buffer';
import { ClickHouseError } from '../../error-definitions.js';
import { bytesOf } from './support.js';

/** Stands for the byte 0x80 + n of a text that is not valid UTF-8. `_` and `%` between two parts do not match it. */
const INVALID_BYTES = 0xdc80 - 0x80;
const INVALID_BYTE = /[\udc80-\udcff]/u;

/** Text of a value, with invalid bytes as lone surrogates. */
function lenientText(value: unknown): string {
  if (typeof value === 'string') return value;
  const bytes = bytesOf(value);
  if (isUtf8(bytes)) return bytes.toString('utf8');
  let result = '';
  for (let index = 0; index < bytes.length;) {
    let length = 4;
    while (length > 1 && !(index + length <= bytes.length && isUtf8(bytes.subarray(index, index + length)) &&
      bytes[index]! >= 0x80)) length -= 1;
    if (length === 1 && bytes[index]! >= 0x80) result += String.fromCharCode(INVALID_BYTES + bytes[index]!);
    else result += bytes.toString('utf8', index, index + length);
    index += length;
  }
  return result;
}

interface Part {
  /** The exact text when the part has no `_` and the search respects the case. */
  readonly text: string | undefined;
  readonly search: RegExp;
  readonly atStart: RegExp;
  readonly atEnd: RegExp;
}

function quote(character: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(character) ? `\\${character}` : character;
}

export type TextMatcher = (value: unknown) => boolean;

/** Compiles a LIKE pattern. Each part between two `%` is searched on its own, so a match never backtracks. */
export function likeMatcher(pattern: unknown, escape: string, ignoreCase: boolean): TextMatcher {
  const source = lenientText(pattern);
  const parts: Part[] = [];
  let text = '';
  let expression = '';
  let wildcard = false;
  const finish = (): void => {
    const flags = ignoreCase ? 'giu' : 'gu';
    parts.push({
      text: wildcard || ignoreCase ? undefined : text,
      search: new RegExp(expression, flags),
      atStart: new RegExp(expression, `${flags}y`),
      atEnd: new RegExp(`(?:${expression})$`, flags),
    });
    text = '';
    expression = '';
    wildcard = false;
  };
  const literal = (character: string): void => {
    text += character;
    expression += quote(character);
  };
  const characters = Array.from(source);
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    if (character === escape) {
      const next = characters[index + 1];
      if (next === undefined) {
        throw new ClickHouseError('CANNOT_PARSE_ESCAPE_SEQUENCE',
          `Invalid escape sequence at the end of LIKE pattern '${source}'`);
      }
      if (next === '%' || next === '_' || next === escape) {
        literal(next);
        index += 1;
      } else if (escape === '\\') literal(escape);
      else {
        throw new ClickHouseError('CANNOT_PARSE_ESCAPE_SEQUENCE', `Invalid escape sequence '${escape}${next}' in LIKE pattern ` +
          `'${source}': the escape character must be followed by '%', '_', or the escape character itself`);
      }
    } else if (character === '%') finish();
    else if (character === '_') {
      wildcard = true;
      expression += '[^\\udc80-\\udcff]';
    } else literal(character);
  }
  finish();

  const first = parts[0]!;
  const last = parts.at(-1)!;
  const middle = parts.slice(1, -1).filter((part) => part.text !== '' && part.search.source !== '(?:)');
  const run = (expression: RegExp, input: string, position: number): RegExpExecArray | null => {
    expression.lastIndex = position;
    return expression.exec(input);
  };
  return (value) => {
    const input = lenientText(value);
    let position: number;
    if (first.text !== undefined) {
      if (!input.startsWith(first.text)) return false;
      position = first.text.length;
    } else {
      const match = run(first.atStart, input, 0);
      if (match === null) return false;
      position = match[0].length;
    }
    if (parts.length === 1) return position === input.length;
    // An invalid byte breaks a gap, except in front of the first part and behind the last one.
    const strict = typeof value !== 'string' && INVALID_BYTE.test(input);
    let gapStart = first.search.source === '(?:)' ? -1 : position;
    const gap = (end: number): boolean => !strict || gapStart < 0 || !INVALID_BYTE.test(input.slice(gapStart, end));
    for (const part of middle) {
      let start: number;
      let length: number;
      if (part.text !== undefined) {
        start = input.indexOf(part.text, position);
        length = part.text.length;
      } else {
        const match = run(part.search, input, position);
        start = match === null ? -1 : match.index;
        length = match === null ? 0 : match[0].length;
      }
      if (start < 0 || !gap(start)) return false;
      position = start + length;
      gapStart = position;
    }
    if (last.text === '' || last.search.source === '(?:)') return true;
    if (last.text !== undefined) {
      const start = input.length - last.text.length;
      return start >= position && input.endsWith(last.text) && gap(start);
    }
    const match = run(last.atEnd, input, position);
    return match !== null && gap(match.index);
  };
}

const SIMILAR_SPECIAL = '%_|*+?{}()[]';
/** The default escape character also hides the characters that are special to RE2 only. */
const DEFAULT_SPECIAL = `${SIMILAR_SPECIAL}^$.`;

/** Translates a SIMILAR TO pattern to a regular expression for RE2. */
export function similarToRegexp(pattern: string, escape: string): string {
  const fail = (message: string): never => { throw new ClickHouseError('CANNOT_PARSE_ESCAPE_SEQUENCE', message); };
  let result = '^(?:';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === escape) {
      const next = pattern[index + 1];
      if (next === undefined) return fail(`Invalid escape sequence at the end of SIMILAR TO pattern '${pattern}'`);
      if ((escape === '\\' ? DEFAULT_SPECIAL : SIMILAR_SPECIAL).includes(next) || next === escape) {
        result += quote(next);
        index += 1;
      } else if (escape === '\\') result += '\\\\';
      else {
        fail(`Invalid escape sequence '${escape}${next}' in SIMILAR TO pattern '${pattern}': the escape character must be ` +
          'followed by a SIMILAR TO special character or by the escape character itself');
      }
    } else if (character === '%') result += '.*';
    else if (character === '_') result += '.';
    else if (character === '^' || character === '$' || character === '.' || character === '\\') result += `\\${character}`;
    else if (character === '(' && pattern[index + 1] === '?') {
      throw new ClickHouseError('BAD_ARGUMENTS', `Invalid SIMILAR TO pattern '${pattern}': '(?' is not allowed`);
    } else if (character === '[') {
      result += character;
      if (pattern[index + 1] === '^') {
        result += '^';
        index += 1;
      }
      if (pattern[index + 1] === ']') {
        result += '\\]';
        index += 1;
      }
      for (index += 1; index < pattern.length; index += 1) {
        const inner = pattern[index]!;
        if (inner === '[' && pattern[index + 1] === ':') {
          const end = pattern.indexOf(':]', index + 2);
          if (end >= 0) {
            result += pattern.slice(index, end + 2);
            index = end + 1;
            continue;
          }
        }
        if (inner === '\\') {
          if (escape !== '\\') {
            result += '\\\\';
            continue;
          }
          result += inner;
          index += 1;
          if (index < pattern.length) result += pattern[index]!;
          continue;
        }
        result += inner;
        if (inner === ']') break;
      }
    } else result += character;
  }
  return `${result})$`;
}

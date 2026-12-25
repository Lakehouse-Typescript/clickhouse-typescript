/**
 * Runs simple regular expressions with the engine of JavaScript, which is much faster than a call into RE2 for every match.
 *
 * Only patterns are accepted that both engines read in the same way and whose matching time stays small: JavaScript
 * backtracks, so the number of open repetitions limits the length of the text. Everything else stays with RE2.
 */

const MAXIMUM_REPEAT = 100;
/** The longest text for each number of nested loops that a failing match can take. */
const MAXIMUM_LENGTHS = [Infinity, Infinity, 500, 60];
const SPACE = '\\t\\n\\f\\r ';
// eslint-disable-next-line no-control-regex
const ASCII = /^[\x00-\x7f]*$/;

interface PlainPattern {
  readonly regex: RegExp;
  readonly maximumLength: number;
}

const patterns = new Map<string, PlainPattern | null>();

export function isAsciiText(text: string): boolean {
  return ASCII.test(text);
}

/** The global JavaScript expression that finds the same matches in this ASCII text as RE2. `.` matches a line break too. */
export function plainRegExp(pattern: string, text: string): RegExp | undefined {
  let known = patterns.get(pattern);
  if (known === undefined) {
    known = translate(pattern);
    if (patterns.size >= 256) patterns.clear();
    patterns.set(pattern, known);
  }
  if (known === null || text.length > known.maximumLength) return undefined;
  known.regex.lastIndex = 0;
  return known.regex;
}

function translate(pattern: string): PlainPattern | null {
  if (!/^[\x20-\x7e]*$/.test(pattern) || pattern === '') return null;
  let source = '';
  let position = 0;
  let openGroups = 0;
  let loops = 0;
  let lastLoopEnd = -1;
  let anchored = pattern[0] === '^';
  /** What a repetition would apply to. */
  let previous: 'none' | 'character' | 'group' = 'none';
  while (position < pattern.length) {
    const char = pattern[position]!;
    switch (char) {
      case '\\': {
        const escaped = readEscape(pattern[position + 1], false);
        if (escaped === undefined) return null;
        source += escaped;
        position += 2;
        previous = 'character';
        continue;
      }
      case '[': {
        const set = readClass(pattern, position);
        if (set === undefined) return null;
        source += set.source;
        position = set.end;
        previous = 'character';
        continue;
      }
      case '(':
        if (pattern[position + 1] === '?') {
          if (pattern[position + 2] !== ':') return null;
          source += '(?:';
          position += 3;
        } else {
          source += '(';
          position += 1;
        }
        openGroups += 1;
        previous = 'none';
        continue;
      case ')':
        if (openGroups === 0) return null;
        openGroups -= 1;
        source += ')';
        position += 1;
        previous = 'group';
        continue;
      case '|':
        anchored = false;
        source += '|';
        position += 1;
        previous = 'none';
        continue;
      case '^':
        if (position !== 0) return null;
        source += '^';
        position += 1;
        continue;
      case '$':
        if (position !== pattern.length - 1) return null;
        source += '$';
        position += 1;
        continue;
      case '*': case '+': case '?': case '{': {
        const repeat = /^(?:[*+?]|\{(\d{1,3})(?:(,)(\d{1,3})?)?\})\??/.exec(pattern.slice(position));
        if (repeat === null || previous === 'none') return null;
        const [text, minimum, comma, maximum] = repeat;
        if (Number(minimum ?? 0) > MAXIMUM_REPEAT || Number(maximum ?? 0) > MAXIMUM_REPEAT) return null;
        if (maximum !== undefined && Number(maximum) < Number(minimum)) return null;
        const isOptional = char === '?';
        // The two engines treat captures and empty matches inside repeated groups differently.
        if (previous === 'group' && !isOptional) return null;
        position += text.length;
        if (/^[*+?{]/.test(pattern.slice(position))) return null;
        if (!isOptional && !(char === '{' && comma === undefined)) {
          loops += 1;
          lastLoopEnd = position;
        }
        source += text;
        previous = 'none';
        continue;
      }
      case ']': case '}': return null;
      default:
        source += char === '/' ? '\\/' : char;
        position += 1;
        previous = 'character';
    }
  }
  if (openGroups !== 0) return null;
  // A repetition at the very end never has to give anything back.
  if (lastLoopEnd === pattern.length) loops -= 1;
  const maximumLength = MAXIMUM_LENGTHS[loops + (anchored ? 0 : 1)];
  return maximumLength === undefined ? null : { regex: new RegExp(source, 'gs'), maximumLength };
}

function readEscape(char: string | undefined, inClass: boolean): string | undefined {
  switch (char) {
    case undefined: return undefined;
    case 'd': case 'D': case 'w': case 'W': case 't': case 'n': case 'r': case 'f': return inClass && /[DW]/.test(char) ? undefined : `\\${char}`;
    case 's': return inClass ? SPACE : `[${SPACE}]`;
    case 'S': return inClass ? undefined : `[^${SPACE}]`;
    default: return /[!-/:-@[-`{-~]/.test(char) ? `\\${char}` : undefined;
  }
}

function readClass(pattern: string, start: number): { readonly source: string; readonly end: number } | undefined {
  let position = start + 1;
  let source = '[';
  if (pattern[position] === '^') {
    source += '^';
    position += 1;
  }
  const first = position;
  while (position < pattern.length) {
    const char = pattern[position]!;
    if (char === ']') {
      // An empty class, or one that starts with a bracket, means something else in each engine.
      return position === first ? undefined : { source: `${source}]`, end: position + 1 };
    }
    if (char === '[') return undefined;
    if (char === '\\') {
      const escaped = readEscape(pattern[position + 1], true);
      if (escaped === undefined || pattern[position + 2] === '-' && pattern[position + 3] !== ']') return undefined;
      source += escaped;
      position += 2;
      continue;
    }
    if (pattern[position + 1] === '-' && pattern[position + 2] !== undefined && pattern[position + 2] !== ']') {
      const last = pattern[position + 2]!;
      if (!/[A-Za-z0-9]/.test(char) || !/[A-Za-z0-9]/.test(last) || last < char) return undefined;
      source += `${char}-${last}`;
      position += 3;
      continue;
    }
    source += char === '-' || char === '^' ? `\\${char}` : char;
    position += 1;
  }
  return undefined;
}

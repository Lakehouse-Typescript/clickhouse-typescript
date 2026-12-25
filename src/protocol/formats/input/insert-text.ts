/** An INSERT statement with the data that follows it. */
export interface InsertText {
  readonly sql: string;
  readonly format: string;
  readonly data: Buffer;
}

function skipQuotedText(text: string, start: number): number {
  const quote = text[start];
  let index = start + 1;
  while (index < text.length && text[index] !== quote) index += text[index] === '\\' ? 2 : 1;
  return index + 1;
}

interface Word {
  /** In capitals. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** How many parentheses are open. */
  readonly depth: number;
  /** It has to be the name of a table or a function. */
  readonly isName: boolean;
}

/** The words of an INSERT statement, without quoted text and comments. */
function* wordsOf(text: string): Generator<Word, void, void> {
  let index = 0;
  let depth = 0;
  let words = 0;
  let isName = false;
  while (index < text.length) {
    const character = text[index]!;
    if (character === '\'' || character === '"' || character === '`') {
      index = skipQuotedText(text, index);
      isName = false;
    } else if (character === '#' || (character === '-' && text[index + 1] === '-')) {
      const end = text.indexOf('\n', index);
      index = end < 0 ? text.length : end + 1;
    } else if (character === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? text.length : end + 2;
    } else if (character === '(' || character === ')') {
      depth += character === '(' ? 1 : -1;
      isName = false;
      index += 1;
    } else if (/[A-Za-z_]/.test(character)) {
      let end = index + 1;
      while (end < text.length && /\w/.test(text[end]!)) end += 1;
      const word = text.slice(index, end).toUpperCase();
      words += 1;
      yield { text: word, start: index, end, depth, isName };
      isName = word === 'INTO' || (words === 3 && (word === 'TABLE' || word === 'FUNCTION'));
      index = end;
    } else {
      if (character === '.') isName = true;
      index += 1;
    }
  }
}

interface InsertScan {
  readonly end: number;
  readonly format: string;
  readonly data: number;
  readonly values?: boolean;
}

type Scanner = (text: string) => InsertScan | 'none' | 'more';

function split(body: Buffer, scan: Scanner): InsertText | undefined {
  // Only the statement is needed as text; one byte stays one character.
  let limit = Math.min(body.length, 65_536);
  while (true) {
    const result = scan(body.toString('latin1', 0, limit));
    if (typeof result === 'object') {
      const sql = body.toString('utf8', 0, result.end) + (result.values === true ? 'FORMAT Values' : '');
      return { sql, format: result.format, data: body.subarray(result.data) };
    }
    if (result === 'none' || limit === body.length) return undefined;
    limit = Math.min(body.length, limit * 16);
  }
}

/** Reads the name after FORMAT. Then come optional blanks and one line end. */
function formatAt(text: string, end: number): InsertScan | undefined {
  const match = /^\s+([A-Za-z]\w*)[ \t\f]*(?:\r?\n|\r)?/.exec(text.slice(end, end + 1000));
  if (match === null) return undefined;
  return { end: end + match[0].indexOf(match[1]!) + match[1]!.length, format: match[1]!, data: end + match[0].length };
}

/**
 * Finds the `FORMAT name` or the VALUES of an INSERT without SELECT and splits the text there. After the name of a format come
 * optional blanks and one line end; the rest is data, byte for byte. After VALUES everything is data.
 */
export function splitInsertText(body: Buffer): InsertText | undefined {
  return split(body, (text) => {
    let words = 0;
    for (const { text: word, start, end, depth, isName } of wordsOf(text)) {
      words += 1;
      if (words === 1 && word !== 'INSERT') return 'none';
      if (depth === 0 && !isName && (word === 'SELECT' || word === 'WITH')) return 'none';
      if (depth === 0 && !isName && word === 'VALUES') return { end: start, format: 'Values', data: end, values: true };
      const format = depth === 0 && word === 'FORMAT' && words > 2 ? formatAt(text, end) : undefined;
      if (format !== undefined) return format;
    }
    return 'more';
  });
}

/** The settings after the name of a format, which `allow_settings_after_format_in_insert` allows, and the data after them. */
export function splitLateSettings(insert: InsertText): InsertText {
  const value = String.raw`(?:'(?:[^'\\]|\\.)*'|[\w.+-]+)`;
  const head = insert.data.subarray(0, 64 * 1024).toString('latin1');
  const match = new RegExp(String.raw`^\s*SETTINGS\s+(\w+\s*=\s*${value}(?:\s*,\s*\w+\s*=\s*${value})*)[ \t]*\r?\n?`, 'i').exec(head);
  if (match === null) return insert;
  const end = insert.sql.lastIndexOf(insert.format) - 1;
  const start = insert.sql.slice(0, end).search(/FORMAT\s*$/i);
  return {
    ...insert, sql: `${insert.sql.slice(0, start)}SETTINGS ${Buffer.from(match[1]!, 'latin1').toString('utf8')} ${insert.sql.slice(start)}`,
    data: insert.data.subarray(match[0].length),
  };
}

/** The same for an INSERT that selects from the function `input`. */
export function splitInputInsertText(body: Buffer): InsertText | undefined {
  return split(body, (text) => {
    let words = 0;
    let selects = false;
    let readsInput = false;
    for (const { text: word, end, depth, isName } of wordsOf(text)) {
      words += 1;
      if (words === 1 && word !== 'INSERT') return 'none';
      if (isName) continue;
      if (word === 'SELECT') selects = true;
      else if (word === 'INPUT' && selects && /^\s*\(/.test(text.slice(end, end + 1000))) readsInput = true;
      else if (!selects && depth === 0 && (word === 'VALUES' || word === 'FORMAT' && words > 2)) return 'none';
      else if (readsInput && depth === 0 && word === 'FORMAT') {
        const format = formatAt(text, end);
        if (format !== undefined) return format;
      }
    }
    return 'more';
  });
}

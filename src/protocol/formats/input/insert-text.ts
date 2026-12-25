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

/**
 * Finds the `FORMAT name` or the VALUES of an INSERT without SELECT and splits the text there. After the name of a format come
 * optional blanks and one line end; the rest is data, byte for byte. After VALUES everything is data.
 */
export function splitInsertText(body: Buffer): InsertText | undefined {
  // Only the statement is needed as text; one byte stays one character.
  let limit = Math.min(body.length, 65_536);
  while (true) {
    const result = scanInsert(body.toString('latin1', 0, limit));
    if (typeof result === 'object') {
      const sql = body.toString('utf8', 0, result.end) + (result.values === true ? 'FORMAT Values' : '');
      return { sql, format: result.format, data: body.subarray(result.data) };
    }
    if (result === 'none' || limit === body.length) return undefined;
    limit = Math.min(body.length, limit * 16);
  }
}

function scanInsert(text: string):
  { readonly end: number; readonly format: string; readonly data: number; readonly values?: boolean } | 'none' | 'more' {
  let index = 0;
  let depth = 0;
  let words = 0;
  /** Whether the next word names a table or a function. */
  let name = false;
  while (index < text.length) {
    const character = text[index]!;
    if (character === '\'' || character === '"' || character === '`') {
      index = skipQuotedText(text, index);
      name = false;
    } else if (character === '#' || (character === '-' && text[index + 1] === '-')) {
      const end = text.indexOf('\n', index);
      index = end < 0 ? text.length : end + 1;
    } else if (character === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end < 0 ? text.length : end + 2;
    } else if (character === '(' || character === ')') {
      depth += character === '(' ? 1 : -1;
      name = false;
      index += 1;
    } else if (/[A-Za-z_]/.test(character)) {
      let end = index + 1;
      while (end < text.length && /\w/.test(text[end]!)) end += 1;
      const word = text.slice(index, end).toUpperCase();
      words += 1;
      if (words === 1 && word !== 'INSERT') return 'none';
      if (depth === 0 && !name && (word === 'SELECT' || word === 'WITH')) return 'none';
      if (depth === 0 && !name && word === 'VALUES') return { end: index, format: 'Values', data: end, values: true };
      if (depth === 0 && word === 'FORMAT' && words > 2) {
        const match = /^\s+([A-Za-z]\w*)[ \t\f]*(?:\r?\n|\r)?/.exec(text.slice(end, end + 1000));
        if (match !== null) {
          const nameEnd = end + match[0].indexOf(match[1]!) + match[1]!.length;
          return { end: nameEnd, format: match[1]!, data: end + match[0].length };
        }
      }
      name = word === 'INTO' || (words === 3 && (word === 'TABLE' || word === 'FUNCTION'));
      index = end;
    } else {
      if (character === '.') name = true;
      index += 1;
    }
  }
  return 'more';
}

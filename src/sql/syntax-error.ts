import { ClickHouseError } from '../error-definitions.js';

/** How much of the query an error message repeats. */
const SHOWN_CHARACTERS = 160;

interface PlacedToken {
  readonly text: string;
  readonly position: number;
  readonly kind: string;
}

/** `7 (FORM) (line 2, col 3)`, the way ClickHouse writes it. Clients read the position back to mark the place. */
function place(sql: string, position: number, token: string): string {
  const before = sql.slice(0, position);
  const line = before.split('\n').length;
  const text = position >= sql.length ? 'end of query' : token;
  return `position ${position + 1} (${text})${lineAndColumn(sql, before, line)}`;
}

function lineAndColumn(sql: string, before: string, line: number): string {
  return sql.includes('\n') ? ` (line ${line}, col ${before.length - before.lastIndexOf('\n')})` : '';
}

function shownQuery(sql: string, position: number): string {
  const rest = sql.slice(position);
  return rest.length > SHOWN_CHARACTERS ? `${rest.slice(0, SHOWN_CHARACTERS)}..` : rest;
}

/** A text that is not valid by itself, such as a string without its closing quote. */
export function lexicalError(sql: string, position: number, problem: string): ClickHouseError {
  const token = sql.slice(position);
  return new ClickHouseError('SYNTAX_ERROR',
    `${problem}: Syntax error: failed at ${place(sql, position, token.slice(0, SHOWN_CHARACTERS))}: ${shownQuery(sql, position)}. `);
}

export function syntaxError(sql: string, tokens: readonly PlacedToken[], failed: PlacedToken, reason: string): ClickHouseError {
  const unmatched = unmatchedBracket(tokens);
  const from = unmatched !== undefined && failed.position >= unmatched.position ? unmatched : undefined;
  const text = `Syntax error: failed at ${place(sql, failed.position, failed.text)}: ${shownQuery(sql, (from ?? failed).position)}. `;
  if (from === undefined) return new ClickHouseError('SYNTAX_ERROR', text + reason);
  const before = sql.slice(0, from.position);
  const where = `'${from.text}' at position ${from.position + 1}${lineAndColumn(sql, before, before.split('\n').length)}`;
  return new ClickHouseError('SYNTAX_ERROR', `${text}Unmatched parentheses: ${where} ` +
    (/[([{]/.test(from.text) ? 'is never closed' : 'has no matching opening bracket'));
}

export function multiStatementError(sql: string, position: number): ClickHouseError {
  return new ClickHouseError('SYNTAX_ERROR',
    `Syntax error (Multi-statements are not allowed): failed at position ${position + 1} (end of query)` +
    `${lineAndColumn(sql, sql.slice(0, position), sql.slice(0, position).split('\n').length)}: ${shownQuery(sql, position)}. `);
}

function unmatchedBracket(tokens: readonly PlacedToken[]): PlacedToken | undefined {
  const open: PlacedToken[] = [];
  for (const token of tokens) {
    if (token.kind !== 'symbol') continue;
    if (token.text === '(' || token.text === '[') open.push(token);
    else if (token.text === ')' || token.text === ']') {
      const last = open.pop();
      if (last === undefined || (last.text === '(') !== (token.text === ')')) return token;
    }
  }
  return open.at(-1);
}

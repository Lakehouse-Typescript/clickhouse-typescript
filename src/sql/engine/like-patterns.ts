import { MAX_LIKE_PATTERN_LENGTH } from '../compiled-expressions.js';

export function isPatternMatchOperator(operator: string): boolean {
  return ['LIKE', 'NOT LIKE', 'ILIKE', 'NOT ILIKE'].includes(operator);
}

export function likeMatches(value: string, pattern: string, escape: string, caseInsensitive: boolean): boolean {
  return matchLikeTokens(value, likeTokens(pattern, escape, caseInsensitive));
}

type LikeToken = { kind: 'many' | 'one' } | { kind: 'literal'; value: string; matcher?: RegExp };

export function likeTokens(pattern: string, escape: string, caseInsensitive: boolean): readonly LikeToken[] {
  if (pattern.length > MAX_LIKE_PATTERN_LENGTH) throw new Error('LIKE pattern exceeds the supported size');
  const characters = Array.from(pattern);
  const tokens: LikeToken[] = [];
  const literal = (character: string) => {
    tokens.push(caseInsensitive
      ? { kind: 'literal', value: character, matcher: new RegExp(`^${escapeLikeLiteral(character)}$`, 'iu') }
      : { kind: 'literal', value: character });
  };
  for (let index = 0; index < characters.length; index += 1) {
    const character = characters[index]!;
    if (character === escape) {
      const next = characters[index + 1];
      if (next === undefined) {
        if (escape !== '\\') throw new Error('LIKE ESCAPE must precede %, _, or itself');
        literal(escape);
        continue;
      }
      if (next === '%' || next === '_' || next === escape) {
        literal(next);
        index += 1;
        continue;
      }
      if (escape !== '\\') throw new Error('LIKE ESCAPE must precede %, _, or itself');
      literal(escape);
      continue;
    }
    if (character === '%') {
      if (tokens.at(-1)?.kind !== 'many') tokens.push({ kind: 'many' });
    } else if (character === '_') tokens.push({ kind: 'one' });
    else literal(character);
  }
  return tokens;
}

export function matchLikeTokens(value: string, tokens: readonly LikeToken[]): boolean {
  let input = 0;
  let token = 0;
  let wildcard = -1;
  let retry = 0;
  let steps = 0;
  while (input < value.length) {
    if (++steps > 20_000_000) throw new Error('LIKE matching exceeds the supported work limit');
    const point = String.fromCodePoint(value.codePointAt(input)!);
    const current = tokens[token];
    if (current?.kind === 'many') {
      wildcard = token++;
      retry = input;
    } else if (current?.kind === 'one' || current?.kind === 'literal' &&
        (current.matcher?.test(point) ?? current.value === point)) {
      input += point.length;
      token++;
    } else if (wildcard >= 0) {
      retry += String.fromCodePoint(value.codePointAt(retry)!).length;
      input = retry;
      token = wildcard + 1;
    } else return false;
  }
  while (tokens[token]?.kind === 'many') token++;
  return token === tokens.length;
}

function escapeLikeLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

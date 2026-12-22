import { tokenize } from '../sql/lexer.js';

export function quoteNativeQueryParameter(value: string): string {
  return "'" + value.replace(/[\\'\x00-\x1f\x7f]/g, (character) => {
    if (character === '\\' || character === "'") return '\\' + character;
    return '\\x' + character.charCodeAt(0).toString(16).padStart(2, '0');
  }) + "'";
}

export function parseNativeQueryParameter(value: string): string {
  const tokens = tokenize(value);
  const literal = tokens[0];
  if (literal?.kind !== 'string' || tokens[1]?.kind !== 'eof' || literal.position !== 0) {
    throw new Error('Invalid Native query parameter value');
  }
  return typeof literal.literalValue === 'object' ? literal.literalValue.toString('utf8') : literal.text;
}

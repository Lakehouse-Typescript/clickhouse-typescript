import { RegularExpression } from '../regular-expression.js';

export function mergeTablePattern(pattern: string): (name: string) => boolean {
  try {
    const expression = new RegularExpression(pattern);
    return (name) => expression.test(name);
  } catch (error) {
    throw new Error('Invalid merge regular expression ' + JSON.stringify(pattern), { cause: error });
  }
}

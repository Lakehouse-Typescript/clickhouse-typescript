import { RE2 } from 're2-wasm';

export function mergeTablePattern(pattern: string): (name: string) => boolean {
  try {
    const expression = new RE2(pattern, 'u');
    return (name) => expression.test(name);
  } catch (error) {
    throw new Error('Invalid merge regular expression ' + JSON.stringify(pattern), { cause: error });
  }
}

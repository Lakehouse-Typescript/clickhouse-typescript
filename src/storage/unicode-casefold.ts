import { NFKC_CASEFOLD_RANGES } from './unicode-casefold-data.js';
import { normalizeUnicode } from './unicode-normalization.js';

export function nfkcCasefold(input: string): string {
  let result = '';
  for (const character of input) {
    const point = character.codePointAt(0)!;
    if (point < 128) {
      result += point >= 65 && point <= 90 ? String.fromCharCode(point + 32) : character;
      continue;
    }
    let low = 0;
    let high = NFKC_CASEFOLD_RANGES.length;
    let mapped = character;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const [first, last, value] = NFKC_CASEFOLD_RANGES[middle]!;
      if (point < first) high = middle;
      else if (point > last) low = middle + 1;
      else {
        mapped = typeof value === 'number' ? String.fromCodePoint(point + value) : value;
        break;
      }
    }
    result += mapped;
  }
  return normalizeUnicode(result, 'NFC');
}

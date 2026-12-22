import { CASE_FOLD_RANGES, NONSPACING_MARK_RANGES } from './unicode-folding-data.js';
import { normalizeUnicode } from './unicode-normalization.js';

function caseMapping(point: number): number | string {
  let low = 0;
  let high = CASE_FOLD_RANGES.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const [first, last, mapping] = CASE_FOLD_RANGES[middle]!;
    if (point < first) high = middle;
    else if (point > last) low = middle + 1;
    else return typeof mapping === 'number' ? point + mapping : mapping;
  }
  return point;
}

function isNonspacingMark(point: number): boolean {
  let low = 0;
  let high = NONSPACING_MARK_RANGES.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const [first, last] = NONSPACING_MARK_RANGES[middle]!;
    if (point < first) high = middle;
    else if (point > last) low = middle + 1;
    else return true;
  }
  return false;
}

export function unicodeCaseFold(input: string): string {
  let result = '';
  for (const character of input) {
    const point = character.codePointAt(0)!;
    if (point < 128) {
      result += point >= 65 && point <= 90 ? String.fromCharCode(point + 32) : character;
      continue;
    }
    const mapped = caseMapping(point);
    result += typeof mapped === 'number' ? String.fromCodePoint(mapped) : mapped;
  }
  return result;
}

export function removeUnicodeDiacritics(input: string): string {
  if (/^[\x00-\x7f]*$/.test(input)) return input;
  let result = '';
  for (const character of normalizeUnicode(input, 'NFD')) {
    if (!isNonspacingMark(character.codePointAt(0)!)) result += character;
  }
  return normalizeUnicode(result, 'NFC');
}

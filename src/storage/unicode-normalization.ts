import { COMBINING_CLASSES, DECOMPOSITIONS, NORMALIZATION_CHANGES_FROM_16 } from './unicode-normalization-data.js';

export type UnicodeNormalizationForm = 'NFC' | 'NFD' | 'NFKC' | 'NFKD';

const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT;
const S_COUNT = L_COUNT * N_COUNT;
const CODE_POINT_COUNT = 0x110000;

interface NormalizationData {
  readonly classes: Uint8Array;
  readonly decompositions: ReadonlyMap<number, readonly [number, ...number[]]>;
  readonly compositions: ReadonlyMap<number, number>;
}

let data: NormalizationData | undefined;
const runtimeUnicode = process.versions.unicode;
// Unicode 16 can normalize strings whose mappings and combining classes stayed stable.
const changesFrom16 = runtimeUnicode === '16.0' ? new RegExp('[' + NORMALIZATION_CHANGES_FROM_16.map(([first, last]) =>
  '\\u{' + first.toString(16) + '}-\\u{' + last.toString(16) + '}').join('') + ']', 'u') : undefined;

function normalizationData(): NormalizationData {
  if (data !== undefined) return data;
  const classes = new Uint8Array(CODE_POINT_COUNT);
  for (const [first, last, value] of COMBINING_CLASSES) classes.fill(value, first, last + 1);
  const decompositions = new Map<number, readonly [number, ...number[]]>();
  const compositions = new Map<number, number>();
  for (const [point, flags, ...sequence] of DECOMPOSITIONS) {
    decompositions.set(point, [flags, ...sequence]);
    if (flags === 2) compositions.set(sequence[0]! * CODE_POINT_COUNT + sequence[1]!, point);
  }
  data = { classes, decompositions, compositions };
  return data;
}

function decompose(point: number, compatibility: boolean, output: number[], tables: NormalizationData): void {
  const syllable = point - S_BASE;
  if (syllable >= 0 && syllable < S_COUNT) {
    output.push(L_BASE + Math.floor(syllable / N_COUNT), V_BASE + Math.floor(syllable % N_COUNT / T_COUNT));
    const trailing = syllable % T_COUNT;
    if (trailing !== 0) output.push(T_BASE + trailing);
    return;
  }
  const entry = tables.decompositions.get(point);
  if (entry === undefined || entry[0] === 1 && !compatibility) {
    output.push(point);
    return;
  }
  for (let index = 1; index < entry.length; index++) decompose(entry[index]!, compatibility, output, tables);
}

function compose(first: number, second: number, tables: NormalizationData): number | undefined {
  const leading = first - L_BASE;
  const vowel = second - V_BASE;
  if (leading >= 0 && leading < L_COUNT && vowel >= 0 && vowel < V_COUNT) {
    return S_BASE + (leading * V_COUNT + vowel) * T_COUNT;
  }
  const syllable = first - S_BASE;
  const trailing = second - T_BASE;
  if (syllable >= 0 && syllable < S_COUNT && syllable % T_COUNT === 0 && trailing > 0 && trailing < T_COUNT) {
    return first + trailing;
  }
  return tables.compositions.get(first * CODE_POINT_COUNT + second);
}

function orderMarks(points: number[], classes: Uint8Array): void {
  for (let start = 0; start < points.length;) {
    if (classes[points[start]!] === 0) { start++; continue; }
    let end = start + 1;
    let ordered = true;
    while (end < points.length && classes[points[end]!] !== 0) {
      if (classes[points[end - 1]!]! > classes[points[end]!]!) ordered = false;
      end++;
    }
    if (!ordered) {
      const marks = points.slice(start, end).sort((left, right) => classes[left]! - classes[right]!);
      for (let index = 0; index < marks.length; index++) points[start + index] = marks[index]!;
    }
    start = end;
  }
}

function composePoints(points: number[], tables: NormalizationData): void {
  let starter = -1;
  let lastClass = 0;
  let written = 0;
  for (let index = 0; index < points.length; index++) {
    const point = points[index]!;
    const currentClass = tables.classes[point]!;
    const composite = starter >= 0 && (lastClass === 0 || lastClass < currentClass)
      ? compose(points[starter]!, point, tables) : undefined;
    if (composite !== undefined) {
      points[starter] = composite;
      continue;
    }
    if (currentClass === 0) starter = written;
    points[written++] = point;
    lastClass = currentClass;
  }
  points.length = written;
}

export function normalizeUnicode(input: string, form: UnicodeNormalizationForm): string {
  if (runtimeUnicode === '17.0' || changesFrom16 !== undefined && !changesFrom16.test(input)) {
    return input.normalize(form);
  }
  if (/^[\x00-\x7f]*$/.test(input)) return input;
  const tables = normalizationData();
  const compatibility = form === 'NFKC' || form === 'NFKD';
  const points: number[] = [];
  for (const character of input) decompose(character.codePointAt(0)!, compatibility, points, tables);
  orderMarks(points, tables.classes);
  if (form === 'NFC' || form === 'NFKC') composePoints(points, tables);
  let result = '';
  for (const point of points) result += String.fromCodePoint(point);
  return result;
}

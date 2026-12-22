import {
  baseDataType, isLowCardinalityDataType, isNullableDataType, lowCardinalityElementDataType, type DataType,
} from '../storage/types.js';
import { evaluateNgramFunction, isNgramFunction } from './ngram-functions.js';

const aliases: Readonly<Record<string, string>> = {
  mismatches: 'bytehammingdistance',
  levenshteindistance: 'editdistance',
  levenshteindistanceutf8: 'editdistanceutf8',
  levenshtein_distance: 'editdistanceutf8',
};
const names = new Set([
  'bytehammingdistance', 'editdistance', 'editdistanceutf8', 'dameraulevenshteindistance',
  'stringjaccardindex', 'stringjaccardindexutf8', 'jarosimilarity', 'jarowinklersimilarity',
  'ngramdistance', 'ngramdistancecaseinsensitive', 'ngramdistanceutf8', 'ngramdistancecaseinsensitiveutf8',
  'ngramsearch', 'ngramsearchcaseinsensitive', 'ngramsearchutf8', 'ngramsearchcaseinsensitiveutf8',
]);
const maxStringSize = 1 << 16;

function canonicalName(name: string): string {
  return Object.hasOwn(aliases, name) ? aliases[name]! : name;
}

export function isStringDistanceFunction(name: string): boolean {
  return names.has(canonicalName(name));
}

export function stringDistanceFunctionType(
  name: string, types: readonly (DataType | undefined)[], constants: readonly boolean[], hasParameters: boolean,
): DataType | undefined {
  if (!isStringDistanceFunction(name)) return undefined;
  if (hasParameters || types.length !== 2) throw new Error(`${name} expects two arguments`);
  if (types.includes('Nullable(Nothing)')) return 'Nullable(Nothing)';
  if (types.some((type) => type === undefined)) return undefined;
  const known = types as readonly DataType[];
  if (known.some((type) => baseDataType(type) !== 'String')) throw new Error(`${name} expects Strings`);
  const canonical = canonicalName(name);
  let result: DataType = isNgramFunction(canonical) ? 'Float32' :
    canonical.startsWith('stringjaccard') || canonical.startsWith('jaro') ? 'Float64' : 'UInt64';
  const element = (type: DataType): DataType => isLowCardinalityDataType(type) ? lowCardinalityElementDataType(type) : type;
  if (known.some((type) => isNullableDataType(element(type)))) result = `Nullable(${result})`;
  const variable = known.filter((_type, index) => !constants[index]);
  if (known.some(isLowCardinalityDataType) && variable.length <= 1 && variable.every(isLowCardinalityDataType)) {
    result = `LowCardinality(${result})`;
  }
  return result;
}

function bytes(value: unknown): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new Error('Expected a String value');
}

// ClickHouse treats isolated continuation and non-leading bytes as individual symbols.
function utf8Symbols(input: Buffer): number[] {
  const result: number[] = [];
  for (let index = 0; index < input.length;) {
    const first = input[index++]!;
    if (first < 0x80 || first >= 0xf8 || first >= 0x80 && first < 0xc0) {
      result.push(first < 0x80 ? first : 0xffffff00 + first);
      continue;
    }
    const length = first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    const second = input[index];
    if (index + length - 1 > input.length || second === undefined ||
        first < 0xc2 || first > 0xf4 || second < 0x80 || second > 0xbf ||
        first === 0xe0 && second < 0xa0 || first === 0xed && second >= 0xa0 ||
        first === 0xf0 && second < 0x90 || first === 0xf4 && second >= 0x90) {
      throw new Error('Illegal UTF-8 sequence');
    }
    let code = first & (0x7f >> length);
    for (let offset = 0; offset < length - 1; offset++) {
      const next = input[index++]!;
      if (next < 0x80 || next > 0xbf) throw new Error('Illegal UTF-8 sequence');
      code = code << 6 | next & 0x3f;
    }
    result.push(code);
  }
  return result;
}

type Symbols = ArrayLike<number>;

function trimEqual(a: Symbols, b: Symbols): [Symbols, Symbols] {
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (start < aEnd && start < bEnd && a[start] === b[start]) start++;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) { aEnd--; bEnd--; }
  const slice = (value: Symbols, end: number): Symbols =>
    Array.isArray(value) ? value.slice(start, end) : (value as Buffer).subarray(start, end);
  return [slice(a, aEnd), slice(b, bEnd)];
}

function editDistance(a: Symbols, b: Symbols): number {
  [a, b] = trimEqual(a, b);
  if (a.length < b.length) [a, b] = [b, a];
  if (b.length === 0) return a.length;
  const positions = new Map<number, number[]>();
  for (let index = 0; index < b.length; index++) {
    const symbol = b[index]!;
    const entries = positions.get(symbol);
    if (entries === undefined) positions.set(symbol, [index]);
    else entries.push(index);
  }
  const masks = new Map<number, bigint>();
  const maskFor = (symbol: number): bigint => {
    const cached = masks.get(symbol);
    if (cached !== undefined) return cached;
    const entries = positions.get(symbol);
    if (entries === undefined) return 0n;
    let mask = 0n;
    for (const index of entries) mask |= 1n << BigInt(index);
    if (masks.size >= 256) masks.delete(masks.keys().next().value!);
    masks.set(symbol, mask);
    return mask;
  };
  const width = (1n << BigInt(b.length)) - 1n;
  const high = 1n << BigInt(b.length - 1);
  let positive = width;
  let negative = 0n;
  let distance = b.length;
  for (let index = 0; index < a.length; index++) {
    const x = maskFor(a[index]!) | negative;
    const diagonal = (((x & positive) + positive) ^ positive) | x;
    const horizontalPositive = negative | ~(diagonal | positive);
    const horizontalNegative = positive & diagonal;
    if ((horizontalPositive & high) !== 0n) distance++;
    if ((horizontalNegative & high) !== 0n) distance--;
    positive = ((horizontalNegative << 1n) | ~(diagonal | ((horizontalPositive << 1n) | 1n))) & width;
    negative = (((horizontalPositive << 1n) | 1n) & diagonal) & width;
  }
  return distance;
}

function damerauDistance(a: Symbols, b: Symbols): number {
  [a, b] = trimEqual(a, b);
  if (a.length < b.length) [a, b] = [b, a];
  if (b.length === 0) return a.length;
  let older = new Uint32Array(b.length + 1);
  let previous = Uint32Array.from({ length: b.length + 1 }, (_, index) => index);
  let current = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      let value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, older[j - 2]! + 1);
      }
      current[j] = value;
    }
    [older, previous, current] = [previous, current, older];
  }
  return previous[b.length]!;
}

function jaccard(a: Symbols, b: Symbols, utf8: boolean): number {
  const first = new Set<number>();
  const second = new Set<number>();
  for (let i = 0; i < a.length; i++) first.add(a[i]!);
  for (let i = 0; i < b.length; i++) second.add(b[i]!);
  let intersection = 0;
  for (const symbol of first) if (second.has(symbol)) intersection++;
  let union = first.size + second.size - intersection;
  if (!utf8) { intersection &= 255; union &= 255; }
  return intersection / union;
}

function jaro(a: Buffer, b: Buffer, winkler: boolean): number {
  if (a.equals(b)) return 1;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const positions: number[][] = Array.from({ length: 256 }, () => []);
  for (let index = 0; index < b.length; index++) positions[b[index]!]!.push(index);
  const offsets = new Uint32Array(256);
  const matchedA = new Uint8Array(a.length);
  const matchedB = new Uint8Array(b.length);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const symbol = a[i]!;
    const candidates = positions[symbol]!;
    let offset = offsets[symbol]!;
    while (offset < candidates.length && candidates[offset]! < i - range) offset++;
    if (offset < candidates.length && candidates[offset]! <= i + range) {
      matchedA[i] = 1;
      matchedB[candidates[offset]!] = 1;
      matches++;
      offset++;
    }
    offsets[symbol] = offset;
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  for (let i = 0, j = 0; i < a.length; i++) {
    if (!matchedA[i]) continue;
    while (!matchedB[j]) j++;
    if (a[i] !== b[j]) transpositions += 0.5;
    j++;
  }
  const score = (1 / 3) * (matches / a.length + matches / b.length + (matches - transpositions) / matches);
  if (!winkler || score <= 0.7) return score;
  let prefix = 0;
  while (prefix < Math.min(4, a.length, b.length) && a[prefix] === b[prefix]) prefix++;
  return score + prefix * 0.1 * (1 - score);
}

export function evaluateStringDistanceFunction(
  name: string, values: readonly unknown[], constants: readonly boolean[] = [true, true],
): unknown {
  if (values.some((value) => value === null)) return null;
  const a = bytes(values[0]);
  const b = bytes(values[1]);
  const canonical = canonicalName(name);
  if (isNgramFunction(canonical)) return evaluateNgramFunction(canonical, a, b, constants);
  if (canonical === 'bytehammingdistance') {
    let distance = Math.abs(a.length - b.length);
    for (let i = 0; i < Math.min(a.length, b.length); i++) distance += Number(a[i] !== b[i]);
    return BigInt(distance);
  }
  const edit = canonical === 'editdistance' || canonical === 'editdistanceutf8';
  const damerau = canonical === 'dameraulevenshteindistance';
  const jaroFunction = canonical.startsWith('jaro');
  const jaccardFunction = canonical.startsWith('stringjaccard');
  if (!damerau && (a.length === 0 || b.length === 0)) {
    return edit ? BigInt(a.length + b.length) : 0;
  }
  if ((edit || damerau || jaroFunction) && (a.length > maxStringSize || b.length > maxStringSize)) {
    throw new Error(`The string size is too big for function ${name}, should be at most ${maxStringSize}`);
  }
  if (damerau) return BigInt(damerauDistance(a, b));
  if (jaroFunction) return jaro(a, b, canonical === 'jarowinklersimilarity');
  const utf8 = canonical.endsWith('utf8');
  const first = utf8 ? utf8Symbols(a) : a;
  const second = utf8 ? utf8Symbols(b) : b;
  if (edit) return BigInt(editDistance(first, second));
  if (jaccardFunction) return jaccard(first, second, utf8);
  throw new Error(`Unknown string distance function ${name}`);
}

import { readFileSync } from 'node:fs';
import { brotliDecompressSync, zstdDecompressSync } from 'node:zlib';

export type ChineseGranularity = 'coarse_grained' | 'fine_grained';

interface Dictionary {
  readonly data: Buffer;
  readonly minWeight: number;
  readonly count: number;
  readonly trieStart: number;
  readonly trieSize: number;
}

interface Edge {
  readonly length: number;
  readonly index: number;
}

type Range = readonly [start: number, end: number];

const fallback = -1;
const maxWordLength = 32;
const impossible = -3.14e100;
const startProb = [-0.26268660809250016, impossible, impossible, -1.4652633398537678];
const transProb = [
  [impossible, -0.510825623765990, -0.916290731874155, impossible],
  [-0.5897149736854513, impossible, impossible, -0.8085250474669937],
  [impossible, -0.33344856811948514, -1.2603623820268226, impossible],
  [-0.7211965654669841, impossible, impossible, -0.6658631448798212],
];

let dictionary: Dictionary | undefined;
let emissions: Buffer | undefined;

function readModelFile(name: string): Buffer {
  const data = readFileSync(new URL('../../assets/jieba/' + name, import.meta.url));
  return name.endsWith('.br') ? brotliDecompressSync(data) : zstdDecompressSync(data);
}

function getDictionary(): Dictionary {
  if (dictionary !== undefined) return dictionary;
  const data = readModelFile('dict_le.dat.br');
  const count = Number(data.readBigUInt64LE(8));
  const trieSize = Number(data.readBigUInt64LE(16));
  const trieStart = 24 + count * 8;
  if (!Number.isSafeInteger(count) || !Number.isSafeInteger(trieSize) ||
      trieStart + trieSize * 4 !== data.length) throw new Error('Invalid Chinese tokenizer dictionary');
  dictionary = { data, minWeight: data.readDoubleLE(0), count, trieStart, trieSize };
  return dictionary;
}

function getEmissions(): Buffer {
  if (emissions === undefined) {
    const data = readModelFile('hmm_emit_le.dat.zst');
    if (data.length !== 4 * 65536 * 8) throw new Error('Invalid Chinese tokenizer model');
    emissions = data;
  }
  return emissions;
}

function dictionaryEdges(dict: Dictionary, runes: readonly number[], start: number, end: number): Edge[] {
  const edges: Edge[] = [{ length: 1, index: fallback }];
  const unit = (position: number): number => position < dict.trieSize
    ? dict.data.readUInt32LE(dict.trieStart + position * 4) : 0x80000000;
  const offset = (value: number): number => ((value >>> 10) << ((value & 512) >>> 6)) >>> 0;
  let position = offset(unit(0));
  for (let i = start; i < Math.min(end, start + maxWordLength); i++) {
    const rune = runes[i]!;
    let current = 0;
    for (let shift = 12; shift >= 0; shift -= 6) {
      const byte = 128 | ((rune >>> shift) & (shift === 12 ? 15 : 63));
      position = (position ^ byte) >>> 0;
      current = unit(position);
      if ((current & 0x800000ff) !== byte) return edges;
      position = (position ^ offset(current)) >>> 0;
    }
    if ((current & 256) !== 0) {
      const index = unit(position) & 0x7fffffff;
      if (index < dict.count) {
        if (i === start) edges[0] = { length: 1, index };
        else edges.push({ length: i - start + 1, index });
      }
    }
  }
  return edges;
}

function dictionarySegments(
  dict: Dictionary, runes: readonly number[], begin: number, end: number,
): Range[] {
  const length = end - begin;
  const scores = new Float64Array(length);
  const sizes = new Uint8Array(length);
  scores.fill(impossible);
  for (let i = length - 1; i >= 0; i--) {
    for (const edge of dictionaryEdges(dict, runes, begin + i, end)) {
      const next = i + edge.length;
      const weight = edge.index === fallback ? dict.minWeight : dict.data.readDoubleLE(24 + edge.index * 8);
      const score = weight + (next < length ? scores[next]! : 0);
      if (score > scores[i]!) {
        scores[i] = score;
        sizes[i] = edge.length;
      }
    }
  }
  const ranges: Range[] = [];
  for (let i = 0; i < length;) {
    const size = sizes[i]!;
    if (size === 0) throw new Error('Invalid Chinese tokenizer route');
    ranges.push([begin + i, begin + i + size]);
    i += size;
  }
  return ranges;
}

function isLetter(rune: number): boolean {
  return rune >= 65 && rune <= 90 || rune >= 97 && rune <= 122;
}

function isDigit(rune: number): boolean {
  return rune >= 48 && rune <= 57;
}

function asciiEnd(runes: readonly number[], start: number): number {
  let hasLetter = isLetter(runes[start]!);
  let i = start + 1;
  while (i < runes.length) {
    const rune = runes[i]!;
    if (isLetter(rune) || isDigit(rune)) {
      hasLetter ||= isLetter(rune);
      i++;
    } else if (rune === 46 && !hasLetter && i + 1 < runes.length && isDigit(runes[i + 1]!)) {
      i++;
    } else {
      break;
    }
  }
  return i;
}

function hmmSegments(runes: readonly number[], begin: number, end: number, ranges: Range[]): void {
  const length = end - begin;
  if (length === 1) {
    ranges.push([begin, end]);
    return;
  }
  const emit = getEmissions();
  let previous = new Float64Array(4);
  let next = new Float64Array(4);
  const path = new Uint8Array(length * 4);
  for (let state = 0; state < 4; state++) {
    previous[state] = startProb[state]! + emit.readDoubleLE((state * 65536 + runes[begin]!) * 8);
  }
  for (let i = 1; i < length; i++) {
    for (let state = 0; state < 4; state++) {
      next[state] = impossible;
      const emission = emit.readDoubleLE((state * 65536 + runes[begin + i]!) * 8);
      for (let from = 0; from < 4; from++) {
        const score = previous[from]! + transProb[from]![state]! + emission;
        if (score > next[state]!) {
          next[state] = score;
          path[i * 4 + state] = from;
        }
      }
    }
    [previous, next] = [next, previous];
  }
  let state = previous[1]! >= previous[3]! ? 1 : 3;
  const states = new Uint8Array(length);
  for (let i = length - 1; i >= 0; i--) {
    states[i] = state;
    state = path[i * 4 + state]!;
  }
  let start = begin;
  for (let i = 0; i < length; i++) {
    if (states[i] === 1 || states[i] === 3) {
      ranges.push([start, begin + i + 1]);
      start = begin + i + 1;
    }
  }
  if (start < end) ranges.push([start, end]);
}

function segmentAscii(
  runes: readonly number[], begin: number, end: number, ranges: Range[],
  nonAscii: (start: number, end: number) => void,
): void {
  for (let i = begin; i < end;) {
    const rune = runes[i]!;
    if (rune < 128) {
      if (isLetter(rune) || isDigit(rune)) {
        const next = asciiEnd(runes, i);
        ranges.push([i, next]);
        i = next;
      } else {
        i++;
      }
    } else {
      let next = i + 1;
      while (next < end && runes[next]! >= 128) next++;
      nonAscii(i, next);
      i = next;
    }
  }
}

function coarseSegments(
  dict: Dictionary, runes: readonly number[], begin: number, end: number, ranges: Range[],
): void {
  const words = dictionarySegments(dict, runes, begin, end);
  for (let i = 0; i < words.length;) {
    const word = words[i]!;
    if (word[1] - word[0] > 1) {
      ranges.push(word);
      i++;
      continue;
    }
    let next = i + 1;
    while (next < words.length && words[next]![1] - words[next]![0] === 1) next++;
    if (next === i + 1 && runes[word[0]]! >= 128) ranges.push(word);
    else segmentAscii(runes, word[0], words[next - 1]![1], ranges, (a, b) => hmmSegments(runes, a, b, ranges));
    i = next;
  }
}

function fineSegments(
  dict: Dictionary, runes: readonly number[], begin: number, end: number, ranges: Range[],
): void {
  segmentAscii(runes, begin, end, ranges, (start, limit) => {
    let furthest = 0;
    for (let i = start; i < limit; i++) {
      const edges = dictionaryEdges(dict, runes, i, limit);
      for (const edge of edges) {
        const next = i - start + edge.length;
        if (edges.length === 1 && furthest <= i - start || edge.index !== fallback && edge.length >= 2) {
          ranges.push([i, i + edge.length]);
        }
        furthest = Math.max(furthest, next);
      }
    }
  });
}

function decodeRunes(input: Buffer): { runes: number[]; offsets: number[] } {
  const runes: number[] = [];
  const offsets: number[] = [];
  const continuation = (byte: number): boolean => (byte & 192) === 128;
  for (let i = 0; i < input.length;) {
    offsets.push(i);
    const a = input[i]!;
    const b = input[i + 1] ?? 0;
    const c = input[i + 2] ?? 0;
    const d = input[i + 3] ?? 0;
    let rune = 0xfffd;
    let width = 1;
    if (a < 128) {
      rune = a;
    } else if (a >= 0xc2 && a <= 0xdf && continuation(b)) {
      rune = ((a & 31) << 6) | (b & 63);
      width = 2;
    } else if (a >= 0xe0 && a <= 0xef && continuation(b) && continuation(c) &&
               (a !== 0xe0 || b >= 0xa0) && (a !== 0xed || b < 0xa0)) {
      rune = ((a & 15) << 12) | ((b & 63) << 6) | (c & 63);
      width = 3;
    } else if (a >= 0xf0 && a <= 0xf4 && continuation(b) && continuation(c) && continuation(d) &&
               (a !== 0xf0 || b >= 0x90) && (a !== 0xf4 || b <= 0x8f)) {
      rune = 0xffff;
      width = 4;
    }
    runes.push(rune);
    i += width;
  }
  offsets.push(input.length);
  return { runes, offsets };
}

const separator = /[\p{P}\p{Z}]/u;

export function chineseTextTokens(input: Buffer, granularity: ChineseGranularity): Buffer[] {
  const { runes, offsets } = decodeRunes(input);
  const isSeparator = (rune: number): boolean => rune < 32 || separator.test(String.fromCharCode(rune));
  const ranges: Range[] = [];
  for (let i = 0; i < runes.length;) {
    while (i < runes.length && isSeparator(runes[i]!)) i++;
    const begin = i;
    while (i < runes.length && !isSeparator(runes[i]!)) i++;
    if (begin < i) {
      const segment = granularity === 'fine_grained' ? fineSegments : coarseSegments;
      segment(getDictionary(), runes, begin, i, ranges);
    }
  }
  return ranges.map(([begin, end]) => input.subarray(offsets[begin]!, offsets[end]!));
}

import { crc32cByte } from '../storage/crc32c.js';

const maxSize = 1 << 15;

function crcWord(crc: number, word: number): number {
  for (let shift = 0; shift < 32; shift += 8) crc = crc32cByte(crc, word >>> shift);
  return crc;
}

function asciiHash(input: Uint8Array, index: number): number {
  let crc = 0xffffffff;
  for (let offset = 0; offset < 4; offset++) crc = crc32cByte(crc, input[index + offset]!);
  return crcWord(crc, 0) & 0xffff;
}

function utf8Hash(input: readonly number[], index: number): number {
  return crcWord(crcWord(input[index + 2]!, input[index + 1]!), input[index]!) & 0xffff;
}

function utf8Units(input: Uint8Array, insensitive: boolean): number[] {
  const result: number[] = [];
  for (let index = 0; index < input.length;) {
    const first = input[index]!;
    let length = first < 0x80 || first >= 0xf8 || first < 0xc0 ? 1 :
      first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
    length = Math.min(length, input.length - index);
    let unit = 0;
    for (let offset = 0; offset < length; offset++) unit |= input[index + offset]! << (8 * offset);
    index += length;
    if (insensitive) {
      unit &= ~(1 << 5);
      if (length >= 2) unit &= ~((1 << 0) | (1 << 13));
      if (length >= 3) unit &= ~(1 << 21);
      if (length >= 4) unit &= ~(1 << 29);
    }
    result.push(unit >>> 0);
  }
  return result;
}

function asciiUnits(input: Uint8Array, insensitive: boolean): Uint8Array {
  if (!insensitive) return input;
  return Uint8Array.from(input, (byte) => byte >= 65 && byte <= 90 ? byte + 32 : byte);
}

export function isNgramFunction(name: string): boolean {
  return /^ngram(?:distance|search)(?:caseinsensitive)?(?:utf8)?$/.test(name);
}

export function evaluateNgramFunction(
  name: string, first: Uint8Array, second: Uint8Array, constants: readonly boolean[],
): number {
  const search = name.startsWith('ngramsearch');
  if (constants[1] && second.length > maxSize) throw new Error('String size of needle is too big for function ' + name);
  if (constants[0] && !constants[1] && first.length > maxSize) {
    throw new Error('String size of haystack is too big for function ' + name);
  }
  if (first.length > maxSize || second.length > maxSize) return search ? 0 : 1;
  const utf8 = name.endsWith('utf8');
  const insensitive = name.includes('caseinsensitive');
  const width = utf8 ? 3 : 4;
  const a = utf8 ? utf8Units(first, insensitive) : asciiUnits(first, insensitive);
  const b = utf8 ? utf8Units(second, insensitive) : asciiUnits(second, insensitive);
  const hash = (input: typeof a, index: number): number => utf8
    ? utf8Hash(input as number[], index) : asciiHash(input as Uint8Array, index);
  const aCount = Math.max(0, a.length - width + 1);
  const bCount = Math.max(0, b.length - width + 1);
  const counts = new Map<number, number>();
  for (let index = 0; index < bCount; index++) {
    const key = hash(b, index);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let matches = 0;
  for (let index = 0; index < aCount; index++) {
    const key = hash(a, index);
    const count = counts.get(key) ?? 0;
    if (count > 0) { matches++; counts.set(key, count - 1); }
  }
  if (search) return Math.fround(1 - Math.fround((bCount - matches) / Math.max(bCount, 1)));
  return Math.fround((aCount + bCount - 2 * matches) / Math.max(aCount + bCount, 1));
}

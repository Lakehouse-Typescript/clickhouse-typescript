import { decodeByteString } from '../storage/byte-string.js';

export interface KeyValuePairOptions {
  readonly keyValueDelimiter?: Uint8Array;
  readonly pairDelimiters?: Uint8Array;
  readonly quotingCharacter?: Uint8Array;
  readonly quotingStrategy?: Uint8Array;
  readonly escaping: boolean;
  readonly maxPairs: bigint;
}

type Stop = 'key' | 'pair' | 'quote' | 'end' | 'escape';

export function extractKeyValuePairs(
  data: Uint8Array, options: KeyValuePairOptions,
): readonly (readonly [string | Buffer, string | Buffer])[] {
  const character = (bytes: Uint8Array | undefined, fallback: number): number => {
    if (bytes === undefined || bytes.length === 0) return fallback;
    if (bytes.length !== 1) throw new Error('Control character must contain exactly one byte');
    return bytes[0]!;
  };
  const delimiter = character(options.keyValueDelimiter, 58);
  const quote = character(options.quotingCharacter, 34);
  const separators = options.pairDelimiters?.length ? options.pairDelimiters : Buffer.from(' ,;');
  const strategy = options.quotingStrategy === undefined ? 'PROMOTE' :
    Buffer.from(options.quotingStrategy).toString('latin1').toUpperCase();
  if (!['INVALID', 'ACCEPT', 'PROMOTE'].includes(strategy)) throw new Error('Invalid quoting strategy');
  if (delimiter === quote || separators.length > 8 || separators.includes(delimiter) || separators.includes(quote) ||
      options.escaping && (delimiter === 92 || quote === 92 || separators.includes(92))) {
    throw new Error('Conflicting key-value delimiters');
  }
  const pairs = new Set(separators);
  const result: [string | Buffer, string | Buffer][] = [];
  let position = 0;
  const escapes: Readonly<Record<number, number>> = { 97: 7, 98: 8, 101: 27, 102: 12, 110: 10, 114: 13, 116: 9, 118: 11, 48: 0 };
  const read = (kind: 'key' | 'value' | 'quoted'): { readonly stop: Stop; readonly bytes: Buffer } => {
    const bytes: number[] = [];
    while (position < data.length) {
      const byte = data[position]!;
      if (options.escaping && byte === 92) {
        position++;
        if (position === data.length) return { stop: 'escape', bytes: Buffer.from(bytes) };
        const escaped = data[position++]!;
        if (escaped === 120) {
          if (position + 2 > data.length) {
            position = data.length;
            return { stop: 'escape', bytes: Buffer.from(bytes) };
          }
          const hex = [data[position]!, data[position + 1]!].map((byte) => {
            if (byte >= 48 && byte <= 57) return byte - 48;
            const lower = byte | 32;
            return lower >= 97 && lower <= 102 ? lower - 87 : 255;
          });
          position += 2;
          bytes.push(((hex[0]! << 4) | hex[1]!) & 255);
        } else if (escaped !== 78) {
          const decoded = escapes[escaped] ?? escaped;
          if (decoded > 31 && ![92, 39, 34, 96, 47, 61].includes(decoded)) bytes.push(92);
          bytes.push(decoded);
        }
        continue;
      }
      if (byte === quote && (kind === 'quoted' || strategy !== 'ACCEPT')) {
        position++;
        return { stop: 'quote', bytes: Buffer.from(bytes) };
      }
      if (kind !== 'quoted' && pairs.has(byte)) {
        position++;
        return { stop: 'pair', bytes: Buffer.from(bytes) };
      }
      if (kind === 'key' && byte === delimiter) {
        position++;
        return { stop: 'key', bytes: Buffer.from(bytes) };
      }
      bytes.push(byte);
      position++;
    }
    return { stop: 'end', bytes: Buffer.from(bytes) };
  };
  const quotedKey = (): Buffer | undefined => {
    const token = read('quoted');
    if (token.stop !== 'quote' || token.bytes.length === 0 || data[position] !== delimiter) return undefined;
    position++;
    return token.bytes;
  };
  const quotedValue = (): Buffer | undefined => {
    const token = read('quoted');
    if (token.stop !== 'quote') return undefined;
    while (position < data.length && !pairs.has(data[position]!)) position++;
    if (position < data.length) position++;
    return token.bytes;
  };
  while (position < data.length) {
    while (position < data.length && (data[position] === delimiter || pairs.has(data[position]!) ||
      options.escaping && data[position] === 92)) position++;
    if (position === data.length) break;
    let key: Buffer | undefined;
    if (data[position] === quote) {
      position++;
      key = quotedKey();
    } else {
      const token = read('key');
      if (token.stop === 'end') break;
      if (token.stop === 'key') key = token.bytes;
      else if (token.stop === 'quote' && strategy === 'PROMOTE') key = quotedKey();
    }
    if (key === undefined) continue;
    let value: Buffer | undefined;
    if (data[position] === quote) {
      position++;
      value = quotedValue();
    } else if (!(options.escaping && data[position] === 92)) {
      const token = read('value');
      if (token.stop !== 'quote') value = token.bytes;
      else if (strategy === 'PROMOTE') value = quotedValue();
    }
    if (value === undefined) continue;
    result.push([decodeByteString(key), decodeByteString(value)]);
    if (options.maxPairs !== 0n && BigInt(result.length) > options.maxPairs) throw new Error('Key-value pair limit exceeded');
  }
  return result;
}

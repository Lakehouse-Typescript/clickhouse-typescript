import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { endianness } from 'node:os';
import { brotliDecompressSync } from 'node:zlib';

export type MecabCharset = 'utf8' | 'eucjp' | 'cp932' | 'ascii' | 'utf16le' | 'utf16be';

export function mecabCharset(name: string): MecabCharset {
  const normalized = name.toLowerCase();
  if (['utf8', 'utf-8', 'utf_8'].includes(normalized)) return 'utf8';
  if (['euc', 'euc-jp', 'euc_jp'].includes(normalized)) return 'eucjp';
  if (['sjis', 'shift-jis', 'shift_jis', 'cp932'].includes(normalized)) return 'cp932';
  if (normalized === 'ascii') return 'ascii';
  if (['utf16le', 'utf-16le', 'utf_16le'].includes(normalized)) return 'utf16le';
  if (['utf16be', 'utf-16be', 'utf_16be'].includes(normalized)) return 'utf16be';
  if (['utf16', 'utf-16', 'utf_16'].includes(normalized)) return endianness() === 'LE' ? 'utf16le' : 'utf16be';
  // MeCab defaults unrecognized charset names to UTF-8.
  return 'utf8';
}

let tables: Buffer | undefined;
function characterTables(): Buffer {
  if (tables === undefined) {
    const data = brotliDecompressSync(readFileSync(new URL('../../assets/mecab/charset-u16le.bin.br', import.meta.url)));
    if (data.length !== 310976 || createHash('sha256').update(data).digest('hex') !==
        'd5f55d232d4ac65704db6c32b62dd2e3b810591fbf30f16097d8af4565b5fa6d') {
      throw new Error('Invalid MeCab character tables');
    }
    tables = data;
  }
  return tables;
}

export function mecabCharacter(
  input: Buffer, position: number, end: number, charset: MecabCharset,
): { readonly code: number; readonly width: number } {
  const first = input[position]!;
  const remaining = end - position;
  if (charset === 'ascii') return { code: first, width: 1 };
  if (charset === 'utf16le' || charset === 'utf16be') {
    if (remaining < 2) return { code: 0, width: 1 };
    return { code: charset === 'utf16le' ? input.readUInt16LE(position) : input.readUInt16BE(position), width: 2 };
  }
  if (charset === 'cp932') {
    if (first >= 0xa1 && first <= 0xdf) return { code: characterTables().readUInt16LE(2 * first), width: 1 };
    if ((first & 0x80) !== 0 && remaining >= 2) {
      return { code: characterTables().readUInt16LE(2 * (first * 256 + input[position + 1]!)), width: 2 };
    }
    return { code: first, width: 1 };
  }
  if (charset === 'eucjp') {
    if (first === 0x8f && remaining >= 3) {
      const key = input.readUInt16BE(position + 1);
      if (key < 0xa0a0) return { code: first, width: 1 };
      return { code: characterTables().readUInt16LE(262144 + 2 * (key - 0xa0a0)), width: 3 };
    }
    if ((first & 0x80) !== 0 && remaining >= 2) {
      const key = first * 256 + input[position + 1]!;
      return { code: characterTables().readUInt16LE(131072 + 2 * key), width: 2 };
    }
    return { code: first, width: 1 };
  }
  if (first < 0x80) return { code: first, width: 1 };
  if (remaining >= 2 && (first & 0xe0) === 0xc0) {
    return { code: (first & 31) << 6 | input[position + 1]! & 63, width: 2 };
  }
  if (remaining >= 3 && (first & 0xf0) === 0xe0) {
    return { code: (first & 15) << 12 | (input[position + 1]! & 63) << 6 | input[position + 2]! & 63, width: 3 };
  }
  if (remaining >= 4 && (first & 0xf8) === 0xf0) return { code: 0, width: 4 };
  if (remaining >= 5 && (first & 0xfc) === 0xf8) return { code: 0, width: 5 };
  if (remaining >= 6 && (first & 0xfe) === 0xfc) return { code: 0, width: 6 };
  return { code: 0, width: 1 };
}

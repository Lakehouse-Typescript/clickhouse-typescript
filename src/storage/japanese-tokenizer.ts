import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { mecabCharacter, mecabCharset, type MecabCharset } from './mecab-charset.js';

interface DictionaryToken {
  readonly left: number;
  readonly right: number;
  readonly cost: number;
  readonly length: number;
}

interface PathNode {
  readonly right: number;
  readonly cost: number;
  readonly start: number;
  readonly end: number;
  readonly previous: PathNode | null;
}

// MeCab's compiled dictionaries use a double-array trie and 16-byte token records.
class CompiledDictionary {
  readonly data: Buffer;
  readonly leftSize: number;
  readonly rightSize: number;
  readonly charset: MecabCharset;
  private readonly trieSize: number;
  private readonly tokenStart: number;
  private readonly tokenSize: number;

  constructor(path: string, type?: number) {
    const data = readFileSync(path);
    if (data.length < 80 || ((data.readUInt32LE(0) ^ 0xef718f77) >>> 0) !== data.length ||
        data.readUInt32LE(4) !== 102 || (type !== undefined && data.readUInt32LE(8) !== type)) {
      throw new Error('Invalid MeCab dictionary ' + path);
    }
    this.leftSize = data.readUInt32LE(16);
    this.rightSize = data.readUInt32LE(20);
    this.trieSize = data.readUInt32LE(24);
    this.tokenSize = data.readUInt32LE(28);
    const featureSize = data.readUInt32LE(32);
    const charset = data.subarray(40, 72).toString('ascii').replace(/\0.*$/s, '');
    if (this.trieSize < 8 || this.trieSize % 8 !== 0 || this.tokenSize % 16 !== 0 ||
        72 + this.trieSize + this.tokenSize + featureSize !== data.length) {
      throw new Error('Invalid MeCab dictionary layout at ' + path);
    }
    this.charset = mecabCharset(charset);
    this.data = data;
    this.tokenStart = 72 + this.trieSize;
  }

  prefixes(input: Buffer, start: number, end: number, exact = false): DictionaryToken[] {
    const data = this.data;
    const result: DictionaryToken[] = [];
    let base = data.readInt32LE(72);
    const terminal = (length: number): void => {
      if (base < 0 || base * 8 + 8 > this.trieSize) return;
      const offset = 72 + base * 8;
      const value = data.readInt32LE(offset);
      if (data.readUInt32LE(offset + 4) !== base || value >= 0) return;
      const index = -value - 1;
      const count = index & 255;
      const first = (index >>> 8) * 16;
      if (first + count * 16 > this.tokenSize) throw new Error('Invalid MeCab token index');
      for (let i = 0; i < count; i++) {
        const at = this.tokenStart + first + i * 16;
        result.push({ left: data.readUInt16LE(at), right: data.readUInt16LE(at + 2),
          cost: data.readInt16LE(at + 6), length });
      }
    };
    for (let pos = start; pos < end; pos++) {
      terminal(pos - start);
      const next = base + input[pos]! + 1;
      if (base < 0 || next < 0 || next * 8 + 8 > this.trieSize) return exact ? [] : result;
      const offset = 72 + next * 8;
      if (data.readUInt32LE(offset + 4) !== base) return exact ? [] : result;
      base = data.readInt32LE(offset);
    }
    const before = result.length;
    terminal(end - start);
    return exact ? result.slice(before) : result;
  }
}

interface CharacterInfo {
  readonly width: number;
  readonly type: number;
  readonly category: number;
  readonly length: number;
  readonly group: boolean;
  readonly invoke: boolean;
}

class JapaneseModel {
  readonly fingerprint: string;
  private readonly system: CompiledDictionary;
  private readonly unknown: readonly (readonly DictionaryToken[])[];
  private readonly characters: Buffer;
  private readonly matrix: Buffer;
  private readonly matrixWidth: number;
  private readonly matrixHeight: number;
  private readonly spaceType: number;

  constructor(directory: string) {
    this.system = new CompiledDictionary(join(directory, 'sys.dic'), 0);
    // MeCab uses the system dictionary and matrix for charset and context sizes.
    const unknown = new CompiledDictionary(join(directory, 'unk.dic'));
    const charData = readFileSync(join(directory, 'char.bin'));
    if (charData.length < 4) throw new Error('Invalid MeCab character map');
    const categories = charData.readUInt32LE(0);
    if (categories < 1 || categories > 18 || charData.length !== 4 + 32 * categories + 4 * 0xffff) {
      throw new Error('Invalid MeCab character map');
    }
    this.characters = charData.subarray(4 + 32 * categories);
    this.unknown = Array.from({ length: categories }, (_, i) => {
      const name = charData.subarray(4 + i * 32, 4 + (i + 1) * 32);
      const zero = name.indexOf(0);
      const key = zero < 0 ? name : name.subarray(0, zero);
      const tokens = unknown.prefixes(key, 0, key.length, true);
      if (tokens.length === 0) throw new Error('Missing MeCab unknown category ' + key.toString());
      return tokens;
    });
    const matrix = readFileSync(join(directory, 'matrix.bin'));
    if (matrix.length < 4) throw new Error('Invalid MeCab connection matrix');
    this.matrixWidth = matrix.readUInt16LE(0);
    this.matrixHeight = matrix.readUInt16LE(2);
    if (matrix.length !== 4 + 2 * this.matrixWidth * this.matrixHeight ||
        this.matrixWidth !== this.system.leftSize || this.matrixHeight !== this.system.rightSize) {
      throw new Error('Incompatible MeCab connection matrix');
    }
    this.fingerprint = createHash('sha256').update('mecab-v2\0').update(this.system.data)
      .update(unknown.data).update(charData).update(matrix).digest('hex');
    this.matrix = matrix.subarray(4);
    this.spaceType = this.characters.readUInt32LE(32 * 4) & 0x3ffff;
  }

  private character(input: Buffer, position: number, end: number): CharacterInfo {
    const { code, width } = mecabCharacter(input, position, end, this.system.charset);
    const info = code < 0xffff ? this.characters.readUInt32LE(4 * code) : 0;
    return { width, type: info & 0x3ffff, category: info >>> 18 & 255, length: info >>> 26 & 15,
      group: (info & 0x40000000) !== 0, invoke: (info & 0x80000000) !== 0 };
  }

  private connection(right: number, left: number): number {
    if (right >= this.matrixWidth || left >= this.matrixHeight) throw new Error('Invalid MeCab context ID');
    return this.matrix.readInt16LE(2 * (right + this.matrixWidth * left));
  }

  tokenize(input: Buffer): Buffer[] {
    const ends: (PathNode[] | undefined)[] = new Array(input.length + 1);
    ends[0] = [{ right: 0, cost: 0, start: 0, end: 0, previous: null }];
    for (let position = 0; position < input.length; position++) {
      const previous = ends[position];
      if (previous === undefined) continue;
      const limit = Math.min(input.length, position + 65535);
      let start = position;
      let space = this.spaceType;
      let info: CharacterInfo | undefined;
      while (start < limit) {
        info = this.character(input, start, limit);
        if ((space & info.type) === 0) break;
        space = info.type;
        start += info.width;
      }
      if (info === undefined) throw new Error('Invalid MeCab input');
      const known = this.system.prefixes(input, start, limit);
      const candidates: { token: DictionaryToken; end: number }[] =
        known.map((token) => ({ token, end: start + token.length }));
      if (known.length === 0 || info.invoke) {
        const addUnknown = (end: number): void => {
          const tokens = this.unknown[info!.category];
          if (tokens === undefined) throw new Error('Invalid MeCab character category');
          for (const token of tokens) candidates.push({ token, end });
        };
        let next = start === limit ? start : start + info.width;
        let groupEnd = -1;
        if (info.group && next <= limit) {
          let cursor = next;
          let last = info.type;
          let count = 0;
          while (cursor < limit) {
            const current = this.character(input, cursor, limit);
            if ((last & current.type) === 0) break;
            cursor += current.width;
            last = current.type;
            count++;
          }
          if (count <= 24) addUnknown(cursor);
          groupEnd = cursor;
        }
        for (let length = 1; length <= info.length && next <= limit; length++) {
          if (next === groupEnd) continue;
          addUnknown(next);
          if (next === limit) break;
          const current = this.character(input, next, limit);
          if ((info.type & current.type) === 0) break;
          next += current.width;
        }
        if (candidates.length === 0) addUnknown(Math.min(limit, start + info.width));
      }
      for (let i = candidates.length - 1; i >= 0; i--) {
        const { token, end } = candidates[i]!;
        if (end <= position || end > input.length) throw new Error('Invalid MeCab token length');
        let best: PathNode | null = null;
        let bestCost = Infinity;
        for (let j = previous.length - 1; j >= 0; j--) {
          const node = previous[j]!;
          const cost = node.cost + this.connection(node.right, token.left) + token.cost;
          if (cost < bestCost) { best = node; bestCost = cost; }
        }
        const nodes = ends[end] ?? (ends[end] = []);
        nodes.push({ right: token.right, cost: bestCost, start, end, previous: best });
      }
    }
    let best: PathNode | null = null;
    let bestCost = Infinity;
    const final = ends[input.length] ?? [];
    for (let i = final.length - 1; i >= 0; i--) {
      const node = final[i]!;
      const cost = node.cost + this.connection(node.right, 0);
      if (cost < bestCost) { best = node; bestCost = cost; }
    }
    if (best === null) throw new Error('MeCab could not tokenize the input');
    const tokens: Buffer[] = [];
    for (let node: PathNode | null = best; node !== null && node.previous !== null; node = node.previous) {
      if (node.end > node.start) tokens.push(input.subarray(node.start, node.end));
    }
    return tokens.reverse();
  }
}

export class JapaneseTokenizer {
  private readonly directory: string;
  private model: JapaneseModel | undefined;

  constructor(directory: string) {
    if (directory.trim() === '') throw new Error('Japanese dictionary path cannot be empty');
    this.directory = resolve(directory);
  }

  private load(): JapaneseModel {
    if (this.model === undefined) {
      try {
        this.model = new JapaneseModel(this.directory);
      } catch (error) {
        throw new Error('Cannot load Japanese MeCab dictionary from ' + this.directory, { cause: error });
      }
    }
    return this.model;
  }

  fingerprint(): string {
    return this.load().fingerprint;
  }

  tokenize(input: Buffer): Buffer[] {
    return this.load().tokenize(input);
  }
}

const japaneseContext = new AsyncLocalStorage<JapaneseTokenizer | null>();

export function currentJapaneseTokenizer(): JapaneseTokenizer | null {
  return japaneseContext.getStore() ?? null;
}

export function withJapaneseTokenizer<T>(tokenizer: JapaneseTokenizer | null, action: () => T): T {
  return japaneseContext.run(tokenizer, action);
}

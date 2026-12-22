import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const token = (left, right, cost) => ({ left, right, cost });

const encodedCharacters = {
  'EUC-JP': { '東': 'c5ec', '京': 'b5fe', '都': 'c5d4', '大': 'c2e7', '学': 'b3d8',
    '日': 'c6fc', '本': 'cbdc', '語': 'b8ec', 'で': 'a4c7', 'す': 'a4b9' },
  CP932: { '東': '938c', '京': '8b9e', '都': '9373', '大': '91e5', '学': '8a77',
    '日': '93fa', '本': '967b', '語': '8cea', 'で': '82c5', 'す': '82b7' },
};

function encodeWord(word, charset) {
  if (charset === 'UTF-8') return Buffer.from(word);
  if (charset === 'UTF-16LE') return Buffer.from(word, 'utf16le');
  if (charset === 'UTF-16BE') return Buffer.from(word, 'utf16le').swap16();
  return Buffer.concat(Array.from(word, (char) => Buffer.from(encodedCharacters[charset][char], 'hex')));
}

function dictionary(type, entries, size, charset) {
  const nodes = [{ children: new Map(), tokens: [] }];
  for (const [word, tokens] of entries) {
    let node = 0;
    for (const byte of type === 0 ? encodeWord(word, charset) : Buffer.from(word)) {
      let next = nodes[node].children.get(byte);
      if (next === undefined) {
        next = nodes.length;
        nodes.push({ children: new Map(), tokens: [] });
        nodes[node].children.set(byte, next);
      }
      node = next;
    }
    nodes[node].tokens = tokens;
  }
  const base = (i) => i * 257 + 1;
  const trie = Buffer.alloc((nodes.length * 257 + 1) * 8);
  trie.writeInt32LE(base(0), 0);
  const tokens = [];
  for (const [i, node] of nodes.entries()) {
    for (const [byte, child] of node.children) {
      const at = (base(i) + byte + 1) * 8;
      trie.writeInt32LE(base(child), at);
      trie.writeUInt32LE(base(i), at + 4);
    }
    if (node.tokens.length > 0) {
      const at = base(i) * 8;
      trie.writeInt32LE(-1 - ((tokens.length << 8) | node.tokens.length), at);
      trie.writeUInt32LE(base(i), at + 4);
      tokens.push(...node.tokens);
    }
  }
  const records = Buffer.alloc(tokens.length * 16);
  tokens.forEach((t, i) => {
    records.writeUInt16LE(t.left, i * 16);
    records.writeUInt16LE(t.right, i * 16 + 2);
    records.writeInt16LE(t.cost, i * 16 + 6);
  });
  const feature = Buffer.from('x\0');
  const header = Buffer.alloc(72);
  const total = header.length + trie.length + records.length + feature.length;
  [((total ^ 0xef718f77) >>> 0), 102, type, tokens.length, size, size, trie.length, records.length, feature.length, 0]
    .forEach((value, index) => header.writeUInt32LE(value, index * 4));
  header.write(charset, 40, 'ascii');
  return Buffer.concat([header, trie, records, feature]);
}

export async function writeMecabFixture(directory, joinedTokyo = false, charset = 'UTF-8') {
  await mkdir(directory, { recursive: true });
  const names = ['DEFAULT', 'SPACE', 'KANJI', 'ALPHA', 'HIRAGANA', 'KATAKANA', 'PUNCT'];
  const flags = (category, length, group, invoke) =>
    ((1 << category) | category << 18 | length << 26 | Number(group) << 30 | Number(invoke) << 31) >>> 0;
  const infos = [
    flags(0, 1, true, true), flags(1, 0, true, true), flags(2, 2, false, true),
    flags(3, 1, true, true), flags(4, 2, false, true), flags(5, 2, true, true), flags(6, 1, false, true),
  ];
  const characters = Buffer.alloc(4 + names.length * 32 + 0xffff * 4);
  characters.writeUInt32LE(names.length);
  names.forEach((name, i) => characters.write(name, 4 + 32 * i, 'ascii'));
  for (let cp = 0; cp < 0xffff; cp++) {
    let category = 0;
    if (cp === 32 || cp >= 9 && cp <= 13 || cp === 0x3000) category = 1;
    else if (cp >= 0x4e00 && cp <= 0x9fff) category = 2;
    else if (cp >= 65 && cp <= 90 || cp >= 97 && cp <= 122 || cp >= 48 && cp <= 57) category = 3;
    else if (cp >= 0x3040 && cp <= 0x309f) category = 4;
    else if (cp >= 0x30a0 && cp <= 0x30ff) category = 5;
    else if (cp < 128 || cp >= 0x3001 && cp <= 0x303f) category = 6;
    characters.writeUInt32LE(infos[category], 4 + 32 * names.length + cp * 4);
  }
  const words = [
    ['東', [token(1, 1, 50)]], ['東京', [token(1, 1, 55), token(2, 2, 100)]],
    ['東京都', [token(3, 3, joinedTokyo ? -100 : 500)]], ['都', [token(2, 2, 30)]], ['京都', [token(2, 2, 35)]],
    ['大学', [token(2, 2, 40)]], ['東京大学', [token(3, 3, 65)]],
    ['日本', [token(1, 1, 30)]], ['日本語', [token(2, 2, 80)]], ['語', [token(2, 2, 25)]],
    ['で', [token(1, 1, 20)]], ['す', [token(1, 1, 20)]],
  ];
  const unknown = names.map((name, i) => [name, [token(0, 0, i === 1 ? 0 : 400)]]);
  const matrix = Buffer.alloc(4 + 4 * 4 * 2);
  matrix.writeUInt16LE(4, 0);
  matrix.writeUInt16LE(4, 2);
  matrix.writeInt16LE(-20, 4 + 2 * (1 + 4 * 2));
  matrix.writeInt16LE(90, 4 + 2 * 3);
  const files = {
    'sys.dic': dictionary(0, words, 4, charset),
    'unk.dic': dictionary(2, unknown, 4, charset),
    'char.bin': characters,
    'matrix.bin': matrix,
    'dicrc': Buffer.from('cost-factor = 800\nbos-feature = BOS/EOS\nconfig-charset = UTF-8\n'),
  };
  await Promise.all(Object.entries(files).map(([name, data]) => writeFile(join(directory, name), data)));
  return files;
}

export function mecabArchive(files) {
  const chunks = [];
  for (const [name, data] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    const octal = (value, offset, length) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset);
    header.write(name, 0, 'ascii');
    octal(0o644, 100, 8);
    octal(0, 108, 8);
    octal(0, 116, 8);
    octal(data.length, 124, 12);
    octal(0, 136, 12);
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write('ustar\0', 257, 'ascii');
    header.write('00', 263, 'ascii');
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return Buffer.concat(chunks);
}

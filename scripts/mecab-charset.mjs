import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';

const sourcePath = process.argv[2];
if (sourcePath === undefined) throw new Error('Pass the pinned MeCab ucstable.h path');
const source = readFileSync(sourcePath);
const hash = (data) => createHash('sha256').update(data).digest('hex');
if (hash(source) !== '2d7e36a9326384d9688cae8006180939291acb15dd13f762bae4cfaacf2ee97b') {
  throw new Error('Unexpected MeCab character table source');
}
const tables = [['cp932_tbl', 65536], ['euc_tbl', 65536], ['euc_hojo_tbl', 65536 - 0xa0a0]];
const output = [];
for (const [name, count] of tables) {
  const match = new RegExp('static const unsigned short int ' + name + '\\[65536\\] = \\{([\\s\\S]*?)\\};')
    .exec(source.toString('utf8'));
  if (match === null) throw new Error('Missing MeCab character table ' + name);
  const values = [...match[1].replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/0x([0-9a-f]+)/gi)];
  if (values.length !== count) throw new Error('Invalid MeCab character table ' + name);
  const bytes = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) bytes.writeUInt16LE(parseInt(values[i][1], 16), i * 2);
  output.push(bytes);
}
const data = Buffer.concat(output);
if (hash(data) !== 'd5f55d232d4ac65704db6c32b62dd2e3b810591fbf30f16097d8af4565b5fa6d') {
  throw new Error('Unexpected generated MeCab character tables');
}
writeFileSync(new URL('../assets/mecab/charset-u16le.bin.br', import.meta.url),
  brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }));

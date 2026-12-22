import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { JapaneseTokenizer } from '../dist/storage/japanese-tokenizer.js';
import { mecabCharacter, mecabCharset } from '../dist/storage/mecab-charset.js';
import { mecabArchive, writeMecabFixture } from './helpers/mecab-fixture.mjs';

async function withDictionaries(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-japanese-'));
  try {
    const first = join(root, 'first');
    const second = join(root, 'second');
    const files = await writeMecabFixture(first);
    await writeMecabFixture(second, true);
    await run({ root, first, second, files });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function openEngine(root, dictionary) {
  const store = new MergeTreeStore(root, {
    mergeAfterParts: 100,
    ...(dictionary === undefined ? {} : { japaneseDictionaryPath: dictionary }),
  });
  await store.open();
  return new ClickHouseEngine(store);
}

const samples = [
  '', '   ', '東京都', '東京大学で日本語', '  東京 大学  ', '日本語です。', 'abc123 かなカナ', '未知の漢字', '😀東京',
];
const encodings = [
  ['EUC-JP', 'eucjp', 'c5ecb5fec5d4', ['c5ecb5fe', 'c5d4']],
  ['CP932', 'cp932', '938c8b9e9373', ['938c8b9e', '9373']],
  ['UTF-16LE', 'utf16le', '7167ac4efd90', ['7167ac4e', 'fd90']],
  ['UTF-16BE', 'utf16be', '67714eac90fd', ['67714eac', '90fd']],
];

const quote = (s) => "'" + s.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
  .replaceAll('\n', '\\n').replaceAll('\t', '\\t') + "'";

test('Japanese tokens use the configured dictionary and connection costs', async () => {
  await withDictionaries(async ({ root, first, second }) => {
    const a = await openEngine(join(root, 'a'), first);
    const b = await openEngine(join(root, 'b'), second);
    const sql = "SELECT tokens('東京都','japanese') AS t";
    const [one, two] = await Promise.all([a.execute(sql), b.execute(sql)]);
    assert.deepEqual(one.rows, [{ t: ['東京', '都'] }]);
    assert.deepEqual(two.rows, [{ t: ['東京都'] }]);
    const result = await a.execute("SELECT tokens('東京大学で日本語','japanese') AS t");
    assert.deepEqual(result.rows, [{ t: ['東京大学', 'で', '日本', '語'] }]);
    const tokenizer = new JapaneseTokenizer(first);
    assert.deepEqual(tokenizer.tokenize(Buffer.from('  東京 大学  ')).map(String), ['東京', '大学']);
    assert.equal(tokenizer.fingerprint(), new JapaneseTokenizer(first).fingerprint());
    assert.notEqual(tokenizer.fingerprint(), new JapaneseTokenizer(second).fingerprint());
  });
});

test('Japanese dictionaries retain their configured byte encoding', async () => {
  await withDictionaries(async ({ root }) => {
    for (const [name, charset, input, expected] of encodings) {
      const path = join(root, name);
      await writeMecabFixture(path, false, name);
      const model = new JapaneseTokenizer(path);
      assert.equal(mecabCharset(name), charset);
      assert.deepEqual(model.tokenize(Buffer.from(input, 'hex')).map((token) => token.toString('hex')), expected, name);
      const engine = await openEngine(join(root, 'data-' + name), path);
      const sql = "SELECT arrayMap(x -> hex(x),tokens(unhex('" + input + "'),'japanese')) AS t";
      assert.deepEqual((await engine.execute(sql)).rows, [{ t: expected.map((s) => s.toUpperCase()) }], name);
    }
  });
});

test('MeCab character decoding handles byte boundaries', () => {
  const decode = (hex, charset, end) => {
    const input = Buffer.from(hex, 'hex');
    return mecabCharacter(input, 0, end ?? input.length, charset);
  };
  assert.deepEqual(decode('c5ec', 'eucjp'), { code: 0x6771, width: 2 });
  assert.deepEqual(decode('938c', 'cp932'), { code: 0x6771, width: 2 });
  assert.deepEqual(decode('a6', 'cp932'), { code: 0xff66, width: 1 });
  assert.deepEqual(decode('8f20', 'eucjp'), { code: 0, width: 2 });
  assert.deepEqual(decode('8f2020', 'eucjp'), { code: 0x8f, width: 1 });
  assert.deepEqual(decode('ff', 'utf16le'), { code: 0, width: 1 });
  assert.deepEqual(decode('f09f9880', 'utf8'), { code: 0, width: 4 });
  assert.equal(mecabCharset('SHIFT_JIS'), 'cp932');
  assert.equal(mecabCharset('UTF_8'), 'utf8');
  assert.equal(mecabCharset('unknown'), 'utf8');
  assert.equal(mecabCharset(''), 'utf8');
});

test('Japanese indexes remain safe when the dictionary changes', async () => {
  await withDictionaries(async ({ root, first, second }) => {
    const data = join(root, 'data');
    const engine = await openEngine(data, first);
    await engine.execute('CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(tokenizer=japanese)) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    await engine.execute("INSERT INTO t VALUES (1,'東京都'),(2,'日本語'),(3,'東京大学')");
    const sql = "SELECT id FROM t WHERE hasAllTokens(s,'東京都') ORDER BY id";
    assert.deepEqual((await engine.execute(sql)).rows, [{ id: 1 }]);
    assert.equal((await engine.execute("SELECT id FROM t WHERE hasAllTokens(s,'東京大学')")).statistics.rowsRead, 1);
    const reopened = await openEngine(data, second);
    assert.deepEqual((await reopened.execute(sql)).rows, [{ id: 1 }]);
    assert.deepEqual((await reopened.execute(sql + ' SETTINGS use_skip_indexes=0')).rows, [{ id: 1 }]);
    await reopened.execute('ALTER TABLE t MATERIALIZE INDEX ix');
    assert.deepEqual((await reopened.execute(sql)).rows, [{ id: 1 }]);
    assert.equal((await reopened.execute("SELECT id FROM t WHERE hasAllTokens(s,'東京都')")).statistics.rowsRead, 1);
    const phrase = "SELECT id FROM t WHERE hasPhrase(s,'東京大学で') ORDER BY id";
    assert.deepEqual((await reopened.execute(phrase)).rows, []);
    assert.deepEqual((await reopened.execute(phrase + ' SETTINGS use_skip_indexes=0')).rows, []);
    assert.deepEqual((await reopened.execute("SELECT id FROM t WHERE matchPhrase(s,'東京都')")).rows, [{ id: 1 }]);
    const missing = await openEngine(data);
    await assert.rejects(missing.execute(sql), /configured MeCab dictionary/);
  });
});

test('Japanese tokenizer reports missing and invalid dictionaries', async () => {
  await withDictionaries(async ({ root }) => {
    const plain = await openEngine(join(root, 'plain'));
    await assert.rejects(plain.execute("SELECT tokens('東京','japanese')"), /configured MeCab dictionary/);
    await assert.rejects(plain.execute("SELECT tokens('東京','japanese',1)"), /Invalid arguments|Japanese|japanese/);
    for (const tokenizer of ['japanese', 'chinese', 'sparseGrams']) {
      await assert.rejects(plain.execute("SELECT hasPhrase('abc','abc'," + quote(tokenizer) + ')'), /does not support/);
    }
    assert.deepEqual((await plain.execute("SELECT matchPhrase('a b c','b c') AS found")).rows, [{ found: 1 }]);
    const invalid = await openEngine(join(root, 'invalid'), join(root, 'absent'));
    await assert.rejects(invalid.execute("SELECT tokens('東京','japanese')"), /Cannot load Japanese MeCab dictionary/);
    assert.throws(() => new MergeTreeStore(join(root, 'empty'), { japaneseDictionaryPath: '' }), /cannot be empty/);
  });
});

async function referenceConfig(root, files, suffix) {
  const archive = gzipSync(mecabArchive(files));
  const archivePath = join(root, 'dictionary-' + suffix + '.tar.gz');
  const configPath = join(root, 'reference-' + suffix + '.xml');
  const xmlEscape = (s) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  await writeFile(archivePath, archive);
  const sha = createHash('sha256').update(archive).digest('hex');
  const xml = '<clickhouse><path>' + xmlEscape(join(root, 'reference-' + suffix)) + '/</path><tokenizer><japanese>' +
    '<dictionary_location>' + xmlEscape(pathToFileURL(archivePath).href) + '</dictionary_location>' +
    '<dictionary_sha>' + sha + '</dictionary_sha></japanese></tokenizer></clickhouse>';
  await writeFile(configPath, xml);
  return configPath;
}

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('Japanese tokenization matches ClickHouse with the same dictionary', { skip: !binary }, async () => {
  await withDictionaries(async ({ root, first, files }) => {
    const configPath = await referenceConfig(root, files, 'utf8');
    const fragments = ['東京', '京都', '大学', '日本語', 'で', 'かな', 'カナ', 'abc123', ' ', '　', '\n', '\t', '。', '😀'];
    let seed = 42;
    const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    const generated = Array.from({ length: 120 }, () => Array.from({ length: 1 + Math.floor(random() * 9) },
      () => fragments[Math.floor(random() * fragments.length)]).join(''));
    const queries = [...samples, ...generated].map((s) => 'SELECT tokens(' + quote(s) + ",'japanese') AS t");
    const setup = [
      'CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(tokenizer=japanese)) ' +
        'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1',
      "INSERT INTO t VALUES (1,'東京都'),(2,'日本語'),(3,'東京大学で日本語')",
    ];
    const filters = ["hasAllTokens(s,'東京都')", "hasAnyTokens(s,'日本語')", "hasPhrase(s,'東京大学で')",
      "matchPhrase(s,'東京都')"]
      .map((filter) => 'SELECT id FROM t WHERE ' + filter + ' ORDER BY id');
    const reference = spawnSync(binary, ['local', '--config-file', configPath, '--multiquery', '--query',
      [...queries.map((q) => q + ' FORMAT JSONEachRow'), ...setup,
        ...filters.map((q) => q + ' FORMAT JSONEachRow')].join(';')],
    { encoding: 'utf8', timeout: 30000, maxBuffer: 5_000_000 });
    assert.equal(reference.status, 0, reference.stderr);
    const expected = reference.stdout.trim().split('\n').map(JSON.parse);
    const engine = await openEngine(join(root, 'data'), first);
    const actual = [];
    for (const query of queries) actual.push(...(await engine.execute(query)).rows);
    for (const sql of setup) await engine.execute(sql);
    for (const query of filters) actual.push(...(await engine.execute(query)).rows);
    for (let i = 0; i < expected.length; i++) assert.deepEqual(actual[i], expected[i], "reference row " + i);
    assert.equal(actual.length, expected.length);
  });
});

test('unrecognized MeCab charset labels use UTF-8', async () => {
  await withDictionaries(async ({ root }) => {
    const path = join(root, 'unknown-charset');
    const files = await writeMecabFixture(path);
    for (const name of ['sys.dic', 'unk.dic']) {
      files[name].fill(0, 40, 72);
      files[name].write('UNKNOWN', 40, 'ascii');
      await writeFile(join(path, name), files[name]);
    }
    const query = "SELECT tokens('東京都','japanese') AS t";
    const engine = await openEngine(join(root, 'data'), path);
    const actual = (await engine.execute(query)).rows;
    assert.deepEqual(actual, [{ t: ['東京', '都'] }]);
    if (binary) {
      const configPath = await referenceConfig(root, files, 'unknown-charset');
      const reference = spawnSync(binary, ['local', '--config-file', configPath, '--query', query + ' FORMAT JSONEachRow'],
        { encoding: 'utf8', timeout: 30000 });
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual(actual, [JSON.parse(reference.stdout)]);
    }
  });
});

test('unknown-word dictionary labels do not override the system dictionary', async () => {
  await withDictionaries(async ({ root }) => {
    const path = join(root, 'different-labels');
    const files = await writeMecabFixture(path);
    const unknown = files['unk.dic'];
    unknown.writeUInt32LE(1, 8);
    unknown.writeUInt32LE(99, 16);
    unknown.writeUInt32LE(99, 20);
    unknown.fill(0, 40, 72);
    unknown.write('CP932', 40, 'ascii');
    await writeFile(join(path, 'unk.dic'), unknown);
    const query = "SELECT tokens('東京都abc123','japanese') AS t";
    const engine = await openEngine(join(root, 'data'), path);
    const actual = (await engine.execute(query)).rows;
    assert.deepEqual(actual, [{ t: ['東京', '都', 'abc123'] }]);
    if (binary) {
      const configPath = await referenceConfig(root, files, 'different-labels');
      const reference = spawnSync(binary, ['local', '--config-file', configPath, '--query', query + ' FORMAT JSONEachRow'],
        { encoding: 'utf8', timeout: 30000 });
      assert.equal(reference.status, 0, reference.stderr);
      assert.deepEqual(actual, [JSON.parse(reference.stdout)]);
    }
  });
});

test('Japanese byte encodings match ClickHouse', { skip: !binary }, async () => {
  await withDictionaries(async ({ root }) => {
    for (const [name, , input] of encodings) {
      const path = join(root, name);
      const files = await writeMecabFixture(path, false, name);
      const configPath = await referenceConfig(root, files, name);
      const query = "SELECT arrayMap(x -> hex(x),tokens(unhex('" + input + "'),'japanese')) AS t";
      const reference = spawnSync(binary, ['local', '--config-file', configPath, '--query', query + ' FORMAT JSONEachRow'],
        { encoding: 'utf8', timeout: 30000 });
      assert.equal(reference.status, 0, name + ': ' + reference.stderr);
      const engine = await openEngine(join(root, 'data-' + name), path);
      assert.deepEqual((await engine.execute(query)).rows, [JSON.parse(reference.stdout)], name);
    }
  });
});

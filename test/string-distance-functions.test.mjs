import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';
import { evaluateStringDistanceFunction } from '../dist/sql/string-distance-functions.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-string-distance-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '-q', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('string distances use byte and code point semantics', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT byteHammingDistance('abc','axcd') AS h,editDistance('kitten','sitting') AS e," +
      "editDistance('é','e') AS bytes,editDistanceUTF8('é','e') AS chars," +
      "editDistanceUTF8('','😀') AS empty,damerauLevenshteinDistance('CA','ABC') AS osa," +
      "damerauLevenshteinDistance('ab','ba') AS swap,stringJaccardIndex('aab','abbc') AS j," +
      "stringJaccardIndexUTF8('你好吗','你们好') AS u,jaroSimilarity('','') AS z",
    );
    assert.deepEqual(result.rows, [{ h: 2n, e: 3n, bytes: 2n, chars: 1n, empty: 4n, osa: 3n,
      swap: 1n, j: 2 / 3, u: 0.5, z: 0 }]);
    assert.deepEqual((await engine.execute(
      "SELECT mismatches('a','b') AS a,levenshteinDistance('é','e') AS b," +
      "levenshteinDistanceUTF8('é','e') AS c,levenshtein_distance('é','e') AS d," +
      "editDistance(NULL,1) AS n,editDistanceUTF8(unhex('80'),unhex('c280')) AS raw",
    )).rows, [{ a: 1n, b: 2n, c: 1n, d: 1n, n: null, raw: 1n }]);
    for (const expression of [
      "editDistance('a')", "editDistance('a',1)", "editDistance(toFixedString('a',2),'a')",
      "editDistanceUTF8(unhex('c0af'),'a')", "stringJaccardIndexUTF8(unhex('eda080'),'a')",
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('string distance limits and empty inputs follow ClickHouse', () => {
  const long = 'a'.repeat(65537);
  assert.equal(evaluateStringDistanceFunction('editdistanceutf8', ['', long]), 65537n);
  assert.equal(evaluateStringDistanceFunction('jarosimilarity', ['', long]), 0);
  assert.equal(evaluateStringDistanceFunction('bytehammingdistance', ['', long]), 65537n);
  for (const name of ['editdistance', 'editdistanceutf8', 'dameraulevenshteindistance', 'jarosimilarity', 'jarowinklersimilarity']) {
    assert.throws(() => evaluateStringDistanceFunction(name, ['a', long]));
  }
  assert.throws(() => evaluateStringDistanceFunction('dameraulevenshteindistance', ['', long]));
});

test('string distances and similarities agree with ClickHouse', { skip: !binary }, async () => {
  const pairs = [
    ['', ''], ['', '😀'], ['kitten', 'sitting'], ['CA', 'ABC'], ['ab', 'ba'], ['martha', 'marhta'],
    ['dixon', 'dicksonx'], ['aab', 'abbc'], ['你好吗', '你们好'], ['é', 'e\u0301'],
    ['😀😃😀', '😃😀'], ['a\0b', 'a\0c'], ['abc', 'acb'], ['aaaab', 'baaaa'],
  ];
  const functions = ['byteHammingDistance', 'editDistance', 'editDistanceUTF8', 'damerauLevenshteinDistance',
    'stringJaccardIndex', 'stringJaccardIndexUTF8', 'jaroSimilarity', 'jaroWinklerSimilarity',
    'mismatches', 'levenshteinDistance', 'levenshteinDistanceUTF8', 'levenshtein_distance'];
  const literal = (value) => "unhex('" + Buffer.from(value).toString('hex') + "')";
  const expressions = pairs.flatMap(([a, b]) => functions.map((name) => name + '(' + literal(a) + ',' + literal(b) + ')'));
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 48) {
      const group = expressions.slice(offset, offset + 48);
      const sql = 'SELECT ' + group.flatMap((expression, index) => [
        'toTypeName(' + expression + ') AS t' + index, expression + ' AS v' + index,
      ]).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index)).toString('hex');
    const full = "unhex('" + bytes + "')";
    const sql = 'SELECT stringJaccardIndex(' + full + ",'a') AS a,stringJaccardIndex(" + full + ',' + full + ') AS b';
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});

test('string distance types preserve nullable and low cardinality columns', { skip: !binary }, async () => {
  const sql =
    "SELECT toTypeName(editDistance(toLowCardinality(toString(number)),'a')) AS a," +
    "toTypeName(editDistance(toLowCardinality(toString(number)),toString(number))) AS b," +
    "toTypeName(stringJaccardIndex(toLowCardinality(CAST(toString(number) AS Nullable(String))),'a')) AS c," +
    "editDistanceUTF8(toLowCardinality(toString(number)),'é') AS d FROM numbers(3)";
  await withEngine(async (engine) => {
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});

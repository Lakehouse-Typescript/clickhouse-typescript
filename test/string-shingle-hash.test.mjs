import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const names = ['ngram', 'wordShingle'].flatMap((prefix) =>
  ['SimHash', 'MinHash', 'MinHashArg'].flatMap((kind) =>
    ['', 'CaseInsensitive'].flatMap((fold) => ['', 'UTF8'].map((encoding) => prefix + kind + fold + encoding))));

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-shingle-hash-'));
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

test('string shingle hashes preserve windows, ordering, and option types', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT ngramSimHash('abc') AS s,ngramSimHash('') AS empty,ngramSimHashUTF8('abc') AS utf8," +
      "wordShingleSimHash('a') AS word,ngramMinHashArg('abcd',3,3) AS args," +
      "wordShingleMinHashArg('abcd efgh ijkl mnop',2,3) AS words," +
      "toTypeName(ngramMinHashArg('abc',3,2)) AS type,ngramSimHash(NULL,0) AS n",
    );
    assert.deepEqual(result.rows, [{ s: 3384066120n, empty: 18446744073709551615n, utf8: 0n, word: 0n,
      args: [['bcd', 'abc', ''], ['abc', 'bcd', '']], words: [['abcd efgh', 'efgh ijkl', 'ijkl mnop'],
        ['ijkl mnop', 'efgh ijkl', 'abcd efgh']], type: 'Tuple(Tuple(String, String), Tuple(String, String))', n: null }]);
    for (const expression of [
      "ngramSimHash('abc',0)", "ngramSimHash('abc',26)", "ngramSimHash('abc',toInt8(3))",
      "ngramSimHash('abc',3.0)", "ngramSimHash('abc',materialize(3))",
      "ngramMinHash('abc',3,0)", "ngramMinHashArg('abc',3,26)", "ngramSimHash(toFixedString('abc',3))",
    ]) await assert.rejects(engine.execute('SELECT ' + expression), undefined, expression);
  });
});

test('string shingle hashes agree with ClickHouse', { skip: !binary }, async () => {
  const inputs = ['', 'a', 'abc', 'abcd', 'abcdef', 'abcd efgh ijkl mnop',
    'The quick brown fox jumps over the lazy dog', '你好吗 你好 世界', 'éé ÉÉ', 'a\0b\0c', '@`[{}~'];
  const literal = (value) => "unhex('" + Buffer.from(value).toString('hex') + "')";
  const expressions = inputs.flatMap((input, index) => names.map((name) =>
    name + '(' + literal(input) + ',' + (index % 3 + 1) + (name.includes('MinHash') ? ',' + (index % 4 + 1) : '') + ')'));
  await withEngine(async (engine) => {
    for (let offset = 0; offset < expressions.length; offset += 24) {
      const group = expressions.slice(offset, offset + 24);
      const sql = 'SELECT ' + group.flatMap((expression, index) => [
        'toTypeName(' + expression + ') AS t' + index, expression + ' AS v' + index,
      ]).join(',');
      assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql), group.join('\n'));
    }
    const sql = "SELECT toTypeName(ngramSimHash(toLowCardinality(CAST('abc' AS Nullable(String))))) AS a," +
      "toTypeName(ngramMinHash(toLowCardinality(CAST('abc' AS Nullable(String))))) AS b," +
      "ngramMinHashArg(CAST(NULL AS Nullable(String)),3,2) AS c,ngramSimHash('abc',toNullable(3)) AS d," +
      "ngramSimHash('abc',toUInt128('18446744073709551619')) AS e";
    assert.deepEqual(encodeRowBinary(await engine.execute(sql), 'RowBinary'), native(sql));
  });
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-sparse-index-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const values = ['abcdefghi', 'abcxyz', 'xabcdefy', '中文测试数据', '数据库索引',
  'hello world', 'hello there', 'something else', '1234567890', 'a%b_c', ''];
const quote = (s) => "'" + s.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const conditions = [
  "s='abcdefghi'", "s IN ('abcxyz','hello world')", "s LIKE '%abcdef%'",
  "s LIKE '%world%'", "s LIKE 'abc%'", "s LIKE '%中文测试%'", "s LIKE '%missing%'",
  "hasAnyTokens(s,'abcdef','sparseGrams(3,5)')", "hasAllTokens(s,'hello world','sparseGrams(3,5)')",
  "startsWith(s,'abc')", "endsWith(s,'world')", "endsWith(s,'missing')",
];

test('sparse-gram Bloom indexes preserve results and survive reopening', async () => {
  await withStore(async (engine, root) => {
    for (const spec of ['sparse_grams(3,5,1024,3,0)', 'sparse_grams(3,6,4,1024,3,42)']) {
      await engine.execute('CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE ' + spec +
        ') ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
      await engine.execute('INSERT INTO t VALUES ' + values.map((v, i) => '(' + i + ',' + quote(v) + ')').join(','));
      const select = (condition, settings = '') => engine.execute(
        'SELECT id FROM t WHERE ' + condition + ' ORDER BY id' + settings);
      for (const condition of conditions) {
        assert.deepEqual((await select(condition)).rows, (await select(condition, ' SETTINGS use_skip_indexes=0')).rows,
          spec + ' ' + condition);
      }
      assert.equal((await select("s LIKE '%missing%'")).statistics.rowsRead, 0);
      await engine.execute('OPTIMIZE TABLE t FINAL');
      const reopened = new MergeTreeStore(root);
      await reopened.open();
      assert.deepEqual((await new ClickHouseEngine(reopened).execute(
        "SELECT id FROM t WHERE s LIKE '%abcdef%' ORDER BY id")).rows, [{ id: 0 }, { id: 2 }]);
      await engine.execute('DROP TABLE t');
    }
  });
});

test('sparse-gram index parameters are validated', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (s String) ENGINE=MergeTree ORDER BY tuple()');
    for (const args of ['2,5,1024,3,0', '5,3,1024,3,0', '3,5,2,1024,3,0', '3,5,6,1024,3,0',
      '3,5,0,3,0', '3,5,1024,0,0', '3,5,1024,3', '3,5,3,1024,3,0,1']) {
      await assert.rejects(engine.execute('ALTER TABLE t ADD INDEX ix s TYPE sparse_grams(' + args + ')'), args);
    }
    await engine.execute('ALTER TABLE t ADD INDEX ix s TYPE sparse_grams(3,6,4,1024,3,42)');
    assert.match((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement,
      /sparse_grams\(3, 6, 4, 1024, 3, 42\)/);
  });
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('sparse-gram index results match ClickHouse', { skip: !binary }, async () => {
  const setup = [
    'CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE sparse_grams(3,5,1024,3,0)) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2',
    'INSERT INTO t VALUES ' + values.map((v, i) => '(' + i + ',' + quote(v) + ')').join(','),
  ];
  const queries = conditions.map((condition) => 'SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
  const reference = spawnSync(binary, ['local', '--multiquery', '--query',
    [...setup, ...queries.map((sql) => sql + ' FORMAT JSONEachRow')].join(';')],
  { encoding: 'utf8', timeout: 30000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  await withStore(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(...(await engine.execute(sql)).rows);
    assert.deepEqual(actual, expected);
  });
});

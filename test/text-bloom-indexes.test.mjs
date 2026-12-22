import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-text-bloom-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";
const setup = [
  'CREATE TABLE t (id UInt32,s String,INDEX words s TYPE tokenbf_v1(1024,3,0),' +
    'INDEX grams s TYPE ngrambf_v1(3,1024,3,7)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2',
  "INSERT INTO t VALUES (1,'alpha beta'),(2,'alpha gamma'),(3,'delta beta'),(4,'delta')," +
    "(5,'omega beta'),(6,'omega'),(7,'zeta'),(8,'zeta')",
];
const conditions = [
  "hasToken(s,'alpha')", "hasAnyTokens(s,'beta')", "hasAllTokens(s,['delta','beta'])",
  "hasAnyTokens(s,'eta','ngrams(3)')", "s LIKE '%beta%'", "s LIKE '%eta%'",
  "s LIKE 'alpha%'", "s LIKE '% gamma'", "s='delta'", "s IN ('delta','zeta')",
  "s LIKE '%missing%'", "hasPhrase(s,['alpha','','beta'])",
  "hasToken(s,'alpha') OR s LIKE '%omega%'", "s NOT LIKE '%beta%'",
  "startsWith(s,'alpha')", "endsWith(s,'beta')", "startsWith(s,'missing')",
];

test('fixed text Bloom indexes prune safely and survive materialization and reopening', async () => {
  await withStore(async (engine, root) => {
    for (const sql of setup) await engine.execute(sql);
    const select = (condition, settings = '') => engine.execute(
      'SELECT id FROM t WHERE ' + condition + ' ORDER BY id' + settings,
    );
    for (const condition of conditions) {
      assert.deepEqual((await select(condition)).rows, (await select(condition, ' SETTINGS use_skip_indexes=0')).rows, condition);
    }
    assert.equal((await select("hasToken(s,'alpha')")).statistics.rowsRead, 2);
    assert.equal((await select("s LIKE '%missing%'")).statistics.rowsRead, 0);
    assert.match((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement, /ngrambf_v1\(3, 1024, 3, 7\)/);
    await engine.execute('ALTER TABLE t CLEAR INDEX words');
    assert.deepEqual((await select("hasToken(s,'alpha')")).rows, [{ id: 1 }, { id: 2 }]);
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX words');
    await engine.execute('OPTIMIZE TABLE t FINAL');
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    const other = new ClickHouseEngine(reopened);
    assert.deepEqual((await other.execute("SELECT id FROM t WHERE s LIKE '%beta%' ORDER BY id")).rows,
      [{ id: 1 }, { id: 3 }, { id: 5 }]);
    await other.execute('ALTER TABLE t DROP INDEX words');
    assert.deepEqual((await other.execute("SELECT id FROM t WHERE hasToken(s,'alpha') ORDER BY id")).rows,
      [{ id: 1 }, { id: 2 }]);
  });
});

test('text indexes choose their own tokenizer when Bloom indexes share the expression', async () => {
  await withStore(async (engine) => {
    await engine.execute("CREATE TABLE t (id UInt32,s String,INDEX b s TYPE tokenbf_v1(1024,3,0)," +
      "INDEX x s TYPE text(tokenizer=ngrams(2))) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1");
    await engine.execute("INSERT INTO t VALUES (1,'abc'),(2,'def')");
    const sql = "SELECT id FROM t WHERE hasAnyTokens(s,'ab') ORDER BY id";
    assert.deepEqual((await engine.execute(sql)).rows, [{ id: 1 }]);
    assert.deepEqual((await engine.execute(sql + ' SETTINGS use_skip_indexes=0')).rows, [{ id: 1 }]);
  });
});

test('LIKE patterns preserve results across token and ngram boundaries', async () => {
  await withStore(async (engine) => {
    const values = ['alpha beta', 'alphabet', 'beta gamma', 'ab_cd', 'ab%cd', 'a\\b', '你好世界',
      '世界 你好', 'éclair café', '', 'x_y z', '12.34', 'a%b_c', 'foo bar baz', '😀hello😀', 'a-b'];
    const patterns = ['%', '_', 'alpha%', '%alpha', '%alpha%', '% beta%', '%beta%', 'ab_cd', 'ab\\_cd',
      'ab\\%cd', '%\\%%', '%\\_%', '%你好%', '%世界%', 'écl%', '%café', '%😀hello%',
      'foo%bar%', '%a-b%', '%12.34%', 'a\\\\b', '%missing%', ''];
    for (const type of ['tokenbf_v1(1024,3,0)', 'ngrambf_v1(2,1024,3,9)']) {
      await engine.execute('CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE ' + type +
        ') ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
      await engine.execute('INSERT INTO t VALUES ' + values.map((value, i) => '(' + i + ',' + quote(value) + ')').join(','));
      for (const pattern of patterns) {
        const sql = 'SELECT id FROM t WHERE s LIKE ' + quote(pattern) + ' ORDER BY id';
        assert.deepEqual((await engine.execute(sql)).rows, (await engine.execute(sql + ' SETTINGS use_skip_indexes=0')).rows,
          type + ' ' + pattern);
      }
      await engine.execute('DROP TABLE t');
    }
  });
});

test('text Bloom definitions validate parameters and fall back for oversized filters', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,s String) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
    for (const type of ['tokenbf_v1', 'tokenbf_v1(0,3,0)', 'tokenbf_v1(1,0,0)', 'tokenbf_v1(1,2)',
      'ngrambf_v1(0,1,1,0)', 'ngrambf_v1(2,1,1)', 'tokenbf_v1(1073741825,1,0)']) {
      await assert.rejects(engine.execute('ALTER TABLE t ADD INDEX ix s TYPE ' + type), type);
    }
    await assert.rejects(engine.execute('ALTER TABLE t ADD INDEX ix id TYPE tokenbf_v1(10,2,0)'));
    await engine.execute('ALTER TABLE t ADD INDEX ix s TYPE tokenbf_v1(1073741824,40,0)');
    await engine.execute("INSERT INTO t VALUES (1,'alpha'),(2,'beta')");
    assert.deepEqual((await engine.execute("SELECT id FROM t WHERE hasToken(s,'beta')")).rows, [{ id: 2 }]);
  });
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('text Bloom index results match ClickHouse', { skip: !binary }, async () => {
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

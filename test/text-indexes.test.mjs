import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-text-index-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const setup = [
  'CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(tokenizer=splitByNonAlpha)) ' +
    'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2',
  "INSERT INTO t VALUES (1,'alpha beta'),(2,'alpha gamma'),(3,'delta beta'),(4,'delta')," +
    "(5,'omega beta'),(6,'omega'),(7,'zeta'),(8,'zeta')",
];
const conditions = [
  "hasAnyTokens(s,'alpha')", "hasAllTokens(s,['alpha','beta'])", "hasPhrase(s,'delta beta')",
  "hasToken(s,'beta')", "hasAnyTokens(s,['alpha','omega'])", "hasAllTokens(s,'missing')",
  "hasAnyTokens(s,'alpha') OR id=8",
];

test('text postings prune granules and preserve phrase and boolean results', async () => {
  await withStore(async (engine, root) => {
    for (const sql of setup) await engine.execute(sql);
    const query = (condition) => engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
    const expected = [[1,2],[1],[3],[1,3,5],[1,2,5,6],[],[1,2,8]];
    for (const [index, condition] of conditions.entries()) {
      assert.deepEqual((await query(condition)).rows.map((row) => row.id), expected[index], condition);
    }
    assert.equal((await query("hasAnyTokens(s,'alpha')")).statistics.rowsRead, 2);
    assert.equal((await query("hasAnyTokens(s,'missing')")).statistics.rowsRead, 0);
    assert.match((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement,
      /text\(tokenizer = splitByNonAlpha\) GRANULARITY 100000000/);
    const plan = await engine.execute("EXPLAIN PLAN json=1,indexes=1 SELECT id FROM t WHERE hasAnyTokens(s,'alpha')");
    assert.match(plan.rows[0].explain, /text GRANULARITY/);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const reopened = new ClickHouseEngine(store);
    assert.deepEqual((await reopened.execute("SELECT id FROM t WHERE hasPhrase(s,'delta beta')")).rows, [{ id: 3 }]);
    assert.equal((await reopened.execute("SELECT id FROM t WHERE hasAnyTokens(s,'missing')")).statistics.rowsRead, 0);
  });
});

test('preprocessing and postprocessing apply to projections and filters', async () => {
  await withStore(async (engine) => {
    await engine.execute("CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(" +
      "tokenizer=splitByNonAlpha,preprocessor=lower(s),postprocessor=if(s='the','',s))) " +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute("INSERT INTO t VALUES (1,'Hello World the'),(2,'OTHER'),(3,'HELLO'),(4,'nothing')");
    const result = await engine.execute(
      "SELECT id,hasAnyTokens(s,'HELLO') AS a,hasAnyTokens(s,['HELLO']) AS b," +
      "hasAllTokens(s,'HELLO WORLD') AS c,hasToken(s,'HELLO') AS d," +
      "hasPhrase(s,'hello world') AS e FROM t ORDER BY id",
    );
    assert.deepEqual(result.rows, [
      { id: 1,a: 1,b: 0,c: 1,d: 1,e: 1 }, { id: 2,a: 0,b: 0,c: 0,d: 0,e: 0 },
      { id: 3,a: 1,b: 0,c: 0,d: 1,e: 0 }, { id: 4,a: 0,b: 0,c: 0,d: 0,e: 0 },
    ]);
    const selected = await engine.execute("SELECT id FROM t WHERE hasAnyTokens(s,'HELLO') ORDER BY id");
    assert.deepEqual(selected.rows, [{ id: 1 }, { id: 3 }]);
    assert.deepEqual((await engine.execute("SELECT id FROM t WHERE hasAllTokens(s,['the','hello']) ORDER BY id")).rows,
      [{ id: 1 }, { id: 3 }]);
    await engine.execute('ALTER TABLE t RENAME COLUMN s TO label');
    assert.deepEqual((await engine.execute("SELECT id FROM t WHERE hasAnyTokens(label,'HELLO') ORDER BY id")).rows,
      [{ id: 1 }, { id: 3 }]);
  });
});

test('custom tokenizers and explicit overrides preserve search semantics', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(tokenizer=ngrams(2))) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute("INSERT INTO t VALUES (1,'abc'),(2,'abx'),(3,'bc'),(4,'xyz')");
    const select = (condition) => engine.execute('SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
    assert.deepEqual((await select("hasAnyTokens(s,'bc')")).rows, [{ id: 1 }, { id: 3 }]);
    assert.deepEqual((await select("hasAnyTokens(s,'bc','splitByNonAlpha')")).rows, [{ id: 3 }]);
    assert.deepEqual((await select("hasToken(s,'bc')")).rows, [{ id: 3 }]);
    assert.equal((await select("hasAnyTokens(s,'zz')")).statistics.rowsRead, 0);
    assert.equal((await select("hasAnyTokens(s,'bc','splitByNonAlpha')")).statistics.rowsRead, 4);
  });
});

test('text indexes materialize and clear across parts and support array values', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,arr Array(String)) ENGINE=MergeTree ORDER BY id ' +
      'SETTINGS index_granularity=2');
    await engine.execute("INSERT INTO t VALUES (1,['red fox']),(2,['blue bird']),(3,['red','bird']),(4,[])");
    await engine.execute('ALTER TABLE t ADD INDEX ix arr TYPE text(tokenizer=splitByNonAlpha)');
    const select = () => engine.execute("SELECT id FROM t WHERE hasAllTokens(arr,'red bird') ORDER BY id");
    assert.deepEqual((await select()).rows, [{ id: 3 }]);
    assert.equal((await select()).statistics.rowsRead, 4);
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX ix');
    assert.equal((await select()).statistics.rowsRead, 2);
    await engine.execute("INSERT INTO t VALUES (5,['red bird']),(6,['green'])");
    assert.deepEqual((await select()).rows, [{ id: 3 }, { id: 5 }]);
    await engine.execute('ALTER TABLE t CLEAR INDEX ix');
    assert.deepEqual((await select()).rows, [{ id: 3 }, { id: 5 }]);
    await engine.execute('ALTER TABLE t MATERIALIZE INDEX ix');
    await engine.execute('ALTER TABLE t DROP INDEX ix');
    assert.deepEqual((await select()).rows, [{ id: 3 }, { id: 5 }]);
  });
});

test('text index definitions validate options and transformations', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32,s String,other String) ENGINE=MergeTree ORDER BY id');
    for (const definition of [
      's TYPE text', 's TYPE text()', 's TYPE text(tokenizer=bad)', 's TYPE text(tokenizer=ngrams(0))',
      'id TYPE text(tokenizer=splitByNonAlpha)', 's TYPE text(tokenizer=splitByNonAlpha,foo=1)',
      's TYPE text(tokenizer=splitByNonAlpha,preprocessor=lower(other))',
      's TYPE text(tokenizer=splitByNonAlpha,preprocessor=toString(rand()))',
      's TYPE text(tokenizer=splitByNonAlpha,tokenizer=array)',
    ]) await assert.rejects(engine.execute('ALTER TABLE t ADD INDEX ix ' + definition), definition);
    await engine.execute("ALTER TABLE t ADD INDEX ix s TYPE text(tokenizer=splitByString([',',';']))");
    await assert.rejects(engine.execute('ALTER TABLE t ADD INDEX iy s TYPE text(tokenizer=splitByNonAlpha)'));
  });
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('text index results match ClickHouse', { skip: !binary }, async () => {
  const queries = [...conditions, "startsWith(s,'alpha')", "endsWith(s,'beta')", "startsWith(s,'missing')"]
    .map((condition) => 'SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
  const reference = spawnSync(binary, ['local', '--multiquery', '--query',
    [...setup, ...queries.map((sql) => sql + ' FORMAT JSONEachRow')].join(';')], { encoding: 'utf8', timeout: 30000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  await withStore(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(...(await engine.execute(sql)).rows);
    assert.deepEqual(actual, expected);
  });
});

test('expression indexes and disabled pruning preserve text transformations', async () => {
  await withStore(async (engine) => {
    await engine.execute("CREATE TABLE t (id UInt32,s String,INDEX ix lower(s) TYPE text(" +
      "tokenizer=splitByString([',',';']),preprocessor=upper(lower(s)),postprocessor=lower(lower(s)))) " +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute("INSERT INTO t VALUES (1,'Red,Blue'),(2,'Green'),(3,'RED;Gold'),(4,'Black')");
    const select = (settings = '') => engine.execute("SELECT id FROM t WHERE hasAnyTokens(lower(s),'RED') ORDER BY id " + settings);
    assert.deepEqual((await select()).rows, [{ id: 1 }, { id: 3 }]);
    assert.deepEqual((await select('SETTINGS use_skip_indexes=0')).rows, [{ id: 1 }, { id: 3 }]);
    assert.equal((await engine.execute("SELECT id FROM t WHERE hasAnyTokens(lower(s),'missing')")).statistics.rowsRead, 0);
    assert.equal((await engine.execute("SELECT id FROM t WHERE hasAnyTokens(lower(s),'missing') SETTINGS use_skip_indexes=0")).statistics.rowsRead, 4);
    await assert.rejects(engine.execute("ALTER TABLE t ADD INDEX another lower( s ) TYPE text(tokenizer=splitByNonAlpha)"));
    await engine.execute('ALTER TABLE t RENAME COLUMN s TO label');
    assert.deepEqual((await engine.execute("SELECT id FROM t WHERE hasAnyTokens(lower(label),'RED') ORDER BY id")).rows,
      [{ id: 1 }, { id: 3 }]);
  });
});

test('text index transforms agree with ClickHouse for scalar and array needles', { skip: !binary }, async () => {
  const setup = [
    "CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(tokenizer=splitByNonAlpha," +
      "preprocessor=lower(s),postprocessor=if(s='the','',s))) ENGINE=MergeTree ORDER BY id",
    "INSERT INTO t VALUES (1,'Hello World the'),(2,'OTHER'),(3,'HELLO'),(4,'the world')",
  ];
  const queries = [
    "SELECT id,hasAnyTokens(s,'HELLO') AS a,hasAnyTokens(s,['HELLO']) AS b,hasAllTokens(s,'HELLO WORLD') AS c," +
      "hasAllTokens(s,['the','world']) AS d,hasToken(s,'HELLO') AS e,hasPhrase(s,'HELLO WORLD') AS f FROM t ORDER BY id",
    "SELECT id FROM t WHERE hasAnyTokens(s,'HELLO') ORDER BY id",
    "SELECT id FROM t WHERE hasAllTokens(s,['the','world']) ORDER BY id",
    "SELECT id FROM t WHERE hasPhrase(s,'HELLO WORLD') ORDER BY id SETTINGS use_skip_indexes=0",
  ];
  const reference = spawnSync(binary, ['local', '--multiquery', '--query',
    [...setup, ...queries.map((sql) => sql + ' FORMAT JSONEachRow')].join(';')], { encoding: 'utf8', timeout: 30000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  await withStore(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(...(await engine.execute(sql)).rows);
    assert.deepEqual(actual, expected);
  });
});

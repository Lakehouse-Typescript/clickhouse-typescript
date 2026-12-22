import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-text-like-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const quote = (value) => "'" + value.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "'";

test('text indexes prune LIKE using complete tokens and ngrams', async () => {
  await withStore(async (engine, root) => {
    for (const tokenizer of ['splitByNonAlpha', 'ngrams(3)']) {
      await engine.execute('CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(tokenizer=' + tokenizer +
        ')) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
      await engine.execute("INSERT INTO t VALUES (1,'alpha beta'),(2,'alpha gamma'),(3,'delta beta')," +
        "(4,'delta'),(5,'omega beta'),(6,'omega'),(7,'zeta'),(8,'zeta')");
      const select = (condition, settings = '') => engine.execute(
        'SELECT id FROM t WHERE ' + condition + ' ORDER BY id' + settings);
      for (const pattern of ['% beta%', '% beta', '%beta%', 'alpha%', '%missing%', '% missing %', '%a_a%', '%eta%']) {
        const condition = 's LIKE ' + quote(pattern);
        assert.deepEqual((await select(condition)).rows, (await select(condition, ' SETTINGS use_skip_indexes=0')).rows,
          tokenizer + ' ' + pattern);
      }
      assert.equal((await select("s LIKE '% missing %'")).statistics.rowsRead, 0);
      if (tokenizer === 'ngrams(3)') assert.equal((await select("s LIKE '%missing%'")).statistics.rowsRead, 0);
      const reopened = new MergeTreeStore(root);
      await reopened.open();
      assert.deepEqual((await new ClickHouseEngine(reopened).execute(
        "SELECT id FROM t WHERE s LIKE '% beta' ORDER BY id")).rows, [{ id: 1 }, { id: 3 }, { id: 5 }]);
      await engine.execute('DROP TABLE t');
    }
  });
});

test('LIKE pruning respects postprocessing, preprocessing and malformed UTF-8', async () => {
  await withStore(async (engine) => {
    await engine.execute("CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(" +
      "tokenizer=ngrams(2),postprocessor=lower(s))) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1");
    await engine.execute("INSERT INTO t VALUES (1,'AbCd'),(2,'Other')");
    await engine.execute("INSERT INTO t SELECT 3,unhex('f0616263')");
    const select = (pattern, settings = '') => engine.execute(
      'SELECT id FROM t WHERE s LIKE ' + quote(pattern) + ' ORDER BY id' + settings);
    for (const pattern of ['%AbC%', '%abc%', '%other%', '%missing%', '%_bc%']) {
      assert.deepEqual((await select(pattern)).rows, (await select(pattern, ' SETTINGS use_skip_indexes=0')).rows, pattern);
    }
    await engine.execute('DROP TABLE t');
    await engine.execute("CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE text(" +
      "tokenizer=ngrams(2),preprocessor=lower(s))) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1");
    await engine.execute("INSERT INTO t VALUES (1,'AbCd'),(2,'Other')");
    assert.deepEqual((await select('%AbC%')).rows, [{ id: 1 }]);
    assert.equal((await select('%missing%')).statistics.rowsRead, 0);
    assert.deepEqual((await select('%abc%')).rows, (await select('%abc%', ' SETTINGS use_skip_indexes=0')).rows);
  });
});

test('prefix and suffix pruning respects literal wildcards, Unicode and invalid UTF-8', async () => {
  await withStore(async (engine) => {
    const values = ['alpha beta', 'alpha gamma', 'delta beta', 'ab_cd', 'ab%cd', 'a\\b',
      '你好世界', '世界你好', 'éclair café', '😀hello😀', '', 'missing part'];
    const needles = ['', 'alpha', 'alpha ', ' beta', 'beta', 'ab_', 'ab%', '\\b', '你好', '世界',
      'éclair', 'café', '😀', 'missing ', ' absent', 'no-such-value'];
    for (const type of ['text(tokenizer=splitByNonAlpha)', 'text(tokenizer=ngrams(2),preprocessor=lower(s))',
      'text(tokenizer=ngrams(3),postprocessor=lower(s))', 'tokenbf_v1(1024,3,0)',
      'ngrambf_v1(2,1024,3,0)', 'sparse_grams(3,5,1024,3,0)']) {
      await engine.execute('CREATE TABLE t (id UInt32,s String,INDEX ix s TYPE ' + type +
        ') ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1');
      await engine.execute('INSERT INTO t VALUES ' + values.map((value, i) => '(' + i + ',' + quote(value) + ')').join(','));
      await engine.execute("INSERT INTO t SELECT 99,unhex('f0616263')");
      const select = (condition, settings = '') => engine.execute(
        'SELECT id FROM t WHERE ' + condition + ' ORDER BY id' + settings);
      for (const name of ['startsWith', 'endsWith']) {
        for (const needle of needles) {
          const condition = name + '(s,' + quote(needle) + ')';
          assert.deepEqual((await select(condition)).rows,
            (await select(condition, ' SETTINGS use_skip_indexes=0')).rows, type + ' ' + condition);
        }
      }
      if (type.includes('ngrams') || type.includes('ngrambf') || type.includes('sparse_grams')) {
        assert.ok((await select("startsWith(s,'no-such-value')")).statistics.rowsRead < values.length);
      }
      await engine.execute('DROP TABLE t');
    }
  });
});

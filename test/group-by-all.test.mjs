import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-group-all-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('GROUP BY ALL excludes constants and groups mixed expressions', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute('SELECT 1 AS k FROM numbers(3) GROUP BY ALL')).rows,
      [{ k: 1 }, { k: 1 }, { k: 1 }]);
    assert.deepEqual((await engine.execute('SELECT 1 AS k FROM numbers(0) GROUP BY ALL')).rows, []);
    assert.deepEqual((await engine.execute('SELECT 1 AS k,count() AS n FROM numbers(0) GROUP BY ALL')).rows,
      [{ k: 1, n: 0n }]);
    assert.deepEqual((await engine.execute('SELECT if(1 IN (1,2),2,3) AS k,count() AS n FROM numbers(0) GROUP BY ALL')).rows,
      [{ k: 2, n: 0n }]);
    assert.deepEqual((await engine.execute('SELECT number%2 AS k,grouping(k) AS g FROM numbers(3) GROUP BY ALL ORDER BY ALL')).rows,
      [{ k: 0, g: 0n }, { k: 1, g: 0n }]);
    await assert.rejects(engine.execute('SELECT grouping(number) AS g FROM numbers(3) GROUP BY ALL'), /GROUPING requires GROUP BY/);
    await assert.rejects(engine.execute('SELECT number%2 AS k,grouping(number%3) AS g FROM numbers(3) GROUP BY ALL'),
      /must be a grouping key/);
    await assert.rejects(engine.execute('EXPLAIN SYNTAX run_query_tree_passes=1 SELECT grouping(number) FROM numbers(3) GROUP BY ALL'),
      /GROUPING requires GROUP BY/);
    assert.deepEqual((await engine.execute('SELECT number%2 AS k,count()+number%3 AS n ' +
      'FROM numbers(6) GROUP BY ALL ORDER BY ALL')).rows,
    [{ k: 0, n: 1n }, { k: 0, n: 2n }, { k: 0, n: 3n },
      { k: 1, n: 1n }, { k: 1, n: 2n }, { k: 1, n: 3n }]);
    const random = await engine.execute('SELECT rand64() AS k,count() AS n FROM numbers(4) GROUP BY ALL');
    assert.equal(random.rows.length, 4);
    assert.ok(random.rows.every((row) => row.n === 1n));
    const constant = await engine.execute('SELECT randConstant() AS k,count() AS n FROM numbers(4) GROUP BY ALL');
    assert.equal(constant.rows.length, 1);
    assert.equal(constant.rows[0].n, 4n);
    const plan = await engine.execute('EXPLAIN PLAN SELECT number%2 AS k,count() AS n FROM numbers(4) GROUP BY ALL');
    assert.ok(plan.rows.some((row) => row.explain.includes('Keys: number % 2')));
  });
});

test('GROUP BY ALL results and analyzed syntax match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const selects = [
    '1 AS k', '1 AS k,count() AS n', '1 AS k,2 AS j,count() AS n',
    'number%3 AS k,count() AS n', 'number%3 AS k,number%2 AS j,count() AS n',
    'number%3 AS k,count()+number%2 AS n', 'number%3 AS k,count()*(number%2+1) AS n',
    'number%3 AS k,if(number%2=0,count(),0) AS n',
    'number%3 AS k,tuple(number%2,count()) AS n',
    'number%3 AS k,count() AS n,number%3+1 AS j', 'count() AS n',
    'number%3 AS k,grouping(k) AS g',
  ];
  await withEngine(async (engine) => {
    for (const select of selects) {
      const query = 'SELECT ' + select + ' FROM numbers(6) GROUP BY ALL ORDER BY ALL';
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
        ['local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '1',
          '--format', 'JSONEachRow', '--query', query],
        { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim() === '' ? [] : reference.stdout.trim().split('\n').map(JSON.parse);
      const actual = JSON.parse(JSON.stringify((await engine.execute(query)).rows,
        (_key, value) => typeof value === 'bigint' ? value.toString() : value));
      assert.deepEqual(actual, expected, query);
      for (const passes of [1, 26, 34, 38, 47]) {
        const sql = 'EXPLAIN SYNTAX run_query_tree_passes=1,query_tree_passes=' + passes + ' ' + query;
        const syntax = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
          ['local', '--max_threads', '1', '--format', 'JSONEachRow', '--query', sql],
          { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
        assert.equal(syntax.status, 0, syntax.stderr);
        assert.equal((await engine.execute(sql)).rows[0].explain, JSON.parse(syntax.stdout).explain, sql);
      }
    }
  });
});

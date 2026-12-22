import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-positions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const select = 'SELECT number%3 AS k,number%2 AS v FROM numbers(6)';

test('positions resolve against expanded SELECT expressions', async () => {
  await withEngine(async (engine) => {
    const ordered = await engine.execute(select + ' ORDER BY -1,1');
    assert.deepEqual(ordered.rows, [
      { k: 0, v: 0 }, { k: 1, v: 0 }, { k: 2, v: 0 },
      { k: 0, v: 1 }, { k: 1, v: 1 }, { k: 2, v: 1 },
    ]);
    const grouped = await engine.execute('SELECT number%3 AS k,count() AS n FROM numbers(5) GROUP BY -2 ORDER BY 1');
    assert.deepEqual(grouped.rows, [{ k: 0, n: 2n }, { k: 1, n: 2n }, { k: 2, n: 1n }]);
    assert.deepEqual((await engine.execute(select + ' ORDER BY 1,2 LIMIT 1 BY 2')).rows,
      [{ k: 0, v: 0 }, { k: 0, v: 1 }]);
    await assert.rejects(engine.execute(select + ' ORDER BY 0'), /out of bounds/);
    await assert.rejects(engine.execute(select + ' ORDER BY -3'), /out of bounds/);
    await assert.rejects(engine.execute('SELECT number%3 AS k,count() AS n FROM numbers(5) GROUP BY 2'), /GROUP BY/);
  });
});

test('ORDER BY ALL expands the projection and settings control both forms', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(select + ' ORDER BY ALL DESC')).rows, [
      { k: 2, v: 1 }, { k: 2, v: 0 }, { k: 1, v: 1 },
      { k: 1, v: 0 }, { k: 0, v: 1 }, { k: 0, v: 0 },
    ]);
    assert.deepEqual((await engine.execute('SELECT number%3 AS k FROM numbers(5) ORDER BY 1 DESC ' +
      'SETTINGS enable_positional_arguments=0')).rows, [{ k: 0 }, { k: 1 }, { k: 2 }, { k: 0 }, { k: 1 }]);
    await assert.rejects(engine.execute(select + ' ORDER BY ALL SETTINGS enable_order_by_all=0'), /ALL/);
    await assert.rejects(engine.execute(select + ' ORDER BY ALL WITH FILL'), /WITH FILL/);
  });
});

test('positional and ALL forms match ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = [
    select + ' ORDER BY 1,2',
    select + ' ORDER BY -1,1',
    select + ' ORDER BY ALL DESC',
    select + ' ORDER BY 1,2 LIMIT 1 BY 1',
    select + ' ORDER BY 1,2 LIMIT 1 BY -1',
    'SELECT number%3 AS k,count() AS n FROM numbers(5) GROUP BY -2 ORDER BY -1,1',
    'SELECT number%3 AS k,count() AS n FROM numbers(5) GROUP BY GROUPING SETS ((1),()) ORDER BY 1,2',
    'SELECT number%3 AS k FROM numbers(5) ORDER BY 1.0 DESC',
    'SELECT number%3 AS k FROM numbers(5) ORDER BY 1 DESC SETTINGS enable_positional_arguments=0',
    'SELECT * FROM (SELECT number%3 AS k,number%2 AS v FROM numbers(6)) ORDER BY ALL',
  ];
  await withEngine(async (engine) => {
    for (const sql of queries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
        ['local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '1',
          '--format', 'JSONEachRow', '--query', sql],
        { encoding: 'utf8', env: { ...process.env, TMPDIR: tmpdir() }, timeout: 60000 });
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim() === '' ? [] : reference.stdout.trim().split('\n').map(JSON.parse);
      const actual = JSON.parse(JSON.stringify((await engine.execute(sql)).rows,
        (_key, value) => typeof value === 'bigint' ? value.toString() : value));
      assert.deepEqual(actual, expected, sql);
    }
  });
});

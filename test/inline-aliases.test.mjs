import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-inline-alias-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    try { await run(engine); }
    finally { await engine.closeReplication(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const queries = [
  'SELECT x,plus(1 AS x,2) AS z',
  'SELECT plus(1 AS x,2),x',
  'SELECT [1 AS x,2],(1 AS y,2),plus(1 AS z,2),x,y,z',
  "SELECT concat('a' AS x,'b'),x",
  'SELECT (1 AS x) AS y,y',
  'SELECT plus(x AS x,1) AS v FROM (SELECT 9 AS x)',
  'SELECT arrayMap(x->x+1,[1,2] AS x) AS z,x',
  'WITH plus(1 AS x,2) AS z SELECT x,z',
  "SELECT arrayFilter((i,x)->x LIKE '%World%',arrayEnumerate(arr),['Hello','abc World'] AS arr) AS res,arr",
  'SELECT plus(1 AS x,2) AS z,plus(1 AS x,3) AS w,x',
  'SELECT (SELECT plus(1 AS x,2)) AS z',
];

test('inline aliases resolve across a SELECT and respect nested scopes', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(queries[0])).rows, [{ x: 1, z: 3 }]);
    assert.deepEqual((await engine.execute(queries[8])).rows, [{ res: [2], arr: ['Hello', 'abc World'] }]);
    assert.deepEqual((await engine.execute(queries[7])).rows, [{ x: 1, z: 3 }]);
    await assert.rejects(engine.execute('SELECT plus(1 AS x,2),plus(3 AS x,4),x'), /Multiple expressions/);
    await assert.rejects(engine.execute('WITH 7 AS x SELECT plus(1 AS x,2)'), /Multiple expressions/);
    await assert.rejects(engine.execute('SELECT (SELECT plus(1 AS x,2)) AS z,x'));
    await assert.rejects(engine.execute('SELECT (1 AS x) AS y,x'));
    await assert.rejects(engine.execute('SELECT plus((1 AS x) AS y,2),x,y'));
    await assert.rejects(engine.execute('SELECT plus(1 AS x,2),x AS x'), /Multiple expressions/);
  });
});

test('inline aliases match ClickHouse results and column names', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const sql of queries) {
      const native = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--query', sql + ' FORMAT RowBinaryWithNamesAndTypes'], { timeout: 60_000 });
      assert.ifError(native.error);
      assert.equal(native.status, 0, native.stderr.toString());
      const result = await engine.execute(sql, { nativeOutput: true });
      assert.deepEqual(encodeRowBinary(result, 'RowBinaryWithNamesAndTypes'), native.stdout, sql);
    }
  });
});

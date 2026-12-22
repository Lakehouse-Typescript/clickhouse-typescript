import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const invalid = [
  "SELECT 1 LIKE 'x'",
  "SELECT 'x' LIKE 1",
  "SELECT 1 NOT ILIKE 'x'",
  "SELECT number FROM numbers(0) WHERE number LIKE 'x'",
  "SELECT 1 AS n WHERE n LIKE 'x'",
  "SELECT 'a' LIKE CAST('a' AS FixedString(1))",
  "SELECT CAST(NULL AS Nullable(UInt8)) LIKE 'x'",
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-like-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('LIKE validates argument types before reading rows', async () => {
  await withEngine(async (engine) => {
    for (const sql of invalid) {
      await assert.rejects(engine.execute(sql), /Illegal type .* argument of function/);
      await assert.rejects(engine.execute('EXPLAIN SYNTAX run_query_tree_passes=1 ' + sql), /Illegal type .* argument of function/);
    }
    assert.deepEqual((await engine.execute("SELECT 'abc' LIKE 'a%' AS a,1 LIKE NULL AS b," +
      "toLowCardinality('abc') ILIKE 'A%' AS c")).rows, [{ a: 1, b: null, c: 1 }]);
  });
});

test('LIKE rejects the same types as ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, () => {
  for (const sql of invalid) {
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY,
      ['local', '--max_threads', '1', '--query', sql],
      { encoding: 'utf8', timeout: 60000 });
    assert.notEqual(reference.status, 0, sql);
    assert.match(reference.stderr, /ILLEGAL_TYPE_OF_ARGUMENT/, sql);
  }
});

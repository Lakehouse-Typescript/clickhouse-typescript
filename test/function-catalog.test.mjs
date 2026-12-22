import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const query = "SELECT name,is_aggregate,case_insensitive,alias_to,origin,syntax,deterministic,higher_order " +
  "FROM system.functions WHERE name IN ('abs','sum','plus','arrayMap','JSONAllPaths','toUInt8','rank','count') ORDER BY name";
const columns = "SELECT name,type FROM system.columns WHERE database='system' AND table='functions' ORDER BY position";

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-function-catalog-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('system.functions exposes supported scalar, aggregate and window metadata', async () => {
  await withEngine(async (engine) => {
    const rows = (await engine.execute(query)).rows;
    assert.deepEqual(rows.map((row) => row.name), ['JSONAllPaths', 'abs', 'arrayMap', 'count', 'plus', 'rank', 'sum', 'toUInt8']);
    assert.equal(rows.find((row) => row.name === 'sum').is_aggregate, 1);
    assert.equal(rows.find((row) => row.name === 'plus').syntax, 'plus(x, y)');
    assert.equal(rows.find((row) => row.name === 'abs').origin, 'System');
    assert.equal((await engine.execute(columns)).rows.length, 16);
    const count = (await engine.execute('SELECT count() AS n FROM system.functions')).rows[0].n;
    assert.ok(count > 500n);
  });
});

test('function catalog metadata agrees with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    for (const sql of [query, columns]) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow'], {
        encoding: 'utf8', timeout: 60_000,
      });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual((await engine.execute(sql)).rows, expected);
    }
  });
});

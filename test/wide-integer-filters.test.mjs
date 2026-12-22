import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState, ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';

const queries = [
  'SELECT toString(number) AS n FROM numbers(5) WHERE toUInt64(number%2) ORDER BY number',
  'SELECT toString(number) AS n FROM numbers(5) WHERE toInt64(number)-2 ORDER BY number',
  'SELECT toString(number) AS n FROM numbers(5) WHERE toFloat64(number%2) ORDER BY number',
  'SELECT count() AS n FROM numbers(5) HAVING toUInt64(0)',
  'SELECT and(toUInt64(0),toUInt64(1)) AS a,or(toInt64(0),toInt64(1)) AS b,not(toUInt64(0)) AS c',
];

test('zero wide integers are false in filters and aggregate conditions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-wide-filters-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    assert.deepEqual((await engine.execute(queries[0])).rows, [{ n: '1' }, { n: '3' }]);
    assert.deepEqual((await engine.execute(queries[1])).rows, [{ n: '0' }, { n: '1' }, { n: '3' }, { n: '4' }]);
    assert.deepEqual((await engine.execute(queries[2])).rows, [{ n: '1' }, { n: '3' }]);
    assert.deepEqual((await engine.execute(queries[3])).rows, []);
    const type = aggregateFunctionDataType('sumIf', ['UInt64', 'UInt8']);
    const state = aggregateFunctionStateForRows(type, [[2n, 0n], [3n, 1n]]);
    assert.equal(finalizeAggregateFunctionState(type, state), 3n);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('wide integer filters agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-wide-reference-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    for (const sql of queries) {
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--query', sql + ' FORMAT JSONEachRow',
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const rows = reference.stdout.trim() ? reference.stdout.trim().split('\n').map((line) => JSON.parse(line)) : [];
      assert.deepEqual((await engine.execute(sql)).rows, rows, sql);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

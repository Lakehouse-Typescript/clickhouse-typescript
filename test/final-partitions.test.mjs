import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const cases = [
  ['SummingMergeTree', 'id UInt8,p UInt8,v Int32', '(1,2,3),(1,1,2)', 'id,v'],
  ['ReplacingMergeTree(v)', 'id UInt8,p UInt8,v Int32', '(1,2,3),(1,1,2)', 'id,v'],
  ['AggregatingMergeTree', 'id UInt8,p UInt8,v SimpleAggregateFunction(sum,Int64)', '(1,2,3),(1,1,2)', 'id,v'],
  ['CollapsingMergeTree(sign)', 'id UInt8,p UInt8,sign Int8,v Int32', '(1,1,1,2),(1,2,-1,2)', 'id,sign,v'],
  ['VersionedCollapsingMergeTree(sign,ver)', 'id UInt8,p UInt8,sign Int8,ver UInt8,v Int32',
    '(1,1,1,1,2),(1,2,-1,1,2)', 'id,sign,ver,v'],
  ['CoalescingMergeTree', 'id UInt8,p UInt8,v Nullable(Int32)', '(1,1,NULL),(1,2,5)', 'id,v'],
];

function setup([engine, schema, values]) {
  return [
    'SET optimize_on_insert=0',
    'CREATE TABLE t (' + schema + ') ENGINE=' + engine + ' PARTITION BY p ORDER BY id',
    'INSERT INTO t VALUES ' + values,
  ];
}

function select(columns, separate) {
  return 'SELECT ' + columns + ' FROM t FINAL ORDER BY id SETTINGS do_not_merge_across_partitions_select_final=' + separate;
}

function sorted(rows) {
  return rows.map((row) => Object.fromEntries(Object.entries(row)
    .map(([name, value]) => [name, typeof value === 'bigint' ? Number(value) : value])))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

async function runLocal(fixture) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-final-partitions-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const sessionSettings = new Map();
    for (const statement of setup(fixture)) await engine.execute(statement, { sessionSettings });
    const results = [];
    for (const separate of [0, 1]) {
      results.push(sorted((await engine.execute(select(fixture[3], separate), { sessionSettings })).rows));
    }
    return results;
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('FINAL merges matching keys across partitions by default and can keep them separate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-final-settings-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    for (const sql of setup(cases[0])) await engine.execute(sql);
    assert.deepEqual((await engine.execute('SELECT id,v FROM t FINAL')).rows, [{ id: 1, v: 5 }]);
    assert.deepEqual(sorted((await engine.execute(select('id,v', 1))).rows), [{ id: 1, v: 2 }, { id: 1, v: 3 }]);
    const sessionSettings = new Map();
    await engine.execute('SET do_not_merge_across_partitions_select_final=1', { sessionSettings });
    assert.deepEqual(sorted((await engine.execute('SELECT id,v FROM t FINAL', { sessionSettings })).rows),
      [{ id: 1, v: 2 }, { id: 1, v: 3 }]);
    const joined = 'SELECT t.id AS id,t.v AS v FROM t FINAL AS t INNER JOIN (SELECT 1 AS id) AS k ON t.id=k.id';
    assert.deepEqual(sorted((await engine.execute(joined, { sessionSettings })).rows), [{ id: 1, v: 2 }, { id: 1, v: 3 }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('FINAL partition behavior agrees with ClickHouse for merging engines', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  for (const fixture of cases) {
    const sql = [...setup(fixture), ...[0, 1].flatMap((separate) => [
      'SELECT ' + separate + ' AS __phase FORMAT JSONEachRow', select(fixture[3], separate) + ' FORMAT JSONEachRow',
    ])].join('; ');
    const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
      'local', '--max_threads', '2', '--multiquery', '--query', sql,
    ], { encoding: 'utf8', timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr);
    const expected = [[], []];
    let phase = -1;
    for (const line of reference.stdout.trim().split('\n')) {
      const row = JSON.parse(line);
      if (row.__phase !== undefined) phase = row.__phase;
      else expected[phase].push(row);
    }
    assert.deepEqual(await runLocal(fixture), expected.map(sorted), fixture[0]);
  }
});

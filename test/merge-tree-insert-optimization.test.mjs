import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const cases = [
  {
    schema: 'id UInt8, v Int32, tag String', engine: 'SummingMergeTree', columns: 'id,v,tag',
    inserts: ["(1,3,'a'),(1,-3,'b'),(2,0,'c'),(3,4,'d')", "(3,-4,'e'),(4,1,'f')"],
  },
  {
    schema: 'id UInt8, v Nullable(Int32)', engine: 'SummingMergeTree(v)', columns: 'id,v',
    inserts: ['(1,NULL),(2,0),(3,1),(3,-1),(4,NULL),(4,5)'],
  },
  {
    schema: 'id UInt8, v Int32, s SimpleAggregateFunction(min,Int32)', engine: 'SummingMergeTree((v,s))',
    columns: 'id,v,s', inserts: ['(1,0,0),(2,0,1),(3,2,4),(3,-2,1)'],
  },
  {
    schema: 'id UInt8, v Int32, s SimpleAggregateFunction(min,Int32)', engine: 'SummingMergeTree(v)',
    columns: 'id,v,s', inserts: ['(1,0,0),(2,0,1),(3,2,4),(3,-2,1)'],
  },
  {
    schema: 'id UInt8, p UInt8, v Int32', engine: 'SummingMergeTree', partition: 'PARTITION BY p',
    columns: 'id,p,v', inserts: ['(1,3,1),(1,3,2),(2,4,0)'], order: 'p,id,v',
  },
  {
    schema: 'id UInt8, v Int32', engine: 'ReplacingMergeTree(v)', columns: 'id,v',
    inserts: ['(1,1),(1,2),(2,3)'],
  },
  {
    schema: 'id UInt8, sign Int8, v Int32', engine: 'CollapsingMergeTree(sign)', columns: 'id,sign,v',
    inserts: ['(1,1,10),(1,-1,10),(2,1,20)'], order: 'id,sign,v',
  },
  {
    schema: 'id UInt8, sign Int8, ver UInt8, v Int32', engine: 'VersionedCollapsingMergeTree(sign,ver)',
    columns: 'id,sign,ver,v', inserts: ['(1,1,1,10),(1,-1,1,10),(2,1,2,20)'], order: 'id,ver,sign,v',
  },
  {
    schema: 'id UInt8, a Nullable(Int32), b Nullable(Int32)', engine: 'CoalescingMergeTree', columns: 'id,a,b',
    inserts: ['(1,5,NULL),(1,NULL,7),(2,4,NULL)'], order: 'id,a,b',
  },
  {
    schema: 'id UInt8, v SimpleAggregateFunction(sum,Int64)', engine: 'AggregatingMergeTree', columns: 'id,v',
    inserts: ['(1,1),(1,2),(2,3)'],
  },
];

function statements(fixture, optimize) {
  const select = 'SELECT ' + fixture.columns + ' FROM t';
  const order = ' ORDER BY ' + (fixture.order ?? 'id,v');
  return [
    'SET optimize_on_insert=' + optimize,
    'CREATE TABLE t (' + fixture.schema + ') ENGINE=' + fixture.engine + ' ' + (fixture.partition ?? '') + ' ORDER BY id',
    ...fixture.inserts.map((values) => 'INSERT INTO t VALUES ' + values),
    select + order,
    select + ' FINAL' + order,
    'OPTIMIZE TABLE t FINAL',
    select + order,
  ];
}

async function runLocal(fixture, optimize) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-insert-opt-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const sessionSettings = new Map();
    const results = [];
    for (const sql of statements(fixture, optimize)) {
      const result = await engine.execute(sql, { sessionSettings });
      if (sql.startsWith('SELECT')) {
        results.push(result.rows.map((row) => Object.fromEntries(Object.entries(row)
          .map(([name, value]) => [name, typeof value === 'bigint' ? Number(value) : value]))));
      }
    }
    return results;
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('insert optimization and merges remove zero sums while FINAL retains them', async () => {
  const optimized = await runLocal(cases[0], 1);
  assert.deepEqual(optimized[0].map(({ id, v }) => [id, v]), [[3, -4], [3, 4], [4, 1]]);
  assert.deepEqual(optimized[1].map(({ id, v }) => [id, v]), [[3, 0], [4, 1]]);
  assert.deepEqual(optimized[2].map(({ id, v }) => [id, v]), [[4, 1]]);
  const unoptimized = await runLocal(cases[0], 0);
  assert.equal(unoptimized[0].length, 6);
  assert.deepEqual(unoptimized[1].map(({ id, v }) => [id, v]), [[1, 0], [2, 0], [3, 0], [4, 1]]);
  assert.deepEqual(unoptimized[2].map(({ id, v }) => [id, v]), [[4, 1]]);
});

test('an empty optimized insert still feeds materialized views', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-empty-insert-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE t (id UInt8,v Int32) ENGINE=SummingMergeTree ORDER BY id ' +
      'SETTINGS non_replicated_deduplication_window=100');
    await engine.execute('CREATE TABLE dst (n UInt64) ENGINE=MergeTree ORDER BY tuple()');
    await engine.execute('CREATE MATERIALIZED VIEW mv TO dst AS SELECT count() AS n FROM t');
    await engine.execute('INSERT INTO t VALUES (1,0)');
    assert.deepEqual((await engine.execute('SELECT * FROM t')).rows, []);
    assert.deepEqual((await engine.execute('SELECT * FROM dst')).rows, [{ n: 1n }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('insert optimization agrees with ClickHouse for merging engines', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  for (const fixture of cases) {
    for (const optimize of [0, 1]) {
      let phase = 0;
      const sql = statements(fixture, optimize).flatMap((statement) => statement.startsWith('SELECT')
        ? ['SELECT ' + phase++ + ' AS __phase FORMAT JSONEachRow', statement + ' FORMAT JSONEachRow'] : [statement]).join('; ');
      const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
        'local', '--max_threads', '2', '--multiquery', '--query', sql,
      ], { encoding: 'utf8', timeout: 60_000 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr);
      const snapshots = [[], [], []];
      const rows = reference.stdout.trim() === '' ? [] : reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
      let index = -1;
      for (const row of rows) {
        if (row.__phase !== undefined) index = row.__phase;
        else snapshots[index].push(row);
      }
      assert.deepEqual(await runLocal(fixture, optimize), snapshots, fixture.engine + ' ' + optimize);
    }
  }
});

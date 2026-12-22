import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-virtual-columns-'));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  try {
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const setup = [
  'CREATE TABLE t (id UInt64, p UInt8, v String) ENGINE=MergeTree PARTITION BY p ORDER BY id ' +
    'SETTINGS index_granularity=2',
  "INSERT INTO t VALUES (5,1,'e'),(1,1,'a'),(3,1,'c'),(2,1,'b'),(4,1,'d'),(6,2,'f')",
];
const queries = [
  'SELECT id,_part,_part_offset,_part_granule_offset,_part_index,_part_starting_offset,' +
    '_part_data_version,_partition_id,_partition_value,toTypeName(_partition_value) AS type,' +
    'toString(_part_uuid) AS uuid,_database,_table,_disk_name FROM t ORDER BY id',
  "SELECT id,_part_offset FROM t PREWHERE _partition_id='1' AND _part_offset>=2 ORDER BY id",
  "SELECT id,_part_offset FROM t WHERE _part_index=0 AND _part_granule_offset=1 ORDER BY id",
  'SELECT toTypeName(_part) AS a,toTypeName(_partition_id) AS b,toTypeName(_part_offset) AS c,' +
    'toTypeName(_database) AS d FROM t LIMIT 1',
  'SELECT a.id,a._partition_id AS p,b._part_offset AS pos FROM t AS a ' +
    'INNER JOIN t AS b ON a.id=b.id WHERE a._part_offset>=1 ORDER BY a.id',
];

function jsonNumbers(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item));
}

test('part virtual columns track physical rows through filters, joins, and reopening', async () => {
  await withEngine(async (engine, root) => {
    for (const sql of setup) await engine.execute(sql);
    const rows = jsonNumbers((await engine.execute(queries[0])).rows);
    assert.deepEqual(rows.map((row) => row._part_offset), [0, 1, 2, 3, 4, 0]);
    assert.deepEqual(rows.map((row) => row._part_granule_offset), [0, 0, 1, 1, 2, 0]);
    assert.deepEqual(rows.map((row) => row._partition_value), [[1], [1], [1], [1], [1], [2]]);
    assert.ok(rows.every((row) => row.type === 'Tuple(UInt8)' && row._database === 'default' &&
      row._table === 't' && row._disk_name === 'default' &&
      row.uuid === '00000000-0000-0000-0000-000000000000'));
    const parts = (await engine.execute(
      "SELECT name,partition_id FROM system.parts WHERE table='t' AND active=1",
    )).rows;
    assert.ok(rows.every((row) => parts.some((part) => part.name === row._part &&
      part.partition_id === row._partition_id)));
    assert.deepEqual((await engine.execute('SELECT * FROM t LIMIT 1')).columns, ['id', 'p', 'v']);
    assert.deepEqual(jsonNumbers((await engine.execute(queries[1])).rows).map((row) => row.id), [3, 4, 5]);
    assert.deepEqual(jsonNumbers((await engine.execute(queries[4])).rows).map((row) => row.id), [2, 3, 4, 5]);
    assert.equal((await engine.execute(
      'SELECT count() AS n FROM t AS a INNER JOIN t AS b ON a._part=b._part',
    )).rows[0].n, 26n);
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    assert.deepEqual(jsonNumbers((await new ClickHouseEngine(reopened).execute(queries[0])).rows), rows);
  });
});

test('partition values retain expression types and physical column names take precedence', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date, s String) ENGINE=MergeTree ' +
      'PARTITION BY (toYYYYMM(d),lower(s)) ORDER BY id');
    await engine.execute("INSERT INTO t VALUES (1,'2025-01-03','Hello')");
    assert.deepEqual(jsonNumbers((await engine.execute(
      'SELECT _partition_value AS p,toTypeName(_partition_value) AS t FROM t',
    )).rows), [{ p: [202501, 'hello'], t: 'Tuple(UInt32, String)' }]);
    await engine.execute('CREATE TABLE shadow (id UInt64, _part String, _database String) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO shadow VALUES (1,'user','custom')");
    assert.deepEqual((await engine.execute('SELECT _part,_database,toTypeName(_part) AS t FROM shadow')).rows,
      [{ _part: 'user', _database: 'custom', t: 'String' }]);
    await engine.execute('CREATE TABLE mem (id UInt64) ENGINE=Memory');
    await engine.execute('INSERT INTO mem VALUES (1)');
    assert.deepEqual((await engine.execute('SELECT _database AS db,_table AS tbl FROM mem')).rows,
      [{ db: 'default', tbl: 'mem' }]);
    await assert.rejects(engine.execute('SELECT _part FROM mem'), /Unknown/);
    await engine.execute('CREATE TABLE plain (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO plain VALUES (1)');
    assert.deepEqual((await engine.execute('SELECT _partition_id AS p FROM plain')).rows, [{ p: 'all' }]);
    await assert.rejects(engine.execute('SELECT _partition_value FROM plain'), /Unknown/);
  });
});

test('FINAL retains the winning row part metadata', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, p UInt8, v UInt64) ENGINE=ReplacingMergeTree ' +
      'PARTITION BY p ORDER BY id');
    await engine.execute('INSERT INTO t VALUES (1,1,10),(2,1,20)');
    await engine.execute('INSERT INTO t VALUES (1,1,30)');
    const rows = jsonNumbers((await engine.execute(
      'SELECT id,v,_part,_part_offset,_partition_id,_partition_value FROM t FINAL ORDER BY id',
    )).rows);
    assert.deepEqual(rows.map(({ id, v, _part_offset, _partition_id, _partition_value }) =>
      ({ id, v, _part_offset, _partition_id, _partition_value })), [
      { id: 1, v: 30, _part_offset: 0, _partition_id: '1', _partition_value: [1] },
      { id: 2, v: 20, _part_offset: 1, _partition_id: '1', _partition_value: [1] },
    ]);
    assert.notEqual(rows[0]._part, rows[1]._part);
  });
});

test('mutations share a data version and advance the next block number', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, p UInt8, v UInt64) ENGINE=MergeTree PARTITION BY p ORDER BY id');
    await engine.execute('INSERT INTO t VALUES (1,1,10),(2,2,20)');
    await engine.execute('ALTER TABLE t UPDATE v=v+1 WHERE 1 SETTINGS mutations_sync=1');
    await engine.execute('INSERT INTO t VALUES (3,1,30)');
    assert.deepEqual(jsonNumbers((await engine.execute(
      'SELECT id,_part_data_version AS version FROM t ORDER BY id',
    )).rows), [{ id: 1, version: 3 }, { id: 2, version: 3 }, { id: 3, version: 4 }]);
    const parts = jsonNumbers((await engine.execute(
      "SELECT name,data_version FROM system.parts WHERE table='t' AND active=1",
    )).rows);
    assert.ok(parts.every((part) => part.name.includes('_') && part.data_version >= 3));
  });
});

test('part virtual columns agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '0', '--multiquery',
    '--query', [...setup, ...queries.map((sql) => sql + ' FORMAT JSONEachRow')].join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(...jsonNumbers((await engine.execute(sql)).rows));
    assert.deepEqual(actual, expected);
  });
});

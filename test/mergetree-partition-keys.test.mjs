import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const schema = "id UInt64, tag String, ts DateTime('UTC'), d Date32, flag Bool, ip IPv4, " +
  'uuid UUID, pair Tuple(UInt8,String), items Array(UInt8), attrs Map(String,UInt8), amount Decimal64(2)';
const values = "(1,'Hello','2025-01-03 00:00:00','1960-01-03',true,'127.0.0.1'," +
  "'00000000-0000-0000-0000-000000000001',(1,'a'),[1,2],map('x',2),1.23)," +
  "(2,'World','2025-02-03 00:00:00','1961-01-03',false,'127.0.0.2'," +
  "'00000000-0000-0000-0000-000000000002',(2,'b'),[2,3],map('y',3),2.34)";
const keys = [
  'tag', 'lower(tag)', '(toYYYYMM(ts), lower(tag))', 'tuple(tag, id)', 'tuple(tag)',
  'pair', 'items', 'attrs', '(flag, ip)', '(d, tag)', 'uuid', 'amount', 'tuple()',
  'toDate(d)', 'toYYYYMM(d)', 'toDate(ts)', '(uuid, tag)', 'id % 2', 'toString(id)',
];
const setup = keys.flatMap((key, index) => [
  'CREATE TABLE p' + index + ' (' + schema + ') ENGINE=MergeTree PARTITION BY ' + key + ' ORDER BY id',
  'INSERT INTO p' + index + ' VALUES ' + values,
]);
const parts = "SELECT table,partition,partition_id FROM system.parts WHERE active=1 AND table LIKE 'p%' " +
  'ORDER BY table,partition_id';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-partition-keys-'));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  try {
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('partition expressions group rows and preserve ClickHouse partition IDs', async () => {
  await withEngine(async (engine, root) => {
    for (const sql of setup) await engine.execute(sql);
    const rows = (await engine.execute(parts)).rows;
    assert.deepEqual(rows.filter((row) => row.table === 'p1'), [
      { table: 'p1', partition: 'hello', partition_id: '21818ffeee1ae033898614f81c7c3c75' },
      { table: 'p1', partition: 'world', partition_id: '0146385a02479f75198e80479d1bc50b' },
    ].sort((a, b) => a.partition_id.localeCompare(b.partition_id)));
    assert.deepEqual(rows.filter((row) => row.table === 'p12'), [
      { table: 'p12', partition: 'tuple()', partition_id: 'all' },
    ]);
    const columns = (await engine.execute(
      "SELECT name,is_in_partition_key FROM system.columns WHERE table='p2' ORDER BY position",
    )).rows;
    assert.deepEqual(columns.filter((row) => row.is_in_partition_key === 1).map((row) => row.name), ['tag', 'ts']);
    const ddl = (await engine.execute('SHOW CREATE TABLE p2')).rows[0].statement;
    assert.match(ddl, /PARTITION BY \(toYYYYMM\(ts\), lower\(tag\)\)/);
    assert.doesNotMatch(ddl, /__ch_key_expr/);
    await assert.rejects(engine.execute('ALTER TABLE p2 RENAME COLUMN tag TO label'), /ALTER RENAME key tag column/);
    await assert.rejects(engine.execute('ALTER TABLE p2 DROP COLUMN ts'), /ALTER DROP key ts column/);
    await assert.rejects(engine.execute('ALTER TABLE p2 MODIFY COLUMN tag UInt64'), /key column/);
    await assert.rejects(engine.execute("ALTER TABLE p2 UPDATE tag='x' WHERE id=1"), /key column/);
    await engine.execute("ALTER TABLE p2 DROP PARTITION (202501,'hello')");
    await engine.execute("ALTER TABLE p1 DROP PARTITION ID '0146385a02479f75198e80479d1bc50b'");
    await engine.execute("ALTER TABLE p4 DROP PARTITION 'Hello'");
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    const second = new ClickHouseEngine(reopened);
    assert.deepEqual((await second.execute('SELECT id FROM p2 ORDER BY id')).rows, [{ id: 2n }]);
    assert.deepEqual((await second.execute('SELECT id FROM p1 ORDER BY id')).rows, [{ id: 1n }]);
    assert.deepEqual((await second.execute('SELECT id FROM p4 ORDER BY id')).rows, [{ id: 2n }]);
    await second.execute("ALTER TABLE p12 DROP PARTITION ID 'all'");
    assert.equal((await second.execute('SELECT count() AS n FROM p12')).rows[0].n, 0n);
  });
});

test('partition key types and IDs agree with ClickHouse', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--multiquery', '--query',
    [...setup, parts + ' FORMAT JSONEachRow'].join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    assert.deepEqual((await engine.execute(parts)).rows, expected);
  });
});

test('partition keys reject constants, volatile expressions, and floating point fields', async () => {
  await withEngine(async (engine) => {
    for (const key of ['1', '(id, 1)', 'rand()', 'toFloat64(id)', '(id, toFloat64(id))']) {
      await assert.rejects(engine.execute(
        'CREATE TABLE bad (id UInt64) ENGINE=MergeTree PARTITION BY ' + key + ' ORDER BY id',
      ), undefined, key);
    }
    await assert.rejects(engine.execute(
      'CREATE TABLE bad (id UInt64, p Nullable(UInt32)) ENGINE=MergeTree PARTITION BY p ORDER BY id',
    ), /Nullable/);
  });
});

test('partition and sorting keys share equivalent expressions', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, tag String) ENGINE=MergeTree ' +
      'PARTITION BY LOWER(tag) ORDER BY (lower(tag), id)');
    await engine.execute("INSERT INTO t VALUES (1,'Hello'),(2,'HELLO'),(3,'World')");
    assert.deepEqual((await engine.execute(
      "SELECT partition,rows FROM system.parts WHERE table='t' AND active=1 ORDER BY partition",
    )).rows, [{ partition: 'hello', rows: 2n }, { partition: 'world', rows: 1n }]);
    await engine.execute("ALTER TABLE t DROP PARTITION 'hello'");
    assert.deepEqual((await engine.execute('SELECT id FROM t')).rows, [{ id: 3n }]);
    await engine.execute('CREATE TABLE plain (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO plain VALUES (1)');
    await engine.execute('ALTER TABLE plain DROP PARTITION tuple()');
    assert.equal((await engine.execute('SELECT count() AS n FROM plain')).rows[0].n, 0n);
  });
});

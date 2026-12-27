import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-generate-random-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try { await run(engine, store, root); }
  finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function reference(sql, setup = []) {
  // Keep the infinite generator on the probe side. Building a hash table from it never finishes.
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--query_plan_join_swap_table=false', '--multiquery', '-q',
    [...setup, sql].join('; ') + ' FORMAT JSONEachRow'], {
    encoding: 'utf8', timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('generateRandom is reproducible across blocks and projections', async () => {
  await withEngine(async (engine) => {
    const sql = "SELECT y, x FROM generateRandom('x UInt8, y String', 1, 4, 2) LIMIT 12 SETTINGS max_block_size=2";
    const first = await engine.execute(sql);
    assert.equal(first.rows.length, 12);
    assert.deepEqual(first, await engine.execute(sql));
    assert.notDeepEqual(first.rows, (await engine.execute(sql.replace(', 1, 4, 2', ', 2, 4, 2'))).rows);
    const nested = await engine.execute("SELECT * FROM generateRandom('a Nested(x UInt8, y String)', 1, 4, 2) LIMIT 5");
    assert.equal(nested.rows[0]['a.x'].length, 1);
    for (const row of nested.rows) assert.equal(row['a.x'].length, row['a.y'].length);
    const nulls = await engine.execute("SELECT * FROM generateRandom('x Nullable(UInt8)', 1, SETTINGS null_ratio=1) LIMIT 4");
    assert.deepEqual(nulls.rows, Array.from({ length: 4 }, () => ({ x: null })));
    const filtered = await engine.execute(
      "SELECT x FROM generateRandom('x UInt8', 1) WHERE x > 200 LIMIT 5 SETTINGS max_block_size=8");
    assert.equal(filtered.rows.length, 5);
    assert.ok(filtered.rows.every(({ x }) => x > 200));
    assert.deepEqual((await engine.execute(
      "SELECT _table, _database FROM generateRandom('x UInt8', 1) LIMIT 1")).rows,
    [{ _table: 'generateRandom', _database: '_table_function' }]);
    const joined = await engine.execute(
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) AS r INNER JOIN numbers(256) AS n ON r.x=n.number LIMIT 5");
    assert.equal(joined.rows.length, 5);
    assert.ok(joined.rows.every(({ x, number }) => BigInt(x) === number));
    const cross = await engine.execute(
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) r CROSS JOIN numbers(10000) n WHERE n.number>9000 LIMIT 2");
    assert.deepEqual(cross.rows.map(({ number }) => number), [9001n, 9002n]);
    assert.deepEqual((await engine.execute(
      "SELECT r.x FROM generateRandom('x UInt8',1) r INNER JOIN numbers(0) n ON r.x=n.number LIMIT 1")).rows, []);
    assert.deepEqual((await engine.execute(
      "SELECT count() AS n FROM generateRandom('x UInt8',1) WHERE x>0 AND 1=0")).rows, [{ n: 0n }]);
    assert.deepEqual((await engine.execute(
      "SELECT r.x FROM generateRandom('x UInt8',1) r CROSS JOIN numbers(3) n WHERE 0")).rows, []);
  });
});

test('generateRandom supports generated structures and insert structure hints', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute('SELECT generateRandomStructure(1,0) AS s')).rows, [{ s: 'c1 UInt64' }]);
    assert.deepEqual((await engine.execute('SELECT generateRandomStructure(1,1) AS s')).rows, [{ s: 'c1 Int32' }]);
    const described = await engine.execute('DESCRIBE generateRandom(11)');
    assert.ok(described.rows.length > 0 && described.rows.length <= 128);
    const generated = await engine.execute('SELECT * FROM generateRandom(generateRandomStructure(3,1),1) LIMIT 3');
    assert.equal(generated.columns.length, 3);
    assert.equal(generated.rows.length, 3);
    await engine.execute('CREATE TABLE data (id UInt8, value String) ENGINE=Memory');
    await engine.execute("CREATE TABLE proxy ENGINE=Alias('data')");
    await engine.execute('INSERT INTO proxy SELECT * FROM generateRandom(1) LIMIT 3');
    assert.equal((await engine.execute('SELECT * FROM data')).rows.length, 3);
  });
});

test('generateRandom validates settings, arguments and unbounded reads', async () => {
  await withEngine(async (engine) => {
    for (const sql of [
      "SELECT * FROM generateRandom('x UInt8', -1) LIMIT 1",
      "SELECT * FROM generateRandom('x UInt8', 1, 1073741825) LIMIT 1",
      "SELECT * FROM generateRandom('x UInt8', SETTINGS null_ratio=2) LIMIT 1",
      "SELECT * FROM generateRandom('x UInt8', SETTINGS max_json_depth=0) LIMIT 1",
      "SELECT * FROM generateRandom('x UInt8', SETTINGS max_json_keys_per_object=1001) LIMIT 1",
      "SELECT * FROM generateRandom('x UInt8', SETTINGS unknown=1) LIMIT 1",
      "SELECT * FROM generateRandom('x UInt8, x String', 1) LIMIT 1",
      'SELECT generateRandomStructure(129,1)',
      'SELECT count() FROM generateRandom(1)',
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) r RIGHT JOIN numbers(3) n ON r.x=n.number LIMIT 1",
      "SELECT n.number FROM numbers(3) n JOIN generateRandom('x UInt8',1) r ON n.number=r.x LIMIT 1",
      "INSERT INTO FUNCTION generateRandom('x UInt8') VALUES (1)",
    ]) await assert.rejects(() => engine.execute(sql), undefined, sql);
  });
});

test('GenerateRandom tables retain their definition and support aliases', async () => {
  await withEngine(async (engine, _store, root) => {
    await engine.execute(
      'CREATE TABLE generated (x UInt8 DEFAULT 7, y UInt8 MATERIALIZED x+1, z UInt8 ALIAS x+2) ' +
      'ENGINE=GenerateRandom(1,4,2) SETTINGS null_ratio=0.2,max_json_depth=2');
    assert.deepEqual((await engine.execute('SELECT x,y,z FROM generated LIMIT 3')).rows, [
      { x: 168, y: 243, z: 170 }, { x: 204, y: 190, z: 206 }, { x: 213, y: 58, z: 215 },
    ]);
    assert.deepEqual((await engine.execute('SELECT z FROM generated LIMIT 3')).rows, [{ z: 170 }, { z: 206 }, { z: 215 }]);
    assert.deepEqual((await engine.execute('SELECT * FROM generated LIMIT 1')).rows, [{ x: 168 }]);
    await engine.execute("CREATE TABLE proxy ENGINE=Alias('generated')");
    assert.deepEqual((await engine.execute('SELECT _table,_database,x FROM proxy LIMIT 1')).rows,
      [{ _table: 'generated', _database: 'default', x: 168 }]);
    await engine.execute('CREATE TABLE copy AS generated');
    assert.deepEqual((await engine.execute('SELECT x,y,z FROM copy LIMIT 3')).rows,
      (await engine.execute('SELECT x,y,z FROM generated LIMIT 3')).rows);
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const reader = new ClickHouseEngine(reopened);
    try {
      assert.deepEqual((await reader.execute('SELECT x,y,z FROM generated LIMIT 3')).rows,
        (await engine.execute('SELECT x,y,z FROM generated LIMIT 3')).rows);
    } finally { await reader.closeReplication(); }
    const catalog = await engine.execute(
      "SELECT engine,engine_full,sorting_key,primary_key,total_rows,total_bytes FROM system.tables WHERE name='generated'");
    assert.deepEqual(catalog.rows, [{ engine: 'GenerateRandom',
      engine_full: 'GenerateRandom(1, 4, 2) SETTINGS null_ratio = 0.2, max_json_depth = 2',
      sorting_key: '', primary_key: '', total_rows: null, total_bytes: null }]);
    for (const sql of [
      'INSERT INTO generated VALUES (1)', 'ALTER TABLE generated ADD COLUMN extra UInt8',
      'TRUNCATE TABLE generated', 'OPTIMIZE TABLE generated', 'SELECT * FROM generated FINAL LIMIT 1',
      'SELECT count() FROM generated',
    ]) await assert.rejects(() => engine.execute(sql), undefined, sql);
    await engine.execute('CREATE TABLE unseeded (x UInt8) ENGINE=GenerateRandom');
    const sample = await engine.execute('SELECT x FROM unseeded LIMIT 20');
    assert.deepEqual(sample.rows, (await engine.execute('SELECT x FROM unseeded LIMIT 20')).rows);
  });
});

test('seeded generateRandom and generated structures agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const queries = [
      "SELECT * FROM generateRandom('x UInt8, y UInt64, z Int32, s String',1,4,2) LIMIT 5",
      "SELECT y,x FROM generateRandom('x UInt8, y UInt8',1) LIMIT 10",
      "SELECT * FROM generateRandom('x UUID, y Map(UInt8,String)',1,4,2) LIMIT 5",
      "SELECT * FROM generateRandom('a Nested(x UInt8, y String)',1,4,2) LIMIT 5",
      "SELECT * FROM generateRandom('a Array(Tuple(x UInt8, y String))',1,4,2) LIMIT 5",
      "SELECT * FROM generateRandom('x Nullable(UInt8), y Nullable(String)',1,4,2, SETTINGS null_ratio=1) LIMIT 5",
      "SELECT * FROM generateRandom('x Nullable(UInt8), y Nullable(String)',1,4,2, SETTINGS null_ratio=0) LIMIT 5",
      "SELECT * FROM generateRandom('x UInt8, y UInt64',1) WHERE x > 200 LIMIT 5 SETTINGS max_block_size=8",
      "SELECT * FROM generateRandom('x UInt8, y UInt64',1) LIMIT 10 OFFSET 2",
      "SELECT * FROM generateRandom('x UInt8, y UInt64',1) LIMIT 10 SETTINGS max_block_size=1",
      "SELECT * FROM generateRandom('x String,y String',1,1000,2) WHERE x != '' LIMIT 4",
      "SELECT * FROM generateRandom('x Array(UInt64), y Array(UInt64)',1,10,2) WHERE length(x)>0 LIMIT 4 SETTINGS preferred_block_size_bytes=100",
      "SELECT * FROM generateRandom('x UInt8, y UInt64',1) WHERE x > 200 LIMIT 4 SETTINGS preferred_block_size_bytes=10",
      "SELECT * FROM generateRandom('x UInt8, y UInt64',1) LIMIT 10 SETTINGS preferred_block_size_bytes=1",
      "SELECT * FROM generateRandom('x String,y String',1,1000,2) WHERE x != '' LIMIT 4 SETTINGS preferred_block_size_bytes=0,max_block_size=100",
      "SELECT * FROM generateRandom('x Array(Dynamic), y UInt8',2,20,4) WHERE y != 0 LIMIT 5 SETTINGS preferred_block_size_bytes=50,max_block_size=100",
      "SELECT * FROM generateRandom('x JSON(max_dynamic_paths=0, max_dynamic_types=1), y UInt8',3,20,4) WHERE y != 0 LIMIT 5 SETTINGS preferred_block_size_bytes=300,max_block_size=100",
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) r INNER JOIN numbers(256) n ON r.x=n.number LIMIT 5",
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) r LEFT JOIN numbers(3) n ON r.x=n.number LIMIT 5",
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) r CROSS JOIN numbers(3) n LIMIT 5",
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) r INNER JOIN numbers(256) n ON r.x=n.number WHERE r.x>200 LIMIT 5 OFFSET 2 SETTINGS max_block_size=8",
      "SELECT r.x FROM generateRandom('x UInt8',1) r LEFT SEMI JOIN numbers(100) n ON r.x=n.number LIMIT 5 SETTINGS max_block_size=8",
      "SELECT r.x FROM generateRandom('x UInt8',1) r LEFT ANTI JOIN numbers(100) n ON r.x=n.number LIMIT 5 SETTINGS max_block_size=8",
      "SELECT r.x,n.number AS num FROM generateRandom('x UInt8',1) r INNER JOIN numbers(256) n ON r.x=n.number INNER JOIN numbers(256) m ON n.number=m.number LIMIT 5 SETTINGS max_block_size=8",
      "SELECT r.x,n.number FROM generateRandom('x UInt8',1) r CROSS JOIN numbers(3) n WHERE n.number=1 LIMIT 5 SETTINGS max_block_size=4",
      "SELECT count() AS n FROM generateRandom('x UInt8',1) WHERE x>0 AND 1=0",
      "SELECT * FROM generateRandom('x LowCardinality(Nullable(String))',1,4,2) LIMIT 5",
      "SELECT * FROM generateRandom('x Float32, y Float64',1) LIMIT 5",
      "SELECT * FROM generateRandom('x BFloat16, y Time, z Time64(3)',1) LIMIT 5",
      "SELECT * FROM generateRandom('x Decimal(9,2), y Decimal64(4)',1) LIMIT 5",
      "SELECT * FROM generateRandom('x Array(Array(UInt8)), y Map(String,Array(UInt8))',1,4,4) LIMIT 5",
      "SELECT * FROM generateRandom('x Variant(UInt8, String), y Dynamic',1,4,2) LIMIT 5",
      "SELECT * FROM generateRandom('x Array(Dynamic)',4,4,2) LIMIT 3",
      "SELECT * FROM generateRandom('x JSON',1,4,2) LIMIT 3",
      "SELECT * FROM generateRandom('x JSON',2,4,2) LIMIT 3",
      "SELECT * FROM generateRandom('x JSON',3,4,2, SETTINGS max_json_depth=1,max_json_keys_per_object=3) LIMIT 3",
      "SELECT * FROM generateRandom('x JSON(a UInt8)',4,4,2, SETTINGS null_ratio=1) LIMIT 3",
      "SELECT * FROM generateRandom('x Array(JSON)',5,4,2) LIMIT 3",
      "SELECT * FROM generateRandom('x Tuple(a JSON, b Dynamic)',7,4,2) LIMIT 3",
      'SELECT * FROM generateRandom(11) LIMIT 2',
      'SELECT * FROM generateRandom(1,4,2) LIMIT 2',
      'SELECT * FROM generateRandom(2,4,2) LIMIT 2',
      "SELECT * FROM generateRandom('x JSON(a UInt8)',1,4,2, SETTINGS max_json_keys_per_object=0) LIMIT 3",
    ];
    for (const sql of queries) {
      const actual = formatResult(await engine.execute(sql), 'JSONEachRow', 0).body.toString();
      assert.equal(actual, reference(sql), sql);
    }
    const sql = 'SELECT ' + Array.from({ length: 100 }, (_, seed) =>
      'generateRandomStructure(5,' + seed + ') AS s' + seed).join(',');
    assert.deepEqual((await engine.execute(sql)).rows, [JSON.parse(reference(sql))]);
  });
});

test('GenerateRandom table reads and metadata agree with ClickHouse', { skip: !binary }, async () => {
  const setup = [
    'CREATE TABLE generated (x UInt8 DEFAULT 7, y UInt8 MATERIALIZED x+1, z UInt8 ALIAS x+2) ' +
      'ENGINE=GenerateRandom(1,4,2) SETTINGS null_ratio=0.2,max_json_depth=2',
    'CREATE TABLE copy AS generated',
    'CREATE TABLE reordered (x UInt8, y UInt8 DEFAULT (x+1)*2, z String CODEC(ZSTD(3))) ' +
      'ENGINE=GenerateRandom(1) SETTINGS max_json_depth=2,null_ratio=0.2',
  ];
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    for (const sql of [
      'SELECT x,y,z FROM generated LIMIT 5',
      'SELECT z FROM generated LIMIT 5',
      'SELECT * FROM generated LIMIT 5',
      'SELECT _table,_database,x FROM copy LIMIT 3',
      "SELECT engine,engine_full,sorting_key,primary_key,total_rows,total_bytes FROM system.tables WHERE name='generated'",
      "SELECT create_table_query,engine_full FROM system.tables WHERE name='reordered'",
      "SELECT name,default_kind,default_expression,compression_codec FROM system.columns WHERE table='reordered' ORDER BY position",
      'SHOW CREATE TABLE reordered',
      'DESCRIBE reordered',
      'SHOW CREATE TABLE copy',
    ]) assert.equal(formatResult(await engine.execute(sql), 'JSONEachRow', 0).body.toString(), reference(sql, setup), sql);
  });
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-partition-pruning-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const setup = [
  'CREATE TABLE t (id UInt64, d Date, tag String, v UInt8) ENGINE=MergeTree ' +
    'PARTITION BY (toYYYYMM(d),lower(tag)) ORDER BY tuple() SETTINGS index_granularity=2',
  "INSERT INTO t VALUES (1,'2025-01-01','A',1),(2,'2025-01-02','a',2)," +
    "(3,'2025-01-03','B',3),(4,'2025-01-04','b',4),(5,'2025-02-01','A',5)," +
    "(6,'2025-02-02','a',6),(7,'2025-02-03','B',7),(8,'2025-02-04','b',8)",
  'CREATE TABLE r (id UInt64,p UInt8,v UInt8) ENGINE=ReplacingMergeTree(v) PARTITION BY p ORDER BY id',
  'INSERT INTO r VALUES (1,1,1),(2,1,1)',
  'INSERT INTO r VALUES (1,2,2),(3,2,2)',
];

const cases = [
  ["toYYYYMM(d)=202501", [1,2,3,4], 4],
  ["lower(tag) IN ('a')", [1,2,5,6], 4],
  ["toYYYYMM(d)=202501 AND lower(tag)='a'", [1,2], 2],
  ["(toYYYYMM(d)=202501 AND lower(tag)='a') OR (toYYYYMM(d)=202502 AND lower(tag)='b')", [1,2,7,8], 4],
  ["toYYYYMM(d) BETWEEN 202502 AND 202503", [5,6,7,8], 4],
  ["lower(tag) != 'a'", [3,4,7,8], 4],
  ["toYYYYMM(d)=202503", [], 0],
  ["toYYYYMM(d)=202501 AND v=2", [2], 4],
  ["toYYYYMM(d)=202501 OR v=8", [1,2,3,4,8], 8],
  ["_partition_value=tuple(202501,'a')", [1,2], 2],
  ["d >= '2025-02-01'", [5,6,7,8], 4],
  ["d < '2025-02-01'", [1,2,3,4], 4],
  ["d > toDate('2025-01-31')", [5,6,7,8], 4],
  ["'2025-02-01' <= d", [5,6,7,8], 4],
  ["d BETWEEN '2025-01-02' AND '2025-01-03'", [2,3], 4],
  ["d = '2025-02-03'", [7], 4],
  ["d < '2025-01-01'", [], 0],
  ["d = '2025-01-02' OR d = '2025-03-01'", [2], 4],
  ["d < '2025-02-01' OR v=8", [1,2,3,4,8], 8],
  ["NOT (d >= '2025-02-01')", [1,2,3,4], 8],
];

const ids = (result) => result.rows.map((row) => Number(row.id));

test('partition expressions prune parts and preserve residual filters', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    for (const [condition, expected, read] of cases) {
      const query = 'SELECT id FROM t WHERE ' + condition + ' ORDER BY id';
      const result = await engine.execute(query);
      assert.deepEqual(ids(result), expected, condition);
      assert.equal(result.statistics.rowsRead, read, condition);
      const estimate = (await engine.execute('EXPLAIN ESTIMATE ' + query)).rows[0];
      assert.equal(estimate.rows, BigInt(read), condition);
    }
    const prewhere = await engine.execute("SELECT id FROM t PREWHERE lower(tag)='b' ORDER BY id");
    assert.deepEqual(ids(prewhere), [3,4,7,8]);
    assert.equal(prewhere.statistics.rowsRead, 4);
    const plan = JSON.parse((await engine.execute(
      "EXPLAIN PLAN json=1,indexes=1 SELECT id FROM t WHERE lower(tag)='a'",
    )).rows[0].explain)[0].Plan;
    assert.ok(plan.Plans[0].Indexes.some((index) => index.Type === 'Partition'));
  });
});

test('calendar bounds work for dates before the Unix epoch', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE dates (id UInt64,d Date32) ENGINE=MergeTree ' +
      'PARTITION BY (toYYYYMM(d),toYear(d)) ORDER BY tuple()');
    await engine.execute("INSERT INTO dates VALUES (1,'1900-01-01'),(2,'1960-12-31')," +
      "(3,'1961-01-01'),(4,'2299-12-31')");
    const result = await engine.execute("SELECT id FROM dates WHERE d > '1960-12-31' AND d < '2299-12-31' ORDER BY id");
    assert.deepEqual(ids(result), [3]);
    assert.equal(result.statistics.rowsRead, 2);
    const reverse = await engine.execute("SELECT id FROM dates WHERE d <= toDate32('1900-01-01') ORDER BY id");
    assert.deepEqual(ids(reverse), [1]);
    assert.equal(reverse.statistics.rowsRead, 1);
  });
});

test('timestamp partition bounds respect precision and time zones', async () => {
  await withEngine(async (engine) => {
    await engine.execute("CREATE TABLE utc (id UInt64,ts DateTime64(3,'UTC')) ENGINE=MergeTree " +
      'PARTITION BY toYYYYMM(ts) ORDER BY tuple()');
    await engine.execute("INSERT INTO utc VALUES (1,'2025-01-31 23:59:59.999')," +
      "(2,'2025-02-01 00:00:00.000'),(3,'2025-02-01 00:00:00.001'),(4,'2025-03-01 00:00:00.000')");
    const read = (condition) => engine.execute('SELECT id FROM utc WHERE ' + condition + ' ORDER BY id');
    const after = await read("ts > '2025-01-31 23:59:59.999' AND ts < '2025-03-01 00:00:00.000'");
    assert.deepEqual(ids(after), [2,3]);
    assert.equal(after.statistics.rowsRead, 2);
    const exact = await read("ts = '2025-02-01 00:00:00.001'");
    assert.deepEqual(ids(exact), [3]);
    assert.equal(exact.statistics.rowsRead, 2);
    await engine.execute("CREATE TABLE local (id UInt64,ts DateTime('Europe/Berlin')) ENGINE=MergeTree " +
      'PARTITION BY toYYYYMM(ts) ORDER BY tuple()');
    await engine.execute("INSERT INTO local VALUES (1,'2025-03-30 01:59:59')," +
      "(2,'2025-03-30 03:00:00'),(3,'2025-04-01 00:00:00')");
    const local = async (operator) => engine.execute(
      "SELECT id FROM local WHERE ts " + operator + " '2025-04-01 00:00:00' ORDER BY id",
    );
    assert.deepEqual(ids(await local('=')), [3]);
    assert.equal((await local('=')).statistics.rowsRead, 1);
    assert.deepEqual(ids(await local('>=')), [3]);
    assert.equal((await local('>=')).statistics.rowsRead, 3);
  });
});

test('absolute sampling uses the selected partitions when estimating rows', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE sampled (k UInt64,p UInt8) ENGINE=MergeTree ' +
      'PARTITION BY p ORDER BY k SAMPLE BY k SETTINGS index_granularity=2');
    await engine.execute('INSERT INTO sampled SELECT toUInt64(number)*184467440737095516,' +
      'toUInt8(number%10) FROM numbers(100)');
    const read = async (filter) => (await engine.execute(
      'SELECT count() AS n,any(_sample_factor) AS factor FROM sampled SAMPLE 2 ' + filter,
    )).rows[0];
    assert.deepEqual(await read(''), { n: 2n, factor: 50 });
    assert.deepEqual(await read('WHERE p=3'), { n: 2n, factor: 5 });
    assert.deepEqual(await read('WHERE k<9223372036854775808'), { n: 4n, factor: 30 });
    assert.deepEqual(await read('WHERE p=3 AND k<9223372036854775808'), { n: 4n, factor: 3 });
  });
});

test('part metadata filters and physical shadowing use the correct values', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const parts = (await engine.execute('SELECT DISTINCT _part AS name,_partition_id AS p FROM t')).rows;
    for (const { name, p } of parts) {
      for (const [column, value] of [['_part', name], ['_partition_id', p]]) {
        const result = await engine.execute("SELECT id FROM t WHERE " + column + "='" + value + "' ORDER BY id");
        assert.equal(result.rows.length, 2);
        assert.equal(result.statistics.rowsRead, 2);
      }
    }
    await engine.execute('CREATE TABLE shadow (id UInt64, _part String) ENGINE=MergeTree ORDER BY tuple()');
    await engine.execute("INSERT INTO shadow VALUES (1,'x'),(2,'y')");
    assert.deepEqual(ids(await engine.execute("SELECT id FROM shadow WHERE _part='y'")), [2]);
    const final = await engine.execute('SELECT id FROM r FINAL WHERE p=1 ORDER BY id');
    assert.deepEqual(ids(final), [2]);
    assert.deepEqual(ids(await engine.execute(
      'SELECT id FROM r FINAL WHERE p=1 ORDER BY id SETTINGS do_not_merge_across_partitions_select_final=1',
    )), [1,2]);
  });
});

test('partition-filtered results agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const queries = cases.map(([condition]) => 'SELECT id FROM t WHERE ' + condition + ' ORDER BY id');
  queries.push('SELECT id FROM r FINAL WHERE p=1 ORDER BY id');
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '0', '--multiquery',
    '--query', [...setup, ...queries.map((sql) => sql + ' FORMAT JSONEachRow')].join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map(JSON.parse);
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(...ids(await engine.execute(sql)));
    assert.deepEqual(actual, expected.map((row) => row.id));
  });
});

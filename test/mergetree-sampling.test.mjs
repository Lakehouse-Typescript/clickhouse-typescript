import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-sampling-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const setup = [
  'CREATE TABLE t (k UInt8, v UInt64) ENGINE=MergeTree ORDER BY k SAMPLE BY k SETTINGS index_granularity=4',
  'INSERT INTO t SELECT number,number FROM numbers(256)',
  'CREATE TABLE h (k UInt64, v UInt64) ENGINE=MergeTree ORDER BY (cityHash64(k),k) SAMPLE BY cityHash64(k) SETTINGS index_granularity=4',
  'INSERT INTO h SELECT number,number FROM numbers(100)',
];

const queries = [
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 0.3 OFFSET 0.2',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 1/3',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 2 OFFSET 3',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 0.1 OFFSET 2',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 2 OFFSET 0.1',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 0.8 OFFSET 0.8',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 0.5 OFFSET 1',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 0',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 1',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 300',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM h SAMPLE 0.5',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM h SAMPLE 1/3',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM h SAMPLE 0.5 WHERE v>=20',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM h',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 2 WHERE k<64',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 2 WHERE k<65',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 2 PREWHERE k<10',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM t SAMPLE 0.1 OFFSET 2 WHERE k<64',
  'SELECT count() AS n, any(_sample_factor) AS f, min(k) AS lo, max(k) AS hi FROM h SAMPLE 2 WHERE cityHash64(k)<9223372036854775808',
];

function jsonNumbers(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? Number(item) : item));
}

test('fractional and absolute sampling use the key range and expose the sample factor', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const results = [];
    for (const sql of queries) results.push(jsonNumbers((await engine.execute(sql)).rows[0]));
    assert.deepEqual(results[0], { n: 77, f: 10 / 3, lo: 51, hi: 127 });
    assert.deepEqual(results[1], { n: 85, f: 3, lo: 0, hi: 84 });
    assert.deepEqual(results[2], { n: 2, f: 128, lo: 3, hi: 4 });
    assert.deepEqual(results[10], { n: 55, f: 2, lo: 0, hi: 99 });
    assert.deepEqual(results[13], { n: 100, f: 1, lo: 0, hi: 99 });
    assert.deepEqual(results[14], { n: 8, f: 32, lo: 0, hi: 7 });
    assert.deepEqual(results[15], { n: 7, f: 34, lo: 0, hi: 6 });
    assert.deepEqual(results[16], { n: 10, f: 6, lo: 0, hi: 9 });
    const sampled = await engine.execute('SELECT k, _sample_factor AS f FROM t SAMPLE 0.25 ORDER BY k');
    assert.equal(sampled.rows.length, 64);
    assert.deepEqual(sampled.rows[0], { k: 0, f: 4 });
    assert.ok(sampled.statistics.rowsRead < 256);
    const estimate = await engine.execute('EXPLAIN ESTIMATE SELECT k FROM t SAMPLE 0.25');
    assert.equal(estimate.rows[0].rows, BigInt(sampled.statistics.rowsRead));
    assert.equal(estimate.rows[0].marks, BigInt(sampled.statistics.rowsRead / 4));
    const filtered = await engine.execute('SELECT k FROM t SAMPLE 0.25 OFFSET 0.5 PREWHERE k>=130 WHERE k<150 ORDER BY k');
    assert.deepEqual(filtered.rows.map((row) => row.k), Array.from({ length: 20 }, (_, i) => i + 130));
    const joined = await engine.execute(
      'SELECT a.k AS k, a._sample_factor AS f FROM t AS a SAMPLE 0.5 ' +
      'INNER JOIN t AS b SAMPLE 0.25 ON a.k=b.k ORDER BY a.k LIMIT 3',
    );
    assert.deepEqual(joined.rows, [{ k: 0, f: 2 }, { k: 1, f: 2 }, { k: 2, f: 2 }]);
  });
});

test('expression keys survive reload and remain hidden from the table schema', async () => {
  await withEngine(async (engine, root) => {
    for (const sql of setup) await engine.execute(sql);
    const ddl = (await engine.execute('SHOW CREATE TABLE h')).rows[0].statement;
    assert.match(ddl, /ORDER BY \(cityHash64\(k\), k\)\s+SAMPLE BY cityHash64\(k\)/);
    assert.doesNotMatch(ddl, /__ch_key_expr/);
    assert.deepEqual((await engine.execute('DESCRIBE TABLE h')).rows.map((row) => row.name), ['k', 'v']);
    assert.deepEqual(Object.keys((await engine.execute('SELECT * FROM h LIMIT 1')).rows[0]), ['k', 'v']);
    assert.deepEqual((await engine.execute(
      "SELECT name,is_in_sorting_key,is_in_primary_key,is_in_sampling_key FROM system.columns WHERE table='h' ORDER BY position",
    )).rows, [
      { name: 'k', is_in_sorting_key: 1, is_in_primary_key: 1, is_in_sampling_key: 1 },
      { name: 'v', is_in_sorting_key: 0, is_in_primary_key: 0, is_in_sampling_key: 0 },
    ]);
    assert.deepEqual((await engine.execute(
      "SELECT sorting_key,primary_key,sampling_key FROM system.tables WHERE name='h'",
    )).rows[0], {
      sorting_key: 'cityHash64(k), k', primary_key: 'cityHash64(k), k', sampling_key: 'cityHash64(k)',
    });
    assert.deepEqual((await engine.execute(
      "SELECT DISTINCT column FROM system.parts_columns WHERE table='h' ORDER BY column",
    )).rows.map((row) => row.column), ['k', 'v']);
    const filtered = await engine.execute(
      'SELECT k FROM h SAMPLE 2 WHERE cityHash64(k)<9223372036854775808 ORDER BY k',
    );
    const estimate = await engine.execute(
      'EXPLAIN ESTIMATE SELECT k FROM h SAMPLE 2 WHERE cityHash64(k)<9223372036854775808',
    );
    assert.equal(estimate.rows[0].rows, BigInt(filtered.statistics.rowsRead));
    const plan = await engine.execute('EXPLAIN PLAN json=1,indexes=1 SELECT k FROM h SAMPLE 0.5');
    assert.match(plan.rows[0].explain, /cityHash64\(k\)/);
    assert.doesNotMatch(plan.rows[0].explain, /__ch_key_expr/);
    const reopened = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopened.open();
    const second = new ClickHouseEngine(reopened);
    assert.deepEqual((await second.execute(queries[10])).rows, (await engine.execute(queries[10])).rows);
    await second.execute(ddl.replace('default.h\n', 'default.copy\n'));
    await second.execute('INSERT INTO copy SELECT number,number FROM numbers(100)');
    assert.deepEqual((await second.execute(queries[10].replace('FROM h ', 'FROM copy '))).rows,
      (await engine.execute(queries[10])).rows);
    await assert.rejects(second.execute('ALTER TABLE h RENAME COLUMN k TO id'), /ALTER RENAME key k column/);
    await assert.rejects(second.execute('ALTER TABLE h DROP COLUMN k'), /ALTER DROP key k column/);
    await assert.rejects(second.execute('ALTER TABLE h MODIFY COLUMN k UInt32'), /key column/);
    await assert.rejects(second.execute('ALTER TABLE h UPDATE k=1 WHERE 1'), /key column/);
    await second.execute('ALTER TABLE h UPDATE v=7 WHERE k=1 SETTINGS mutations_sync=1');
    assert.equal((await second.execute('SELECT v FROM h WHERE k=1')).rows[0].v, 7n);
  });
});

test('sampling validates key types and invalid offsets', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('CREATE TABLE bad (k UInt64,v UInt64) ENGINE=MergeTree ORDER BY v SAMPLE BY k'),
      /primary key|PRIMARY KEY/);
    await assert.rejects(engine.execute('CREATE TABLE bad (k Int64) ENGINE=MergeTree ORDER BY k SAMPLE BY k'),
      /unsigned integer/);
    await assert.rejects(engine.execute('CREATE TABLE bad (k UInt128) ENGINE=MergeTree ORDER BY k SAMPLE BY k'),
      /unsigned integer/);
    await engine.execute('CREATE TABLE plain (k UInt64) ENGINE=MergeTree ORDER BY k');
    await assert.rejects(engine.execute('SELECT count() FROM plain SAMPLE 0'), /support sampling/);
    await engine.execute(setup[0]);
    for (const clause of ['0 OFFSET 0.1', '1 OFFSET 0.1', '300 OFFSET 1', '1/0', '-0.1']) {
      await assert.rejects(engine.execute('SELECT count() FROM t SAMPLE ' + clause), undefined, clause);
    }
    await assert.rejects(engine.execute('CREATE TABLE bad (k UInt64) ENGINE=MergeTree ORDER BY rand()'),
      /deterministic/);
  });
});

test('sampling works on later key expressions and respects the primary key', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (k UInt8, bucket UInt8) ENGINE=MergeTree ' +
      'PRIMARY KEY (bucket, toUInt8(k)) ORDER BY (bucket, toUInt8(k), k) SAMPLE BY toUInt8(k)');
    await engine.execute('INSERT INTO t SELECT number,number%2 FROM numbers(256)');
    const result = await engine.execute('SELECT k, _sample_factor AS f FROM t SAMPLE 1/4 ORDER BY k');
    assert.deepEqual(result.rows.map((row) => row.k), Array.from({ length: 64 }, (_, index) => index));
    assert.ok(result.rows.every((row) => row.f === 4));
    await assert.rejects(engine.execute('CREATE TABLE bad (k UInt8, v UInt8) ENGINE=MergeTree ' +
      'PRIMARY KEY v ORDER BY (v,k) SAMPLE BY k'), /primary key/);
    await assert.rejects(engine.execute('EXPLAIN ESTIMATE SELECT * FROM t SAMPLE 1/0'), /denominator/);
  });
});

test('sampling agrees with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--output_format_json_quote_64bit_integers', '0', '--multiquery',
    '--query', [...setup, ...queries.map((sql) => sql + ' FORMAT JSONEachRow')].join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  const expected = reference.stdout.trim().split('\n').map((line) => JSON.parse(line));
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(jsonNumbers((await engine.execute(sql)).rows[0]));
    assert.deepEqual(actual, expected);
  });
});

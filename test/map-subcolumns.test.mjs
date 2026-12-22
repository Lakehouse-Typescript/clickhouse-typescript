import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-map-subcolumns-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const setup = [
  'CREATE TABLE t (id UInt64, m Map(String,UInt8), keys String, values UInt64) ENGINE=MergeTree ORDER BY id',
  "INSERT INTO t (id,m,keys,values) SELECT number+1,if(number=0,map('a',1,'b',2),map('c',3)),'label',number FROM numbers(2)",
];
const queries = [
  "SELECT id,m.keys AS k,m.values AS v,toTypeName(m.keys) AS kt,toTypeName(m.values) AS vt FROM t ORDER BY id",
  "SELECT id FROM t PREWHERE has(m.keys,'a') WHERE has(m.values,toUInt8(2)) ORDER BY id",
  'SELECT t.m.keys AS k,t.m.values AS v FROM t ORDER BY id',
  'SELECT id FROM t ORDER BY m.values DESC',
  'SELECT m.keys AS k,count() AS n FROM t GROUP BY k ORDER BY k',
  'SELECT m.values AS v FROM (SELECT m FROM t) q ORDER BY v',
];

function referenceRows(statements) {
  const reference = spawnSync(process.env.CLICKHOUSE_REFERENCE_BINARY, [
    'local', '--max_threads', '1', '--format', 'JSONEachRow', '--output_format_json_quote_64bit_integers', '0',
    '--multiquery', '--query', statements.join(';'),
  ], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(reference.status, 0, reference.stderr);
  return reference.stdout.trim().split('\n').map(JSON.parse);
}

function jsonValues(rows) {
  return JSON.parse(JSON.stringify(rows, (_, value) => typeof value === 'bigint' ? Number(value) : value));
}

test('map subcolumns retain their parent column and types across query stages', async () => {
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const results = [];
    for (const sql of queries) {
      results.push((await engine.execute(sql)).rows);
      assert.ok((await engine.execute('EXPLAIN ' + sql)).rows.length > 0);
    }
    assert.deepEqual(results[0], [
      { id: 1n, k: ['a','b'], v: [1,2], kt: 'Array(String)', vt: 'Array(UInt8)' },
      { id: 2n, k: ['c'], v: [3], kt: 'Array(String)', vt: 'Array(UInt8)' },
    ]);
    assert.deepEqual(results[1], [{ id: 1n }]);
    assert.deepEqual(results[2], [{ k: ['a','b'], v: [1,2] }, { k: ['c'], v: [3] }]);
    assert.deepEqual(results[3], [{ id: 2n }, { id: 1n }]);
    assert.deepEqual(results[4], [{ k: ['a','b'], n: 1n }, { k: ['c'], n: 1n }]);
    assert.deepEqual(results[5], [{ v: [1,2] }, { v: [3] }]);

    await engine.execute('CREATE TABLE mem (m Map(UInt16,Array(UInt8))) ENGINE=Memory');
    await engine.execute('INSERT INTO mem SELECT map(toUInt16(2),[toUInt8(3),toUInt8(4)])');
    const memory = await engine.execute('SELECT m.keys AS k,m.values AS v,toTypeName(m.values) AS t FROM mem');
    assert.deepEqual(memory.rows, [{ k: [2], v: [[3,4]], t: 'Array(Array(UInt8))' }]);
  });
});

test('map subcolumns work in defaults, aliases, and mutations', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64,m Map(String,UInt8),' +
      'n UInt64 DEFAULT length(m.keys),a Array(UInt8) ALIAS m.values,' +
      's UInt64 MATERIALIZED length(m.values)) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO t (id,m) SELECT number+1,if(number=0,map('a',1,'b',2),map('c',3)) FROM numbers(2)");
    assert.deepEqual((await engine.execute('SELECT id,n,a,s FROM t ORDER BY id')).rows, [
      { id: 1n, n: 2n, a: [1,2], s: 2n }, { id: 2n, n: 1n, a: [3], s: 1n },
    ]);
    await engine.execute("ALTER TABLE t UPDATE m=map('z',9,'a',8,'b',7) WHERE has(t.m.keys,'a') SETTINGS mutations_sync=1");
    await engine.execute("ALTER TABLE t UPDATE n=length(m.values) WHERE has(m.keys,'z') SETTINGS mutations_sync=1");
    assert.deepEqual((await engine.execute('SELECT id,n,a,s FROM t ORDER BY id')).rows, [
      { id: 1n, n: 3n, a: [9,8,7], s: 3n }, { id: 2n, n: 1n, a: [3], s: 1n },
    ]);
    await engine.execute("ALTER TABLE t DELETE WHERE has(m.keys,'c') SETTINGS mutations_sync=1");
    assert.deepEqual((await engine.execute('SELECT id FROM t')).rows, [{ id: 1n }]);
    await assert.rejects(engine.execute('SELECT m.unknown FROM t'), /Unknown column/);
    await assert.rejects(engine.execute('CREATE TABLE bad (m Map(String,UInt8),n UInt64 DEFAULT length(other.m.keys)) ENGINE=Memory'));
  });
});

test('map subcolumns can select rows for table TTL', async () => {
  await withEngine(async (engine) => {
    await engine.execute("CREATE TABLE t (id UInt64,ts DateTime('UTC'),m Map(String,UInt8)) " +
      "ENGINE=MergeTree ORDER BY id TTL ts DELETE WHERE has(m.keys,'drop')");
    await engine.execute("INSERT INTO t SELECT number,toDateTime('2000-01-01 00:00:00','UTC')," +
      "if(number=0,map('drop',1),map('keep',2)) FROM numbers(2)");
    await engine.execute('OPTIMIZE TABLE t FINAL');
    assert.deepEqual((await engine.execute('SELECT id FROM t ORDER BY id')).rows, [{ id: 1n }]);
  });
});

test('stored map subcolumns agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const expected = referenceRows([...setup, ...queries]);
  await withEngine(async (engine) => {
    for (const sql of setup) await engine.execute(sql);
    const actual = [];
    for (const sql of queries) actual.push(...(await engine.execute(sql)).rows);
    assert.deepEqual(jsonValues(actual), expected);
  });
});

test('map subcolumn defaults and mutations agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const statements = [
    'CREATE TABLE t (id UInt64,m Map(String,UInt8),n UInt64 DEFAULT length(m.keys),' +
      'a Array(UInt8) ALIAS m.values,s UInt64 MATERIALIZED length(m.values)) ENGINE=MergeTree ORDER BY id',
    "INSERT INTO t (id,m) SELECT number+1,if(number=0,map('a',1,'b',2),map('c',3)) FROM numbers(2)",
    'SELECT id,n,a,s FROM t ORDER BY id',
    "ALTER TABLE t UPDATE m=map('z',9,'a',8,'b',7) WHERE has(t.m.keys,'a')",
    "ALTER TABLE t UPDATE n=length(m.values) WHERE has(m.keys,'z')",
    'SELECT id,n,a,s FROM t ORDER BY id',
    "ALTER TABLE t DELETE WHERE has(m.keys,'c')",
    'SELECT id,n,a,s FROM t ORDER BY id',
  ];
  const expected = referenceRows(statements.map((sql) => sql.startsWith('ALTER TABLE') ? sql + ' SETTINGS mutations_sync=1' : sql));
  await withEngine(async (engine) => {
    const actual = [];
    for (const sql of statements) {
      const result = await engine.execute(sql.startsWith('ALTER TABLE') ? sql + ' SETTINGS mutations_sync=1' : sql);
      if (sql.startsWith('SELECT')) actual.push(...result.rows);
    }
    assert.deepEqual(jsonValues(actual), expected);
  });
});

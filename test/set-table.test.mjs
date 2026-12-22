import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

function runReference(sql) {
  return new Promise((resolve, reject) => {
    const child = execFile(reference, ['local', '--max_threads', '1', '--multiquery',
      '--output_format_json_quote_64bit_integers', '0', '--query', sql],
    { timeout: 60_000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.end();
  });
}

async function openEngine(root) {
  const store = new MergeTreeStore(root);
  await store.open();
  return { store, engine: new ClickHouseEngine(store) };
}

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-set-table-'));
  try {
    await action(await openEngine(root), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function normalize(value) {
  if (typeof value === 'bigint') return Number(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

async function compare(setup, query, expected) {
  await withEngine(async ({ engine }) => {
    for (const sql of setup) await engine.execute(sql);
    const result = await engine.execute(query);
    assert.deepEqual(normalize(result.rows), expected, query);
    if (reference) {
      const response = JSON.parse(await runReference([...setup, query + ' FORMAT JSON'].join('; ')));
      assert.deepEqual(response.data, expected, query);
      assert.deepEqual(response.meta.map(({ type }) => type), result.columnTypes, query);
    }
  });
}

test('Set stores distinct rows and casts lookup values to the column type', async () => {
  await compare([
    'CREATE TABLE s (id UInt8) ENGINE=Set',
    'INSERT INTO s VALUES (0),(1),(1),(255)',
    'INSERT INTO s VALUES (1),(2)',
  ], "SELECT 1 IN s AS a, 3 NOT IN s AS b, toUInt16(256) IN s AS c, " +
    "'01' GLOBAL IN s AS d, '-1' IN s AS e, 'bad' IN s AS f, 1.5 IN s AS g",
  [{ a: 1, b: 1, c: 0, d: 1, e: 0, f: 0, g: 0 }]);
  await compare([
    'CREATE TABLE s (id UInt32) ENGINE=Set',
    'INSERT INTO s VALUES (1),(1),(2)',
  ], 'SELECT count() AS n FROM s', [{ n: 2 }]);
});

test('Set supports composite, nullable and tuple keys', async () => {
  await compare([
    'CREATE TABLE s (id Nullable(UInt32), label String) ENGINE=Set',
    "INSERT INTO s VALUES (NULL,'x'),(1,'x'),(1,'x'),(2,'y')",
  ], "SELECT (CAST(NULL,'Nullable(UInt32)'),'x') IN s AS a, " +
    "(toUInt16(1),'x') IN s AS b, (toUInt32(1),'y') NOT IN s AS c",
  [{ a: 1, b: 1, c: 1 }]);
  await compare([
    'CREATE TABLE s (id Nullable(UInt32)) ENGINE=Set',
    'INSERT INTO s VALUES (NULL),(1)',
  ], "SELECT CAST(NULL,'Nullable(UInt32)') IN s AS a, 1 IN s AS b",
  [{ a: null, b: 1 }]);
  await compare([
    'CREATE TABLE s (id Nullable(UInt32)) ENGINE=Set',
    'INSERT INTO s VALUES (NULL),(1)',
  ], "SELECT CAST(NULL,'Nullable(UInt32)') IN s AS a SETTINGS transform_null_in=1",
  [{ a: 1 }]);
  await compare([
    'CREATE TABLE s (id Tuple(UInt32,String)) ENGINE=Set',
    "INSERT INTO s VALUES ((1,'x'))",
  ], "SELECT (toUInt32(1),'x') IN s AS a", [{ a: 1 }]);
});

test('Set survives reopening and refreshes cached lookups after changes', async () => {
  await withEngine(async ({ engine, store }, root) => {
    await engine.execute('CREATE TABLE s (id UInt32) ENGINE=Set');
    await engine.execute('INSERT INTO s VALUES (1),(2)');
    const cached = await store.getSetTable('default', 's');
    assert.equal(await store.getSetTable('default', 's'), cached);
    await engine.execute('INSERT INTO s VALUES (2),(3)');
    assert.notEqual(await store.getSetTable('default', 's'), cached);
    const reopened = await openEngine(root);
    const lookup = 'SELECT 3 IN s AS found';
    assert.deepEqual((await reopened.engine.execute(lookup)).rows, [{ found: 1 }]);
    await reopened.engine.execute('TRUNCATE TABLE s');
    assert.deepEqual((await reopened.engine.execute(lookup)).rows, [{ found: 0 }]);
    await reopened.engine.execute('INSERT INTO s VALUES (3)');
    await reopened.engine.execute('RENAME TABLE s TO t');
    assert.deepEqual((await reopened.engine.execute('SELECT 3 IN t AS found')).rows, [{ found: 1 }]);
  });
});

test('nonpersistent Set tables start empty after reopening', async () => {
  await withEngine(async ({ engine }, root) => {
    await engine.execute('CREATE TABLE s (id UInt32) ENGINE=Set SETTINGS persistent=0');
    await engine.execute('INSERT INTO s VALUES (1),(1)');
    assert.deepEqual((await engine.execute('SELECT 1 IN s AS found')).rows, [{ found: 1 }]);
    const reopened = await openEngine(root);
    assert.deepEqual((await reopened.engine.execute('SELECT 1 IN s AS found')).rows, [{ found: 0 }]);
    assert.deepEqual((await reopened.engine.execute('SELECT count() AS n FROM s')).rows, [{ n: 0n }]);
  });
});

test('Set is a lookup source and rejects table reads and mutations', async () => {
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE s (id Nullable(UInt32), label String) ENGINE=Set');
    await engine.execute("INSERT INTO s VALUES (NULL,'x'),(1,'x')");
    assert.deepEqual((await engine.execute('SELECT count() AS n FROM s')).rows, [{ n: 2n }]);
    assert.deepEqual((await engine.execute('SELECT count(label) AS n FROM s')).rows, [{ n: 2n }]);
    for (const sql of [
      'SELECT * FROM s', 'SELECT 1 FROM s', 'SELECT count(id) FROM s',
      'SELECT count() FROM s SETTINGS optimize_trivial_count_query=0',
      'SELECT 1 IN (SELECT id FROM s)', 'SELECT * FROM s FINAL',
      'ALTER TABLE s DELETE WHERE id=1', 'OPTIMIZE TABLE s',
    ]) await assert.rejects(engine.execute(sql), undefined, sql);
    await assert.rejects(engine.execute('SELECT 1 IN s'), /columns in section IN/);
  });
});

test('named IN sources require SELECT access for Set and ordinary tables', async () => {
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE s (id UInt32) ENGINE=Set');
    await engine.execute('CREATE TABLE t (id UInt32) ENGINE=Memory');
    await engine.execute('INSERT INTO s VALUES (1)');
    await engine.execute('INSERT INTO t VALUES (1)');
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    for (const table of ['s', 't']) {
      await assert.rejects(engine.execute(`SELECT 1 IN default.${table} AS found`, { currentUser: 'reader' }), /SELECT/);
      await engine.execute(`GRANT SELECT ON default.${table} TO reader`);
      assert.deepEqual((await engine.execute(`SELECT 1 IN default.${table} AS found`, { currentUser: 'reader' })).rows,
        [{ found: 1 }]);
    }
  });
});

test('Set exposes its engine settings and column codecs', async () => {
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE s (id UInt32 CODEC(ZSTD(3)), label String) ENGINE=Set SETTINGS persistent=0');
    assert.deepEqual((await engine.execute("SELECT engine,engine_full FROM system.tables WHERE name='s'")).rows,
      [{ engine: 'Set', engine_full: 'Set SETTINGS persistent = 0' }]);
    assert.deepEqual((await engine.execute("SELECT name,compression_codec FROM system.columns WHERE table='s' ORDER BY position")).rows,
      [{ name: 'id', compression_codec: 'CODEC(ZSTD(3))' }, { name: 'label', compression_codec: '' }]);
  });
});

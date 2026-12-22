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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-join-table-'));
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
      const stdout = await runReference([...setup, query + ' FORMAT JSON'].join('; '));
      const response = JSON.parse(stdout);
      assert.deepEqual(response.data, expected, query);
      assert.deepEqual(response.meta.map(({ type }) => type), result.columnTypes, query);
    }
  });
}

test('Join keeps the first row per key and supports typed lookups', async () => {
  await compare([
    'CREATE TABLE j (id UInt32, v String, n Nullable(Int32)) ENGINE=Join(ANY,LEFT,id)',
    "INSERT INTO j VALUES (1,'a',7),(1,'b',8),(2,'c',NULL)",
    "INSERT INTO j VALUES (1,'d',9),(3,'e',10)",
  ], "SELECT joinGet('j','v',toUInt32(1)) AS a,joinGet(j,'n',toUInt32(2)) AS b," +
    "joinGet('default.j','v',toUInt32(9)) AS c,joinGetOrNull('j','v',toUInt32(9)) AS d," +
    "toTypeName(joinGetOrNull('j','v',toUInt32(1))) AS t",
  [{ a: 'a', b: null, c: '', d: null, t: 'Nullable(String)' }]);
});

test('Join stores the last row when configured and ignores insert-time settings', async () => {
  await compare([
    'CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id) SETTINGS join_any_take_last_row=1',
    "INSERT INTO j SETTINGS join_any_take_last_row=0 VALUES (1,'a'),(1,'b')",
    "INSERT INTO j VALUES (1,'c'),(2,'d'),(2,'e')",
  ], 'SELECT * FROM j ORDER BY id', [{ id: 1, v: 'c' }, { id: 2, v: 'e' }]);
  await compare([
    'CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id)',
    "INSERT INTO j SETTINGS join_any_take_last_row=1 VALUES (1,'a'),(1,'b')",
  ], 'SELECT * FROM j ORDER BY id', [{ id: 1, v: 'a' }]);
});

test('Join handles composite and nullable keys', async () => {
  await compare([
    'CREATE TABLE j (a Nullable(UInt32), b String, v String) ENGINE=Join(ANY,LEFT,a,b)',
    "INSERT INTO j VALUES (1,'x','first'),(1,'x','second'),(1,'y','other'),(NULL,'x','null')",
  ], "SELECT joinGet('j','v',toUInt32(1),'x') AS a," +
    "joinGet('j','v',CAST(NULL,'Nullable(UInt32)'),'x') AS b," +
    "joinGetOrNull('j','v',toUInt32(2),'x') AS c",
  [{ a: 'first', b: '', c: null }]);
});

test('Join preserves duplicate rows for ALL and validates query joins', async () => {
  await compare([
    'CREATE TABLE j (id UInt32, v String) ENGINE=Join(ALL,LEFT,id)',
    "INSERT INTO j VALUES (1,'a'),(1,'b'),(2,'c')",
  ], 'SELECT l.id AS id,r.v AS v FROM (SELECT toUInt32(number) AS id FROM numbers(4)) l ' +
    'LEFT ALL JOIN j r USING(id) ORDER BY id,v',
  [{ id: 0, v: '' }, { id: 1, v: 'a' }, { id: 1, v: 'b' }, { id: 2, v: 'c' }, { id: 3, v: '' }]);
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id)');
    const prefix = 'SELECT r.v FROM (SELECT toUInt32(number) AS id FROM numbers(2)) l ';
    await assert.rejects(engine.execute(prefix + 'LEFT JOIN j r USING(id)'), /incompatible type/);
    await assert.rejects(engine.execute(prefix + 'LEFT ANY JOIN j r ON l.id=r.id+0'), /keys must match/);
    await assert.rejects(engine.execute(prefix + 'LEFT ANY JOIN j r USING(id) SETTINGS join_use_nulls=1'),
      /join_use_nulls/);
    await assert.rejects(engine.execute("SELECT joinGet('j','v',1)"), /Type mismatch/);
    await assert.rejects(engine.execute("SELECT joinGet('j','missing',toUInt32(1))"), /Unknown column/);
    await assert.rejects(engine.execute("SELECT joinGet('j','v',toUInt32(1),toUInt32(2))"), /key arguments/);
  });
});

test('Join data and lookups survive reopening and invalidate on changes', async () => {
  await withEngine(async ({ engine, store }, root) => {
    await engine.execute('CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id) ' +
      'SETTINGS join_any_take_last_row=1');
    await engine.execute("INSERT INTO j VALUES (1,'a'),(2,'b')");
    const original = await store.getJoinTable('default', 'j');
    assert.equal(await store.getJoinTable('default', 'j'), original);
    await engine.execute("INSERT INTO j VALUES (1,'c')");
    assert.notEqual(await store.getJoinTable('default', 'j'), original);
    const reopened = await openEngine(root);
    const lookup = "SELECT joinGet('j','v',toUInt32(1)) AS v";
    assert.deepEqual((await reopened.engine.execute(lookup)).rows, [{ v: 'c' }]);
    await reopened.engine.execute('TRUNCATE TABLE j');
    assert.deepEqual((await reopened.engine.execute(lookup)).rows, [{ v: '' }]);
    await reopened.engine.execute("INSERT INTO j VALUES (1,'d')");
    assert.deepEqual((await reopened.engine.execute(lookup)).rows, [{ v: 'd' }]);
    await reopened.engine.execute('RENAME TABLE j TO k');
    assert.deepEqual((await reopened.engine.execute("SELECT joinGet('k','v',toUInt32(1)) AS v")).rows, [{ v: 'd' }]);
  });
});

test('nonpersistent Join tables start empty after reopening', async () => {
  await withEngine(async ({ engine }, root) => {
    await engine.execute('CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id) SETTINGS persistent=0');
    await engine.execute("INSERT INTO j VALUES (1,'a')");
    assert.deepEqual((await engine.execute("SELECT joinGet('j','v',toUInt32(1)) AS v")).rows, [{ v: 'a' }]);
    const reopened = await openEngine(root);
    assert.deepEqual((await reopened.engine.execute("SELECT joinGet('j','v',toUInt32(1)) AS v")).rows, [{ v: '' }]);
  });
});

test('joinGet requires SELECT access to its table', async () => {
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id)');
    await engine.execute("INSERT INTO j VALUES (1,'secret')");
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    const query = "SELECT joinGet('j','v',toUInt32(1)) AS v";
    await assert.rejects(engine.execute(query, { currentUser: 'reader' }), /SELECT/);
    await engine.execute('GRANT SELECT ON default.j TO reader');
    assert.deepEqual((await engine.execute(query, { currentUser: 'reader' })).rows, [{ v: 'secret' }]);
  });
});

test('Join mutations and truncation invalidate prepared lookups', async () => {
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id)');
    await engine.execute("INSERT INTO j VALUES (1,'a'),(2,'b')");
    const lookup = "SELECT joinGet('j','v',toUInt32(1)) AS v";
    assert.deepEqual((await engine.execute(lookup)).rows, [{ v: 'a' }]);
    await engine.execute('ALTER TABLE j DELETE WHERE id=1');
    assert.deepEqual((await engine.execute(lookup)).rows, [{ v: '' }]);
    await engine.execute("INSERT INTO j VALUES (1,'c')");
    assert.deepEqual((await engine.execute(lookup)).rows, [{ v: 'c' }]);
    await assert.rejects(engine.execute("ALTER TABLE j UPDATE v='x' WHERE id=1"), /DELETE/);
    await assert.rejects(engine.execute('DELETE FROM j WHERE id=1'), /DELETE/);
    await assert.rejects(engine.execute('SELECT * FROM j FINAL'), /FINAL/);
    await assert.rejects(engine.execute('OPTIMIZE TABLE j FINAL'), /FINAL/);
    await assert.rejects(engine.execute('ALTER TABLE j ADD COLUMN x UInt8'), /not supported/);
    await engine.execute('OPTIMIZE TABLE j');
  });
});

test('joinGet works in expressions, inserts, mutations, and plans', async () => {
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE j (id UInt32, v String) ENGINE=Join(ANY,LEFT,id)');
    await engine.execute("INSERT INTO j VALUES (1,'a')");
    await engine.execute('CREATE TABLE t (id UInt32, v String) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO t VALUES (1,joinGet('j','v',toUInt32(1)))");
    assert.deepEqual((await engine.execute('SELECT * FROM t')).rows, [{ id: 1, v: 'a' }]);
    await engine.execute("ALTER TABLE t UPDATE v=joinGet(j,'v',toUInt32(2)) WHERE id=1 SETTINGS mutations_sync=1");
    assert.deepEqual((await engine.execute('SELECT * FROM t')).rows, [{ id: 1, v: '' }]);
    const plan = await engine.execute("EXPLAIN SELECT joinGet('j','v',toUInt32(1))");
    assert.ok(plan.rows.length > 0);
    await engine.execute("CREATE USER reader IDENTIFIED BY 'password'");
    await engine.execute('GRANT INSERT ON default.t TO reader');
    await assert.rejects(engine.execute("INSERT INTO t VALUES (2,joinGet('j','v',toUInt32(1)))",
      { currentUser: 'reader' }), /SELECT/);
  });
});

test('Join exposes its settings and constant lookup arguments', async () => {
  await withEngine(async ({ engine }) => {
    await engine.execute('CREATE TABLE j (id UInt32 CODEC(ZSTD(3)), v String) ENGINE=Join(ANY,LEFT,id) ' +
      'SETTINGS join_any_take_last_row=1,persistent=1');
    await engine.execute("INSERT INTO j VALUES (1,'a')");
    const result = await engine.execute("SELECT joinGet(concat('j',''),concat('v',''),toUInt32(1)) AS v");
    assert.deepEqual(result.rows, [{ v: 'a' }]);
    const tables = await engine.execute("SELECT engine_full FROM system.tables WHERE name='j'");
    assert.deepEqual(tables.rows, [{ engine_full: 'Join(ANY, LEFT, id) SETTINGS join_any_take_last_row = 1, persistent = 1' }]);
    const columns = await engine.execute("SELECT name,compression_codec FROM system.columns WHERE table='j' ORDER BY position");
    assert.deepEqual(columns.rows, [{ name: 'id', compression_codec: 'CODEC(ZSTD(3))' }, { name: 'v', compression_codec: '' }]);
    const functions = await engine.execute("SELECT name FROM system.functions WHERE name IN ('joinGet','joinGetOrNull') ORDER BY name");
    assert.deepEqual(functions.rows, [{ name: 'joinGet' }, { name: 'joinGetOrNull' }]);
  });
});

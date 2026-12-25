import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { formatResult } from '../dist/protocol/text-formats.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const setup = [
  'CREATE DATABASE other',
  'CREATE TABLE events_a (id UInt8, x String DEFAULT \'X\', n UInt8 DEFAULT 7) ENGINE=Memory',
  'CREATE TABLE events_b (id UInt16, y Nullable(Int32)) ENGINE=Memory',
  'CREATE TABLE other.events_c (id UInt32, z String) ENGINE=Memory',
  'INSERT INTO events_a (id) VALUES (1)',
  'INSERT INTO events_b VALUES (2,3)',
  "INSERT INTO other.events_c VALUES (4,'c')",
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-merge-table-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    for (const sql of setup) await engine.execute(sql);
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

test('merge combines schemas, defaults, virtual columns and database patterns', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute("SELECT *, _table, _database FROM merge('^events_') ORDER BY id");
    assert.deepEqual(result.columns, ['id', 'y', 'x', 'n', '_table', '_database']);
    assert.deepEqual(result.columnTypes, ['UInt16', 'Nullable(Int32)', 'String', 'UInt8',
      'LowCardinality(String)', 'LowCardinality(String)']);
    assert.deepEqual(result.rows, [
      { id: 1, y: null, x: 'X', n: 7, _table: 'events_a', _database: 'default' },
      { id: 2, y: 3, x: '', n: 0, _table: 'events_b', _database: 'default' },
    ]);
    const across = await engine.execute("SELECT id, m._table, m._database FROM merge(REGEXP('^(default|other)$'), '^events_') AS m ORDER BY id");
    assert.deepEqual(across.rows.map(({ id, _table, _database }) => [id, _table, _database]), [
      [1, 'events_a', 'default'], [2, 'events_b', 'default'], [4, 'events_c', 'other'],
    ]);
    assert.equal((await engine.execute("SELECT count() AS n FROM merge('^events_')")).rows[0].n, 2n);
    assert.deepEqual((await engine.execute("SELECT id FROM merge(currentDatabase(), concat('^events_', 'c$'))", {
      defaultDatabase: 'other',
    })).rows, [{ id: 4 }]);
    assert.deepEqual((await engine.execute('SELECT currentDatabase() AS a, current_database() AS b, database() AS c, schema() AS d', {
      defaultDatabase: 'other',
    })).rows, [{ a: 'other', b: 'other', c: 'other', d: 'other' }]);
    assert.deepEqual((await engine.execute("SELECT id FROM merge(other, '^events_')")).rows, [{ id: 4 }]);
    await assert.rejects(() => engine.execute("SELECT * FROM merge('missing', '^events_')"), /does not exist/);
    await assert.rejects(() => engine.execute("SELECT * FROM merge('^missing$')"), /There are no tables satisfied provided regexp/);
    await assert.rejects(() => engine.execute("SELECT * FROM merge('(?=events)')"), /regular expression/);
    await assert.rejects(() => engine.execute("INSERT INTO FUNCTION merge('^events_') VALUES (1)"));
  });
});

test('merge respects table visibility, selection rights and virtual filters', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE USER reader');
    await engine.execute('GRANT SELECT ON default.events_a TO reader');
    const query = "SELECT id, _table FROM merge('^events_') ORDER BY id";
    assert.deepEqual((await engine.execute(query, { currentUser: 'reader' })).rows, [{ id: 1, _table: 'events_a' }]);
    await engine.execute('GRANT INSERT ON default.events_b TO reader');
    await assert.rejects(() => engine.execute(query, { currentUser: 'reader' }), /SELECT/);
    const filtered = "SELECT id FROM merge('^events_') WHERE _table='events_a' AND id=1";
    assert.deepEqual((await engine.execute(filtered, { currentUser: 'reader' })).rows, [{ id: 1 }]);
    assert.equal((await engine.execute("SELECT count() AS n FROM merge('^events_') WHERE _table='events_a'", {
      currentUser: 'reader',
    })).rows[0].n, 1n);
    await engine.execute('CREATE USER viewer');
    await engine.execute('GRANT SHOW COLUMNS ON default.events_a TO viewer');
    assert.ok((await engine.execute("DESCRIBE merge('^events_')", { currentUser: 'viewer' })).rows.length > 0);
    await assert.rejects(() => engine.execute("SELECT * FROM merge('^events_')", { currentUser: 'viewer' }), /SELECT/);
  });
});

test('merge reads views, joins and incompatible types', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE VIEW events_v AS SELECT id, x FROM events_a');
    const rows = (await engine.execute("SELECT id, x, _table FROM merge('^events_(a|v)$') ORDER BY _table")).rows;
    assert.deepEqual(rows, [{ id: 1, x: 'X', _table: 'events_a' }, { id: 1, x: 'X', _table: 'events_v' }]);
    const joined = await engine.execute("SELECT m.id AS id, v.x AS x FROM merge('^events_a$') m INNER JOIN events_a v ON m.id=v.id");
    assert.deepEqual(joined.rows, [{ id: 1, x: 'X' }]);
    await engine.execute('CREATE TABLE mixed_a (x UInt8) ENGINE=Memory');
    await engine.execute('CREATE TABLE mixed_b (x String) ENGINE=Memory');
    await engine.execute('INSERT INTO mixed_a VALUES (5)');
    await engine.execute("INSERT INTO mixed_b VALUES ('hello')");
    const description = await engine.execute("DESCRIBE merge('^mixed_')");
    assert.equal(description.rows[0].type, 'Variant(String, UInt8)');
    const result = await engine.execute("SELECT toString(x) AS x FROM merge('^mixed_') ORDER BY x");
    assert.deepEqual(result.rows, [{ x: '5' }, { x: 'hello' }]);
  });
});

test('merge applies safe filters to each source', async () => {
  await withEngine(async (engine) => {
    const queries = [
      ["SELECT number FROM merge('system','^numbers$') WHERE number < 3 ORDER BY number", [0n, 1n, 2n]],
      ["SELECT m.number FROM merge('system','^numbers$') AS m WHERE m._table='numbers' AND m.number>=3 AND m.number<6 ORDER BY m.number", [3n, 4n, 5n]],
      ["SELECT number FROM merge('system','^numbers$') WHERE number=2 LIMIT 3", [2n]],
      ["SELECT number FROM merge('system','^numbers$') WHERE (_table='numbers' AND number<2) OR number=4 ORDER BY number", [0n, 1n, 4n]],
    ];
    for (const [sql, expected] of queries) {
      assert.deepEqual((await engine.execute(sql)).rows.map((row) => row.number), expected, sql);
    }
    const mixed = await engine.execute("SELECT id FROM merge('^events_') WHERE id=1 OR y=3 ORDER BY id");
    assert.deepEqual(mixed.rows, [{ id: 1 }, { id: 2 }]);
  });
});

test('persisted Merge tables keep their schema and read matching tables dynamically', async () => {
  await withEngine(async (engine) => {
    await engine.execute("CREATE TABLE combined ENGINE=Merge(currentDatabase(), '^events_')");
    const schema = await engine.execute('DESCRIBE combined');
    assert.deepEqual(schema.rows.map(({ name, type }) => [name, type]), [
      ['id', 'UInt16'], ['y', 'Nullable(Int32)'], ['x', 'String'], ['n', 'UInt8'],
    ]);
    await engine.execute('CREATE TABLE events_new (id UInt32, extra String) ENGINE=Memory');
    await engine.execute("INSERT INTO events_new VALUES (70000, 'new')");
    assert.deepEqual((await engine.execute('SELECT id, _table, _database FROM combined ORDER BY id')).rows, [
      { id: 1, _table: 'events_a', _database: 'default' },
      { id: 2, _table: 'events_b', _database: 'default' },
      { id: 4464, _table: 'events_new', _database: 'default' },
    ]);
    assert.deepEqual((await engine.execute('DESCRIBE combined')).rows.map(({ name, type }) => [name, type]),
      schema.rows.map(({ name, type }) => [name, type]));
    await engine.execute("CREATE TABLE nested ENGINE=Merge('default', '^combined$')");
    assert.deepEqual((await engine.execute("SELECT id, _table FROM nested WHERE _table='events_a'")).rows,
      [{ id: 1, _table: 'events_a' }]);
    assert.deepEqual((await engine.execute("SELECT id, _table FROM merge('^nested$') WHERE _table='events_b'")).rows,
      [{ id: 2, _table: 'events_b' }]);
    await engine.execute("CREATE TABLE from_schema AS events_a ENGINE=Merge('default', '^events_[ab]$')");
    await engine.execute('CREATE TABLE clone AS combined');
    assert.deepEqual((await engine.execute('SELECT id FROM clone ORDER BY id')).rows,
      (await engine.execute('SELECT id FROM combined ORDER BY id')).rows);
    assert.deepEqual((await engine.execute('SELECT id, x FROM from_schema ORDER BY id')).rows,
      [{ id: 1, x: 'X' }, { id: 2, x: '' }]);
    await engine.execute("CREATE TABLE from_schema_after ENGINE=Merge('default', '^events_a$') AS events_a");
    assert.deepEqual((await engine.execute('SELECT id, x FROM from_schema_after')).rows, [{ id: 1, x: 'X' }]);
    await engine.execute("CREATE TABLE empty_merge (id UInt8) ENGINE=Merge('default', '^not_yet$')");
    assert.equal((await engine.execute('SELECT count() AS n FROM empty_merge')).rows[0].n, 0n);
    await engine.execute('CREATE TABLE not_yet (id UInt8) ENGINE=Memory');
    await engine.execute('INSERT INTO not_yet VALUES (7)');
    assert.deepEqual((await engine.execute('SELECT id FROM empty_merge')).rows, [{ id: 7 }]);
    await assert.rejects(() => engine.execute("CREATE TABLE missing_merge ENGINE=Merge('default', '^no_match$')"), /must specify table structure manually/);
    await assert.rejects(() => engine.execute('INSERT INTO combined (id) VALUES (1)'), /write is not supported/);
    await assert.rejects(() => engine.execute('TRUNCATE TABLE combined'), /Truncate is not supported by storage Merge/);
    await assert.rejects(() => engine.execute('OPTIMIZE TABLE combined FINAL'), /not supported/);
  });
});

test('persisted Merge tables respect visibility and avoid self references', async () => {
  await withEngine(async (engine) => {
    await engine.execute("CREATE TABLE combined ENGINE=Merge('default', '^(events_|combined)')");
    await engine.execute('CREATE USER reader');
    await engine.execute('GRANT SELECT ON default.combined TO reader');
    await engine.execute('GRANT SELECT ON default.events_a TO reader');
    assert.deepEqual((await engine.execute('SELECT id, _table FROM combined', { currentUser: 'reader' })).rows,
      [{ id: 1, _table: 'events_a' }]);
    await engine.execute('GRANT SHOW TABLES ON default.events_b TO reader');
    await assert.rejects(() => engine.execute('SELECT id FROM combined', { currentUser: 'reader' }), /SELECT/);
    assert.deepEqual((await engine.execute("SELECT id FROM combined WHERE _table='events_a'", {
      currentUser: 'reader',
    })).rows, [{ id: 1 }]);
    await engine.execute("CREATE TABLE cycle_a (id UInt8) ENGINE=Merge('default', '^cycle_b$')");
    await engine.execute("CREATE TABLE cycle_b (id UInt8) ENGINE=Merge('default', '^cycle_a$')");
    await assert.rejects(() => engine.execute('SELECT id FROM cycle_a'), /Cyclic merge/);
  });
});

test('merge table queries agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const mergeSetup = [
      "CREATE TABLE combined ENGINE=Merge(currentDatabase(), '^events_')",
      "CREATE TABLE nested ENGINE=Merge('default', '^combined$')",
      "CREATE TABLE explicit_merge (id UInt32, missing String DEFAULT 'ok') ENGINE=Merge(REGEXP('^(default|other)$'), '^events_')",
      "CREATE TABLE from_schema AS events_a ENGINE=Merge('default', '^events_[ab]$')",
      'CREATE TABLE clone AS combined',
    ];
    for (const sql of mergeSetup) await engine.execute(sql);
    const queries = [
      "SELECT *, _table, _database FROM merge('^events_') ORDER BY id",
      "SELECT id, _table, _database FROM merge(REGEXP('^(default|other)$'), '^events_') ORDER BY id",
      "SELECT id, x FROM merge('^events_') WHERE _table='events_a' ORDER BY id",
      "SELECT count() AS n FROM merge('other', '^events_')",
      "SELECT number FROM merge('system','^numbers$') WHERE number < 3 ORDER BY number",
      "SELECT m.number FROM merge('system','^numbers$') AS m WHERE m._table='numbers' AND m.number>=3 AND m.number<6 ORDER BY m.number",
      'SELECT id, _table, _database FROM combined ORDER BY id',
      "SELECT id, _table FROM nested WHERE _table='events_a'",
      'SELECT id, missing, _table, _database FROM explicit_merge ORDER BY id',
      'DESCRIBE combined',
      'SELECT id, x, _table FROM from_schema ORDER BY id',
      'SELECT id, _table FROM clone ORDER BY id',
      "DESCRIBE merge('^events_')",
    ];
    for (const sql of queries) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--multiquery', '-q',
        [...setup, ...mergeSetup, sql].join('; ') + ' FORMAT JSONEachRow'], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      const actual = formatResult(await engine.execute(sql), 'JSONEachRow', 0).body.toString();
      assert.equal(actual, reference.stdout.toString(), sql);
    }
  });
});

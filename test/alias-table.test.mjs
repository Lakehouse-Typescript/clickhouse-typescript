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
  'CREATE TABLE data (id UInt8, value String DEFAULT \'empty\') ENGINE=Memory',
  "CREATE TABLE proxy ENGINE=Alias('data')",
  "CREATE TABLE other.proxy ENGINE=Alias('default', 'data')",
  "CREATE TABLE chain ENGINE=Alias('default.data')",
  'INSERT INTO proxy (id) VALUES (1)',
  "INSERT INTO chain VALUES (2, 'two')",
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-alias-table-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    for (const sql of setup) await engine.execute(sql);
    await run(engine, store, root);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

test('Alias forwards reads, writes, changes and maintenance to the current target', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute('SELECT id, value, _table, _database FROM chain ORDER BY id')).rows, [
      { id: 1, value: 'empty', _table: 'data', _database: 'default' },
      { id: 2, value: 'two', _table: 'data', _database: 'default' },
    ]);
    await engine.execute("ALTER TABLE chain ADD COLUMN extra UInt16 DEFAULT 9");
    assert.deepEqual((await engine.execute('DESCRIBE data')).rows.map((row) => row.name), ['id', 'value', 'extra']);
    assert.deepEqual((await engine.execute('DESCRIBE proxy')).rows.map((row) => row.name), ['id', 'value', 'extra']);
    await engine.execute('ALTER TABLE proxy UPDATE value=\'updated\' WHERE id=1');
    await engine.execute('ALTER TABLE chain DELETE WHERE id=2');
    assert.deepEqual((await engine.execute('SELECT * FROM other.proxy')).rows, [{ id: 1, value: 'updated', extra: 0 }]);
    await assert.rejects(engine.execute('OPTIMIZE TABLE proxy FINAL'), /Method optimize is not supported by storage Memory/);
    await engine.execute('TRUNCATE TABLE chain');
    assert.equal((await engine.execute('SELECT count() AS n FROM data')).rows[0].n, 0n);
    await engine.execute('RENAME TABLE proxy TO other.moved');
    await engine.execute('INSERT INTO other.moved (id) VALUES (3)');
    assert.deepEqual((await engine.execute('SELECT id FROM data')).rows, [{ id: 3 }]);
    await engine.execute('DROP TABLE other.moved');
    assert.deepEqual((await engine.execute('SELECT id FROM data')).rows, [{ id: 3 }]);
  });
});

test('Alias preserves insert view dependencies and follows changing target schemas', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE alias_rows (id UInt8) ENGINE=Memory');
    await engine.execute('CREATE TABLE target_rows (id UInt8) ENGINE=Memory');
    await engine.execute('CREATE MATERIALIZED VIEW alias_mv TO alias_rows AS SELECT id FROM proxy');
    await engine.execute('CREATE MATERIALIZED VIEW target_mv TO target_rows AS SELECT id FROM data');
    await engine.execute('INSERT INTO data (id) VALUES (3)');
    await engine.execute('INSERT INTO proxy (id) VALUES (4)');
    assert.deepEqual((await engine.execute('SELECT id FROM alias_rows ORDER BY id')).rows, [{ id: 4 }]);
    assert.deepEqual((await engine.execute('SELECT id FROM target_rows ORDER BY id')).rows, [{ id: 3 }, { id: 4 }]);
    await engine.execute('ALTER TABLE data ADD COLUMN new_column UInt32 DEFAULT 7');
    assert.deepEqual((await engine.execute('DESCRIBE chain')).rows.map((row) => row.name), ['id', 'value', 'new_column']);
    assert.deepEqual((await engine.execute("SELECT id, _table FROM merge('^proxy$') ORDER BY id")).rows,
      [1, 2, 3, 4].map((id) => ({ id, _table: 'data' })));
    const stats = (await engine.execute("SELECT name, total_rows, total_bytes FROM system.tables WHERE database='default' AND name IN ('data', 'proxy') ORDER BY name")).rows;
    assert.deepEqual(stats[0], { ...stats[1], name: 'data' });
  });
});

test('Alias handles missing targets, cycles and access checks', async () => {
  await withEngine(async (engine) => {
    await engine.execute("CREATE TABLE waiting ENGINE=Alias('missing')");
    await assert.rejects(() => engine.execute('SELECT * FROM waiting'), /does not exist/);
    await engine.execute('CREATE TABLE missing (id UInt8) ENGINE=Memory');
    await engine.execute('INSERT INTO waiting VALUES (5)');
    assert.deepEqual((await engine.execute('SELECT * FROM missing')).rows, [{ id: 5 }]);
    await engine.execute("CREATE TABLE first ENGINE=Alias('second')");
    await assert.rejects(() => engine.execute("CREATE TABLE second ENGINE=Alias('first')"), /Cyclic Alias/);
    await assert.rejects(() => engine.execute("CREATE TABLE direct ENGINE=Alias('proxy')"), /another Alias/);
    await engine.execute("CREATE TABLE outer_alias ENGINE=Alias('inner_alias')");
    await engine.execute("CREATE TABLE inner_alias ENGINE=Alias('data')");
    assert.equal((await engine.execute('SELECT count() AS n FROM outer_alias')).rows[0].n, 2n);
    await assert.rejects(() => engine.execute("CREATE TABLE invalid (id UInt8) ENGINE=Alias('data')"));
    await engine.execute('CREATE USER reader');
    await engine.execute('GRANT SELECT ON default.proxy TO reader');
    await assert.rejects(() => engine.execute('SELECT id FROM proxy', { currentUser: 'reader' }), /SELECT/);
    await engine.execute('GRANT SELECT ON default.data TO reader');
    assert.equal((await engine.execute('SELECT count() AS n FROM proxy', { currentUser: 'reader' })).rows[0].n, 2n);
    await assert.rejects(() => engine.execute('INSERT INTO proxy (id) VALUES (6)', { currentUser: 'reader' }), /INSERT/);
  });
});

test('Alias queries agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    for (const sql of [
      'SELECT * FROM chain ORDER BY id',
      'SELECT id, _table, _database FROM proxy ORDER BY id',
      'DESCRIBE other.proxy',
      "SELECT name, type FROM system.columns WHERE database='default' AND table='proxy' ORDER BY position",
      "SELECT engine, engine_full, total_rows FROM system.tables WHERE database='default' AND name='proxy'",
      "SELECT id, _table FROM merge('^proxy$') ORDER BY id",
    ]) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--multiquery', '-q',
        [...setup, sql].join('; ') + ' FORMAT JSONEachRow'], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.equal(formatResult(await engine.execute(sql), 'JSONEachRow', 0).body.toString(), reference.stdout.toString(), sql);
    }
  });
});

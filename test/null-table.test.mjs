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
  'CREATE TABLE raw (id UInt8, value String DEFAULT \'empty\') ENGINE=Null',
  'CREATE TABLE saved (id UInt8, value String) ENGINE=Memory',
  'CREATE MATERIALIZED VIEW capture TO saved AS SELECT id, value FROM raw',
  "INSERT INTO raw (id) VALUES (1), (2)",
  "INSERT INTO raw VALUES (3, 'three')",
];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-null-table-'));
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

test('Null discards rows after forwarding inserts to materialized views', async () => {
  await withEngine(async (engine, store) => {
    assert.equal((await engine.execute('SELECT count() AS n FROM raw')).rows[0].n, 0n);
    assert.deepEqual((await engine.execute('SELECT * FROM saved ORDER BY id')).rows, [
      { id: 1, value: 'empty' }, { id: 2, value: 'empty' }, { id: 3, value: 'three' },
    ]);
    assert.equal(await store.getVisibleRowCount('default', 'raw'), 0n);
    assert.equal((await store.getTableStatistics('default', 'raw')).bytes, 0n);
    await engine.execute('CREATE TABLE empty_clone AS raw');
    await engine.execute('INSERT INTO empty_clone VALUES (4, \'four\')');
    assert.equal((await engine.execute('SELECT count() AS n FROM empty_clone')).rows[0].n, 0n);
    await engine.execute('ALTER TABLE empty_clone ADD COLUMN extra UInt16 DEFAULT 9');
    assert.deepEqual((await engine.execute('DESCRIBE empty_clone')).rows.map((row) => row.name), ['id', 'value', 'extra']);
    await assert.rejects(() => engine.execute('SELECT count() FROM raw FINAL'), /FINAL/);
    await assert.rejects(() => engine.execute('TRUNCATE TABLE raw'), /Truncate is not supported by storage Null/);
    await assert.rejects(() => engine.execute('OPTIMIZE TABLE raw FINAL'), /not supported/);
    await assert.rejects(() => engine.execute('ALTER TABLE raw DELETE WHERE id=1'), /support mutations/);
    await assert.rejects(() => engine.execute('CREATE TABLE invalid_null (id UInt8) ENGINE=Null(1)'));
    await assert.rejects(() => engine.execute('INSERT INTO raw VALUES (\'x\', \'bad\')'));
  });
});

test('Null table queries agree with ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    for (const sql of [
      'SELECT count() AS n FROM raw',
      'SELECT * FROM saved ORDER BY id',
      'DESCRIBE raw',
      "SELECT engine, engine_full, total_rows, total_bytes FROM system.tables WHERE name='raw' AND database='default'",
      "SELECT count() AS n FROM merge('^raw$')",
    ]) {
      const reference = spawnSync(binary, ['local', '--max_threads', '2', '--multiquery', '-q',
        [...setup, sql].join('; ') + ' FORMAT JSONEachRow'], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
      assert.ifError(reference.error);
      assert.equal(reference.status, 0, reference.stderr.toString());
      assert.equal(formatResult(await engine.execute(sql), 'JSONEachRow', 0).body.toString(), reference.stdout.toString(), sql);
    }
  });
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const run = promisify(execFile);

test('KILL MUTATION accepts settings with either format order', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-kill-settings-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    const filter = "WHERE table='missing'";
    await assert.rejects(engine.execute(`KILL MUTATION ${filter} SETTINGS kill_throw_if_noop=1`), /No mutation to kill/);
    for (const tail of [
      'TEST SETTINGS kill_throw_if_noop=1 FORMAT TSV',
      'TEST FORMAT TSV SETTINGS kill_throw_if_noop=1',
      'SYNC SETTINGS kill_throw_if_noop=0 FORMAT TSV',
    ]) {
      const result = await engine.execute(`KILL MUTATION ${filter} ${tail}`);
      assert.equal(result.format, 'TSV');
      assert.deepEqual(result.rows, []);
    }
    await assert.rejects(engine.execute(`KILL MUTATION ${filter} SETTINGS unknown_setting=1`), /Unknown setting/);
    await assert.rejects(engine.execute(`KILL MUTATION ${filter} SETTINGS kill_throw_if_noop={value:UInt8}`,
      { queryParameters: { value: '1' } }), /No mutation to kill/);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

test('DDL applies inline query settings before changing tables', async () => {
  await withEngine(async (engine) => {
    await engine.execute(
      "CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=1024, session_timezone='Asia/Tokyo'",
    );
    assert.match((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement, /index_granularity = 1024/);
    await engine.execute("CREATE TABLE m (id UInt64) ENGINE=Memory SETTINGS max_rows_to_keep=2, session_timezone='UTC'");
    await assert.rejects(engine.execute('DROP TABLE t SETTINGS unknown_setting=1'), /Unknown setting/);
    assert.equal((await engine.execute('SELECT count() AS n FROM t')).rows[0].n, 0n);
    const result = await engine.execute("DROP TABLE t SETTINGS session_timezone='UTC' FORMAT TSV");
    assert.equal(result.format, 'TSV');
  });
});

async function withEngine(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-mutation-settings-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await action(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('mutation settings are applied and validated before writes', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('INSERT INTO t VALUES (1,0),(2,0)');
    await engine.execute('ALTER TABLE t UPDATE v=5 WHERE id=1 SETTINGS mutations_sync={sync:UInt64}',
      { queryParameters: { sync: '1' } });
    await assert.rejects(engine.execute('ALTER TABLE t DELETE WHERE id=2 SETTINGS mutations_sync=-1'), /mutations_sync/);
    await assert.rejects(engine.execute('ALTER TABLE t DELETE WHERE id=2 SETTINGS unknown_setting=1'), /Unknown setting/);
    assert.deepEqual((await engine.execute('SELECT id,v FROM t ORDER BY id')).rows, [{ id: 1n, v: 5n }, { id: 2n, v: 0n }]);
    await engine.execute('ALTER TABLE t DELETE WHERE id=2 SETTINGS mutations_sync=1');
    assert.deepEqual((await engine.execute('SELECT id,v FROM t ORDER BY id')).rows, [{ id: 1n, v: 5n }]);
  });
});

test('mutation settings agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const statements = [
    'CREATE TABLE t (id UInt64, v UInt64) ENGINE=MergeTree ORDER BY id',
    'INSERT INTO t VALUES (1,0),(2,0)',
    'ALTER TABLE t UPDATE v=5 WHERE id=1 SETTINGS mutations_sync=1',
    'ALTER TABLE t DELETE WHERE id=2 SETTINGS mutations_sync=1',
    'SELECT id,v FROM t ORDER BY id',
  ];
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-mutation-reference-'));
  try {
    const reference = run(process.env.CLICKHOUSE_REFERENCE_BINARY,
      ['local', '--path', root, '--max_threads', '1', '--multiquery', '--query', statements.join('; ')],
      { timeout: 30_000 });
    reference.child.stdin.end();
    const { stdout } = await reference;
    await withEngine(async (engine) => {
      for (const sql of statements.slice(0, -1)) await engine.execute(sql);
      const rows = (await engine.execute(statements.at(-1))).rows;
      assert.equal(rows.map(({ id, v }) => `${id}\t${v}`).join('\n'), stdout.trim());
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const execFileAsync = promisify(execFile);

async function withStore(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-merge-settings-'));
  const errors = [];
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100, onBackgroundError: (error) => errors.push(error) });
    await store.open();
    await action(new ClickHouseEngine(store), root);
    assert.deepEqual(errors, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function waitFor(check) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for the setting to take effect');
}

async function count(engine) {
  return (await engine.execute('SELECT count() AS n FROM t')).rows[0].n;
}

test('MergeTree settings can be changed and reset atomically', async () => {
  await withStore(async (engine, root) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('ALTER TABLE t MODIFY SETTING merge_with_ttl_timeout=-1, ' +
      'materialize_ttl_recalculate_only=1, non_replicated_deduplication_window=0');
    let create = (await engine.execute('SHOW CREATE TABLE t')).rows[0].statement;
    assert.match(create, /merge_with_ttl_timeout = -1/);
    assert.match(create, /materialize_ttl_recalculate_only = 1/);
    assert.match(create, /non_replicated_deduplication_window = 0/);
    await assert.rejects(engine.execute('ALTER TABLE t MODIFY SETTING merge_with_ttl_timeout=5, index_granularity=1'),
      /readonly/);
    assert.equal((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement, create);
    await assert.rejects(engine.execute('ALTER TABLE t RESET SETTING missing_setting'), /Cannot reset setting 'missing_setting' because it doesn't exist/);
    await assert.rejects(engine.execute('ALTER TABLE t MODIFY SETTING materialize_ttl_recalculate_only=2'), /out of range of bool type/);
    const reopenedStore = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopenedStore.open();
    const reopened = new ClickHouseEngine(reopenedStore);
    assert.equal((await reopened.execute('SHOW CREATE TABLE t')).rows[0].statement, create);
    await reopened.execute('ALTER TABLE t RESET SETTING merge_with_ttl_timeout, materialize_ttl_recalculate_only, ' +
      'non_replicated_deduplication_window');
    create = (await reopened.execute('SHOW CREATE TABLE t')).rows[0].statement;
    assert.doesNotMatch(create, /merge_with_ttl_timeout|materialize_ttl_recalculate_only|non_replicated_deduplication_window/);
  });
});

test('deduplication settings take effect on existing tables', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('ALTER TABLE t MODIFY SETTING non_replicated_deduplication_window=2');
    await engine.execute('INSERT INTO t VALUES (1)');
    await engine.execute('INSERT INTO t VALUES (1)');
    assert.equal(await count(engine), 1n);
    await engine.execute('ALTER TABLE t RESET SETTING non_replicated_deduplication_window');
    await engine.execute('ALTER TABLE t MODIFY SETTING non_replicated_deduplication_window=2');
    await engine.execute('INSERT INTO t VALUES (1)');
    assert.equal(await count(engine), 2n);
  });
});

test('TTL cooldown and materialization settings update live', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d ' +
      'SETTINGS merge_with_ttl_timeout=60');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01')");
    await waitFor(async () => (await count(engine)) === 0n);
    await engine.execute("INSERT INTO t VALUES (2,'2000-01-01')");
    await engine.execute('ALTER TABLE t MODIFY SETTING merge_with_ttl_timeout=0');
    await waitFor(async () => (await count(engine)) === 0n);
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('ALTER TABLE t MODIFY SETTING materialize_ttl_recalculate_only=1');
    await engine.execute("INSERT INTO t VALUES (3,'2000-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=1');
    assert.equal(await count(engine), 1n);
    await engine.execute('ALTER TABLE t RESET SETTING materialize_ttl_recalculate_only');
    await engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=1');
    assert.equal(await count(engine), 0n);
  });
});

test('ALTER SETTINGS privileges are scoped independently', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('CREATE USER settings_user');
    await engine.execute('GRANT ALTER SETTINGS ON default.t TO settings_user');
    const options = { currentUser: 'settings_user' };
    await engine.execute('ALTER TABLE t MODIFY SETTING merge_with_ttl_timeout=5', options);
    await assert.rejects(engine.execute('ALTER TABLE t ADD COLUMN x UInt64', options), /does not have ALTER/);
    await engine.execute('ALTER TABLE t RESET SETTING merge_with_ttl_timeout', options);
    await engine.execute('REVOKE ALTER SETTINGS ON default.t FROM settings_user');
    await assert.rejects(engine.execute('ALTER TABLE t RESET SETTING merge_with_ttl_timeout', options), /does not have ALTER SETTINGS/);
  });
});

test('MergeTree setting catalog agrees with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const sql = "SELECT name,value,default,changed,readonly,type FROM system.merge_tree_settings WHERE name IN " +
    "('index_granularity','materialize_ttl_recalculate_only','merge_with_ttl_timeout','ttl_only_drop_parts'," +
    "'non_replicated_deduplication_window') ORDER BY name";
  const reference = execFileAsync(process.env.CLICKHOUSE_REFERENCE_BINARY,
    ['local', '--max_threads', '1', '--query', sql + ' FORMAT TSVRaw'], { timeout: 30_000 });
  reference.child.stdin.end();
  const { stdout } = await reference;
  await withStore(async (engine) => {
    const rows = (await engine.execute(sql)).rows;
    assert.deepEqual(rows.map((row) => [row.name, row.value, row.default, row.changed, row.readonly, row.type].join('\t')),
      stdout.trim().split('\n'));
  });
});

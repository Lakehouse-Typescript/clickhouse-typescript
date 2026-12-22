import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

async function withStore(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-ttl-'));
  const errors = [];
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100, onBackgroundError: (error) => errors.push(error) });
    await store.open();
    await action(new ClickHouseEngine(store), root, errors);
    assert.deepEqual(errors, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function waitFor(check, timeout = 6000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail('Timed out waiting for TTL processing');
}

async function ids(engine, table = 't') {
  return (await engine.execute(`SELECT id FROM ${table} ORDER BY id`)).rows.map((row) => row.id);
}

test('TTL removes a single expired part automatically and respects stopped merges', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, ts DateTime) ENGINE=MergeTree ORDER BY id TTL ts');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01 00:00:00'),(2,'2100-01-01 00:00:00')");
    await delay(80);
    assert.deepEqual(await ids(engine), [1n, 2n]);
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('SYSTEM START TTL MERGES t');
    await delay(80);
    assert.deepEqual(await ids(engine), [1n, 2n]);
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await ids(engine)).length === 1);
    assert.deepEqual(await ids(engine), [2n]);
  });
});

test('TTL wakes at the expiration time and applies conditional rules', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, ts DateTime, remove UInt8) ENGINE=MergeTree ORDER BY id ' +
      'TTL ts DELETE WHERE remove SETTINGS merge_with_ttl_timeout=0');
    const future = Math.floor(Date.now() / 1000) + 2;
    await engine.execute(`INSERT INTO t VALUES (1,toDateTime(${future}),1),(2,toDateTime(${future}),0)`);
    assert.deepEqual(await ids(engine), [1n, 2n]);
    await waitFor(async () => (await ids(engine)).length === 1);
    assert.deepEqual(await ids(engine), [2n]);
  });
});

test('TTL cooldown is independent for each partition', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, p UInt8, d Date) ENGINE=MergeTree PARTITION BY p ' +
      'ORDER BY id TTL d SETTINGS merge_with_ttl_timeout=2');
    await engine.execute("INSERT INTO t VALUES (1,1,'2000-01-01')");
    await waitFor(async () => (await ids(engine)).length === 0);
    await engine.execute("INSERT INTO t VALUES (2,1,'2000-01-01'),(3,2,'2000-01-01')");
    await waitFor(async () => !(await ids(engine)).includes(3n), 1500);
    assert.deepEqual(await ids(engine), [2n]);
    await waitFor(async () => (await ids(engine)).length === 0);
    assert.match((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement, /merge_with_ttl_timeout = 2/);
  });
});

test('whole-part TTL waits for every row and follows live setting changes', async () => {
  await withStore(async (engine, root) => {
    await engine.execute('CREATE TABLE t (id UInt64, p UInt8, d Date, remove UInt8) ENGINE=MergeTree ' +
      'PARTITION BY p ORDER BY id TTL d ' +
      'SETTINGS ttl_only_drop_parts=1, merge_with_ttl_timeout=0, index_granularity=1');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,1,'2000-01-01',1),(2,1,'2100-01-01',1)," +
      "(3,2,'2000-01-01',1),(4,3,'2000-01-01',1),(5,3,'2100-01-01',0)");
    const reopenedStore = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopenedStore.open();
    const reopened = new ClickHouseEngine(reopenedStore);
    await waitFor(async () => (await ids(reopened)).length === 4);
    await delay(80);
    assert.deepEqual(await ids(reopened), [1n, 2n, 4n, 5n]);
    await reopened.execute('ALTER TABLE t MODIFY SETTING ttl_only_drop_parts=0');
    await waitFor(async () => (await ids(reopened)).length === 2);
    assert.deepEqual(await ids(reopened), [2n, 5n]);
  });
});

test('whole-part scheduling ignores rows outside a conditional TTL', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date, remove UInt8) ENGINE=MergeTree ORDER BY id ' +
      'TTL d DELETE WHERE remove SETTINGS ttl_only_drop_parts=1, merge_with_ttl_timeout=0, index_granularity=1');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01',1),(2,'2000-01-01',0)");
    await waitFor(async () => (await ids(engine)).length === 1);
    assert.deepEqual(await ids(engine), [2n]);
  });
});

test('explicit merges still apply row TTL with whole-part scheduling', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d ' +
      'SETTINGS ttl_only_drop_parts=1');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01'),(2,'2100-01-01')");
    await engine.execute('SYSTEM START TTL MERGES t');
    await delay(80);
    assert.deepEqual(await ids(engine), [1n, 2n]);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    assert.deepEqual(await ids(engine), [2n]);
  });
});

test('TTL changes and table renames refresh scheduling', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01')");
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('ALTER TABLE t MODIFY TTL d SETTINGS materialize_ttl_after_modify=0');
    await engine.execute('RENAME TABLE t TO renamed');
    await delay(50);
    assert.deepEqual(await ids(engine, 'renamed'), [1n]);
    await engine.execute('SYSTEM START TTL MERGES renamed');
    await delay(50);
    assert.deepEqual(await ids(engine, 'renamed'), [1n]);
    await engine.execute('ALTER TABLE renamed MATERIALIZE TTL SETTINGS mutations_sync=1');
    await waitFor(async () => (await ids(engine, 'renamed')).length === 0);
    await engine.execute('ALTER TABLE renamed REMOVE TTL');
    await engine.execute("INSERT INTO renamed VALUES (2,'2000-01-01')");
    await delay(80);
    assert.deepEqual(await ids(engine, 'renamed'), [2n]);
  });
});

test('reopening a store schedules existing TTL parts', async () => {
  await withStore(async (engine, root) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01')");
    const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await store.open();
    const reopened = new ClickHouseEngine(store);
    await waitFor(async () => (await ids(reopened)).length === 0);
  });
});

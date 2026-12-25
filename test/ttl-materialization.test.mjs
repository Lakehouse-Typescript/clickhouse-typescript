import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const execFileAsync = promisify(execFile);

async function withStore(action) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-materialize-ttl-'));
  const errors = [];
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100, onBackgroundError: (error) => errors.push(error) });
    await store.open();
    await action(new ClickHouseEngine(store), root, store);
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
  assert.fail('Timed out waiting for TTL materialization');
}

async function ids(engine, table = 't') {
  return (await engine.execute(`SELECT id FROM ${table} ORDER BY id`)).rows.map((row) => row.id);
}

async function mutations(engine) {
  return (await engine.execute('SELECT * FROM system.mutations ORDER BY mutation_id')).rows;
}

test('queued materialization respects partitions and the insert boundary', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, p UInt8, d Date) ENGINE=MergeTree PARTITION BY p ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,1,'2000-01-01'),(2,2,'2000-01-01')");
    await engine.execute("ALTER TABLE t MATERIALIZE TTL IN PARTITION ID '1'");
    await engine.execute("INSERT INTO t VALUES (3,1,'2000-01-01')");
    const [queued] = await mutations(engine);
    assert.equal(queued.command, "(MATERIALIZE TTL IN PARTITION ID '1')");
    assert.equal(queued.is_done, 0);
    assert.equal(queued.parts_to_do, 1n);
    assert.equal(queued.parts_to_do_names.length, 1);
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await mutations(engine))[0].is_done === 1);
    assert.deepEqual(await ids(engine), [2n, 3n]);
    assert.equal((await mutations(engine))[0].parts_to_do, 0n);
  });
});

test('mutations_sync waits for stopped merges and resumes after rename', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL');
    await engine.execute('RENAME TABLE t TO renamed');
    assert.equal((await mutations(engine))[0].is_done, 0);
    await engine.execute('SYSTEM START MERGES renamed');
    await waitFor(async () => (await mutations(engine))[0].is_done === 1);
    assert.deepEqual(await ids(engine, 'renamed'), []);
    await engine.execute('ALTER TABLE renamed MATERIALIZE TTL SETTINGS mutations_sync=1');
    assert.equal((await mutations(engine)).length, 2);
  });
});

test('MODIFY TTL controls materialization of existing parts', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01'),(2,'2100-01-01')");
    await engine.execute('ALTER TABLE t MODIFY TTL d SETTINGS materialize_ttl_after_modify=0');
    assert.equal((await mutations(engine)).length, 0);
    await engine.execute('SYSTEM START TTL MERGES t');
    await delay(80);
    assert.deepEqual(await ids(engine), [1n, 2n]);
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=1');
    assert.deepEqual(await ids(engine), [2n]);
    await engine.execute('ALTER TABLE t MODIFY TTL d + INTERVAL 1 DAY SETTINGS mutations_sync=1');
    assert.equal((await mutations(engine)).length, 2);
  });
});

test('pending mutations recover after reopening and committed receipts prevent replay', async () => {
  await withStore(async (engine, root) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01'),(2,'2100-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL');
    const path = join(root, 'default', 't', 'ttl_mutations.json');
    const pending = await readFile(path);
    const reopenedStore = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await reopenedStore.open();
    const reopened = new ClickHouseEngine(reopenedStore);
    await waitFor(async () => (await mutations(reopened))[0].is_done === 1);
    assert.deepEqual(await ids(reopened), [2n]);
    const parts = async () => (await reopened.execute(
      "SELECT name FROM system.parts WHERE database='default' AND table='t' AND active=1 ORDER BY name",
    )).rows.map((row) => row.name);
    const committed = await parts();
    await writeFile(path, pending);
    const recoveredStore = new MergeTreeStore(root, { mergeAfterParts: 100 });
    await recoveredStore.open();
    const recovered = new ClickHouseEngine(recoveredStore);
    await waitFor(async () => (await mutations(recovered))[0].is_done === 1);
    assert.deepEqual(await ids(recovered), [2n]);
    assert.deepEqual(await parts(), committed);
  });
});

test('recalculation-only materialization preserves expired rows until a TTL merge', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d ' +
      'SETTINGS materialize_ttl_recalculate_only=1, merge_with_ttl_timeout=0');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=1');
    assert.deepEqual(await ids(engine), [1n]);
    assert.match((await engine.execute('SHOW CREATE TABLE t')).rows[0].statement, /materialize_ttl_recalculate_only = 1/);
    await engine.execute('SYSTEM START TTL MERGES t');
    await waitFor(async () => (await ids(engine)).length === 0);
  });
});

test('queued materialization uses the current TTL and settings', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2020-01-01'),(2,'2100-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL');
    await engine.execute('ALTER TABLE t MODIFY TTL d + INTERVAL 20 YEAR SETTINGS materialize_ttl_after_modify=0');
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await mutations(engine))[0].is_done === 1);
    assert.deepEqual(await ids(engine), [1n, 2n]);

    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('ALTER TABLE t MODIFY TTL d SETTINGS materialize_ttl_after_modify=0');
    await engine.execute('ALTER TABLE t MATERIALIZE TTL');
    await engine.execute('ALTER TABLE t MODIFY SETTING materialize_ttl_recalculate_only=1');
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await mutations(engine))[1].is_done === 1);
    assert.deepEqual(await ids(engine), [1n, 2n]);
  });
});

test('removing a TTL leaves queued materialization pending until a rule is restored', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2020-01-01'),(2,'2100-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL');
    await engine.execute('ALTER TABLE t REMOVE TTL');
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await mutations(engine))[0].latest_fail_reason.includes('no TTL set'));
    assert.equal((await mutations(engine))[0].is_done, 0);
    assert.deepEqual(await ids(engine), [1n, 2n]);
    await engine.execute('ALTER TABLE t MODIFY TTL d + INTERVAL 20 YEAR SETTINGS materialize_ttl_after_modify=0');
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await mutations(engine))[0].is_done === 1);
    assert.deepEqual(await ids(engine), [1n, 2n]);
  });
});

test('materialization honors whole-part TTL for unconditional rules', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d ' +
      'SETTINGS ttl_only_drop_parts=1');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2020-01-01'),(2,'2100-01-01')");
    await engine.execute("INSERT INTO t VALUES (3,'2020-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=1');
    assert.deepEqual(await ids(engine), [1n, 2n]);
  });
});

test('conditional materialization applies row TTL with whole-part scheduling enabled', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date, remove UInt8) ENGINE=MergeTree ORDER BY id ' +
      'TTL d DELETE WHERE remove SETTINGS ttl_only_drop_parts=1');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2020-01-01',1),(2,'2020-01-01',0)");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=1');
    assert.deepEqual(await ids(engine), [2n]);
  });
});

test('failed materializations remain visible and retry after merges resume', async () => {
  await withStore(async (engine, _root, store) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01')");
    store.setTableTtlRuleEvaluator({
      isExpired: () => { throw new Error('TTL evaluation failed'); },
      expiresAt: () => undefined,
    });
    await assert.rejects(engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=1'), /TTL evaluation failed/);
    const [failed] = await mutations(engine);
    assert.equal(failed.is_done, 0);
    assert.equal(failed.latest_fail_reason, 'Code: 36. DB::Exception: TTL evaluation failed. (BAD_ARGUMENTS)');
    store.setTableTtlRuleEvaluator({ isExpired: () => false, expiresAt: () => undefined });
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await mutations(engine))[0].is_done === 1);
    assert.deepEqual(await ids(engine), [1n]);
  });
});

test('materializing a table without TTL and invalid settings fail without queuing work', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id');
    await assert.rejects(engine.execute('ALTER TABLE t MATERIALIZE TTL'), /no TTL set/);
    await assert.rejects(engine.execute('ALTER TABLE t MODIFY TTL d SETTINGS mutations_sync=-1'), /mutations_sync/);
    assert.equal((await mutations(engine)).length, 0);
    await assert.rejects(engine.execute('ALTER TABLE t MATERIALIZE TTL IN PARTITION ID 1'), /Expected a string literal/);
  });
});

test('positive mutation sync values wait on a standalone table', async () => {
  await withStore(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt64, d Date) ENGINE=MergeTree ORDER BY id TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01'),(2,'2100-01-01')");
    await engine.execute('ALTER TABLE t MATERIALIZE TTL SETTINGS mutations_sync=9');
    assert.deepEqual(await ids(engine), [2n]);
    assert.equal((await mutations(engine))[0].is_done, 1);
  });
});

test('TTL materialization agrees with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const statements = [
    'CREATE TABLE t (id UInt64, p UInt8, d Date) ENGINE=MergeTree PARTITION BY p ORDER BY id TTL d',
    'SYSTEM STOP TTL MERGES t',
    "INSERT INTO t VALUES (1,1,'2000-01-01'),(2,2,'2000-01-01'),(3,1,'2100-01-01')",
    'ALTER TABLE t MATERIALIZE TTL IN PARTITION 1 SETTINGS mutations_sync=1',
    'SELECT id FROM t ORDER BY id',
    'SELECT command,is_done,parts_to_do FROM system.mutations',
  ];
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-materialize-reference-'));
  try {
    const reference = execFileAsync(process.env.CLICKHOUSE_REFERENCE_BINARY,
      ['local', '--path', root, '--max_threads', '1', '--multiquery', '--query', statements.join('; ')],
      { timeout: 30_000 });
    reference.child.stdin.end();
    const { stdout } = await reference;
    await withStore(async (engine) => {
      for (const sql of statements.slice(0, 4)) await engine.execute(sql);
      const actualIds = (await engine.execute(statements[4])).rows.map((row) => String(row.id));
      const [row] = (await engine.execute(statements[5])).rows;
      assert.deepEqual([...actualIds, [row.command, row.is_done, String(row.parts_to_do)].join('\t')],
        stdout.trim().split('\n'));
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

const execFileAsync = promisify(execFile);

async function withEngine(action, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-system-actions-'));
  try {
    const store = new MergeTreeStore(root, { mergeAfterParts: 100, ...options });
    await store.open();
    await action(new ClickHouseEngine(store), root, store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Background work did not resume');
}

const create = (name) => `CREATE TABLE ${name} (x UInt64) ENGINE=MergeTree ORDER BY x`;

test('stopping merges is scoped to the existing table and follows renames', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute(create('a'));
    await engine.execute('SYSTEM STOP MERGES');
    await engine.execute(create('b'));
    await engine.execute('INSERT INTO a VALUES (1)');
    await engine.execute('INSERT INTO b VALUES (2)');
    await assert.rejects(engine.execute('OPTIMIZE TABLE a FINAL'), /Cancelled merging parts/);
    await engine.execute('OPTIMIZE TABLE b FINAL');
    await engine.execute('RENAME TABLE a TO renamed');
    await assert.rejects(engine.execute('OPTIMIZE TABLE renamed FINAL'), /Cancelled merging parts/);
    await engine.execute('SYSTEM START MERGES renamed');
    await engine.execute('OPTIMIZE TABLE renamed FINAL');
    await engine.execute('SYSTEM STOP MERGES renamed');
    await engine.execute('DROP TABLE renamed');
    await engine.execute(create('renamed'));
    await engine.execute('INSERT INTO renamed VALUES (3)');
    await engine.execute('OPTIMIZE TABLE renamed FINAL');
    await engine.execute('SYSTEM STOP MERGES renamed');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    await new ClickHouseEngine(reopened).execute('OPTIMIZE TABLE renamed FINAL');
  });
});

test('TTL controls affect explicit merges and can be resumed independently', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (x UInt64, d Date) ENGINE=MergeTree ORDER BY x TTL d');
    await engine.execute('SYSTEM STOP TTL MERGES t');
    await engine.execute("INSERT INTO t VALUES (1,'2000-01-01')");
    await engine.execute("INSERT INTO t VALUES (2,'2000-01-01')");
    await engine.execute('OPTIMIZE TABLE t FINAL');
    assert.equal((await engine.execute('SELECT count() AS n FROM t')).rows[0].n, 2n);
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('SYSTEM START TTL MERGES t');
    await assert.rejects(engine.execute('OPTIMIZE TABLE t FINAL'), /Cancelled merging parts/);
    await engine.execute('SYSTEM START MERGES t');
    await engine.execute('OPTIMIZE TABLE t FINAL');
    assert.equal((await engine.execute('SELECT count() AS n FROM t')).rows[0].n, 0n);
  });
});

test('cleanup retains inactive parts until it is started', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute(create('t'));
    await engine.execute('SYSTEM STOP CLEANUP t');
    await engine.execute('INSERT INTO t VALUES (1)');
    await engine.execute('INSERT INTO t VALUES (2)');
    await engine.execute('OPTIMIZE TABLE t FINAL');
    const markers = join(root, 'default', 't', '.inactive-parts');
    await delay(30);
    assert.equal((await readdir(markers)).length, 2);
    await engine.execute('SYSTEM START CLEANUP t');
    await waitFor(async () => (await readdir(markers)).length === 0);
    assert.equal((await engine.execute('SELECT count() AS n FROM t')).rows[0].n, 2n);
  }, { oldPartsLifetimeSeconds: 0 });
});

test('volume stops background merges and resumes existing and new tables', async () => {
  await withEngine(async (engine) => {
    await engine.execute('SYSTEM STOP MERGES ON VOLUME default.default');
    await engine.execute(create('t'));
    await engine.execute('INSERT INTO t VALUES (1)');
    await engine.execute('INSERT INTO t VALUES (2)');
    const parts = async () => (await engine.execute(
      "SELECT count() AS n FROM system.parts WHERE database='default' AND table='t' AND active=1",
    )).rows[0].n;
    await delay(30);
    assert.equal(await parts(), 2n);
    await engine.execute('OPTIMIZE TABLE t FINAL');
    assert.equal(await parts(), 1n);
    await assert.rejects(engine.execute('SYSTEM STOP MERGES ON VOLUME missing.default'), /Unknown storage policy/);
    await assert.rejects(engine.execute('SYSTEM STOP MERGES ON VOLUME default.missing'), /No such volume/);
    await engine.execute('SYSTEM START MERGES ON VOLUME default.default');
  }, { mergeAfterParts: 2 });
});

test('starting merges schedules work that accumulated while stopped', async () => {
  await withEngine(async (engine) => {
    await engine.execute(create('t'));
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('INSERT INTO t VALUES (1)');
    await engine.execute('INSERT INTO t VALUES (2)');
    await engine.execute('SYSTEM START MERGES t');
    await waitFor(async () => (await engine.execute(
      "SELECT count() AS n FROM system.parts WHERE database='default' AND table='t' AND active=1",
    )).rows[0].n === 1n);
  }, { mergeAfterParts: 2 });
});

test('background actions have scoped privileges and global commands skip inaccessible tables', async () => {
  await withEngine(async (engine) => {
    await engine.execute(create('a'));
    await engine.execute(create('b'));
    await engine.execute('CREATE USER operator');
    await engine.execute('GRANT SYSTEM MERGES ON default.a TO operator');
    const options = { currentUser: 'operator' };
    await assert.rejects(engine.execute('SYSTEM STOP MERGES b', options), /does not have SYSTEM MERGES/);
    await assert.rejects(engine.execute('SYSTEM STOP TTL MERGES a', options), /does not have SYSTEM TTL MERGES/);
    await assert.rejects(engine.execute('SYSTEM STOP MERGES ON VOLUME default.default', options), /does not have/);
    await engine.execute('SYSTEM STOP MERGES', options);
    await engine.execute('INSERT INTO a VALUES (1)');
    await engine.execute('INSERT INTO b VALUES (2)');
    await assert.rejects(engine.execute('OPTIMIZE TABLE a FINAL'), /Cancelled merging parts/);
    await engine.execute('OPTIMIZE TABLE b FINAL');
    await engine.execute('SYSTEM START MERGES a', options);
    await engine.execute('GRANT SYSTEM ON *.* TO operator');
    await engine.execute('SYSTEM STOP TTL MERGES b', options);
    await engine.execute('REVOKE SYSTEM ON *.* FROM operator');
    await assert.rejects(engine.execute('SYSTEM START TTL MERGES b', options), /does not have/);
  });
});

test('TTL control results agree with ClickHouse', { skip: !process.env.CLICKHOUSE_REFERENCE_BINARY }, async () => {
  const statements = [
    'CREATE TABLE t (x UInt64, d Date) ENGINE=MergeTree ORDER BY x TTL d',
    'SYSTEM STOP TTL MERGES t',
    "INSERT INTO t VALUES (1,'2000-01-01')",
    "INSERT INTO t VALUES (2,'2000-01-01')",
    'OPTIMIZE TABLE t FINAL',
    'SELECT count() AS n FROM t',
    'SYSTEM START TTL MERGES t',
    'OPTIMIZE TABLE t FINAL',
    'SELECT count() AS n FROM t',
  ];
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-system-reference-'));
  try {
    const reference = execFileAsync(process.env.CLICKHOUSE_REFERENCE_BINARY,
      ['local', '--path', root, '--max_threads', '1', '--multiquery', '--query', statements.join('; ')],
      { timeout: 30_000 });
    reference.child.stdin.end();
    const { stdout } = await reference;
    const expected = stdout.trim().split('\n').map(BigInt);
    await withEngine(async (engine) => {
      const actual = [];
      for (const sql of statements) {
        const result = await engine.execute(sql);
        if (sql.startsWith('SELECT')) actual.push(result.rows[0].n);
      }
      assert.deepEqual(actual, expected);
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

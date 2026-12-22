import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

test('merge scheduling ignores dropped tables and reports live table errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-merge-background-'));
  const errors = [];
  const store = new MergeTreeStore(root, { onBackgroundError: (error) => errors.push(error) });
  await store.open();
  const engine = new ClickHouseEngine(store);
  const schedule = store.scheduleMergeIfNeeded.bind(store);
  let release;
  try {
    await engine.execute('CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id');
    await engine.execute('SYSTEM STOP MERGES t');
    const gate = new Promise((resolve) => { release = resolve; });
    store.scheduleMergeIfNeeded = async (...args) => {
      await gate;
      return schedule(...args);
    };
    await engine.execute('SYSTEM START MERGES t');
    await engine.execute('DROP TABLE t');
    release();
    await nextTurn();
    await nextTurn();
    assert.deepEqual(errors, []);

    await engine.execute('CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id');
    const failure = new Error('merge scheduling failed');
    store.scheduleMergeIfNeeded = async () => { throw failure; };
    await engine.execute('SYSTEM STOP MERGES t');
    await engine.execute('SYSTEM START MERGES t');
    await nextTurn();
    assert.deepEqual(errors, [failure]);
  } finally {
    release?.();
    store.scheduleMergeIfNeeded = schedule;
    await engine.execute('SYSTEM STOP MERGES');
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

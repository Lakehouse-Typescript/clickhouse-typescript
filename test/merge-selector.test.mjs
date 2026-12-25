import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { selectMerge } from '../dist/storage/merge-selector.js';

const MIB = 2 ** 20;
const limits = { parts: 4, memory: Infinity, columns: 2 };
const partsOf = (...sizes) => sizes.map((bytes, index) => ({ name: `p${index}`, rows: 10, bytes }));

test('small neighbouring parts are merged together', () => {
  assert.deepEqual(selectMerge([partsOf(100, 200, 100)], limits), []);
  assert.deepEqual(selectMerge([partsOf(100, 200, 100, 300)], limits), ['p0', 'p1', 'p2', 'p3']);
  assert.deepEqual(selectMerge([partsOf(100), partsOf(100), partsOf(100), partsOf(100)], limits), []);
  assert.equal(selectMerge([partsOf(...Array(250).fill(100))], limits).length, 100);
});

test('a large part is not written again for a few new rows', () => {
  assert.deepEqual(selectMerge([partsOf(500 * MIB, 100, 100, 100)], limits), []);
  assert.deepEqual(selectMerge([partsOf(500 * MIB, 100, 100, 100, 100)], limits), ['p1', 'p2', 'p3', 'p4']);
  assert.deepEqual(selectMerge([partsOf(50 * MIB, 50 * MIB, 50 * MIB, 50 * MIB)], limits), ['p0', 'p1', 'p2', 'p3']);
});

test('a merge stays below the memory limit', () => {
  const parts = partsOf(...Array(8).fill(10 * MIB));
  assert.equal(selectMerge([parts], limits).length, 8);
  assert.equal(selectMerge([parts], { ...limits, memory: 210 * MIB }).length, 5);
  assert.deepEqual(selectMerge([parts], { ...limits, memory: 30 * MIB }), []);
});

test('rows inserted during a background merge are kept, and other statements wait for the merge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-merge-selector-'));
  const errors = [];
  const store = new MergeTreeStore(root, { onBackgroundError: (error) => errors.push(error) });
  await store.open();
  const engine = new ClickHouseEngine(store);
  const query = async (sql) => (await engine.execute(sql)).rows;
  // The merge stops in the middle, after it has chosen its parts.
  const writePart = store.writePart;
  let release;
  let reached;
  const atMerge = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  store.writePart = async function (metadata, rows, partition, identity, ...rest) {
    // Inserts of merging engines have level 1.
    if (identity !== undefined && identity.level > 1) {
      reached();
      await gate;
    }
    return writePart.call(this, metadata, rows, partition, identity, ...rest);
  };
  try {
    await query('CREATE TABLE t (id UInt64, v UInt8) ENGINE=ReplacingMergeTree ORDER BY id');
    for (let index = 0; index < 4; index += 1) await query(`INSERT INTO t VALUES (1, ${index})`);
    await atMerge;
    await query('INSERT INTO t VALUES (1, 9), (2, 9)');
    assert.equal(Number((await query('SELECT count() AS c FROM t'))[0].c), 6);
    let isDeleted = false;
    const deletion = query('ALTER TABLE t DELETE WHERE id = 2 SETTINGS mutations_sync = 1').then(() => { isDeleted = true; });
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    assert.equal(isDeleted, false);
    release();
    await deletion;
    assert.deepEqual((await query('SELECT id, v FROM t ORDER BY v')).map(({ id, v }) => [Number(id), v]), [[1, 3], [1, 9]]);
    assert.deepEqual((await query('SELECT id, v FROM t FINAL')).map(({ id, v }) => [Number(id), v]), [[1, 9]]);
    assert.deepEqual(errors, []);
  } finally {
    release();
    await store.close?.();
    await rm(root, { recursive: true, force: true });
  }
});

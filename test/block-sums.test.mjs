import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';

test('MergeTree integer sums match row evaluation across parts, overflow and deletion masks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-sums-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE orders (id UInt32, amount UInt64, delta Int64, label Nullable(Int8)) ENGINE=MergeTree ORDER BY id');
  const sql = 'SELECT count() AS n, count(*) AS c, sum(amount) AS a, sum(amount) AS b, sum(delta) AS d, sum(id) AS ids FROM orders';
  async function check(expected) {
    const result = await engine.execute(sql);
    const scanned = await engine.execute(sql + ' WHERE id > 0');
    assert.deepEqual(result.rows, [expected]);
    assert.deepEqual(result.rows, scanned.rows);
    assert.equal(result.statistics.rowsRead, scanned.statistics.rowsRead);
    assert.equal(result.statistics.bytesRead, scanned.statistics.bytesRead);
  }
  const empty = { n: 0n, c: 0n, a: 0n, b: 0n, d: 0n, ids: 0n };
  await check(empty);
  await engine.execute('INSERT INTO orders VALUES (1,18446744073709551615,9223372036854775807,NULL),(2,2,1,4)');
  await engine.execute('INSERT INTO orders VALUES (3,3,-1,NULL)');
  await check({ n: 3n, c: 3n, a: 4n, b: 4n, d: 9223372036854775807n, ids: 6n });
  await engine.execute('DELETE FROM orders WHERE id = 3');
  await check({ n: 2n, c: 2n, a: 1n, b: 1n, d: -9223372036854775808n, ids: 3n });
  assert.deepEqual((await engine.execute('SELECT sum(label) AS v FROM orders WHERE id = 1')).rows, [{ v: null }]);
  assert.deepEqual((await engine.execute('SELECT sum(id + 1) AS v FROM orders')).rows, [{ v: 5n }]);
  await engine.execute('DELETE FROM orders WHERE id > 0');
  await check(empty);
});

test('sums resolve default expressions for parts written before a column was added', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-defaults-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE events (id UInt64) ENGINE=MergeTree ORDER BY id');
  await engine.execute('INSERT INTO events VALUES (1),(2)');
  await engine.execute('ALTER TABLE events ADD COLUMN amount UInt64 DEFAULT id + 1');
  await engine.execute('INSERT INTO events VALUES (3,10)');
  const result = await engine.execute('SELECT count() AS n, sum(amount) AS total FROM events');
  assert.deepEqual(result.rows, [{ n: 3n, total: 15n }]);
});

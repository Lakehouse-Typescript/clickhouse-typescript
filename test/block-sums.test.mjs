import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { createStreamingAggregation } from '../dist/sql/streaming-aggregates.js';

test('mixed column aggregates build only the first row of each group across blocks', () => {
  const key = { kind: 'identifier', name: 'k' };
  const value = { kind: 'identifier', name: 'v' };
  const calls = ['count', 'min', 'max', 'sum', 'avg', 'uniqexact'].map((name) =>
    ({ kind: 'function', name, arguments: [value] }));
  const stream = createStreamingAggregation([key], calls, {
    typeOf: (expression) => expression === key ? 'UInt32' : 'Nullable(Int64)',
    evaluator: ({ name }) => (row) => row[name],
  });
  const materialized = [];
  function scan(k, v) {
    const add = stream.bindColumns(new Map([['k', k], ['v', v]]), (index) => {
      materialized.push(k[index]);
      return { k: k[index], v: v[index] };
    });
    assert.equal(typeof add, 'function');
    for (let i = 0; i < k.length; i++) add(i);
  }
  scan([2, 1, 2], [null, 8n, null]);
  scan([1, 2, 1, 3], [-2n, 4n, 8n, null]);
  assert.deepEqual(materialized, [2, 1, 3]);
  assert.deepEqual(stream.finish().map(({ firstRow, value }) =>
    [firstRow.k, ...calls.map((_, index) => value(index))]), [
    [2, 1n, 4n, 4n, 4n, 4, 1n],
    [1, 3n, -2n, 8n, 14n, 14 / 3, 2n],
    [3, 0n, null, null, null, null, 0n],
  ]);
});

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
    const scanned = await engine.execute(sql + ' WHERE id > 0 AND id % 1 = 0');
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

test('column aggregates match row evaluation across filtered groups, nulls and overflow', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-groups-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt64, k Int32, v Nullable(Int64), u UInt64) ' +
    'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
  await engine.execute('INSERT INTO t VALUES (1,0,9223372036854775807,18446744073709551615),' +
    '(2,-1,NULL,9007199254740993),(3,0,1,2),(4,2,-5,0),(5,-1,NULL,9007199254740992)');
  await engine.execute('INSERT INTO t VALUES (6,0,NULL,5),(7,2,-9223372036854775808,1)');
  const projection = 'count() AS n, count(*) AS c, sum(v) AS s, avg(v) AS a, sum(u) AS total, ' +
    'count(v) AS present, min(v) AS lo, max(v) AS hi, uniqExact(v) AS distinct_values';
  async function compare(filter, grouped, settings = '') {
    const sql = 'SELECT ' + (grouped ? 'k, ' : '') + projection + ' FROM t WHERE (' + filter + ')';
    const suffix = (grouped ? ' GROUP BY k ORDER BY k' : '') + settings;
    const actual = await engine.execute(sql + suffix);
    // The modulo expression forces the row evaluator without changing which rows match.
    const reference = await engine.execute(sql + ' AND id % 1 = 0' + suffix);
    assert.deepEqual(actual.rows, reference.rows, sql);
    assert.deepEqual(actual.columnTypes, reference.columnTypes);
    assert.equal(actual.statistics.rowsRead, reference.statistics.rowsRead);
    assert.equal(actual.statistics.bytesRead, reference.statistics.bytesRead);
    return actual.rows;
  }
  const groups = await compare('id > 0', true);
  assert.deepEqual(groups.map(({ k, n, s }) => [k, n, s]), [
    [-1, 2n, null], [0, 3n, -9223372036854775808n], [2, 2n, 9223372036854775803n],
  ]);
  for (const grouped of [false, true]) {
    await compare('id >= 2 AND (k = 0 OR u > 9007199254740992)', grouped);
    await compare('id != 2 AND id <= 5', grouped);
    await compare('id = 42', grouped);
  }
  await engine.execute('DELETE FROM t WHERE id IN (1,2,4)');
  await compare('id > 0', true);
  assert.deepEqual(await compare('id > 0', true, ' SETTINGS apply_deleted_mask=0'), groups);
  assert.deepEqual((await engine.execute(
    'SELECT k, count(v) AS c, sumIf(u, id > 5) AS s FROM t GROUP BY k ORDER BY k',
  )).rows, [{ k: -1, c: 0n, s: 0n }, { k: 0, c: 1n, s: 5n }, { k: 2, c: 1n, s: 1n }]);
});

test('mixed aggregates preserve floating point order, decimal totals and string comparisons', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-mixed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, k UInt8, x Float64, y Nullable(Float64), ' +
    'd Decimal(18, 2), label Nullable(String)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=5');
  for (let start = 0; start < 40; start += 20) {
    const rows = Array.from({ length: 20 }, (_, i) => {
      const id = start + i;
      const x = [1e16, 1, -1e16, 0.125][id % 4];
      const label = [null, "'a'", "'\u{10000}'", "'\ue000'"][id % 4];
      return `(${id},${id % 3},${x},${id % 5 === 0 ? 'NULL' : x},'${id}.25',${label})`;
    });
    await engine.execute('INSERT INTO t VALUES ' + rows.join(','));
  }
  for (const grouped of [false, true]) {
    const sql = 'SELECT ' + (grouped ? 'k, ' : '') +
      'sum(x), avg(x), sum(y), avg(y), count(y), min(y), max(y), sum(d), avg(d), ' +
      'min(label), max(label), count(label), uniqExact(label) FROM t WHERE id >= 0';
    const suffix = grouped ? ' GROUP BY k ORDER BY k' : '';
    const actual = await engine.execute(sql + suffix);
    const reference = await engine.execute(sql + ' AND id % 1 = 0' + suffix);
    assert.deepEqual(actual.rows, reference.rows);
    assert.deepEqual(actual.columnTypes, reference.columnTypes);
  }
  assert.deepEqual((await engine.execute(
    'SELECT countIf(k) AS n, minIf(x, k = 2) AS lo, maxIf(x, k = 1) AS hi FROM t WHERE id < 3',
  )).rows, [{ n: 2n, lo: -1e16, hi: 1 }]);
});

test('physical offsets remain available after scanning full and partially masked granules', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-offsets-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt64) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=3');
  await engine.execute('INSERT INTO t SELECT number FROM numbers(11)');
  async function offsets(filter) {
    const blocks = [];
    for await (const block of store.scanBlocks('default', 't', ['id'], undefined, filter)) blocks.push(block);
    return blocks.map((block) => {
      assert.equal(block.rowOffsets, block.rowOffsets);
      assert.deepEqual(block.rowOffsets, block.columns.get('id').map(Number));
      return block.rowOffsets;
    });
  }
  assert.deepEqual(await offsets(), [[0, 1, 2], [3, 4, 5], [6, 7, 8], [9, 10]]);
  await engine.execute('DELETE FROM t WHERE id IN (0,1,2,4,8)');
  assert.deepEqual(await offsets(), [[3, 5], [6, 7], [9, 10]]);
  assert.deepEqual(await offsets({ columns: ['id'], test: ({ id }) => id % 2n === 1n }), [[3, 5], [7], [9]]);
  await engine.execute('DELETE FROM t WHERE id IN (3,9)');
  assert.deepEqual(await offsets(), [[5], [6, 7], [10]]);
});

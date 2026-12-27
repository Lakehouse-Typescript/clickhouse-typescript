import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ClickHouseEngine, MergeTreeStore } from '../dist/index.js';
import { bindColumnPredicate, createColumnTestLookup } from '../dist/sql/compiled-expressions.js';
import { parseExpression } from '../dist/sql/parser.js';
import { createStreamingAggregation } from '../dist/sql/streaming-aggregates.js';
import { queryText, withEngine } from './helpers/sql-cases.mjs';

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

test('arithmetic keys and aggregate inputs build only one row per group across blocks', () => {
  const calls = ['sum(v * (k + 1))', 'sumIf(v - 1, flag)', 'argMaxIf(k + 1, v * 2, flag)'].map(parseExpression);
  const stream = createStreamingAggregation([parseExpression('k % 2')], calls, {
    typeOf: (expr) => expr.name === 'flag' ? 'UInt8' : 'Int32',
    evaluator: () => () => assert.fail('unexpected row evaluation'),
  });
  const built = [];
  function scan(k, v, flag) {
    const add = stream.bindColumns(new Map(Object.entries({ k, v, flag })), (i) => {
      built.push(k[i]);
      return { k: k[i] };
    });
    assert.equal(typeof add, 'function');
    k.forEach((_, i) => add(i));
  }
  assert.equal(stream.bindColumns(new Map([['k', [1]], ['flag', [1]]]), assert.fail), undefined);
  scan([1, 2, 3], [5, 6, 3], [1, 0, 1]);
  scan([4, 5], [7, -1], [1, 0]);
  assert.deepEqual(built, [1, 2]);
  assert.deepEqual(stream.finish().map(({ value }) => calls.map((_, i) => value(i))), [
    [16n, 6n, 2], [53n, 6n, 5],
  ]);
});

test('MergeTree arithmetic matches row evaluation for nullable inputs, wide products and deleted rows', () =>
  withEngine(async (engine) => {
    await engine.execute('CREATE TABLE t (id UInt32, k UInt8, v Nullable(Int32), u UInt64, price Float64) ' +
      'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
    await engine.execute('INSERT INTO t VALUES (1,1,2147483647,18446744073709551615,1e16),' +
      '(2,0,-2147483648,9007199254740993,0.25),(3,1,NULL,0,0)');
    await engine.execute('INSERT INTO t VALUES (4,0,3,1,1),(5,1,-7,2,-1e16),(6,2,NULL,3,1.25)');
    async function compare() {
      for (const key of ['', 'k', 'id % 3', 'k, id % 2']) {
        const sql = 'SELECT ' + (key ? key + ', ' : '') +
          'sum((u + 1) * 2) AS wrapped, min(v * v) AS square, avg(price * (v - 1) / 3) AS mean, ' +
          'count(v + 1) AS n, sumIf(price * v, k) AS paid, argMin(id + 1, v - 2) AS first, ' +
          'uniqExact(v + 1) AS distinct_values FROM t WHERE id > 0';
        const suffix = key ? ' GROUP BY ' + key + ' ORDER BY ' + key : '';
        const actual = await engine.execute(sql + suffix);
        const reference = await engine.execute(sql + ' AND id % 1 = 0' + suffix);
        assert.deepEqual(actual.rows, reference.rows, sql + suffix);
        assert.deepEqual(actual.columnTypes, reference.columnTypes);
        assert.deepEqual(actual.statistics, reference.statistics);
      }
    }
    await compare();
    const single = await engine.execute('SELECT sum(u + 1) AS wrapped, sum(v * v) AS square FROM t WHERE id = 1');
    assert.deepEqual(single.rows, [{ wrapped: 0n, square: 2147483647n ** 2n }]);
    await engine.execute('DELETE FROM t WHERE id IN (1, 4)');
    await compare();
    for (const call of ['sumIf(id % k, k)', 'argMaxIf(id, id % k, k)']) {
      await assert.rejects(engine.execute('SELECT ' + call + ' FROM t'), /Division by zero/);
      await engine.execute('SELECT ' + call + ' FROM t WHERE k');
    }
  }));

test('argMin, argMax, any and anyLast share state across column blocks and row fallback', () => {
  const [k, v, score] = ['k', 'v', 'score'].map((name) => ({ kind: 'identifier', name }));
  const calls = [
    ...['argmin', 'argmax'].map((name) => ({ kind: 'function', name, arguments: [v, score] })),
    ...['any', 'anylast'].map((name) => ({ kind: 'function', name, arguments: [v] })),
  ];
  const stream = createStreamingAggregation([k], calls, {
    typeOf: (expr) => expr === k ? 'UInt32' : expr === score ? 'Nullable(UInt64)' : 'Nullable(String)',
    evaluator: ({ name }) => (row) => row[name],
  });
  const built = [];
  function scan(keys, values, scores) {
    const columns = new Map([['k', keys], ['v', values], ['score', scores]]);
    const add = stream.bindColumns(columns, (i) => {
      built.push(keys[i]);
      return { k: keys[i], v: values[i], score: scores[i] };
    });
    assert.equal(typeof add, 'function');
    keys.forEach((_, i) => add(i));
  }
  const high = 2n ** 53n;
  scan([1, 2, 1, 3], ['a', null, 'b', 'c'], [high, 1n, high + 1n, null]);
  assert.equal(stream.bindColumns(new Map([['k', [1]], ['v', ['x']]]), assert.fail), undefined);
  stream.add({ k: 1, v: 'low', score: 0n });
  scan([1, 1, 1, 2], [null, 'tie', 'last', null], [high + 2n, high + 1n, null, null]);
  assert.deepEqual(built, [1, 2, 3]);
  assert.deepEqual(stream.finish().map(({ value }) => calls.map((_, i) => value(i))), [
    ['low', 'b', 'a', 'last'],
    [null, null, null, null],
    [null, null, 'c', 'c'],
  ]);
});

test('MergeTree value selection matches row evaluation across parts, byte keys and deletes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, k UInt8, label Nullable(String), score Nullable(Int32)) ' +
    'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
  async function compare() {
    for (const grouped of [false, true]) {
      const sql = 'SELECT ' + (grouped ? 'k, ' : '') +
        'argMin(label, score) AS lo, argMax(label, score) AS hi, any(id) AS a, anyLast(id) AS b, ' +
        'any(label) AS c, anyLast(label) AS d, count() AS n FROM t WHERE id > 0';
      const suffix = grouped ? ' GROUP BY k ORDER BY k' : '';
      const actual = await engine.execute(sql + suffix);
      const reference = await engine.execute(sql + ' AND id % 1 = 0' + suffix);
      assert.deepEqual(actual.rows, reference.rows);
      assert.deepEqual(actual.columnTypes, reference.columnTypes);
      assert.equal(actual.statistics.rowsRead, reference.statistics.rowsRead);
      assert.equal(actual.statistics.bytesRead, reference.statistics.bytesRead);
    }
  }
  await compare();
  await engine.execute("INSERT INTO t VALUES (1,1,'a',3),(2,2,NULL,4),(3,1,'b',8),(4,2,'c',NULL)");
  await engine.execute("INSERT INTO t VALUES (5,1,'d',8),(6,1,NULL,20),(7,1,'e',-2),(8,2,'f',4),(9,3,NULL,NULL)");
  await compare();
  await engine.execute('DELETE FROM t WHERE id IN (3, 7)');
  await compare();
  const computed = await engine.execute('SELECT argMax(label, score + 1) AS hi, argMin(id + 1, score) AS lo FROM t WHERE k = 1');
  assert.deepEqual(computed.rows, [{ hi: 'd', lo: 2n }]);
});

test('column grouping materializes one row per distinct key across column and row batches', () => {
  const keys = ['region', 'channel'].map((name) => ({ kind: 'identifier', name }));
  const stream = createStreamingAggregation(keys, [{ kind: 'function', name: 'count', arguments: [] }], {
    typeOf: () => 'Nullable(String)',
    evaluator: ({ name }) => (row) => row[name],
    keyOf: (values) => JSON.stringify(values),
  });
  const materialized = [];
  function scan(region, channel) {
    const add = stream.bindColumns(new Map([['region', region], ['channel', channel]]), (i) => {
      materialized.push([region[i], channel[i]]);
      return { region: region[i], channel: channel[i] };
    });
    assert.equal(typeof add, 'function');
    for (let i = 0; i < region.length; i++) add(i);
  }
  scan(['a', 'a:', 'a', null], [':b', 'b', ':b', '']);
  assert.equal(stream.bindColumns(new Map([['region', ['a']]]), assert.fail), undefined);
  stream.add({ region: 'a:', channel: 'b' });
  stream.add({ region: '', channel: null });
  scan([null, '', 'a', 'null'], ['', null, ':b', '']);
  assert.deepEqual(materialized, [['a', ':b'], ['a:', 'b'], [null, ''], ['null', '']]);
  assert.deepEqual(stream.finish().map(({ firstRow, value }) => [firstRow.region, firstRow.channel, value(0)]), [
    ['a', ':b', 3n], ['a:', 'b', 2n], [null, '', 2n], ['', null, 2n], ['null', '', 1n],
  ]);
});

test('MergeTree groups nullable and composite columns like row evaluation across parts and masks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-keys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, region Nullable(String), channel LowCardinality(String), ' +
    'k UInt64, v Nullable(Int32)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
  await engine.execute("INSERT INTO t VALUES (1,'a',':b',9007199254740992,2),(2,'a:','b',9007199254740992,3)," +
    "(3,NULL,'web',1,NULL),(4,'','web',1,4),(5,'a',':b',9007199254740993,-5)");
  await engine.execute("INSERT INTO t VALUES (6,'a',':b',9007199254740992,7),(7,NULL,'web',1,NULL)," +
    "(8,'東京','app',0,8),(9,'東京','app',0,9)");
  async function compare(keys) {
    const sql = 'SELECT ' + keys + ', count() AS n, sum(v) AS total, min(id) AS lo, max(id) AS hi FROM t WHERE id > 0';
    const suffix = ' GROUP BY ' + keys + ' ORDER BY ' + keys;
    const actual = await engine.execute(sql + suffix);
    const reference = await engine.execute(sql + ' AND id % 1 = 0' + suffix);
    assert.deepEqual(actual.rows, reference.rows, keys);
    assert.deepEqual(actual.columnTypes, reference.columnTypes);
    assert.equal(actual.statistics.rowsRead, reference.statistics.rowsRead);
    assert.equal(actual.statistics.bytesRead, reference.statistics.bytesRead);
    return actual.rows;
  }
  for (const keys of ['region', 'channel', 'region, channel', 'channel, k']) await compare(keys);
  const groups = await compare('region, channel, k');
  assert.equal(groups.length, 6);
  assert.deepEqual(groups.find((r) => r.lo === 1), {
    region: 'a', channel: ':b', k: 9007199254740992n, n: 2n, total: 9n, lo: 1, hi: 6,
  });
  assert.equal(groups.find((r) => r.region === null).total, null);
  await engine.execute('DELETE FROM t WHERE id IN (1, 3, 5, 8)');
  assert.equal((await compare('region, channel, k')).length, 5);
});

test('high-cardinality grouping keeps earlier groups when later keys use the encoded fallback', () => {
  const keys = ['a', 'b', 'c'].map((name) => ({ kind: 'identifier', name }));
  const stream = createStreamingAggregation(keys, [{ kind: 'function', name: 'count', arguments: [] }], {
    typeOf: () => 'UInt32',
    evaluator: ({ name }) => (row) => row[name],
    keyOf: (values) => JSON.stringify(values),
  });
  const ids = Array.from({ length: 5000 }, (_, i) => i);
  const columns = new Map([['a', ids], ['b', ids], ['c', ids]]);
  const add = stream.bindColumns(columns, (i) => ({ a: i, b: i, c: i }));
  for (const i of ids) add(i);
  for (const i of ids) stream.add({ a: i, b: i, c: i });
  for (const i of ids) add(i);
  const groups = stream.finish();
  assert.equal(groups.length, ids.length);
  assert.ok(groups.every(({ firstRow, value }, i) => firstRow.a === i && value(0) === 3n));
});

test('column grouping distinguishes signed zeros, NaN payloads and byte strings by content', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-special-keys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, k Float64, label String) ENGINE=MergeTree ORDER BY id');
  const nan = (payload) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(0x7ff8000000000000n + payload);
    return bytes.readDoubleLE();
  };
  await engine.executeNativeInsert('INSERT INTO t FORMAT Native', [
    { id: 1, k: 0, label: Buffer.of(255) }, { id: 2, k: -0, label: Buffer.of(255) },
    { id: 3, k: nan(1n), label: 'x' }, { id: 4, k: nan(2n), label: 'x' },
    { id: 5, k: 0, label: Buffer.of(255) }, { id: 6, k: 0, label: Buffer.of(254) },
  ]);
  const groups = async (keys) => (await engine.execute(
    'SELECT min(id) AS first, count() AS n FROM t GROUP BY ' + keys + ' ORDER BY first',
  )).rows.map(({ first, n }) => [first, n]);
  assert.deepEqual(await groups('k'), [[1, 3n], [2, 1n], [3, 1n], [4, 1n]]);
  assert.deepEqual(await groups('label'), [[1, 3n], [3, 2n], [6, 1n]]);
  assert.deepEqual(await groups('k, label'), [[1, 2n], [2, 1n], [3, 1n], [4, 1n], [6, 1n]]);
  const sql = 'SELECT uniqExact(k, label) AS n, uniqExactIf(k, label, id < 6) AS filtered, ' +
    'count(DISTINCT k) AS floats, uniqExactIf(k, id < 4) AS selected FROM t';
  for (const suffix of ['', ' SETTINGS rows_before_aggregation=1']) {
    assert.deepEqual((await engine.execute(sql + suffix)).rows, [{ n: 5n, filtered: 4n, floats: 4n, selected: 3n }]);
  }
});

test('uniqExact keeps binary strings separate from text that spells their internal key', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-uniq-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, k UInt8, s Nullable(String)) ENGINE=MergeTree ORDER BY id');
  await engine.executeNativeInsert('INSERT INTO t FORMAT Native', [
    { id: 1, k: 1, s: Buffer.of(255) }, { id: 2, k: 1, s: '\0bytes:ff' },
    { id: 3, k: 1, s: Buffer.of(255) }, { id: 4, k: 2, s: null }, { id: 5, k: 2, s: '\0bytes:ff' },
  ]);
  for (const filter of ['', ' WHERE id % 1 = 0']) {
    const sql = 'SELECT k, uniqExact(s) AS n FROM t' + filter + ' GROUP BY k ORDER BY k';
    assert.deepEqual((await engine.execute(sql)).rows, [{ k: 1, n: 2n }, { k: 2, n: 1n }]);
  }
  assert.deepEqual((await engine.execute('SELECT uniqExact(s) AS n FROM t')).rows, [{ n: 2n }]);
});

test('Memory and MergeTree count native strings and Float32 values by their stored bytes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-native-keys-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const nan = (payload) => {
    const bytes = Buffer.alloc(8);
    bytes.writeBigUInt64LE(0x7ff8000000000000n + payload);
    return bytes.readDoubleLE();
  };
  // Only the third NaN has a different payload after narrowing to Float32.
  const rows = ['東京', Buffer.from('東京'), Buffer.of(255), Buffer.of(255), null].map((s, i) => {
    const x = nan([1n, 2n, 1n << 29n, 1n, 2n][i]);
    return { id: i, s, x, y: x, flag: i === 3 ? 0 : 1 };
  });
  for (const [table, storage] of [['mem', 'Memory'], ['mt', 'MergeTree ORDER BY id']]) {
    await engine.execute(`CREATE TABLE ${table} (id UInt32, s Nullable(String), x Float32, y Float64, flag UInt8) ENGINE=${storage}`);
    await engine.executeNativeInsert(`INSERT INTO ${table} FORMAT Native`, rows);
    for (const suffix of ['', ' SETTINGS rows_before_aggregation=1']) {
      const counts = await engine.execute('SELECT uniqExact(s) AS strings, countIf(DISTINCT s,flag) AS selected, ' +
        'uniqExact(x) AS narrow, uniqExact(y) AS wide, uniqExactIf(x,flag,flag) AS pairs FROM ' + table + suffix);
      assert.deepEqual(counts.rows, [{ strings: 2n, selected: 2n, narrow: 2n, wide: 3n, pairs: 2n }], table + suffix);
      const sizes = async (key) => (await engine.execute(
        `SELECT count() AS n FROM ${table} GROUP BY ${key} ORDER BY n` + suffix,
      )).rows.map(({ n }) => n);
      assert.deepEqual(await sizes('s'), [1n, 2n, 2n]);
      assert.deepEqual(await sizes('x'), [1n, 4n]);
    }
  }
});

test('float distinct counts bind columns and share exact keys with row evaluation', () => {
  const [k, x, flag] = ['k', 'x', 'flag'].map((name) => ({ kind: 'identifier', name }));
  const types = { k: 'UInt32', x: 'Nullable(Float64)', flag: 'Nullable(UInt8)' };
  const calls = [
    { kind: 'function', name: 'uniqexact', arguments: [x] },
    { kind: 'function', name: 'uniqexactif', arguments: [x, flag] },
  ];
  const stream = createStreamingAggregation([k], calls, {
    typeOf: ({ name }) => types[name],
    evaluator: ({ name }) => (row) => row[name],
  });
  const built = [];
  const keys = [1, 1, 1, 1, 1, 1, 2, 3];
  const values = [0, -0, NaN, Infinity, -Infinity, null, null, 1];
  const flags = [1, 2, 1, null, 0, 1, 1, 0];
  const add = stream.bindColumns(new Map([['k', keys], ['x', values], ['flag', flags]]), (i) => {
    built.push(keys[i]);
    return { k: keys[i] };
  });
  assert.equal(typeof add, 'function');
  keys.forEach((_, i) => add(i));
  stream.add({ k: 1, x: NaN, flag: 1 });
  stream.add({ k: 1, x: Infinity, flag: 1 });
  keys.forEach((_, i) => add(i));
  assert.deepEqual(built, [1, 2, 3]);
  assert.deepEqual(stream.finish().map(({ value }) => [value(0), value(1)]), [[5n, 4n], [0n, 0n], [1n, 0n]]);
});

test('multi-column distinct counts share state across blocks and row evaluation', () => {
  const [k, a, b, flag] = ['k', 'a', 'b', 'flag'].map((name) => ({ kind: 'identifier', name }));
  const types = { k: 'UInt32', a: 'Nullable(String)', b: 'Nullable(String)', flag: 'Nullable(UInt8)' };
  const calls = [
    { kind: 'function', name: 'uniqexact', arguments: [a, b] },
    { kind: 'function', name: 'uniqexactif', arguments: [a, b, k, flag] },
  ];
  const stream = createStreamingAggregation([k], calls, {
    typeOf: ({ name }) => types[name],
    evaluator: ({ name }) => (row) => row[name],
    keyOf: (values) => JSON.stringify(values),
  });
  const built = [];
  function scan(keys, left, right, flags) {
    const add = stream.bindColumns(new Map([['k', keys], ['a', left], ['b', right], ['flag', flags]]), (i) => {
      built.push(keys[i]);
      return { k: keys[i] };
    });
    assert.equal(typeof add, 'function');
    keys.forEach((_, i) => add(i));
  }
  scan([1, 2, 1], ['a', 'a', 'a:'], [':b', ':b', 'b'], [1, null, 0]);
  assert.equal(stream.bindColumns(new Map([['k', [1]], ['a', ['a']], ['flag', [1]]]), assert.fail), undefined);
  stream.add({ k: 1, a: 'a', b: ':b', flag: 1 });
  stream.add({ k: 1, a: 'x', b: '', flag: 2 });
  scan([1, 1, 2, 3], ['x', 'a', null, null], ['', null, 'b', null], [1, 1, 1, 1]);
  assert.deepEqual(built, [1, 2, 3]);
  assert.deepEqual(stream.finish().map(({ value }) => [value(0), value(1)]), [[3n, 2n], [1n, 0n], [0n, 0n]]);
});

test('distinct tuples reuse prefixes and keep counting after the prefix limit', () => {
  const [k, a, b, c] = ['k', 'a', 'b', 'c'].map((name) => ({ kind: 'identifier', name }));
  let encoded = 0;
  const stream = createStreamingAggregation([k], [{ kind: 'function', name: 'uniqexact', arguments: [a, b, c] }], {
    typeOf: () => 'UInt32',
    evaluator: ({ name }) => (row) => row[name],
    keyOf: (values) => { encoded += 1; return JSON.stringify(values); },
  });
  const ids = Array.from({ length: 5000 }, (_, i) => i);
  const keys = ids.map((i) => i % 2);
  const add = stream.bindColumns(new Map([['k', keys], ['a', ids], ['b', ids], ['c', ids]]), (i) => ({ k: keys[i] }));
  for (let i = 0; i < 100; i += 1) add(i);
  assert.equal(encoded, 0);
  for (const i of ids) add(i);
  assert.ok(encoded > 0);
  for (const i of ids) stream.add({ k: keys[i], a: i, b: i, c: i });
  stream.add({ k: 0, a: 0, b: 0, c: 1 });
  stream.add({ k: 1, a: 0, b: 0, c: 0 });
  stream.add({ k: 2, a: 0, b: 0, c: 0 });
  assert.deepEqual(stream.finish().map(({ value }) => value(0)), [2501n, 2501n, 1n]);
});

test('MergeTree distinct tuples match full groups across parts, filters and deletes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-distinct-tuples-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, k UInt8, a Nullable(String), b LowCardinality(String), ' +
    'n Nullable(UInt64), flag Nullable(Bool)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
  async function compare(grouped, condition) {
    const sql = 'SELECT ' + (grouped ? 'k, ' : '') +
      'uniqExact(a, b) AS pairs, uniqExact(a, b, n) AS triples, ' +
      `uniqExactIf(a, b, n, ${condition}) AS selected, count() AS total FROM t WHERE id > 0` +
      (grouped ? ' GROUP BY k ORDER BY k' : '');
    const actual = await engine.execute(sql);
    const reference = await engine.execute(sql + ' SETTINGS rows_before_aggregation=1');
    assert.deepEqual(actual.rows, reference.rows, sql);
    assert.deepEqual(actual.columnTypes, reference.columnTypes);
    assert.deepEqual(actual.statistics, reference.statistics);
    return actual.rows;
  }
  assert.deepEqual(await compare(false, 'flag'), [{ pairs: 0n, triples: 0n, selected: 0n, total: 0n }]);
  const high = 2n ** 53n;
  const row = { id: 1, k: 1, a: Buffer.of(255), b: '', n: high, flag: true };
  await engine.executeNativeInsert('INSERT INTO t FORMAT Native', [
    row, { ...row, id: 2, n: high + 1n }, { ...row, id: 3, a: 'a:', b: 'b', flag: null },
    { ...row, id: 4, k: 2, a: null },
  ]);
  await engine.executeNativeInsert('INSERT INTO t FORMAT Native', [
    { ...row, id: 5, a: Buffer.of(255) }, { ...row, id: 6, a: 'a', b: ':b', flag: false },
    { ...row, id: 7, a: '\0bytes:ff', n: null }, { ...row, id: 8, k: 2, flag: false },
  ]);
  assert.deepEqual(await compare(true, 'flag'), [
    { k: 1, pairs: 4n, triples: 4n, selected: 2n, total: 6n },
    { k: 2, pairs: 1n, triples: 1n, selected: 0n, total: 2n },
  ]);
  await compare(false, 'id > 1 AND id < 7');
  await compare(true, 'id % 2 = 0');
  await assert.rejects(engine.execute(
    'SELECT uniqExactIf(a, intDiv(1, id - 1), flag) FROM t',
  ), /Division by zero/);
  await engine.execute('DELETE FROM t WHERE id IN (2, 3, 8)');
  assert.deepEqual(await compare(false, 'flag'), [{ pairs: 3n, triples: 2n, selected: 1n, total: 5n }]);
});

test('conditional aggregates bind flags and comparisons without dropping unmatched groups', () => {
  const k = { kind: 'identifier', name: 'k' };
  const v = { kind: 'identifier', name: 'v' };
  const flag = { kind: 'identifier', name: 'flag' };
  const positive = { kind: 'binary', operator: '>', left: k, right: { kind: 'literal', value: 0 } };
  const calls = [
    { kind: 'function', name: 'countif', arguments: [flag] },
    ...['sumif', 'avgif', 'minif', 'maxif'].map((name) => ({ kind: 'function', name, arguments: [v, flag] })),
    { kind: 'function', name: 'countif', arguments: [positive] },
    ...['countif', 'anyif', 'anylastif'].map((name) => ({ kind: 'function', name, arguments: [v, flag] })),
  ];
  const stream = createStreamingAggregation([k], calls, {
    typeOf: (expr) => expr === k ? 'Int32' : expr === v ? 'Nullable(Int64)' : 'Nullable(UInt8)',
    evaluator: () => () => assert.fail('unexpected row evaluation'),
  });
  const keys = [0, 1, 0, 1, 1, 1];
  const columns = new Map([['k', keys], ['v', [2n, null, 3n, 4n, 99n, -2n]]]);
  assert.equal(stream.bindColumns(columns, () => assert.fail()), undefined);
  columns.set('flag', [0, 1, null, 2, 0, 1]);
  const built = [];
  const add = stream.bindColumns(columns, (i) => {
    built.push(i);
    return { k: keys[i] };
  });
  assert.equal(typeof add, 'function');
  keys.forEach((_, i) => add(i));
  assert.deepEqual(built, [0, 1]);
  assert.deepEqual(stream.finish().map(({ value }) => calls.map((_, i) => value(i))), [
    [0n, null, null, null, null, 0n, 0n, null, null],
    [3n, 2n, 1, -2n, 4n, 4n, 2n, 4n, -2n],
  ]);
});

test('aggregate inputs are evaluated even when their rows cannot change the result', () => withEngine(async (engine) => {
  await engine.execute('CREATE TABLE t (id UInt32, flag UInt8) ENGINE=MergeTree ORDER BY id');
  await engine.execute('INSERT INTO t VALUES (1,1),(2,0)');
  const value = 'intDiv(1, 2 - id)';
  const calls = [
    `any(${value})`, `argMin(${value}, id)`, `argMax(${value}, -id)`,
    `argMinIf(id, ${value}, flag)`, `argMaxIf(${value}, id, flag)`, `uniqExactIf(id, ${value}, flag)`,
    ...['count', 'sum', 'avg', 'min', 'max', 'any', 'anyLast', 'uniqExact'].map((name) => `${name}If(${value}, flag)`),
  ];
  for (const suffix of ['', ' SETTINGS rows_before_aggregation=1']) {
    for (const call of calls) {
      const sql = `SELECT ${call} FROM t`;
      await assert.rejects(engine.execute(sql + suffix), /Division by zero/, sql + suffix);
      assert.equal(await queryText(engine, sql + ' WHERE flag' + suffix), '1', sql);
    }
  }
}));

test('string and nullable conditions build one row per group, including groups with no matches', () => {
  const types = { k: 'UInt32', s: 'LowCardinality(Nullable(String))', v: 'Nullable(UInt64)', flag: 'Nullable(UInt8)' };
  const conditions = [
    "s = 'web' AND v >= 9007199254740993", "s != 'web' OR v IS NULL", "s IS NOT NULL AND flag",
    "s < '😀'", "s = '\\xFF'", 'v != 0',
  ];
  const calls = conditions.map((sql) => ({ kind: 'function', name: 'countif', arguments: [parseExpression(sql)] }));
  const stream = createStreamingAggregation([parseExpression('k')], calls, {
    typeOf: (expr) => expr.kind === 'identifier' ? types[expr.name] : 'Nullable(UInt8)',
    evaluator: () => () => assert.fail('unexpected row evaluation'),
  });
  const built = [];
  function scan(k, s, v, flag) {
    const columns = new Map(Object.entries({ k, s, v, flag }));
    const add = stream.bindColumns(columns, (i) => {
      built.push(k[i]);
      return { k: k[i] };
    });
    assert.equal(typeof add, 'function');
    k.forEach((_, i) => add(i));
  }
  const high = 2n ** 53n;
  scan([1, 1, 2], ['web', null, null], [high, null, 0n], [1, 1, 1]);
  scan([1, 1, 1], [Buffer.from('web'), '\uE000', Buffer.of(255)], [high + 1n, 0n, null], [2, null, 0]);
  assert.deepEqual(built, [1, 2]);
  assert.deepEqual(stream.finish().map(({ value }) => calls.map((_, i) => value(i))), [
    [1n, 3n, 2n, 3n, 1n, 2n], [0n, 0n, 0n, 0n, 0n, 0n],
  ]);
});

test('bound ranges keep NULL out of both results and compare floats and wide integers without rounding', () => {
  const types = { x: 'Nullable(Float64)', u: 'Nullable(UInt64)' };
  const columns = new Map([
    ['x', [null, -Infinity, -0, 0.25, 1.5, 1.75, Infinity, NaN]],
    ['u', [null, 0n, 9007199254740992n, 9007199254740993n, 9007199254740994n]],
  ]);
  const bind = (sql) => bindColumnPredicate(parseExpression(sql), ({ name }) => types[name], columns);
  function matches(column, condition = '') {
    const sql = column + condition;
    const filter = bind(sql);
    assert.equal(typeof filter, 'function', sql);
    return columns.get(column).map((_, i) => i).filter(filter);
  }
  assert.deepEqual(matches('x', ' BETWEEN 0.25 AND 1.5'), [3, 4]);
  assert.deepEqual(matches('x', ' NOT BETWEEN 0.25 AND 1.5'), [1, 2, 5, 6, 7]);
  assert.deepEqual(matches('x', ' != 0'), [1, 3, 4, 5, 6, 7]);
  assert.deepEqual(matches('x'), [1, 3, 4, 5, 6, 7]);
  assert.deepEqual(matches('u', ' BETWEEN 9007199254740993 AND 9007199254740994'), [3, 4]);
  assert.deepEqual(matches('u'), [2, 3, 4]);
  assert.equal(bind('x NOT BETWEEN NULL AND 1'), undefined);
  assert.equal(bind('x BETWEEN 1 AND u'), undefined);
});

test('column comparisons preserve exact numbers, byte order and NULL on either side', () => {
  const types = {
    u: 'Nullable(UInt64)', x: 'Nullable(Float64)', s: 'LowCardinality(Nullable(String))', t: 'String',
    flag: 'Nullable(Bool)', start: 'DateTime64(3)', finish: 'DateTime64(3)', micros: 'DateTime64(6)', missing: 'Int32',
  };
  const high = 2n ** 53n;
  const columns = new Map([
    ['u', [null, 0n, high, high + 1n, 1n, 0n, 0n]],
    ['x', [0, null, Number(high), Number(high), 1.5, -0, NaN]],
    ['flag', [false, true, null, true, false, false, true]],
    ['s', ['😀', '\uE000', null, Buffer.of(255), Buffer.from('web')]],
    ['t', ['\uE000', '😀', 'app', 'z', 'web']],
    ['start', [high, high + 1n]], ['finish', [high + 1n, high]], ['micros', [1n, 2n]],
  ]);
  const typeOf = ({ name }) => types[name];
  const bind = (sql) => bindColumnPredicate(parseExpression(sql), typeOf, columns);
  function matches(sql) {
    const expression = parseExpression(sql);
    const test = bindColumnPredicate(expression, typeOf, columns);
    assert.equal(typeof test, 'function', sql);
    return [...columns.get(expression.left.name).keys()].filter(test);
  }
  assert.deepEqual(matches('u = x'), [2, 5]);
  assert.deepEqual(matches('u != x'), [3, 4, 6]);
  assert.deepEqual(matches('u > x'), [3]);
  assert.deepEqual(matches('u <= x'), [2, 4, 5]);
  assert.deepEqual(matches('flag = x'), [0, 5]);
  assert.deepEqual(matches('s < t'), [1]);
  assert.deepEqual(matches('s <> t'), [0, 1, 3]);
  assert.deepEqual(matches('start < finish'), [0]);
  assert.equal(bind('start < micros'), undefined);
  assert.equal(bind('u = s'), undefined);
  assert.equal(bind('x >= missing'), undefined);
  assert.equal(bind('u NOT BETWEEN 0 AND x'), undefined);
});

test('MergeTree compares columns in PREWHERE, WHERE and conditional aggregates across deletes', () => withEngine(async (engine) => {
  await engine.execute('CREATE TABLE t (id UInt32, k UInt32, v Nullable(Int32), actual Nullable(String), target String) ' +
    'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=3');
  await engine.execute("INSERT INTO t VALUES (1,1,-1,'a','b'),(2,1,NULL,'b','a'),(3,1,1,'b','a'),(4,1,0,NULL,'b')");
  await engine.execute("INSERT INTO t VALUES (5,2,1,'a','a'),(6,2,3,'x','y'),(7,2,2,'z','x'),(8,2,-1,'x','z')");
  async function compare() {
    const sql = 'SELECT k, sumIf(id, v < k) AS total, countIf(actual > target) AS n FROM t PREWHERE v <= k';
    const where = ' WHERE actual != target';
    const suffix = ' GROUP BY k ORDER BY k';
    const result = await engine.execute(sql + where + suffix);
    const reference = await engine.execute(sql + ' AND k % 1 = 0' + where + ' AND id % 1 = 0' + suffix);
    assert.deepEqual(result.rows, reference.rows);
    assert.deepEqual(result.columnTypes, reference.columnTypes);
    assert.deepEqual(result.statistics, reference.statistics);
    return result.rows;
  }
  assert.deepEqual(await compare(), [{ k: 1, total: 1n, n: 1n }, { k: 2, total: 8n, n: 1n }]);
  await engine.execute('DELETE FROM t WHERE id IN (1,7)');
  assert.deepEqual(await compare(), [{ k: 1, total: 0n, n: 1n }, { k: 2, total: 8n, n: 0n }]);
}));

test('column filters prepare a literal set and a wildcard pattern once across granules', () => {
  let sets = 0;
  let patterns = 0;
  const typeOf = ({ name }) => name === 'v' ? 'Nullable(Int32)' : 'Nullable(String)';
  const lookup = createColumnTestLookup({
    typeOf,
    constantMembership: (expr) => {
      sets++;
      const values = new Set(expr.constants.map((item) => item.value));
      return (value) => value === null ? null : values.has(value);
    },
    prepareLike: (pattern, insensitive) => {
      patterns++;
      assert.equal(pattern, 'w_b');
      assert.equal(insensitive, true);
      return (value) => /^w.b$/iu.test(value);
    },
  });
  const expr = parseExpression("v NOT IN (1, 3) AND label ILIKE 'w_b'");
  const resolved = { ...expr, left: { ...expr.left, constants: expr.left.values } };
  const columns = new Map([['v', [null, 1, 4]], ['label', ['web', 'web', null]]]);
  const bind = (condition) => bindColumnPredicate(condition, typeOf, columns, lookup);
  assert.equal(bind(expr), undefined); // Unresolved list
  assert.equal(bind({ ...resolved.left, shardValues: new Map() }), undefined);
  assert.equal(bind({ ...resolved.left, preparedSet: { types: [], keys: new Set() } }), undefined);
  assert.equal(bind(parseExpression("label LIKE 'a!_%' ESCAPE '!'")), undefined);
  assert.deepEqual([0, 1, 2].filter(bind(resolved)), []);
  assert.equal(patterns, 0);
  columns.set('v', [3, 4, 5]);
  columns.set('label', ['web', 'W😀B', 'wb']);
  assert.deepEqual([0, 1, 2].filter(bind(resolved)), [1]);
  columns.set('label', ['web', 'app', 'web']);
  assert.deepEqual([0, 1, 2].filter(bind(resolved)), [2]);
  assert.deepEqual([sets, patterns], [1, 1]);
});

test('MergeTree IN and LIKE match row evaluation across parts, NULL settings and deleted rows', async () => withEngine(async (engine) => {
  await engine.execute('CREATE TABLE t (id UInt32, v Nullable(Int32), label Nullable(String), channel LowCardinality(String)) ' +
    'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
  await engine.execute("INSERT INTO t VALUES (1,1,'web','a'),(2,NULL,'W😀B','b'),(3,2,NULL,'b'),(4,99,'store','a')");
  await engine.execute("INSERT INTO t VALUES (5,2,'a_b','c'),(6,3,'Wb','a'),(7,4,'ß','b'),(8,4,'\\xFF','c')");
  const projection = "SELECT id, countIf(label ILIKE 'w_b') AS matches, sumIf(id, v NOT IN (1, 2)) AS total, " +
    "countIf(channel IN ('a', 'c') AND label NOT LIKE 's%') AS other FROM t";
  async function compare(filter, setting = 0) {
    const from = projection + ' WHERE (' + filter + ')';
    const suffix = ' GROUP BY id ORDER BY id SETTINGS transform_null_in=' + setting;
    const result = await engine.execute(from + suffix);
    const reference = await engine.execute(from + ' AND id % 1 = 0' + suffix);
    assert.deepEqual(result.rows, reference.rows, filter);
    assert.deepEqual(result.columnTypes, reference.columnTypes);
    assert.deepEqual(result.statistics, reference.statistics);
    return result.rows.map((row) => row.id);
  }
  assert.deepEqual(await compare("label ILIKE 'w_b'"), [1, 2]);
  assert.deepEqual(await compare("label LIKE 'a\\\\_b'"), [5]);
  assert.deepEqual(await compare("label LIKE '_'"), [7, 8]);
  assert.deepEqual(await compare("label NOT ILIKE '%B%'"), [4, 7, 8]);
  assert.deepEqual(await compare("label IN ('\\xFF', 'ß', 'W😀B')"), [2, 7, 8]);
  assert.deepEqual(await compare("v IN ('2', 4, 99999999999) OR label IS NULL"), [3, 5, 7, 8]);
  assert.deepEqual(await compare('v NOT IN (1, 2)'), [4, 6, 7, 8]);
  assert.deepEqual(await compare('v NOT IN (1, 2)', 1), [2, 4, 6, 7, 8]);
  assert.deepEqual(await compare('v IN (2, NULL)', 1), [2, 3, 5]);
  await engine.execute('DELETE FROM t WHERE id IN (1, 7)');
  assert.deepEqual(await compare("channel IN ('a', 'b') AND label NOT LIKE 's%'"), [2, 6]);
  const pre = "SELECT id, label FROM t PREWHERE (label ILIKE 'w_b' OR label IS NULL)";
  const where = " WHERE channel NOT IN ('a', 'c')";
  const result = await engine.execute(pre + where);
  const reference = await engine.execute(pre + " AND length(ifNull(label, '')) >= 0" + where + ' AND id % 1 = 0');
  assert.deepEqual(result.rows, [{ id: 2, label: 'W😀B' }, { id: 3, label: null }]);
  assert.deepEqual(result.rows, reference.rows);
  assert.deepEqual(result.statistics, reference.statistics);
  await assert.rejects(engine.execute("SELECT id FROM t WHERE v IN ('invalid')"), /Cannot convert string/);
  const oversized = "label LIKE '" + '%'.repeat(65_537) + "'";
  await assert.rejects(engine.execute('SELECT id FROM t WHERE ' + oversized), /LIKE pattern exceeds/);
  assert.deepEqual((await engine.execute('SELECT id FROM t WHERE label IS NULL AND ' + oversized)).rows, []);
}));

test('MergeTree PREWHERE skips rejected granules and preserves WHERE, projections and computed totals', async () => withEngine(async (engine) => {
  await engine.execute('CREATE TABLE t (id UInt32, label Nullable(String), price Nullable(Float64)) ' +
    'ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=3');
  await engine.execute("INSERT INTO t VALUES (1,'app',2),(2,'app',3),(3,'app',4),(4,'web',1.5),(5,NULL,2),(6,'web',NULL)");
  await engine.execute("INSERT INTO t VALUES (7,'web',3.5),(8,'web',4),(9,'web',2),(10,NULL,1)");
  const from = " FROM t PREWHERE (label = 'web' OR label IS NULL)";
  const where = ' WHERE price BETWEEN 1.5 AND 3.5';
  async function compare(select) {
    const actual = await engine.execute(select + from + where);
    // Force row evaluation in both clauses without reading any extra columns.
    const reference = await engine.execute(select + from + " AND length(ifNull(label, '')) >= 0" + where + ' AND id % 1 = 0');
    assert.deepEqual(actual.rows, reference.rows);
    assert.deepEqual(actual.columnTypes, reference.columnTypes);
    assert.deepEqual(actual.statistics, reference.statistics);
    return actual.rows;
  }
  const totals = 'SELECT sum(id + 1) AS total, countIf(price >= 2.5) AS n';
  assert.deepEqual((await compare('SELECT id, price')).map((row) => row.id), [4, 5, 7, 9]);
  assert.deepEqual(await compare(totals), [{ total: 29n, n: 1n }]);
  const empty = await engine.execute("SELECT id, price FROM t PREWHERE label = 'missing'");
  const full = await engine.execute("SELECT id, price FROM t WHERE label = 'missing'");
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.statistics.rowsRead, 10);
  assert.ok(empty.statistics.bytesRead < full.statistics.bytesRead);
  await engine.execute('DELETE FROM t WHERE id IN (4, 9)');
  assert.deepEqual((await compare('SELECT id, price')).map((row) => row.id), [5, 7]);
  assert.deepEqual(await compare(totals), [{ total: 14n, n: 1n }]);
  assert.deepEqual((await engine.execute('SELECT id' + from + where + ' LIMIT 1 OFFSET 1')).rows, [{ id: 7 }]);
}));

test('MergeTree WHERE and aggregate filters match row evaluation across parts and deletes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-predicates-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, k UInt32, channel LowCardinality(String), label Nullable(String), ' +
    'v Nullable(Int32), flag Nullable(Bool)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
  await engine.execute("INSERT INTO t VALUES (1,1,'web','😀',4,true),(2,1,'app',NULL,NULL,false),(3,2,'web','',0,NULL)");
  await engine.execute("INSERT INTO t VALUES (4,2,'app','\\xFF',-1,true),(5,1,'web','\uE000',NULL,true),(6,3,'app',NULL,2,NULL)");
  async function compare(filter) {
    const sql = "SELECT k, count() AS n, countIf(label != '😀') AS other, sumIf(id, v > 0 OR label IS NULL) AS s, " +
      "argMaxIf(id, id, channel = 'web' AND flag) AS latest, uniqExactIf(label, v IS NOT NULL) AS labels " +
      'FROM t WHERE (' + filter + ')';
    const suffix = ' GROUP BY k ORDER BY k';
    const actual = await engine.execute(sql + suffix);
    const reference = await engine.execute(sql + ' AND id % 1 = 0' + suffix);
    assert.deepEqual(actual.rows, reference.rows, filter);
    assert.deepEqual(actual.columnTypes, reference.columnTypes);
    assert.deepEqual(actual.statistics, reference.statistics);
    return actual.rows;
  }
  for (const filter of ["channel = 'web'", "label < '😀'", "label = '\\xFF'", 'v != 0', 'label IS NULL OR flag',
    "v IS NOT NULL AND (channel <> 'app' OR label >= '😀')", "NOT (label = '😀')", "label = 'missing'"]) {
    await compare(filter);
  }
  await engine.execute('DELETE FROM t WHERE id IN (2, 3)');
  assert.deepEqual(await compare("channel = 'web' OR label IS NULL"), [
    { k: 1, n: 2n, other: 1n, s: 1n, latest: 5, labels: 1n },
    { k: 3, n: 1n, other: 0n, s: 6n, latest: 0, labels: 0n },
  ]);
});

test('conditional aggregates handle nullable flags and fall back for computed inputs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-conditions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, flag Nullable(Bool)) ENGINE=MergeTree ORDER BY id');
  await engine.execute('INSERT INTO t VALUES (1,true),(2,NULL),(3,false),(4,true)');
  const query = 'SELECT countIf(flag) AS n, sumIf(id, flag) AS s';
  assert.deepEqual((await engine.execute(query + ' FROM t')).rows, [{ n: 2n, s: 5n }]);
  assert.deepEqual((await engine.execute(query +
    ', sumIf(id + 1, flag) AS shifted, sumIf(id, id % 2 = 0) AS even FROM t',
  )).rows, [{ n: 2n, s: 5n, shifted: 7n, even: 6n }]);
});

test('filtered selection and distinct counts share state across blocks and row fallback', () => {
  const [k, v, score, flag] = ['k', 'v', 'score', 'flag'].map((name) => ({ kind: 'identifier', name }));
  const calls = [
    ...['argminif', 'argmaxif'].map((name) => ({ kind: 'function', name, arguments: [v, score, flag] })),
    { kind: 'function', name: 'uniqexactif', arguments: [v, flag] },
  ];
  const types = { k: 'UInt32', v: 'Nullable(String)', score: 'Nullable(UInt64)', flag: 'Nullable(UInt8)' };
  const stream = createStreamingAggregation([k], calls, {
    typeOf: ({ name }) => types[name],
    evaluator: ({ name }) => (row) => row[name],
  });
  const built = [];
  function scan(keys, values, scores, flags) {
    const columns = new Map([['k', keys], ['v', values], ['score', scores], ['flag', flags]]);
    const add = stream.bindColumns(columns, (i) => {
      built.push(keys[i]);
      return { k: keys[i] };
    });
    assert.equal(typeof add, 'function');
    keys.forEach((_, i) => add(i));
  }
  const high = 2n ** 53n;
  scan([1, 2, 1], ['a', 'ignored', 'b'], [high, 1n, high + 1n], [1, 0, 2]);
  assert.equal(stream.bindColumns(new Map([['k', [1]], ['v', ['x']], ['score', [1n]]]), assert.fail), undefined);
  stream.add({ k: 1, v: 'low', score: 0n, flag: 1 });
  stream.add({ k: 1, v: 'ignored', score: high + 2n, flag: null });
  scan([1, 1, 1, 2], [null, 'tie', 'a', 'ignored'], [high + 2n, high + 1n, null, 2n], [1, 1, 1, null]);
  assert.deepEqual(built, [1, 2]);
  assert.deepEqual(stream.finish().map(({ value }) => calls.map((_, i) => value(i))), [
    ['low', 'b', 4n], [null, null, 0n],
  ]);
});

test('MergeTree conditional selection and counts match full groups across parts and deletes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'block-filtered-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new MergeTreeStore(root, { mergeAfterParts: 100 });
  await store.open();
  const engine = new ClickHouseEngine(store);
  await engine.execute('CREATE TABLE t (id UInt32, k UInt8, v Nullable(String), score Nullable(UInt64), ' +
    'flag Nullable(UInt8)) ENGINE=MergeTree ORDER BY id SETTINGS index_granularity=2');
  async function compare(grouped, condition) {
    const sql = 'SELECT ' + (grouped ? 'k, ' : '') +
      `argMinIf(v, score, ${condition}) AS lo, argMaxIf(v, score, ${condition}) AS hi, ` +
      `anyIf(v, ${condition}) AS a, anyLastIf(v, ${condition}) AS b, countIf(v, ${condition}) AS c, ` +
      `uniqExactIf(v, ${condition}) AS n, argMaxIf(id, id, ${condition}) AS latest FROM t WHERE id > 0` +
      (grouped ? ' GROUP BY k ORDER BY k' : '');
    const actual = await engine.execute(sql);
    // Requesting row counts before aggregation disables the streaming accumulators.
    const reference = await engine.execute(sql + ' SETTINGS rows_before_aggregation=1');
    assert.deepEqual(actual.rows, reference.rows, sql);
    assert.deepEqual(actual.columnTypes, reference.columnTypes);
    assert.deepEqual(actual.statistics, reference.statistics);
    return actual.rows;
  }
  assert.deepEqual(await compare(false, 'flag'), [{ lo: null, hi: null, a: null, b: null, c: 0n, n: 0n, latest: 0 }]);
  await engine.execute("INSERT INTO t VALUES (1,1,'a',9007199254740992,1),(2,1,'b',9007199254740993,2)," +
    "(3,1,'c',9007199254740995,NULL),(4,2,'x',1,0),(5,3,NULL,1,1)");
  await engine.execute("INSERT INTO t VALUES (6,1,'d',9007199254740993,1),(7,1,'a',NULL,1)," +
    "(8,1,NULL,9007199254740994,1),(9,3,'y',NULL,1)");
  assert.deepEqual(await compare(true, 'flag'), [
    { k: 1, lo: 'a', hi: 'b', a: 'a', b: 'a', c: 4n, n: 3n, latest: 8 },
    { k: 2, lo: null, hi: null, a: null, b: null, c: 0n, n: 0n, latest: 0 },
    { k: 3, lo: null, hi: null, a: 'y', b: 'y', c: 1n, n: 1n, latest: 9 },
  ]);
  await compare(false, 'id > 2 AND (k = 1 OR id < 6)');
  await compare(true, 'id % 2 = 0');
  assert.deepEqual((await engine.execute(
    'SELECT uniqExactIf(v, flag) AS n, uniqExactIf(v, id, flag) AS tuples FROM t',
  )).rows, [{ n: 4n, tuples: 5n }]);
  // The second score loses, but its selected argument still has to be evaluated.
  await assert.rejects(engine.execute(
    'SELECT argMaxIf(intDiv(1, 2 - id), 10 - id, flag) FROM t WHERE id < 3',
  ), /Division by zero/);
  await engine.execute('DELETE FROM t WHERE id IN (2, 3, 8)');
  assert.deepEqual((await compare(true, 'flag'))[0], { k: 1, lo: 'a', hi: 'd', a: 'a', b: 'a', c: 3n, n: 2n, latest: 7 });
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
  assert.deepEqual((await engine.execute('SELECT id FROM events PREWHERE amount >= 3 ORDER BY id')).rows,
    [{ id: 2n }, { id: 3n }]);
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
    'count(v) AS present, min(v) AS lo, max(v) AS hi, uniqExact(v) AS distinct_values, ' +
    'countIf(u > 9007199254740992) AS large, sumIf(v, id < 4 OR (k = 2 AND id > 5)) AS selected, ' +
    'minIf(v, id > 2) AS lower, maxIf(v, id < 6) AS upper, avgIf(v, k != 0) AS mean';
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
      'min(label), max(label), count(label), uniqExact(label), countIf(k), sumIf(x, k), ' +
      'avgIf(y, id > 4), minIf(label, k = 1), maxIf(d, k = 2) FROM t WHERE id >= 0';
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
  const tested = [];
  assert.deepEqual(await offsets({
    columns: ['id'],
    test: () => assert.fail('unexpected row evaluation'),
    bindColumns: (columns) => (index) => {
      const id = columns.get('id')[index];
      tested.push(id);
      return id % 2n === 1n;
    },
  }), [[3, 5], [7], [9]]);
  assert.deepEqual(tested, [3n, 5n, 6n, 7n, 9n, 10n]);
  await engine.execute('DELETE FROM t WHERE id IN (3,9)');
  assert.deepEqual(await offsets(), [[5], [6, 7], [10]]);
});

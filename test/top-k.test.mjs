import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

test('topK retains weighted counts and merges states', () => {
  const type = aggregateFunctionDataType('topKWeighted', ['String', 'UInt64'], [2n, 3n, 'counts']);
  const left = aggregateFunctionStateForRows(type, [['a', 5n], ['b', 2n]]);
  const right = aggregateFunctionStateForRows(type, [['b', 7n], ['c', 3n]]);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [['b', 9n, 0n], ['a', 5n, 0n]]);
  const nullable = aggregateFunctionDataType('topK', ['Nullable(UInt8)'], [2n]);
  assert.deepEqual(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null], [1], [1], [2]])), [1, 2]);
  assert.throws(() => aggregateFunctionDataType('topK', ['UInt8'], [0n]));
  assert.throws(() => aggregateFunctionDataType('topKWeighted', ['UInt8', 'Float64']));
});

test('topK supports SQL, conditions, types and state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'top-k-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute("SELECT topKWeighted(2,3,'counts')(toUInt8(number%3),number+1) AS a, " +
      'topKIf(2)(toString(number%3),number%2=0) AS b FROM numbers(12)');
    assert.deepEqual(result.rows[0].a, [[2,30n,0n],[1,26n,0n]]);
    assert.equal(result.rows[0].b.length, 2);
    assert.ok(result.rows[0].b.includes('0'));
    const merged = await engine.execute('SELECT topKMerge(2)(s) AS a FROM ' +
      '(SELECT topKState(2)(toUInt8(number%3)) AS s FROM numbers(10) GROUP BY number%2)');
    assert.equal(merged.rows[0].a.length, 2);
    const typed = await engine.execute("SELECT toTypeName(topKState(2,3,'counts')(number)) AS t FROM numbers(1)");
    assert.equal(typed.rows[0].t, "AggregateFunction(topK(2, 3, 'counts'), UInt64)");
    const countsType = await engine.execute("SELECT toTypeName(topK(2,3,'counts')(number)) AS t FROM numbers(1)");
    assert.equal(countsType.rows[0].t, 'Array(Tuple(\n    item UInt64,\n    count UInt64,\n    error UInt64))');
    const nested = await engine.execute('SELECT topKWeighted(2)([toUInt8(number)],number+1) AS a FROM numbers(3)');
    assert.deepEqual(nested.rows[0].a, [[2],[1]]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('empty topK batches preserve ClickHouse initialization', { skip: !binary }, () => {
  const ref = spawnSync(binary, ['local', '--query',
    "SELECT topKState(2)(CAST(NULL,'Nullable(UInt8)')),topKIfState(2)(toUInt8(number),0) FROM numbers(3) FORMAT RowBinary"],
  { timeout: 60000 });
  assert.equal(ref.status, 0, ref.stderr.toString());
  const nullable = aggregateFunctionStateForRows(aggregateFunctionDataType('topK', ['Nullable(UInt8)'], [2n]), [[null],[null],[null]]);
  const conditional = aggregateFunctionStateForRows(aggregateFunctionDataType('topKIf', ['UInt8','UInt8'], [2n]), [[0,0],[1,0],[2,0]]);
  assert.deepEqual(Buffer.concat([nullable, conditional]), ref.stdout);
});

test('bounded topK states match ClickHouse after truncation', { skip: !binary }, () => {
  for (const [type, expression, key] of [
    ['UInt64', 'toUInt64(number%120)', (i) => BigInt(i%120)],
    ['String', 'toString(number%120)', (i) => String(i%120)],
    ['String', "concat('abc',toString(number%120))", (i) => 'abc'+String(i%120)],
    ['String', "concat('long-prefix-',toString(number%120))", (i) => 'long-prefix-'+String(i%120)],
  ]) {
    const ref = spawnSync(binary, ['local', '--query',
      'SELECT topKWeightedState(2)('+expression+',number+1) FROM numbers(120) FORMAT RowBinary'], { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    const state = aggregateFunctionStateForRows(aggregateFunctionDataType('topKWeighted', [type, 'UInt64'], [2n]),
      Array.from({ length: 120 }, (_, i) => [key(i), BigInt(i+1)]));
    assert.deepEqual(Buffer.from(state), ref.stdout, type);
  }
});

test('topK preserves scalar and composite keys in ClickHouse states', { skip: !binary }, () => {
  for (const [type, expression, values] of [
    ['Date', 'toDate(number)', [0,1,2]],
    ['DateTime64(3)', 'toDateTime64(number,3)', [0n,1000n,2000n]],
    ['Decimal(9, 2)', 'toDecimal32(number,2)', [0n,100n,200n]],
    ['Array(UInt8)', '[toUInt8(number),toUInt8(number+1)]', [[0,1],[1,2],[2,3]]],
    ['Array(String)', "[toString(number),'x']", [['0','x'],['1','x'],['2','x']]],
    ['Tuple(UInt8, String)', 'tuple(toUInt8(number),toString(number))', [[0,'0'],[1,'1'],[2,'2']]],
    ['Array(Nullable(UInt8))', "CAST([number,NULL,number+1],'Array(Nullable(UInt8))')", [[0,null,1],[1,null,2],[2,null,3]]],
    ['Map(String, UInt8)', "map('a',toUInt8(number))", [[['a',0]],[['a',1]],[['a',2]]]],
  ]) {
    const ref = spawnSync(binary, ['local', '--query',
      'SELECT topKWeightedState(2)('+expression+',number+1) FROM numbers(3) FORMAT RowBinary'], { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    const keyType = aggregateFunctionDataType('topKWeighted', [type, 'UInt64'], [2n]);
    const state = aggregateFunctionStateForRows(keyType, values.map((value, index) => [value,BigInt(index+1)]));
    assert.deepEqual(Buffer.from(state), ref.stdout, type);
    assert.deepEqual(finalizeAggregateFunctionState(keyType, state), [values[2], values[1]], type);
  }
});

test('merged serialized topK states match ClickHouse', { skip: !binary }, () => {
  const type = aggregateFunctionDataType('topKWeighted', ['UInt64','UInt64'], [2n]);
  const left = aggregateFunctionStateForRows(type, Array.from({ length: 60 }, (_, i) => [BigInt(i),BigInt(i+1)]));
  const right = aggregateFunctionStateForRows(type, Array.from({ length: 60 }, (_, i) => [BigInt(i+60),BigInt(i+61)]));
  const hex = Buffer.concat([left,right]).toString('hex');
  const ref = spawnSync(binary, ['local', '--query',
    "SELECT topKWeightedMergeState(2)(s) FROM format(RowBinary,'s AggregateFunction(topKWeighted(2), UInt64, UInt64)',unhex('"+
      hex+"')) SETTINGS max_threads=1 FORMAT RowBinary"], { timeout: 60000 });
  assert.equal(ref.status, 0, ref.stderr.toString());
  assert.deepEqual(Buffer.from(mergeAggregateFunctionStates(type, left, right)), ref.stdout);
});

test('topK states exchange over RowBinary and Native', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'top-k-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute("CREATE TABLE states (id UInt8, a AggregateFunction(topK(2), UInt64), " +
      "b AggregateFunction(topKWeighted(2,3,'counts'), String, UInt64)) ENGINE = MergeTree ORDER BY id");
    const ref = spawnSync(binary, ['local', '--query',
      "SELECT topKState(2)(toUInt64(number%3)),topKWeightedState(2,3,'counts')(toString(number%3),number+1) FROM numbers(10) FORMAT RowBinary"],
    { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), ref.stdout]));
    const native = await run('SELECT id,a,b FROM states FORMAT Native');
    await run('INSERT INTO states FORMAT Native', native.stdout);
    const result = await run('SELECT topKMerge(2)(a),topKWeightedMerge(2,3,\'counts\')(b) FROM states');
    assert.match(result.stdout.toString(), /^\[/);
    assert.equal(result.stdout.toString().split('\t')[1], "[('0',44,0),('2',36,0)]\n");
  } finally {
    if (server !== undefined) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

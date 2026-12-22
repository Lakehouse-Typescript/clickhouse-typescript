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
import { normalizeAddressValue } from '../dist/storage/address-types.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

test('groupArraySorted retains and merges the smallest values', () => {
  const type = aggregateFunctionDataType('groupArraySorted', ['UInt8'], [3n]);
  const left = aggregateFunctionStateForRows(type, [[9],[1],[7],[4]]);
  const right = aggregateFunctionStateForRows(type, [[2],[8],[1],[0]]);
  assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, left, right)), [0,1,1]);
  assert.deepEqual(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [])), []);
  assert.throws(() => aggregateFunctionDataType('groupArraySorted', ['UInt8'], [0n]));
  assert.throws(() => aggregateFunctionDataType('groupArraySorted', ['UInt8'], [0x1000000n]));
});

test('groupArraySorted supports SQL and combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sorted-array-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT groupArraySorted(3)(toUInt8(9-number)) AS a, ' +
      'groupArraySortedIf(3)(number,number%2=0) AS b, ' +
      'toTypeName(groupArraySortedState(3)(number)) AS t FROM numbers(10)');
    assert.deepEqual(result.rows[0].a, [0,1,2]);
    assert.deepEqual(result.rows[0].b, [0n,2n,4n]);
    assert.equal(result.rows[0].t, 'AggregateFunction(groupArraySorted(3), UInt64)');
    const merged = await engine.execute('SELECT groupArraySortedMerge(3)(s) AS a FROM ' +
      '(SELECT groupArraySortedState(3)(number) AS s FROM numbers(10) GROUP BY number%2)');
    assert.deepEqual(merged.rows[0].a, [0n,1n,2n]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('groupArraySorted states match ClickHouse', { skip: !binary }, () => {
  for (const [type, expression, values] of [
    ['UInt8', 'toUInt8(number*17%13)', Array.from({ length: 20 }, (_, i) => i*17%13)],
    ['String', 'toString(number*17%13)', Array.from({ length: 20 }, (_, i) => String(i*17%13))],
    ['Array(UInt8)', '[toUInt8(number%3),toUInt8(number)]', Array.from({ length: 8 }, (_, i) => [i%3,i])],
    ['Tuple(UInt8, String)', 'tuple(toUInt8(number%3),toString(number))',
      Array.from({ length: 8 }, (_, i) => [i%3,String(i)])],
    ['Decimal(9, 2)', 'toDecimal32(number%4,2)', Array.from({ length: 8 }, (_, i) => BigInt(i%4)*100n)],
    ['Nullable(UInt8)', "CAST(if(number%3=0,NULL,number),'Nullable(UInt8)')",
      Array.from({ length: 8 }, (_, i) => i%3===0 ? null : i)],
    ['UUID', "toUUID('00112233-4455-6677-8899-aabbccddeeff')",
      Array(4).fill(normalizeAddressValue('UUID','00112233-4455-6677-8899-aabbccddeeff'))],
  ]) {
    const ref = spawnSync(binary, ['local', '--query',
      `SELECT groupArraySortedState(3)(${expression}) FROM numbers(${values.length}) FORMAT RowBinary`], { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    const state = aggregateFunctionStateForRows(aggregateFunctionDataType('groupArraySorted', [type], [3n]),
      values.map((value) => [value]));
    assert.deepEqual(Buffer.from(state), ref.stdout, type);
  }
});

test('groupArraySorted states exchange over RowBinary and Native', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'sorted-array-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(groupArraySorted(3), UInt8), ' +
      'b AggregateFunction(groupArraySorted(3), Array(UInt8))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--query',
      'SELECT groupArraySortedState(3)(toUInt8(number)),groupArraySortedState(3)([toUInt8(number)]) ' +
      'FROM numbers(5) FORMAT RowBinary'], { timeout: 60000 });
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
    const result = await run('SELECT groupArraySortedMerge(3)(a),groupArraySortedMerge(3)(b) FROM states');
    assert.equal(result.stdout.toString(), '[0,0,1]\t[[0],[0],[1]]\n');
  } finally {
    if (server !== undefined) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

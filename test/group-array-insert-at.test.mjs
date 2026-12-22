import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionInfo, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { normalizeAddressValue } from '../dist/storage/address-types.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;

test('groupArrayInsertAt fills gaps, keeps the first value and merges positions', () => {
  const type = aggregateFunctionDataType('groupArrayInsertAt', ['String', 'UInt64'], ['-', 5n]);
  const left = aggregateFunctionStateForRows(type, [['a', 0n], ['c', 2n], ['ignored', 0n], ['outside', 5n]]);
  const right = aggregateFunctionStateForRows(type, [['b', 1n], ['other', 2n]]);
  assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, left, right)),
    ['a', 'b', 'c', '-', '-']);
  assert.deepEqual(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [])), ['-', '-', '-', '-', '-']);
  assert.throws(() => aggregateFunctionDataType('groupArrayInsertAt', ['String', 'Int64']));
  assert.throws(() => aggregateFunctionDataType('groupArrayInsertAt', ['UInt8', 'UInt64'], [999n]));
  assert.throws(() => aggregateFunctionDataType('groupArrayInsertAt', ['String', 'UInt64'], ['-', 0x1000000n]));
  const nested = aggregateFunctionDataType('groupArrayInsertAt', ['Tuple(UInt8, String)', 'UInt64'],
    [{ tuple: [7n, 'x'] }, 3n]);
  assert.deepEqual(aggregateFunctionInfo(nested)?.parameters, [{ tuple: [7n, 'x'] }, 3n]);
  assert.deepEqual(finalizeAggregateFunctionState(nested, aggregateFunctionStateForRows(nested, [[[1, 'a'], 1n]])),
    [[7, 'x'], [1, 'a'], [7, 'x']]);
  const fractional = aggregateFunctionDataType('groupArrayInsertAt', ['UInt8', 'UInt64'], [9n, 2.5]);
  assert.deepEqual(finalizeAggregateFunctionState(fractional, aggregateFunctionStateForRows(fractional, [[1, 0n], [2, 2n]])), [1, 9]);
  const quoted = aggregateFunctionDataType('groupArrayInsertAt', ['String', 'UInt64'], ["a'\\b,()[]", 2n]);
  assert.deepEqual(aggregateFunctionInfo(quoted)?.parameters, ["a'\\b,()[]", 2n]);
});

test('groupArrayInsertAt supports SQL parameters, conditions and state combinators', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insert-array-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute("SELECT groupArrayInsertAt('- ',5)(toString(number),number*2) AS a, " +
      "groupArrayInsertAtIf(9,4)(toUInt8(number),number,number%2=0) AS b, " +
      "toTypeName(groupArrayInsertAtState([1,2],3)([toUInt8(number)],number)) AS t FROM numbers(4)");
    assert.deepEqual(result.rows[0].a, ['0', '- ', '1', '- ', '2']);
    assert.deepEqual(result.rows[0].b, [0, 9, 2, 9]);
    assert.equal(result.rows[0].t, 'AggregateFunction(groupArrayInsertAt([1, 2], 3), Array(UInt8), UInt64)');
    const merged = await engine.execute("SELECT groupArrayInsertAtMerge('-',5)(s) AS a FROM " +
      "(SELECT groupArrayInsertAtState('-',5)(toString(number),number*2) AS s FROM numbers(3))");
    assert.deepEqual(merged.rows[0].a, ['0', '-', '1', '-', '2']);
    await engine.execute("CREATE TABLE states (id UInt8, s AggregateFunction(groupArrayInsertAt('-',5), String, UInt64)) ENGINE = MergeTree ORDER BY id");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('groupArrayInsertAt states match ClickHouse RowBinary', { skip: !binary }, () => {
  const cases = [
    ['UInt8', 'toUInt8(number)', [0, 1, 2, 3], '9,5', [9n, 5n]],
    ['String', 'toString(number)', ['0', '1', '2', '3'], "'-',5", ['-', 5n]],
    ['Array(UInt8)', '[toUInt8(number)]', [[0], [1], [2], [3]], '[9],5', [[9n], 5n]],
    ['Tuple(UInt8, String)', 'tuple(toUInt8(number),toString(number))', [[0,'0'],[1,'1'],[2,'2'],[3,'3']],
      "tuple(9,'x'),5", [{ tuple: [9n, 'x'] }, 5n]],
    ['Nullable(UInt64)', "CAST(if(number=1,NULL,number),'Nullable(UInt64)')", [0n,null,2n,3n], '9,5', [9n,5n]],
    ['Decimal(9, 2)', 'toDecimal32(number,2)', [0n,100n,200n,300n], '0,5', [0n,5n]],
    ['UUID', "toUUID('00112233-4455-6677-8899-aabbccddeeff')",
      Array(4).fill(normalizeAddressValue('UUID', '00112233-4455-6677-8899-aabbccddeeff')), 'NULL,5', [null,5n]],
    ['Array(Nullable(UInt8))', "[CAST(if(number=1,NULL,number),'Nullable(UInt8)')]", [[0],[null],[2],[3]], '[],5', [[],5n]],
  ];
  for (const [type, expression, values, sqlParams, parameters] of cases) {
    const ref = spawnSync(binary, ['local', '--query',
      `SELECT groupArrayInsertAtState(${sqlParams})(${expression},number*2) FROM numbers(4) FORMAT RowBinary`], { timeout: 60000 });
    assert.equal(ref.status, 0, ref.stderr.toString());
    const state = aggregateFunctionStateForRows(aggregateFunctionDataType('groupArrayInsertAt', [type, 'UInt64'], parameters),
      values.map((value, index) => [value, BigInt(index * 2)]));
    assert.deepEqual(Buffer.from(state), ref.stdout, type);
  }
});

test('groupArrayInsertAt states exchange over RowBinary and Native', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'insert-array-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute("CREATE TABLE states (id UInt8, s AggregateFunction(groupArrayInsertAt('-',5), String, UInt64), " +
      "a AggregateFunction(groupArrayInsertAt([9],4), Array(UInt8), UInt64)) ENGINE = MergeTree ORDER BY id");
    const ref = spawnSync(binary, ['local', '--query',
      "SELECT groupArrayInsertAtState('-',5)(toString(number),number*2)," +
      'groupArrayInsertAtState([9],4)([toUInt8(number)],number*2) FROM numbers(3) FORMAT RowBinary'], { timeout: 60000 });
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
    const native = await run('SELECT id,s,a FROM states FORMAT Native');
    await run('INSERT INTO states FORMAT Native', native.stdout);
    const result = await run('SELECT finalizeAggregation(s),finalizeAggregation(a) FROM states');
    assert.equal(result.stdout.toString(), "['0','-','1','-','2']\t[[0],[9],[1],[9]]\n".repeat(2));
  } finally {
    if (server !== undefined) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

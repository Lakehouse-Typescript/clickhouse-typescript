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

test('moving arrays retain prefix sums and merge in order', () => {
  for (const name of ['groupArrayMovingSum', 'groupArrayMovingAvg']) {
    const type = aggregateFunctionDataType(name, ['Nullable(UInt8)'], [3n]);
    const left = aggregateFunctionStateForRows(type, [[1], [null], [2]]);
    const right = aggregateFunctionStateForRows(type, [[4], [7]]);
    const merged = mergeAggregateFunctionStates(type, left, right);
    assert.deepEqual(finalizeAggregateFunctionState(type, merged), name.endsWith('Sum')
      ? [1n, 3n, 7n, 13n] : [1/3, 1, 7/3, 13/3]);
    assert.deepEqual(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [])), []);
    assert.throws(() => aggregateFunctionDataType(name, ['UInt8'], [0n]));
  }
  const type = aggregateFunctionDataType('groupArrayMovingAvg', ['UInt8']);
  assert.deepEqual(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [[1], [2], [4], [7]])),
    [0.25, 0.75, 1.75, 3.5]);
});

test('moving arrays support SQL, conditions and changing the merge window', async () => {
  const root = await mkdtemp(join(tmpdir(), 'moving-array-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT groupArrayMovingSum(3)(toUInt8(number)) AS s, ' +
      'groupArrayMovingAvg(3)(toUInt8(number)) AS a, groupArrayMovingSumIf(2)(number,number%2=0) AS c, ' +
      'toTypeName(groupArrayMovingSum(toUInt8(number))) AS t FROM numbers(5)');
    assert.deepEqual(result.rows[0].s, [0n, 1n, 3n, 6n, 9n]);
    assert.deepEqual(result.rows[0].a, [0, 1/3, 1, 2, 3]);
    assert.deepEqual(result.rows[0].c, [0n, 2n, 6n]);
    assert.equal(result.rows[0].t, 'Array(UInt64)');
    const merged = await engine.execute('SELECT groupArrayMovingSumMerge(2)(s) AS merged, ' +
      'toTypeName(groupArrayMovingSumMergeState(2)(s)) AS t FROM ' +
      '(SELECT groupArrayMovingSumState(3)(number) AS s FROM numbers(5))');
    assert.deepEqual(merged.rows[0].merged, [0n, 1n, 3n, 5n, 7n]);
    assert.equal(merged.rows[0].t, 'AggregateFunction(groupArrayMovingSum(2), UInt64)');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('moving array states match ClickHouse RowBinary', { skip: !binary }, () => {
  const cases = [
    ['UInt8', 'toUInt8(number)', [0, 1, 2, 3]],
    ['Int16', 'toInt16(number)-toInt16(2)', [-2, -1, 0, 1]],
    ['Float32', 'toFloat32(number)/toFloat32(2)', [0, 0.5, 1, 1.5]],
    ['UInt128', 'toUInt128(number)', [0n, 1n, 2n, 3n]],
    ['Decimal(9, 2)', 'toDecimal32(number,2)', [0n, 100n, 200n, 300n]],
    ['Decimal(76, 2)', 'toDecimal256(number,2)', [0n, 100n, 200n, 300n]],
    ['Nullable(UInt8)', "CAST(if(number=1,NULL,number),'Nullable(UInt8)')", [0, null, 2, 3]],
  ];
  for (const name of ['groupArrayMovingSum', 'groupArrayMovingAvg']) {
    for (const [type, expression, values] of cases) {
      const ref = spawnSync(binary, ['local', '--query',
        `SELECT ${name}State(3)(${expression}) FROM numbers(4) FORMAT RowBinary`], { timeout: 60000 });
      assert.equal(ref.status, 0, ref.stderr.toString());
      const state = aggregateFunctionStateForRows(aggregateFunctionDataType(name, [type], [3n]), values.map((v) => [v]));
      assert.deepEqual(Buffer.from(state), ref.stdout, `${name} ${type}`);
    }
  }
});

test('moving array states exchange over RowBinary and Native', { skip: !binary }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'moving-array-reference-'));
  let server;
  try {
    const store = new MergeTreeStore(join(root, 'store'));
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, s AggregateFunction(groupArrayMovingSum(2), UInt8), ' +
      'a AggregateFunction(groupArrayMovingAvg(3), Decimal(9, 2))) ENGINE = MergeTree ORDER BY id');
    const ref = spawnSync(binary, ['local', '--query',
      'SELECT groupArrayMovingSumState(2)(toUInt8(number)),groupArrayMovingAvgState(3)(toDecimal32(number,2)) ' +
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
    const native = await run('SELECT id,s,a FROM states FORMAT Native');
    await run('INSERT INTO states FORMAT Native', native.stdout);
    const result = await run('SELECT finalizeAggregation(s),finalizeAggregation(a) FROM states');
    assert.equal(result.stdout.toString(), '[0,1,3,5,7]\t[0,0.33,1,2,3]\n'.repeat(2));
  } finally {
    if (server !== undefined) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

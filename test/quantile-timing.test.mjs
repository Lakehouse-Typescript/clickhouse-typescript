import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, validateAggregateFunctionState, ClickHouseEngine, MergeTreeStore,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';
import { decodeRowBinaryValue, encodeRowBinary, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-timing-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

function native(sql) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--query', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

function assertBytes(actual, expected, context) {
  const offset = actual.findIndex((value, index) => value !== expected[index]);
  assert.ok(actual.equals(expected), `${context} differs at byte ${offset}, lengths ${actual.length} and ${expected.length}`);
}

test('timing quantiles handle ranks, weights, empty input, and aliases', async () => {
  await withEngine(async (engine) => {
    assert.deepEqual((await engine.execute(
      'SELECT quantileTiming(number) AS a,quantilesTiming(1,0,0.5)(number) AS b,' +
      'medianTimingWeighted(number,toUInt8(1)) AS c,toTypeName(quantileTiming(toDate(number))) AS type FROM numbers(10)',
    )).rows, [{ a: 5, b: [9, 0, 5], c: 5, type: 'Float32' }]);
    const empty = (await engine.execute(
      'SELECT quantileTiming(number) AS a,quantileTiming(toNullable(number)) AS b,' +
      'quantilesTiming(0,1)(number) AS c,quantileTimingOrNull(number) AS d FROM numbers(0)',
    )).rows[0];
    assert.ok(Number.isNaN(empty.a));
    assert.equal(empty.b, null);
    assert.ok(empty.c.every(Number.isNaN));
    assert.equal(empty.d, null);
    for (const sql of [
      'SELECT quantilesTiming(number) FROM numbers(1)',
      'SELECT quantileTiming(1.1)(number) FROM numbers(1)',
      'SELECT quantileTiming(toInt128(1))',
      'SELECT quantileTimingWeighted(1,toInt8(1))',
      'SELECT quantiletiming(1)',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('timing states merge across representations and retain wire boundaries', () => {
  const type = aggregateFunctionDataType('quantilesTiming', ['UInt64'], [0, 0.5, 1]);
  const state = (n, start = 0) => aggregateFunctionStateForRows(type, Array.from({ length: n }, (_, i) => [BigInt(start + i)]));
  const small = state(31), medium = state(32), large = state(5673);
  assert.equal(small[0], 1);
  assert.equal(medium[0], 2);
  assert.equal(large[0], 3);
  assert.equal(large.length, 22689);
  for (const value of [small, medium, large]) {
    const bytes = encodeRowBinaryValue(type, value);
    const decoded = decodeRowBinaryValue(type, Buffer.concat([bytes, Buffer.from([99])]));
    assert.equal(decoded.nextOffset, bytes.length);
    assert.deepEqual(Buffer.from(decoded.value), Buffer.from(value));
    assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, value)), Buffer.from(value));
    assert.throws(() => validateAggregateFunctionState(type, Buffer.from(value).subarray(0, -1)));
  }
  const merged = mergeAggregateFunctionStates(type, small, medium);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [0, 15, 31]);
  assert.equal(mergeAggregateFunctionStates(type, medium, large)[0], 3);
});

test('timing results and state bytes agree with ClickHouse at representation boundaries', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const n of [0, 1, 30, 31, 32, 1417, 1418, 5671, 5672, 5673, 12000]) {
      const sql = 'SELECT quantileTiming(number) AS a,quantilesTiming(1,0,0.1,0.5,0.9)(number) AS b,' +
        'quantileTimingState(number) AS c,quantilesTimingWeighted(0,0.5,1)(number,toUInt8(number%5)) AS d,' +
        'quantileTimingWeightedState(number,toUInt8(number%5)) AS e FROM numbers(' + n + ')';
      assertBytes(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), 'rows ' + n);
    }
    for (const weight of [0, 1, 30, 31, 32, 1417, 1418, 100000]) {
      const sql = 'SELECT quantileTimingWeightedState(toUInt16(1234),toUInt64(' + weight + ')) AS s,' +
        'quantilesTimingWeighted(0,0.5,1)(toUInt16(1234),toUInt64(' + weight + ')) AS q FROM numbers(1)';
      assertBytes(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), 'weight ' + weight);
    }
  });
});

test('timing skips invalid values and supports nullable and conditional states', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'quantilesTiming(0,0.5,1)(toFloat64(number)-3)',
      'quantileTimingState(toFloat64(number)-3)',
      'quantileTimingState(toNullable(toFloat64(\'nan\')))',
      'quantileTiming(toNullable(toFloat64(\'nan\')))',
      'quantilesTiming(0,0.5,1)(toDateTime(number))',
      'quantileTimingIfState(toNullable(number),number%2=0)',
      'quantilesTimingIfOrNull(0,1)(if(number%2=0,NULL,number),toUInt8(0))',
      'quantilesTimingIfOrNullState(0,1)(if(number%2=0,NULL,number),toUInt8(0))',
    ];
    const sql = 'SELECT ' + expressions.map((expression, i) => expression + ' AS c' + i).join(',') + ' FROM numbers(9)';
    assertBytes(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), 'nullable inputs');
  });
});

test('timing states exchange over the native protocol', { skip: !reference }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-timing-native-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  const server = createNativeTcpServer(engine);
  try {
    await engine.execute('CREATE TABLE states (id UInt8,s AggregateFunction(quantileTiming, UInt64),' +
      'w AggregateFunction(quantileTimingWeighted, UInt64, UInt8),n UInt8) ENGINE=MergeTree ORDER BY id');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(reference, ['client', '--host', '127.0.0.1', '--port',
        String(server.address().port), '--query', query], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    for (const [id, n] of [[1, 1], [2, 32], [3, 5673]]) {
      const bytes = native('SELECT quantileTimingState(number),' +
        'quantileTimingWeightedState(number,toUInt8(number%5)),toUInt8(9) FROM numbers(' + n + ')');
      await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([id]), bytes]));
      const result = await run('SELECT s,w,n FROM states WHERE id=' + id + ' FORMAT RowBinary');
      assertBytes(result.stdout, bytes, 'native state ' + n);
    }
    const result = await run('SELECT quantileTimingMerge(s),quantileTimingWeightedMerge(w),max(n) FROM states FORMAT RowBinary');
    assert.equal(result.stdout.length, 9);
    assert.equal(result.stdout[8], 9);
  } finally {
    await closeNativeTcpServer(server);
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
});

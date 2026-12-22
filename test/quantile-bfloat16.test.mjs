import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, validateAggregateFunctionState, ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';
import { decodeRowBinaryValue, encodeRowBinary, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bfloat16-'));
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

function native(sql, input, extra = []) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    ...extra, '--query', sql + ' FORMAT RowBinary'], { input, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('BFloat16 quantiles support levels, weights, dates and empty inputs', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT quantileBFloat16(number) AS a,medianBFloat16(number) AS b,' +
      'quantilesBFloat16(1,0,0.5,0.25)(number) AS c,' +
      'quantilesBFloat16Weighted(0,0.5,1)(number,toUInt8(number%3)) AS d,' +
      'toTypeName(quantileBFloat16(toDate(number))) AS e,' +
      'toTypeName(medianBFloat16Weighted(toDateTime(number),toUInt8(1))) AS f FROM numbers(10)',
    );
    assert.deepEqual(result.rows[0], { a: 4, b: 4, c: [9, 0, 4, 2], d: [0, 5, 8], e: 'Date', f: 'DateTime' });
    const empty = (await engine.execute(
      'SELECT quantileBFloat16(number) AS a,quantileBFloat16(toNullable(number)) AS b,' +
      'quantilesBFloat16(0,1)(number) AS c,quantileBFloat16(toDate(number)) AS d FROM numbers(0)',
    )).rows[0];
    assert.ok(Number.isNaN(empty.a));
    assert.equal(empty.b, null);
    assert.ok(empty.c.every(Number.isNaN));
    assert.equal(empty.d, '1970-01-01');
    for (const sql of [
      'SELECT quantileBFloat16(2)(number) FROM numbers(1)',
      'SELECT quantilesBFloat16(number) FROM numbers(1)',
      'SELECT quantileBFloat16(toInt128(1))',
      'SELECT quantileBFloat16(toDecimal32(1,2))',
      'SELECT quantileBFloat16Weighted(number,toInt8(1)) FROM numbers(1)',
      'SELECT quantileBFloat16Weighted(number,toFloat64(1)) FROM numbers(1)',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('BFloat16 quantile states merge and round trip', async () => {
  const type = aggregateFunctionDataType('quantileBFloat16Weighted', ['UInt64', 'UInt64'], [0.5]);
  const a = aggregateFunctionStateForRows(type, [[1n, 1n], [3n, 2n]]);
  const b = aggregateFunctionStateForRows(type, [[5n, 1n], [7n, 0n]]);
  const merged = mergeAggregateFunctionStates(type, a, b);
  assert.equal(finalizeAggregateFunctionState(type, merged), 3);
  assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
  assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
  const bytes = encodeRowBinaryValue(type, merged);
  const decoded = decodeRowBinaryValue(type, Buffer.concat([bytes, Buffer.from([42])]));
  assert.equal(decoded.nextOffset, bytes.length);
  assert.deepEqual(Buffer.from(decoded.value), Buffer.from(merged));
  const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }] },
    { protocolRevision: 54491, blockInfo: true });
  const [received] = await decodeNativeBlocks(block, 54491);
  assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
});

test('BFloat16 quantile results and serialized states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'quantilesBFloat16(1,0,0.5,0.25,0.9)(number)',
      'quantilesBFloat16Weighted(0,0.25,0.5,0.75,1)(number,toUInt8(number%4))',
      'quantileBFloat16(0.37)(toInt32(number%27)-toInt32(13))',
      'medianBFloat16(toFloat32(number%31)/toFloat32(7))',
      'quantileBFloat16Weighted(0.75)(toFloat64(number%19)/7,toUInt64(number%5))',
      'quantilesBFloat16(0,0.5,1)(toDate(number%60000))',
      'quantilesBFloat16Weighted(1,0,0.5)(toDateTime(number%60000),toUInt8(number%3))',
      'quantileBFloat16State(0.5)(number%101)',
      'quantileBFloat16WeightedState(0.5)(number%101,toUInt64(number%7))',
      'quantilesBFloat16State(0,0.5,1)(toFloat64(number%47)/13)',
      'quantileBFloat16StateIf(0.5)(toNullable(number),number%2=0)',
      'quantilesBFloat16IfState(0,0.5,1)(toNullable(number),toUInt8(0))',
      'quantilesBFloat16WeightedIfState(0,0.5,1)(toNullable(number),toUInt64(1),toUInt8(0))',
      'quantilesBFloat16WeightedIfOrNull(0,0.5,1)(number,toUInt64(1),toUInt8(0))',
      'quantilesBFloat16WeightedIfOrDefault(0,0.5,1)(number,toUInt64(1),toUInt8(0))',
    ];
    for (const count of [0, 1, 2, 7, 31, 128, 1000]) {
      const sql = 'SELECT ' + expressions.map((expression, i) => expression + ' AS c' + i).join(',') +
        ' FROM numbers(' + count + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql),
        'rows ' + count);
    }
  });
});

test('BFloat16 quantile states exchange with ClickHouse', { skip: !reference }, async () => {
  const type = aggregateFunctionDataType('quantileBFloat16Weighted', ['UInt64', 'UInt64'], [0.5]);
  const rows = Array.from({ length: 100 }, (_, i) => [BigInt(i), BigInt(i % 7)]);
  const ours = aggregateFunctionStateForRows(type, rows);
  assert.deepEqual(Buffer.from(ours), native(
    'SELECT quantileBFloat16WeightedState(0.5)(number,toUInt64(number%7)) FROM numbers(100)',
  ));
  const result = native('SELECT quantileBFloat16WeightedMerge(0.75)(s) FROM table', ours, [
    '--input-format', 'RowBinary', '--structure', 's AggregateFunction(quantileBFloat16Weighted(0.5), UInt64, UInt64)',
  ]);
  const target = aggregateFunctionDataType('quantileBFloat16Weighted', ['UInt64', 'UInt64'], [0.75]);
  assert.equal(finalizeAggregateFunctionState(target, ours), result.readDoubleLE());
  const theirs = native('SELECT quantileBFloat16WeightedState(0.5)(number,toUInt64(number%7)) FROM numbers(100)');
  assert.equal(finalizeAggregateFunctionState(target, theirs), result.readDoubleLE());
});

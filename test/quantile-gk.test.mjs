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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-gk-'));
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

test('GK quantiles retain input types, levels, aliases and empty defaults', async () => {
  await withEngine(async (engine) => {
    const row = (await engine.execute(
      'SELECT quantileGK(1)(number) AS a,medianGK(1)(number) AS b,' +
      'quantilesGK(1,1,0,0.5)(number) AS c,toTypeName(quantileGK(100)(toDate(number))) AS d,' +
      'toTypeName(quantileGK(100)(toDecimal64(number,3))) AS e FROM numbers(10)',
    )).rows[0];
    assert.deepEqual(row, { a: 0n, b: 0n, c: [0n, 0n, 0n], d: 'Date', e: 'Decimal(18, 3)' });
    const empty = (await engine.execute(
      'SELECT quantileGK(100)(number) AS a,quantileGK(100)(toNullable(number)) AS b,' +
      'quantilesGK(100,0,1)(number) AS c FROM numbers(0)',
    )).rows[0];
    assert.deepEqual(empty, { a: 0n, b: null, c: [0n, 0n] });
    for (const sql of [
      'SELECT quantileGK(number) FROM numbers(1)',
      'SELECT quantileGK(0)(number) FROM numbers(1)',
      'SELECT quantileGK(0.5)(number) FROM numbers(1)',
      'SELECT quantileGK(100,2)(number) FROM numbers(1)',
      'SELECT quantilesGK(100)(number) FROM numbers(1)',
      'SELECT quantileGK(100)(toBFloat16(1))',
      'SELECT quantileGK(100)(toDate32(1))',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('GK states merge and round trip with fixed-width values', async () => {
  const type = aggregateFunctionDataType('quantileGK', ['UInt64'], [100n, 0.5]);
  const rows = Array.from({ length: 2000 }, (_, i) => [BigInt(i)]);
  const left = aggregateFunctionStateForRows(type, rows.slice(0, 1000));
  const right = aggregateFunctionStateForRows(type, rows.slice(1000));
  const merged = mergeAggregateFunctionStates(type, left, right);
  const median = finalizeAggregateFunctionState(type, merged);
  assert.ok(median >= 980n && median <= 1020n);
  assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
  assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.concat([merged, Buffer.from([0])])));
  const broken = Buffer.from(merged);
  broken.writeBigUInt64LE(1n, 0);
  assert.throws(() => validateAggregateFunctionState(type, broken));
  const encoded = encodeRowBinaryValue(type, merged);
  const decoded = decodeRowBinaryValue(type, Buffer.concat([encoded, Buffer.from([99])]));
  assert.equal(decoded.nextOffset, encoded.length);
  assert.deepEqual(Buffer.from(decoded.value), Buffer.from(merged));
  const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }] },
    { protocolRevision: 54491, blockInfo: true });
  const [received] = await decodeNativeBlocks(block, 54491);
  assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
});

test('GK results and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const count of [0, 1, 10, 9999, 10000, 49999, 50000, 50001]) {
      const sql = 'SELECT quantileGKState(100)(number) AS s,' +
        'quantilesGK(100,1,0,0.1,0.5,0.9)(number) AS q FROM numbers(' + count + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), 'rows ' + count);
    }
    const expressions = [
      'quantileGKState(100)(toInt8(number)-toInt8(4))',
      'quantileGKState(100)(toUInt128(number))',
      'quantileGKState(100)(toInt256(number))',
      'quantileGKState(100)(toFloat32(number)/toFloat32(7))',
      'quantilesGK(100,0,0.5,1)(toDecimal64(number,3))',
      'quantilesGK(100,0,0.5,1)(toDateTime64(number,3))',
      'quantileGKStateIf(100)(toNullable(number),number%2=0)',
      'quantilesGKIfState(100,0,1)(toNullable(number),toUInt8(0))',
    ];
    const sql = 'SELECT ' + expressions.map((expression, i) => expression + ' AS c' + i).join(',') + ' FROM numbers(9)';
    assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql));
  });
});

test('GK states exchange with ClickHouse and merge across accuracies', { skip: !reference }, async () => {
  const type = aggregateFunctionDataType('quantileGK', ['UInt64'], [100n]);
  const ours = aggregateFunctionStateForRows(type, Array.from({ length: 500 }, (_, i) => [BigInt(i)]));
  assert.deepEqual(Buffer.from(ours), native('SELECT quantileGKState(100)(number) FROM numbers(500)'));
  const result = native('SELECT quantileGKMerge(1000,0.5)(s) FROM table', ours, [
    '--input-format', 'RowBinary', '--structure', 's AggregateFunction(quantileGK(100), UInt64)',
  ]);
  await withEngine(async (engine) => {
    const sql = 'SELECT quantileGKMerge(1000,0.5)(s) AS q FROM ' +
      '(SELECT quantileGKState(100)(number) AS s FROM numbers(500))';
    assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), result);
  });
});

test('GK floating-point states follow ClickHouse sorting', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const values = [
      "if(number%3=0,toFloat64('nan'),toFloat64(number))",
      "if(number%3=0,-toFloat64('nan'),-toFloat64(number))",
      "if(number%2=0,toFloat64('-0'),toFloat64('0'))",
      "toFloat32(if(number%3=0,toFloat64('nan'),toFloat64(number)))",
      "if(number%5=0,reinterpretAsFloat64(toUInt64('9221120237041090561')),toFloat64(number))",
    ];
    for (const count of [10, 21, 64, 255, 256, 1000]) {
      for (const value of values) {
        const sql = `SELECT quantileGKState(100)(${value}) AS s,` +
          `quantilesGK(100,0,0.25,0.5,0.75,1)(${value}) AS q FROM numbers(${count})`;
        const actual = encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary');
        assert.deepEqual(actual, native(sql), `${count} rows of ${value}`);
      }
    }
  });
});

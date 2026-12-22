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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-interpolated-weighted-'));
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

test('interpolated weighted quantiles retain their input type', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT quantilesInterpolatedWeighted(0,0.25,0.5,0.75,1)(number,toUInt8(1)) AS a,' +
      'quantileInterpolatedWeighted(toFloat64(number),toUInt8(1)) AS b,' +
      'medianInterpolatedWeighted(toDecimal32(number,2),toUInt8(1)) AS c,' +
      'toTypeName(quantileInterpolatedWeighted(0.5)(number,toUInt8(1))) AS t FROM numbers(10)',
    );
    assert.deepEqual(result.rows, [{ a: [0n, 2n, 4n, 7n, 9n], b: 4.5, c: 450n, t: 'UInt64' }]);
    const empty = await engine.execute(
      'SELECT quantileInterpolatedWeighted(toFloat64(number),number) AS a,' +
      'quantilesInterpolatedWeighted(0,1)(toFloat64(number),number) AS b FROM numbers(0)',
    );
    assert.ok(Number.isNaN(empty.rows[0].a));
    assert.deepEqual(empty.rows[0].b, [0, 0]);
    for (const sql of [
      'SELECT quantileInterpolatedWeighted(0.5)(number) FROM numbers(1)',
      'SELECT quantileInterpolatedWeighted(0.5)(number,toInt64(1)) FROM numbers(1)',
      'SELECT quantileInterpolatedWeighted(2)(number,number) FROM numbers(1)',
      'SELECT quantilesInterpolatedWeighted(number,number) FROM numbers(1)',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('interpolated weighted states merge and round trip', async () => {
  const type = aggregateFunctionDataType('quantileInterpolatedWeighted', ['Int32', 'UInt8'], [0.5]);
  const left = aggregateFunctionStateForRows(type, [[1, 1], [3, 2]]);
  const right = aggregateFunctionStateForRows(type, [[5, 1], [7, 0]]);
  const state = mergeAggregateFunctionStates(type, left, right);
  assert.equal(finalizeAggregateFunctionState(type, state), 3);
  assert.doesNotThrow(() => validateAggregateFunctionState(type, state));
  const bytes = encodeRowBinaryValue(type, state);
  const decoded = decodeRowBinaryValue(type, Buffer.concat([bytes, Buffer.from([42])]));
  assert.equal(decoded.nextOffset, bytes.length);
  assert.deepEqual(Buffer.from(decoded.value), Buffer.from(state));
  const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: state }] },
    { protocolRevision: 54491, blockInfo: true });
  const [received] = await decodeNativeBlocks(block, 54491);
  assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(state));
});

test('interpolated weighted results and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const count of [0, 1, 2, 7, 31, 1000]) {
      for (const value of ['number', 'toInt32(number%17)-toInt32(8)', 'toFloat32(number%17)/toFloat32(7)',
        'toDecimal64(number%17,3)', 'toDateTime64(number%17,3)']) {
        const sql = `SELECT quantilesInterpolatedWeighted(0,0.1,0.5,0.75,1)(${value},toUInt8(number%3)) AS a,` +
          `quantileInterpolatedWeighted(0.37)(${value},toUInt8(number%3)) AS b FROM numbers(${count})`;
        assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), sql);
      }
    }
    const type = aggregateFunctionDataType('quantileInterpolatedWeighted', ['Int32', 'UInt8'], [0.5]);
    const ours = aggregateFunctionStateForRows(type, [[1, 1], [3, 2], [5, 1], [7, 0]]);
    const referenceResult = native('SELECT quantileInterpolatedWeightedMerge(0.75)(s) FROM table', ours, [
      '--input-format', 'RowBinary', '--structure', 's AggregateFunction(quantileInterpolatedWeighted(0.5), Int32, UInt8)',
    ]);
    const target = aggregateFunctionDataType('quantileInterpolatedWeighted', ['Int32', 'UInt8'], [0.75]);
    assert.equal(finalizeAggregateFunctionState(target, ours), referenceResult.readInt32LE());
    const source = 'FROM numbers(4)';
    const value = 'toInt32(2*number+1),toUInt8(if(number=1,2,if(number=3,0,1)))';
    const referenceState = native(`SELECT quantileInterpolatedWeightedState(0.5)(${value}) ${source}`);
    assert.equal(finalizeAggregateFunctionState(target, referenceState), referenceResult.readInt32LE());
  });
});

test('interpolated weighted states and large weights match ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    for (const value of ['toInt32(number%97)-toInt32(50)', 'toFloat32(number%31)/toFloat32(7)',
      'toFloat64(number%31)/7', 'toDecimal64(number%97,3)', 'toInt256(number%97)']) {
      const weight = "toUInt64('9007199254740993')+number";
      const sql = `SELECT quantileInterpolatedWeightedState(0.5)(${value},${weight}) AS s,` +
        `quantilesInterpolatedWeighted(0,0.001,0.1,0.37,0.5,0.9,1)(${value},${weight}) AS q FROM numbers(31)`;
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql), value);
    }
  });
});

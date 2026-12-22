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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-prometheus-'));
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

test('Prometheus histograms interpolate cumulative buckets', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      "SELECT quantilesPrometheusHistogram(0.25,0.5,0.75,1)(if(number=3,toFloat64('inf'),toFloat64(number)/2),toUInt64(number*5+6)) AS q," +
      "toTypeName(quantilePrometheusHistogram(toFloat32(number),toUInt64(1))) AS t FROM numbers(4)",
    );
    assert.deepEqual(result.rows[0], { q: [0, 0.45, 0.975, 1], t: 'Float32' });
    const empty = (await engine.execute(
      'SELECT quantilePrometheusHistogram(toFloat64(number),number) AS a,' +
      'quantilesPrometheusHistogram(0,1)(toFloat32(number),number) AS b FROM numbers(0)',
    )).rows[0];
    assert.deepEqual(empty, { a: 0, b: [0, 0] });
    const missing = (await engine.execute(
      'SELECT quantilePrometheusHistogram(toFloat64(number),number) AS q FROM numbers(3)',
    )).rows[0].q;
    assert.ok(Number.isNaN(missing));
    for (const sql of [
      'SELECT quantilePrometheusHistogram(number,number) FROM numbers(1)',
      'SELECT quantilePrometheusHistogram(toFloat64(number),toInt64(1)) FROM numbers(1)',
      'SELECT quantilesPrometheusHistogram(toFloat64(number),number) FROM numbers(1)',
      'SELECT quantilePrometheusHistogram(2)(toFloat64(number),number) FROM numbers(1)',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('Prometheus histogram states merge and round trip', async () => {
  const type = aggregateFunctionDataType('quantilePrometheusHistogram', ['Float64', 'UInt64'], [0.5]);
  const a = aggregateFunctionStateForRows(type, [[0, 6n], [0.5, 11n]]);
  const b = aggregateFunctionStateForRows(type, [[1, 16n], [Infinity, 21n]]);
  const merged = mergeAggregateFunctionStates(type, a, b);
  assert.equal(finalizeAggregateFunctionState(type, merged), 0.45);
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

test('Prometheus histogram results and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const bound = "if(number%5=4,toFloat64('inf'),toFloat64(number%5)/2)";
    const bound32 = "if(number%5=4,toFloat32('inf'),toFloat32(number%5)/toFloat32(3))";
    const expressions = [
      `quantilesPrometheusHistogram(1,0,0.5,0.25,0.75)(${bound},toUInt64(number%5*7+1))`,
      `quantilePrometheusHistogram(0.37)(${bound32},toFloat32(number%5)*toFloat32(0.75))`,
      `quantilesPrometheusHistogram(0,0.5,1)(${bound},toUInt64(0))`,
      `quantilePrometheusHistogram(${bound},toFloat64(number%5)-2)`,
      `quantilePrometheusHistogramState(0.5)(${bound},toUInt64(number%5*7+1))`,
      `quantilesPrometheusHistogramState(0,0.5,1)(${bound32},toFloat64(number%5))`,
      `quantilePrometheusHistogramIfState(0.5)(toNullable(${bound}),toUInt64(number%5),toUInt8(0))`,
      `quantilesPrometheusHistogramIfOrNull(0,0.5,1)(${bound},toUInt64(number%5),toUInt8(0))`,
    ];
    for (const count of [0, 1, 2, 4, 5, 6, 17, 1000]) {
      const sql = 'SELECT ' + expressions.map((expression, i) => expression + ' AS c' + i).join(',') +
        ' FROM numbers(' + count + ')';
      assert.deepEqual(encodeRowBinary(await engine.execute(sql, { nativeOutput: true }), 'RowBinary'), native(sql),
        'rows ' + count);
    }
  });
});

test('Prometheus histogram states exchange with ClickHouse', { skip: !reference }, async () => {
  const type = aggregateFunctionDataType('quantilePrometheusHistogram', ['Float64', 'UInt64'], [0.5]);
  const rows = Array.from({ length: 100 }, (_, i) => [i === 99 ? Infinity : i, BigInt(i + 1)]);
  const ours = aggregateFunctionStateForRows(type, rows);
  const sql = "SELECT quantilePrometheusHistogramState(0.5)(if(number=99,toFloat64('inf'),toFloat64(number)),number+1) FROM numbers(100)";
  assert.deepEqual(Buffer.from(ours), native(sql));
  const merged = native('SELECT quantilePrometheusHistogramMerge(0.75)(s) FROM table', ours, [
    '--input-format', 'RowBinary', '--structure', 's AggregateFunction(quantilePrometheusHistogram(0.5), Float64, UInt64)',
  ]);
  const target = aggregateFunctionDataType('quantilePrometheusHistogram', ['Float64', 'UInt64'], [0.75]);
  assert.equal(finalizeAggregateFunctionState(target, ours), merged.readDoubleLE());
  assert.equal(finalizeAggregateFunctionState(target, native(sql)), merged.readDoubleLE());
});

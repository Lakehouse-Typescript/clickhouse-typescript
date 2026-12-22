import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, ClickHouseEngine,
  createEmptyAggregateFunctionState, finalizeAggregateFunctionState, MergeTreeStore,
  mergeAggregateFunctionStates, validateAggregateFunctionState,
} from '../dist/index.js';
import { decodeRowBinaryValue, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;
const setting = ' SETTINGS enable_time_series_aggregate_functions=1';

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-time-series-'));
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
    '--query', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('time series samples sort, deduplicate and retain the latest timestamps', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT timeSeriesLastTwoSamples(toUInt32(1),toFloat64(2))'), /enable_time_series/);
    const result = await engine.execute(
      'SELECT timeSeriesGroupArray(toUInt32(number%4),toFloat64(number)) AS all_samples,' +
      'timeSeriesLastTwoSamples(toUInt32(number%4),toFloat64(number)) AS last_samples,' +
      'timeSeriesLastTwoSamplesIf(toUInt32(number%4),toFloat64(number),number%2=0) AS filtered FROM numbers(10)' + setting,
    );
    assert.deepEqual(result.rows, [{ all_samples: [[0, 8], [1, 9], [2, 6], [3, 7]],
      last_samples: [[3, 7], [2, 6]], filtered: [[2, 6], [0, 8]] }]);
    assert.deepEqual(result.columnTypes, Array(3).fill('Array(Tuple(UInt32, Float64))'));
    const arrays = await engine.execute(
      "SELECT timeSeriesGroupArray([toUInt32(3),toUInt32(1),toUInt32(3)],[toFloat32(4),toFloat32(2),toFloat32(6)]) AS arrays," +
      "timeSeriesGroupArray(CAST([(3,4),(1,2),(3,6)],'Array(Tuple(UInt32,Float64))')) AS pairs" + setting,
    );
    assert.deepEqual(arrays.rows, [{ arrays: [[1, 2], [3, 6]], pairs: [[1, 2], [3, 6]] }]);
    for (const expr of [
      'timeSeriesGroupArray(toUInt64(1),toFloat64(2))', 'timeSeriesLastTwoSamples(toUInt32(1),1)',
      'timeSeriesGroupArray([toUInt32(1)],[toFloat64(1),toFloat64(2)])',
      'timeserieslasttwosamples(toUInt32(1),toFloat64(2))',
    ]) await assert.rejects(engine.execute('SELECT ' + expr + setting), expr);
  });
});

test('time series states merge and round trip through binary formats', async () => {
  for (const name of ['timeSeriesGroupArray', 'timeSeriesLastTwoSamples']) {
    const type = aggregateFunctionDataType(name, ['UInt32', 'Float64']);
    const left = aggregateFunctionStateForRows(type, [[3, 1], [1, 2], [3, 5]]);
    const right = aggregateFunctionStateForRows(type, [[2, 4], [3, 3], [0, NaN]]);
    const merged = mergeAggregateFunctionStates(type, left, right);
    const expected = name === 'timeSeriesGroupArray' ? [[0, NaN], [1, 2], [2, 4], [3, 5]] : [[3, 5], [2, 4]];
    assert.deepEqual(finalizeAggregateFunctionState(type, merged), expected);
    assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
    assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
    const decoded = decodeRowBinaryValue(type, Buffer.concat([merged, Buffer.from([42])]));
    assert.equal(decoded.nextOffset, merged.length);
    const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }, { s: left }] },
      { protocolRevision: 54493, blockInfo: true });
    const [received] = await decodeNativeBlocks(block, 54493);
    assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
    assert.deepEqual(Buffer.from(received.rows[1].s), Buffer.from(left));
    const nullable = aggregateFunctionDataType(name, ['Nullable(UInt32)', 'Nullable(Float32)']);
    assert.equal(createEmptyAggregateFunctionState(nullable)[0], 1);
    assert.deepEqual(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null, 2]])), []);
  }
});

test('time series group arrays merge in AggregatingMergeTree', async () => {
  await withEngine(async (engine) => {
    await engine.execute('CREATE TABLE samples (id UInt8, v SimpleAggregateFunction(timeSeriesGroupArray,' +
      'Array(Tuple(UInt32,Float64)))) ENGINE=AggregatingMergeTree ORDER BY id');
    await engine.execute('INSERT INTO samples VALUES (1,[(3,4),(1,2)])');
    await engine.execute('INSERT INTO samples VALUES (1,[(2,3),(3,6)])');
    await engine.execute('OPTIMIZE TABLE samples FINAL');
    const result = await engine.execute('SELECT v FROM samples');
    assert.deepEqual(result.rows, [{ v: [[1, 2], [2, 3], [3, 6]] }]);
    const state = await engine.execute("SELECT timeSeriesGroupArraySimpleState(" +
      "CAST([(3,4),(1,2),(3,6)],'Array(Tuple(UInt32,Float64))')) AS v" + setting);
    assert.deepEqual(state.rows, [{ v: [[1, 2], [3, 6]] }]);
  });
});

test('time series values and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const check = async (expressions, from) => {
      const sql = 'SELECT ' + expressions.map((expr, i) => expr + ' AS v' + i).join(',') + from + setting;
      const result = await engine.execute(sql, { nativeOutput: true });
      const bytes = native(sql);
      let offset = 0;
      for (let i = 0; i < expressions.length; i++) {
        const type = result.columnTypes[i];
        const decoded = decodeRowBinaryValue(type, bytes, offset);
        assert.deepEqual(Buffer.from(encodeRowBinaryValue(type, result.rows[0][result.columns[i]])),
          bytes.subarray(offset, decoded.nextOffset), expressions[i]);
        offset = decoded.nextOffset;
      }
      assert.equal(offset, bytes.length);
    };
    for (const name of ['timeSeriesGroupArray', 'timeSeriesLastTwoSamples']) {
      for (const [ts, value] of [
        ['toUInt32(number%5)', 'toFloat64(number%9)'],
        ['toDateTime(number%5)', 'toFloat32(number%9)'],
        ['toDateTime64(number%5,3)', 'toFloat64(number%9)'],
        ['nullIf(toUInt32(number%5),toUInt32(0))', 'toNullable(toFloat32(number%9))'],
      ]) for (const count of [0, 1, 12]) {
        await check([`${name}(${ts},${value})`, `${name}State(${ts},${value})`,
          `${name}If(${ts},${value},number%2=0)`, `${name}IfState(${ts},${value},number%2=0)`,
          `toTypeName(${name}(${ts},${value}))`], ` FROM numbers(${count})`);
      }
    }
    await check(['timeSeriesGroupArrayMerge(s)', 'timeSeriesGroupArrayMergeState(s)'],
      ' FROM (SELECT timeSeriesGroupArrayState(toUInt32(number%4),toFloat64(number)) AS s FROM numbers(10) GROUP BY number%3)');
  });
});

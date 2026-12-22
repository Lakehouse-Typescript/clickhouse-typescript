import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, ClickHouseEngine, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, MergeTreeStore, validateAggregateFunctionState,
} from '../dist/index.js';
import { decodeRowBinaryValue, encodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;
const setting = ' SETTINGS enable_time_series_aggregate_functions=1';
const names = ['timeSeriesFirstToGrid', 'timeSeriesLastToGrid', 'timeSeriesPresentToGrid',
  'timeSeriesTimestampOfFirstToGrid', 'timeSeriesTimestampOfLastToGrid'];
const allNames = [...names, 'timeSeriesInstantRateToGrid', 'timeSeriesInstantDeltaToGrid',
  'timeSeriesRateToGrid', 'timeSeriesDeltaToGrid', 'timeSeriesIncreaseToGrid'];

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-grid-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try { await run(engine); }
  finally { await engine.closeReplication(); await rm(root, { recursive: true, force: true }); }
}

function native(sql) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--query', sql + ' FORMAT RowBinary'], { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('time series grids honor open-left windows and merge states', async () => {
  await withEngine(async (engine) => {
    await assert.rejects(engine.execute('SELECT timeSeriesFirstToGrid(0,2,1,2)(toUInt32(1),toFloat64(1))'), /enable_time_series/);
    const result = await engine.execute('SELECT ' + names.map((name, index) =>
      `${name}(10,14,2,3)(toUInt32(number),toFloat64(number)) AS v${index}`).join(',') + ' FROM numbers(15)' + setting);
    assert.deepEqual(result.rows, [{ v0: [8, 10, 12], v1: [10, 12, 14], v2: [1, 1, 1],
      v3: [8, 10, 12], v4: [10, 12, 14] }]);
    assert.deepEqual(result.columnTypes, ['Array(Nullable(Float64))', 'Array(Nullable(Float64))',
      'Array(Nullable(UInt8))', 'Array(Nullable(UInt32))', 'Array(Nullable(UInt32))']);
    for (const params of ['0,2,0,1', '2,1,1,1', '0,2,1,-1', '0,2,1', "'bad',2,1,1"]) {
      await assert.rejects(engine.execute(`SELECT timeSeriesFirstToGrid(${params})(toUInt32(1),toFloat64(1))` + setting));
    }
  });
  for (const name of allNames) {
    const type = aggregateFunctionDataType(name, ['UInt32', 'Float64'], [10n, 14n, 2n, 3n]);
    const left = aggregateFunctionStateForRows(type, [[8, 1], [10, 2], [12, 3]]);
    const right = aggregateFunctionStateForRows(type, [[9, 4], [10, 5], [14, 6]]);
    const merged = mergeAggregateFunctionStates(type, left, right);
    if (name === 'timeSeriesInstantRateToGrid') assert.deepEqual(finalizeAggregateFunctionState(type, merged), [1, 1.5, 1.5]);
    if (name === 'timeSeriesInstantDeltaToGrid') assert.deepEqual(finalizeAggregateFunctionState(type, merged), [1, -2, 3]);
    assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
    assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
    const decoded = decodeRowBinaryValue(type, Buffer.concat([merged, Buffer.from([42])]));
    assert.equal(decoded.nextOffset, merged.length);
    const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }, { s: left }] },
      { protocolRevision: 54493, blockInfo: true });
    const [received] = await decodeNativeBlocks(block, 54493);
    assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
  }
});

test('grid values and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const check = async (params, args, from, condition = '') => {
      const expressions = allNames.flatMap((name) => [
        `${name}(${params})(${args})`, `${name}State(${params})(${args})`,
        `${name}If(${params})(${args},number%2=0)`, `${name}IfState(${params})(${args},number%2=0)`,
        `toTypeName(${name}State(${params})(${args}))`,
      ]);
      const sql = 'SELECT ' + expressions.map((expression, i) => `${expression} AS v${i}`).join(',') + from + setting;
      const result = await engine.execute(sql, { nativeOutput: true });
      const bytes = native(sql);
      let offset = 0;
      for (let i = 0; i < expressions.length; i++) {
        const type = result.columnTypes[i];
        const decoded = decodeRowBinaryValue(type, bytes, offset);
        const actual = result.rows[0][result.columns[i]];
        if (!expressions[i].startsWith('toTypeName(') && expressions[i].includes('State(')) {
          assert.deepEqual(finalizeAggregateFunctionState(type, actual), finalizeAggregateFunctionState(type, decoded.value), expressions[i]);
        } else {
          assert.deepEqual(Buffer.from(encodeRowBinaryValue(type, actual)), bytes.subarray(offset, decoded.nextOffset), expressions[i]);
        }
        offset = decoded.nextOffset;
      }
      assert.equal(offset, bytes.length, condition);
    };
    for (const params of ['0,8,2,0', '0,8,2,1', '0,8,2,2', '0,8,2,3', '0,8,2,5',
      '4,4,0,3', '4,4,-1,3', '2,9,3,8', "'0','8','2s','5s'", '0,2,0.5,1.25']) {
      await check(params, 'toUInt32(number%13),toFloat32(number%7)', ' FROM numbers(31)', params);
    }
    await check('0,4,1,2', 'toDateTime64(number%7,3),toFloat64(number%5)', ' FROM numbers(13)');
    await check('0,4,0.5,2.25', 'toDateTime64(number%7,3),toFloat64(toInt64(number*17%29)-14)/7', ' FROM numbers(31)');
    await check('0,4,1,2', 'nullIf(toUInt32(number%7),toUInt32(0)),toNullable(toFloat64(number))', ' FROM numbers(13)');
    await check('0,4,1,2', "CAST([(0,2),(2,4),(3,6)],'Array(Tuple(UInt32,Float64))')", ' FROM numbers(1)');
    await check("'1970-01-01','1970-01-01 00:00:04','500ms','1s500ms'",
      'toUInt32(number%7),toFloat64(number)', ' FROM numbers(13)');
    const merged = await engine.execute('SELECT timeSeriesFirstToGridMerge(10,14,2,3)(s) AS v FROM (' +
      'SELECT timeSeriesFirstToGridState(10,14,2,3)(toUInt32(number),toFloat64(number)) AS s ' +
      'FROM numbers(15) GROUP BY number%3)' + setting);
    assert.deepEqual(merged.rows, [{ v: [8, 10, 12] }]);
  });
});

test('ClickHouse reads grid states written locally', { skip: !reference }, () => {
  const states = allNames.map((name) => {
    const type = aggregateFunctionDataType(name, ['UInt32', 'Float64'], [10n, 14n, 2n, 3n]);
    const state = aggregateFunctionStateForRows(type, [[8, 1], [10, 2], [12, 3], [9, 4], [10, 5], [14, 6]]);
    return { type, state };
  });
  const structure = states.map(({ type }, i) => `s${i} ${type}`).join(',');
  const query = 'SELECT ' + states.map((_, i) => `finalizeAggregation(s${i}) AS v${i}`).join(',') + ' FROM input_data FORMAT RowBinary';
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--enable_time_series_aggregate_functions=1', '--table', 'input_data', '--structure', structure,
    '--input-format', 'RowBinary', '--query', query], { input: Buffer.concat(states.map(({ state }) => state)), timeout: 60_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  let offset = 0;
  for (const { type, state } of states) {
    const resultType = type.includes('Present') ? 'Array(Nullable(UInt8))' : type.includes('Timestamp')
      ? 'Array(Nullable(UInt32))' : 'Array(Nullable(Float64))';
    const decoded = decodeRowBinaryValue(resultType, result.stdout, offset);
    assert.deepEqual(decoded.value, finalizeAggregateFunctionState(type, state));
    offset = decoded.nextOffset;
  }
  assert.equal(offset, result.stdout.length);
});

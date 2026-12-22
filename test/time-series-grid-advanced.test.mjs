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
import { decodeRowBinaryValue } from '../dist/protocol/row-binary.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;
const names = ['timeSeriesDerivToGrid', 'timeSeriesLinearRegressionToGrid', 'timeSeriesPredictLinearToGrid',
  'timeSeriesMadToGrid', 'timeSeriesQuantileToGrid'];
const setting = ' SETTINGS enable_time_series_aggregate_functions=1';

function native(sql, extra = [], input) {
  const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
    '--enable_time_series_aggregate_functions=1', ...extra, '--query', sql + ' FORMAT RowBinary'],
  { input, timeout: 60_000, maxBuffer: 32 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

function close(actual, expected, context) {
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), context);
    assert.equal(actual.length, expected.length, context);
    expected.forEach((value, index) => close(actual[index], value, `${context}[${index}]`));
  } else if (typeof actual === 'number' && typeof expected === 'number' && Number.isFinite(actual) && Number.isFinite(expected)) {
    assert.ok(Math.abs(actual - expected) <= 1e-11 * Math.max(1, Math.abs(expected)), `${context}: ${actual} != ${expected}`);
  } else assert.deepEqual(actual, expected, context);
}

test('regression and quantile states merge and validate their parameters', async () => {
  for (const name of names) {
    const types = name.includes('Quantile') ? ['UInt32', 'Float64', 'Float64'] : ['UInt32', 'Float64'];
    const params = name.includes('Predict') ? [0n, 4n, 1n, 3n, 2.5] : [0n, 4n, 1n, 3n];
    const type = aggregateFunctionDataType(name, types, params);
    const row = (timestamp, value) => name.includes('Quantile') ? [timestamp, value, 0.5] : [timestamp, value];
    const left = aggregateFunctionStateForRows(type, [row(0, 1), row(1, 3)]);
    const right = aggregateFunctionStateForRows(type, [row(1, 4), row(2, 5), row(4, 9)]);
    const merged = mergeAggregateFunctionStates(type, left, right);
    const direct = aggregateFunctionStateForRows(type, [row(0, 1), row(1, 4), row(2, 5), row(4, 9)]);
    close(finalizeAggregateFunctionState(type, merged), finalizeAggregateFunctionState(type, direct), name);
    assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
    assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
    const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }, { s: left }] },
      { protocolRevision: 54493, blockInfo: true });
    const [received] = await decodeNativeBlocks(block, 54493);
    assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
  }
  const type = aggregateFunctionDataType('timeSeriesQuantileToGrid', ['UInt32', 'Float64', 'Float64'], [0n, 4n, 1n, 2n]);
  const left = aggregateFunctionStateForRows(type, [[1, 2, 0.5]]);
  const right = aggregateFunctionStateForRows(type, [[2, 3, 0.8]]);
  assert.throws(() => mergeAggregateFunctionStates(type, left, right), /phi/);
  assert.throws(() => aggregateFunctionStateForRows(type, [[1, 2, 0.5], [2, 3, 0.8]]), /phi/);
  const single = aggregateFunctionDataType('timeSeriesQuantileToGrid', ['UInt32', 'Float64', 'Float64'], [0n, 0n, 1n, 1n]);
  assert.ok(Object.is(finalizeAggregateFunctionState(single, aggregateFunctionStateForRows(single, [[0, -0, 0.5]]))[0], -0));
});

test('regression and quantile grids agree with ClickHouse', { skip: !reference }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-grid-advanced-'));
  const store = new MergeTreeStore(root); await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    const check = async (params, args, from, phi = '0.5') => {
      const expressions = names.flatMap((name) => {
        const p = name.includes('Predict') ? params + ',2.5' : params;
        const a = name.includes('Quantile') ? args + ',' + phi : args;
        return [`${name}(${p})(${a})`, `${name}State(${p})(${a})`,
          `${name}If(${p})(${a},number%2=0)`, `${name}IfState(${p})(${a},number%2=0)`];
      });
      const sql = 'SELECT ' + expressions.map((expression, index) => `${expression} AS v${index}`).join(',') + from + setting;
      const result = await engine.execute(sql, { nativeOutput: true });
      const bytes = native(sql);
      let offset = 0;
      for (let i = 0; i < expressions.length; i++) {
        const type = result.columnTypes[i], decoded = decodeRowBinaryValue(type, bytes, offset);
        const actual = result.rows[0][result.columns[i]];
        if (expressions[i].includes('State(')) {
          close(finalizeAggregateFunctionState(type, actual), finalizeAggregateFunctionState(type, decoded.value), expressions[i]);
        } else close(actual, decoded.value, expressions[i]);
        offset = decoded.nextOffset;
      }
      assert.equal(offset, bytes.length);
    };
    for (const params of ['0,4,1,0', '0,4,1,1', '0,4,1,3', '0,4,1,12', '4,4,0,3', '0,4,0.5,2.25']) {
      await check(params, 'toUInt32(number%7),toFloat64(toInt64(number*17%29)-14)/7', ' FROM numbers(31)');
    }
    await check('0,4,1,3', 'toDateTime64(number%7,3),toFloat32(number%5)', ' FROM numbers(13)', '[0.1,0.3,0.5,0.7,0.9]');
    await check('0,4,1,3', "CAST([(0,2),(2,4),(3,6)],'Array(Tuple(UInt32,Float64))')", ' FROM numbers(1)', '-0.1');
    await check('0,4,1,3', "toUInt32(number%5),if(number%3=0,toFloat64('nan'),if(number%3=1,toFloat64('inf'),-toFloat64(number)))", ' FROM numbers(13)', '1.2');
    await check('false,true,true,true', 'toUInt32(number),toFloat64(number)', ' FROM numbers(4)', 'true');
    await check('0,4,1,3', 'toUInt32(number%5),toFloat64(number)', ' FROM numbers(13)', '[true,false,true,false,true]');
  } finally { await engine.closeReplication(); await rm(root, { recursive: true, force: true }); }
});

test('ClickHouse reads locally written regression and quantile states', { skip: !reference }, () => {
  const states = names.map((name) => {
    const quantile = name.includes('Quantile');
    const type = aggregateFunctionDataType(name, quantile ? ['UInt32', 'Float64', 'Array(Float64)'] : ['UInt32', 'Float64'],
      name.includes('Predict') ? [0n, 4n, 1n, 3n, 2.5] : [0n, 4n, 1n, 3n]);
    const rows = [[0, 1], [1, 4], [2, 3], [1, 5], [3, 2], [4, 8]].map((row) => quantile ? [...row, [0, 0.25, 0.5, 0.75, 1]] : row);
    return { type, state: aggregateFunctionStateForRows(type, rows) };
  });
  const structure = states.map(({ type }, index) => `s${index} ${type}`).join(',');
  const bytes = native('SELECT ' + states.map((_, index) => `finalizeAggregation(s${index}) AS v${index}`).join(',') + ' FROM input_data',
    ['--table', 'input_data', '--structure', structure, '--input-format', 'RowBinary'], Buffer.concat(states.map(({ state }) => state)));
  let offset = 0;
  for (const { type, state } of states) {
    const resultType = type.includes('LinearRegression') ? 'Array(Tuple(intercept Nullable(Float64), slope Nullable(Float64)))' : 'Array(Nullable(Float64))';
    const decoded = decodeRowBinaryValue(resultType, bytes, offset);
    close(finalizeAggregateFunctionState(type, state), decoded.value, type);
    offset = decoded.nextOffset;
  }
  assert.equal(offset, bytes.length);
});

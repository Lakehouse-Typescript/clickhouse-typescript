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
import { pairPreservingFloatBits } from '../dist/storage/float-bits.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;
const names = ['timeSeriesAvgToGrid', 'timeSeriesChangesToGrid', 'timeSeriesCountToGrid', 'timeSeriesMaxToGrid',
  'timeSeriesMinToGrid', 'timeSeriesResetsToGrid', 'timeSeriesStddevToGrid', 'timeSeriesStdvarToGrid',
  'timeSeriesSumToGrid', 'timeSeriesTimestampOfMaxToGrid', 'timeSeriesTimestampOfMinToGrid'];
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
  } else if (typeof actual === 'bigint' && typeof expected === 'number' && Number.isSafeInteger(expected)) {
    assert.equal(actual, BigInt(expected), context);
  } else if (typeof expected === 'bigint' && typeof actual === 'number' && Number.isSafeInteger(actual)) {
    assert.equal(BigInt(actual), expected, context);
  } else if (typeof actual === 'number' && typeof expected === 'number' && Number.isFinite(actual) && Number.isFinite(expected)) {
    assert.ok(Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)), `${context}: ${actual} != ${expected}`);
  } else assert.deepEqual(actual, expected, context);
}

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-grid-statistics-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try { await run(engine); }
  finally { await engine.closeReplication(); await rm(root, { recursive: true, force: true }); }
}

test('grid statistics merge duplicate timestamps and preserve state', async () => {
  for (const name of names) {
    const type = aggregateFunctionDataType(name, ['UInt32', 'Float64'], [2n, 5n, 1n, 3n]);
    const left = aggregateFunctionStateForRows(type, [[0, 1], [1, 4], [2, 3]]);
    const right = aggregateFunctionStateForRows(type, [[1, 5], [3, 2], [4, 8]]);
    const merged = mergeAggregateFunctionStates(type, left, right);
    const direct = aggregateFunctionStateForRows(type, [[0, 1], [1, 5], [2, 3], [3, 2], [4, 8]]);
    close(finalizeAggregateFunctionState(type, merged), finalizeAggregateFunctionState(type, direct), name);
    assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
    assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
  }
  await withEngine(async (engine) => {
    const result = await engine.execute('SELECT timeSeriesCountToGrid(2,5,1,3)(toUInt32(number%5),toFloat64(number)) AS c,' +
      'timeSeriesChangesToGrid(2,5,1,3)(toUInt32(number%5),toFloat64(number%3)) AS d FROM numbers(10)' + setting);
    assert.deepEqual(result.rows, [{ c: [3n, 3n, 3n, 2n], d: [2n, 1n, 1n, 1n] }]);
    assert.deepEqual(result.columnTypes, ['Array(Nullable(UInt64))', 'Array(Nullable(UInt64))']);
  });
});

test('grid statistics and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const check = async (params, args, from) => {
      const expressions = names.flatMap((name) => [`${name}(${params})(${args})`, `${name}State(${params})(${args})`,
        `${name}If(${params})(${args},number%2=0)`, `${name}IfState(${params})(${args},number%2=0)`]);
      const sql = 'SELECT ' + expressions.map((expression, index) => `${expression} AS v${index}`).join(',') + from + setting;
      const actual = await engine.execute(sql, { nativeOutput: true });
      const bytes = native(sql);
      let offset = 0;
      for (let i = 0; i < expressions.length; i++) {
        const type = actual.columnTypes[i], expected = decodeRowBinaryValue(type, bytes, offset);
        const value = actual.rows[0][actual.columns[i]];
        if (expressions[i].includes('State(')) {
          close(finalizeAggregateFunctionState(type, value), finalizeAggregateFunctionState(type, expected.value), expressions[i]);
        } else close(value, expected.value, expressions[i]);
        offset = expected.nextOffset;
      }
      assert.equal(offset, bytes.length);
    };
    for (const params of ['0,8,2,0', '0,8,2,1', '0,8,2,3', '0,12,1,8', '0,12,1,20', '4,4,0,3', '0,4,0.5,2.25']) {
      await check(params, 'toUInt32(number%13),toFloat64(toInt64(number*17%29)-14)/7', ' FROM numbers(31)');
    }
    await check('0,4,1,2', 'toDateTime64(number%7,3),toFloat32(number%5)', ' FROM numbers(13)');
    await check('0,4,1,2', 'nullIf(toUInt32(number%7),toUInt32(0)),toNullable(toFloat64(number))', ' FROM numbers(13)');
    await check('0,4,1,2', "CAST([(0,2),(2,4),(3,6)],'Array(Tuple(UInt32,Float64))')", ' FROM numbers(1)');
    await check('0,4,1,2', "toUInt32(number%5),if(number%3=0,toFloat64('nan'),if(number%3=1,toFloat64('inf'),-toFloat64(number)))", ' FROM numbers(13)');
  });
});

test('ClickHouse reads grid statistic states written locally', { skip: !reference }, () => {
  const states = names.map((name) => {
    const type = aggregateFunctionDataType(name, ['UInt32', 'Float64'], [2n, 5n, 1n, 3n]);
    return { type, state: aggregateFunctionStateForRows(type, [[0, 1], [1, 4], [2, 3], [1, 5], [3, 2], [4, 8]]) };
  });
  const structure = states.map(({ type }, i) => `s${i} ${type}`).join(',');
  const bytes = native('SELECT ' + states.map((_, i) => `finalizeAggregation(s${i}) AS v${i}`).join(',') + ' FROM input_data',
    ['--table', 'input_data', '--structure', structure, '--input-format', 'RowBinary'], Buffer.concat(states.map(({ state }) => state)));
  let offset = 0;
  for (const { type, state } of states) {
    const resultType = /Changes|Count|Resets/.test(type) ? 'Array(Nullable(UInt64))' :
      /TimestampOf/.test(type) ? 'Array(Nullable(UInt32))' : 'Array(Nullable(Float64))';
    const decoded = decodeRowBinaryValue(resultType, bytes, offset);
    close(finalizeAggregateFunctionState(type, state), decoded.value, type);
    offset = decoded.nextOffset;
  }
  assert.equal(offset, bytes.length);
});

test('changes distinguish NaN payloads and signed zero', { skip: !reference }, () => {
  for (const width of [4, 8]) {
    const patterns = width === 4 ? [0x7fc00001n, 0x7fc00002n, 0x7fc00002n, 0x80000000n, 0n] :
      [0x7ff8000000000001n, 0x7ff8000000000002n, 0x7ff8000000000002n, 0x8000000000000000n, 0n];
    const input = Buffer.alloc((width + 4) * patterns.length), rows = [];
    for (const [index, pattern] of patterns.entries()) {
      const offset = index * (width + 4);
      input.writeUInt32LE(index, offset);
      if (width === 4) input.writeUInt32LE(Number(pattern), offset + 4);
      else input.writeBigUInt64LE(pattern, offset + 4);
      const value = decodeRowBinaryValue(`Float${width * 8}`, input, offset + 4).value;
      rows.push(pairPreservingFloatBits(index, value));
    }
    const type = aggregateFunctionDataType('timeSeriesChangesToGrid', ['UInt32', `Float${width * 8}`], [4n, 4n, 1n, 5n]);
    const actual = finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, rows));
    const bytes = native('SELECT timeSeriesChangesToGrid(4,4,1,5)(t,v) FROM input_data',
      ['--table', 'input_data', '--structure', `t UInt32,v Float${width * 8}`, '--input-format', 'RowBinary'], input);
    close(actual, decodeRowBinaryValue('Array(Nullable(UInt64))', bytes).value, `Float${width * 8}`);
    assert.deepEqual(actual, [3]);
  }
});

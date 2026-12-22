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

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-regression-'));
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

test('simple linear regression fits, filters and handles empty inputs', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT simpleLinearRegression(number,number*3+2) AS fit,' +
      'simpleLinearRegressionIf(number,number*3+2,number%2=0) AS filtered,' +
      "arrayReduce('simpleLinearRegression',[0,1,2],[4,2,0]) AS arrays," +
      'simpleLinearRegression(toFloat64(1),toFloat64(number)) AS constant_x FROM numbers(6)',
    );
    assert.deepEqual(result.rows, [{ fit: [3, 2], filtered: [3, 2], arrays: [-2, 4], constant_x: [NaN, NaN] }]);
    assert.deepEqual(result.columnTypes, Array(4).fill('Tuple(k Float64, b Float64)'));
    const empty = await engine.execute(
      'SELECT simpleLinearRegression(toNullable(number),number) AS nullable_fit,' +
      'simpleLinearRegressionIf(toNullable(number),number,number>10) AS filtered,' +
      'simpleLinearRegression(number,number) AS plain FROM numbers(0)',
    );
    assert.deepEqual(empty.rows, [{ nullable_fit: null, filtered: [NaN, NaN], plain: [NaN, NaN] }]);
    assert.deepEqual(empty.columnTypes, ['Nullable(Tuple(k Float64, b Float64))',
      'Tuple(k Float64, b Float64)', 'Tuple(k Float64, b Float64)']);
    const merged = await engine.execute(
      'SELECT simpleLinearRegressionMerge(s) AS fit FROM (' +
      'SELECT simpleLinearRegressionState(number,number*2+5) AS s FROM numbers(12) GROUP BY number%3)',
    );
    assert.deepEqual(merged.rows, [{ fit: [2, 5] }]);
    for (const sql of [
      'SELECT simpleLinearRegression(1)', 'SELECT simpleLinearRegression(1,2,3)',
      "SELECT simpleLinearRegression('x',2)", 'SELECT simplelinearregression(1,2)',
      'SELECT simpleLinearRegression(1,2)(1,2)', 'SELECT simpleLinearRegressionIf(1,2,1.5)',
    ]) await assert.rejects(engine.execute(sql), sql);
  });
});

test('regression states merge and round trip in binary formats', async () => {
  const type = aggregateFunctionDataType('simpleLinearRegression', ['Float64', 'Float64']);
  const empty = createEmptyAggregateFunctionState(type);
  const left = aggregateFunctionStateForRows(type, [[0, 3], [1, 5]]);
  const right = aggregateFunctionStateForRows(type, [[2, 7], [3, 9]]);
  assert.equal(empty.length, 40);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.equal(Buffer.from(merged).readBigUInt64LE(), 4n);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), [2, 3]);
  assert.doesNotThrow(() => validateAggregateFunctionState(type, merged));
  assert.throws(() => validateAggregateFunctionState(type, merged.subarray(0, -1)));
  const decoded = decodeRowBinaryValue(type, Buffer.concat([merged, Buffer.from([42])]));
  assert.equal(decoded.nextOffset, 40);
  const block = encodeNativeBlock({ columns: ['s'], columnTypes: [type], rows: [{ s: merged }, { s: left }] },
    { protocolRevision: 54493, blockInfo: true });
  const [received] = await decodeNativeBlocks(block, 54493);
  assert.deepEqual(Buffer.from(received.rows[0].s), Buffer.from(merged));
  assert.deepEqual(Buffer.from(received.rows[1].s), Buffer.from(left));
  const nullable = aggregateFunctionDataType('simpleLinearRegression', ['Nullable(Float64)', 'Float64']);
  assert.equal(createEmptyAggregateFunctionState(nullable).length, 1);
  assert.equal(finalizeAggregateFunctionState(nullable, createEmptyAggregateFunctionState(nullable)), null);
  const state = aggregateFunctionStateForRows(nullable, [[null, 5], [0, 3], [1, 5]]);
  assert.equal(state.length, 41);
  assert.deepEqual(finalizeAggregateFunctionState(nullable, state), [2, 3]);
});

test('regression values and states agree with ClickHouse', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const check = async (expressions, from = '') => {
      const sql = 'SELECT ' + expressions.map((expr, i) => expr + ' AS v' + i).join(',') + from;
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
    for (const x of ['toUInt32(number)', 'toInt64(number)-5', 'toFloat32(number)/3',
      "CAST(toInt64(number)-5,'Decimal(18,3)')", 'toBool(number%2)',
      'toNullable(toUInt32(number))', 'nullIf(toUInt32(number%4),toUInt32(0))']) {
      for (const count of [0, 1, 4, 31]) {
        const y = 'toFloat64(number%11)*1.125+3.25';
        await check([
          `simpleLinearRegression(${x},${y})`, `simpleLinearRegressionState(${x},${y})`,
          `simpleLinearRegressionIf(${x},${y},number%2=0)`, `simpleLinearRegressionIfState(${x},${y},number%2=0)`,
          `simpleLinearRegressionStateIf(${x},${y},number%2=0)`,
          `toTypeName(simpleLinearRegression(${x},${y}))`,
          `toTypeName(simpleLinearRegressionState(${x},${y}))`,
        ], ` FROM numbers(${count})`);
      }
    }
    await check(['simpleLinearRegressionMerge(s)', 'simpleLinearRegressionMergeState(s)'],
      ' FROM (SELECT simpleLinearRegressionState(number,number*2+3) AS s FROM numbers(10) GROUP BY number%3)');
  });
});

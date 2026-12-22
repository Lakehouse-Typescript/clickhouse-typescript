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
import { encodeRowBinary } from '../dist/protocol/row-binary.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-weighted-'));
  const store = new MergeTreeStore(root);
  await store.open();
  const engine = new ClickHouseEngine(store);
  try {
    await run(engine, root);
  } finally {
    await engine.closeReplication();
    await rm(root, { recursive: true, force: true });
  }
}

test('avgWeighted handles nullable values, zero weights, and numeric conversion', async () => {
  await withEngine(async (engine) => {
    const row = (await engine.execute(
      'SELECT avgWeighted(toFloat64(2.5),toUInt8(3)) AS integer_weight,' +
      'avgWeighted(toFloat64(2.5),toFloat64(3)) AS float_weight,' +
      'avgWeightedIf(toNullable(number),toNullable(number+1),toUInt8(number>1)) AS filtered,' +
      'avgWeightedIf(toNullable(number),toNullable(number+1),0) AS missing,' +
      'avgWeighted(number,toUInt8(0)) AS zero,' +
      'toTypeName(avgWeighted(toNullable(number),number)) AS type FROM numbers(4)',
    )).rows[0];
    assert.equal(row.integer_weight, 2);
    assert.equal(row.float_weight, 2.5);
    assert.equal(row.filtered, 18 / 7);
    assert.equal(row.missing, null);
    assert.ok(Number.isNaN(row.zero));
    assert.equal(row.type, 'Nullable(Float64)');
    assert.deepEqual((await engine.execute(
      'SELECT toTypeName(avgWeighted(NULL,1)) AS a,toTypeName(avgWeightedState(1,NULL)) AS b,' +
      'toTypeName(avgWeightedIfState(1,1,NULL)) AS c',
    )).rows, [{ a: 'Nullable(Nothing)', b: 'Nullable(Nothing)', c: 'Nullable(Nothing)' }]);
    for (const sql of [
      'SELECT avgWeighted(toDecimal32(1,2),1)',
      'SELECT avgWeighted(toBFloat16(1),1)',
      'SELECT avgWeighted(1)',
      'SELECT avgweighted(1,2)',
    ]) await assert.rejects(engine.execute(sql));
  });
});

test('weighted states retain their numeric layout and merge', () => {
  for (const [weightType, leftRows, rightRows, bytes, result] of [
    ['UInt8', [[2, 3]], [[4, 2]], '060000000000000003', 14 / 5],
    ['Int8', [[2, 3]], [[4, -2]], '06000000000000000300000000000000', -2],
    ['Float64', [[2.5, 0.5]], [[4, 1.5]], '000000000000F43F000000000000E03F', 7.25 / 2],
    ['UInt128', [[2, 3n]], [[4, 2n]], '00000000000018400000000000000840', 14 / 5],
  ]) {
    const type = aggregateFunctionDataType('avgWeighted', ['Float64', weightType]);
    const left = aggregateFunctionStateForRows(type, leftRows);
    const right = aggregateFunctionStateForRows(type, rightRows);
    assert.equal(Buffer.from(left).toString('hex').toUpperCase(), bytes);
    const merged = mergeAggregateFunctionStates(type, left, right);
    assert.equal(finalizeAggregateFunctionState(type, merged), result);
    assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, merged)), Buffer.from(merged));
    assert.throws(() => validateAggregateFunctionState(type, Buffer.from(merged).subarray(0, -1)));
  }
  const nullable = aggregateFunctionDataType('avgWeightedIf', ['Nullable(UInt8)', 'Nullable(UInt8)', 'UInt8']);
  const empty = aggregateFunctionStateForRows(nullable, [[null, 1, 1], [2, 1, 0]]);
  const zeroWeight = aggregateFunctionStateForRows(nullable, [[2, 0, 1]]);
  assert.equal(Buffer.from(empty).toString('hex'), '00');
  assert.equal(finalizeAggregateFunctionState(nullable, empty), null);
  assert.ok(Number.isNaN(finalizeAggregateFunctionState(nullable, zeroWeight)));
  assert.ok(Number.isNaN(finalizeAggregateFunctionState(nullable, mergeAggregateFunctionStates(nullable, empty, zeroWeight))));
  const unsigned = aggregateFunctionDataType('avgWeighted', ['UInt8', 'UInt8']);
  const unsignedEmpty = aggregateFunctionStateForRows(unsigned, []);
  assert.equal(Buffer.from(unsignedEmpty).toString('hex'), '000000000000000000');
  assert.ok(Number.isNaN(finalizeAggregateFunctionState(unsigned, unsignedEmpty)));
  const orNull = aggregateFunctionDataType('avgWeightedOrNull', ['UInt8', 'UInt8']);
  assert.equal(finalizeAggregateFunctionState(orNull, aggregateFunctionStateForRows(orNull, [])), null);
});

test('weighted states persist and merge after reopening', async () => {
  await withEngine(async (engine, root) => {
    await engine.execute('CREATE TABLE states (k UInt8,s AggregateFunction(avgWeighted, Float64, UInt8)) ' +
      'ENGINE = AggregatingMergeTree ORDER BY k');
    await engine.execute('INSERT INTO states SELECT 1,avgWeightedState(toFloat64(number),toUInt8(number+1)) FROM numbers(3)');
    await engine.execute('INSERT INTO states SELECT 1,avgWeightedState(toFloat64(number+3),toUInt8(number+4)) FROM numbers(3)');
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const reader = new ClickHouseEngine(reopened);
    try {
      assert.deepEqual((await reader.execute('SELECT avgWeightedMerge(s) AS value FROM states')).rows, [{ value: 70 / 21 }]);
    } finally {
      await reader.closeReplication();
    }
  });
});

test('weighted values and state bytes match ClickHouse across numeric types', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const types = ['Int8', 'Int64', 'UInt8', 'UInt64', 'Int128', 'UInt256', 'Float32', 'Float64', 'Bool'];
    const value = (type) => type === 'Bool' ? 'toBool(number%2)' :
      `to${type}(toInt64(number)-3)`;
    const weight = (type) => type === 'Bool' ? 'toBool(number%2)' :
      type.startsWith('Float') ? `to${type}(number+1)/4` : `to${type}(number+1)`;
    for (const w of types) {
      const expressions = types.flatMap((v, index) => [
        `avgWeighted(${value(v)},${weight(w)}) AS v${index}`,
        `avgWeightedState(${value(v)},${weight(w)}) AS s${index}`,
        `avgWeightedIfState(toNullable(${value(v)}),toNullable(${weight(w)}),toUInt8(number>4)) AS n${index}`,
      ]);
      const sql = 'SELECT ' + expressions.join(',') + ' FROM numbers(7)';
      const native = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--query', sql + ' FORMAT RowBinary'], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
      assert.ifError(native.error);
      assert.equal(native.status, 0, native.stderr.toString());
      const actual = await engine.execute(sql, { nativeOutput: true });
      assert.deepEqual(encodeRowBinary(actual, 'RowBinary'), native.stdout, w);
    }
  });
});

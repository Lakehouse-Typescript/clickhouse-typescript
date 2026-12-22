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
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-arg-and-'));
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

test('argAndMin and argAndMax return the argument and comparison', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT argAndMin(toString(number),number%3) AS lo,' +
      'argAndMax(toString(number),number%3) AS hi,' +
      'argAndMinIf(toNullable(toString(number)),toNullable(number),toUInt8(number>10)) AS filtered,' +
      'toTypeName(argAndMin(toNullable(toString(number)),toNullable(number))) AS type FROM numbers(10)',
    );
    assert.deepEqual(result.rows, [{ lo: ['0', 0], hi: ['2', 2], filtered: ['', 0n], type: 'Nullable(Tuple(String, UInt64))' }]);
    assert.deepEqual((await engine.execute(
      "SELECT argAndMin(toNullable('x'),toNullable(1)) AS missing," +
      "argAndMinIf(toNullable('x'),toNullable(1),0) AS default_value," +
      'argAndMin(tuple(NULL,1),2) AS nested,' +
      'toTypeName(argAndMin(tuple(NULL,1),2)) AS nested_type,' +
      'toTypeName(argAndMin(CAST(NULL AS Nullable(Nothing)),1)) AS null_type FROM numbers(0)',
    )).rows, [{ missing: null, default_value: ['', 0], nested: [[null, 0], 0], nested_type: 'Tuple(Tuple(Nullable(Nothing), UInt8), UInt8)', null_type: 'Nullable(Nothing)' }]);
    for (const name of ['ARGANDMIN', 'argandmax', 'argAndMinif']) {
      await assert.rejects(engine.execute(`SELECT ${name}(1,2)`));
    }
  });
});

test('nullable conditional states use ClickHouse bytes and defaults', () => {
  const type = aggregateFunctionDataType('argAndMinIf', ['Nullable(String)', 'Nullable(UInt8)', 'UInt8']);
  const empty = aggregateFunctionStateForRows(type, [['x', 1, 0], [null, 0, 1]]);
  const left = aggregateFunctionStateForRows(type, [['x', 1, 1]]);
  const right = aggregateFunctionStateForRows(type, [['y', 0, 1]]);
  assert.equal(Buffer.from(empty).toString('hex'), 'ffffffff00');
  assert.equal(Buffer.from(left).toString('hex'), '0200000078000101');
  assert.deepEqual(finalizeAggregateFunctionState(type, empty), ['', 0]);
  const merged = mergeAggregateFunctionStates(type, left, right);
  assert.deepEqual(finalizeAggregateFunctionState(type, merged), ['y', 0]);
  assert.deepEqual(Buffer.from(validateAggregateFunctionState(type, merged)), Buffer.from(merged));
  assert.throws(() => validateAggregateFunctionState(type, Buffer.from(merged).subarray(0, -1)));
});

test('parameterized states merge and retain their declared types', async () => {
  await withEngine(async (engine, root) => {
    assert.deepEqual((await engine.execute(
      "SELECT hex(argAndMinState(42)(1,2)) AS a," +
      "hex(argAndMinIfState(toNullable('x'),toNullable(1),0)) AS b," +
      "hex(argAndMinIfState(toNullable('x'),toNullable(1),1)) AS c," +
      'toTypeName(argAndMinState(42)(1,2)) AS type,' +
      "toTypeName(argAndMinIfState('x',1,NULL)) AS null_type",
    )).rows, [{ a: '01010102', b: 'FFFFFFFF00', c: '0200000078000101', type: 'AggregateFunction(argAndMin(42), UInt8, UInt8)', null_type: 'Nullable(Nothing)' }]);
    assert.deepEqual((await engine.execute(
      'SELECT argAndMinMerge(43)(s) AS result,toTypeName(argAndMinMergeState(s)) AS type ' +
      'FROM (SELECT argAndMinState(42)(toString(number),number) AS s FROM numbers(6) GROUP BY number%2)',
    )).rows, [{ result: ['0', 0n], type: 'AggregateFunction(argAndMin, String, UInt64)' }]);
    await engine.execute('CREATE TABLE states (k UInt8,lo AggregateFunction(argAndMin, String, UInt64),' +
      'hi AggregateFunction(argAndMax, String, UInt64)) ENGINE = AggregatingMergeTree ORDER BY k');
    for (const offset of [0, 3]) {
      await engine.execute('INSERT INTO states SELECT 1,argAndMinState(toString(number+' + offset + '),number+' + offset + '),' +
        'argAndMaxState(toString(number+' + offset + '),number+' + offset + ') FROM numbers(3)');
    }
    await engine.execute('OPTIMIZE TABLE states FINAL');
    const reopened = new MergeTreeStore(root);
    await reopened.open();
    const reader = new ClickHouseEngine(reopened);
    try {
      assert.deepEqual((await reader.execute('SELECT argAndMinMerge(lo) AS lo,argAndMaxMerge(hi) AS hi FROM states')).rows,
        [{ lo: ['0', 0n], hi: ['5', 5n] }]);
    } finally {
      await reader.closeReplication();
    }
  });
});

test('aggregate values and states match ClickHouse binary output', { skip: !reference }, async () => {
  await withEngine(async (engine) => {
    const queries = [
      'SELECT argAndMin(toString(number),number%3) AS a,argAndMax(toString(number),number%3) AS b,' +
        'argAndMinIf(toNullable(toString(number)),toNullable(number),toUInt8(number>9)) AS c FROM numbers(5)',
      'SELECT argAndMinState(toNullable(toString(number)),toNullable(number)) AS a,' +
        'argAndMaxIfState(toNullable(toString(number)),toNullable(number),toUInt8(number>9)) AS b FROM numbers(5)',
      'SELECT finalizeAggregation(argAndMinIfState(toNullable(\'x\'),toNullable(1),0)) AS a,' +
        'argAndMaxIfMerge(s) AS b FROM (SELECT argAndMaxIfState(toNullable(toString(number)),toNullable(number),' +
        'toUInt8(number>2)) AS s FROM numbers(6) GROUP BY number%2)',
    ];
    for (const sql of queries) {
      const native = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
        '--query', sql + ' FORMAT RowBinary'], { timeout: 30_000 });
      assert.ifError(native.error);
      assert.equal(native.status, 0, native.stderr.toString());
      const result = await engine.execute(sql, { nativeOutput: true });
      assert.deepEqual(encodeRowBinary(result, 'RowBinary'), native.stdout, sql);
    }
  });
});

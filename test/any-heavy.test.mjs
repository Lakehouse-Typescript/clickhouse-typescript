import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, createEmptyAggregateFunctionState,
  finalizeAggregateFunctionState, mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';
import { decodeNativeBlocks, encodeNativeBlock } from '../dist/protocol/native.js';
import { decodeRowBinary, encodeRowBinary } from '../dist/protocol/row-binary.js';
import { aggregateFunctionStateBinaryLength } from '../dist/storage/aggregate-state.js';

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
const hex = (bytes) => Buffer.from(bytes).toString('hex').toUpperCase();

async function withEngine(run) {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-any-heavy-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    await run(new ClickHouseEngine(store));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function reference(sql, format) {
  const result = spawnSync(binary, ['local', '--max_threads', '1', '--query', sql + ' FORMAT ' + format], {
    timeout: 60_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

test('anyHeavy preserves candidates and counters across merges', () => {
  const type = aggregateFunctionDataType('anyHeavy', ['UInt8']);
  const state = (...values) => aggregateFunctionStateForRows(type, values.map((value) => [value]));
  assert.equal(hex(createEmptyAggregateFunctionState(type)), '000000000000000000');
  assert.equal(hex(state(1, 2)), '01010000000000000000');
  assert.equal(hex(state(1, 2, 2)), '01020100000000000000');
  const zero = state(1, 2);
  assert.equal(hex(mergeAggregateFunctionStates(type, zero, state(1))), hex(state(1, 2, 1)));
  assert.equal(hex(mergeAggregateFunctionStates(type, zero, state(2, 2, 2))), hex(state(2, 2, 2)));
  assert.equal(hex(mergeAggregateFunctionStates(type, createEmptyAggregateFunctionState(type), zero)), hex(zero));
  assert.equal(finalizeAggregateFunctionState(type, state(1, 2, 2)), 2);
  assert.equal(aggregateFunctionStateBinaryLength(type, Buffer.concat([zero, Buffer.from([99])])), zero.length);
  assert.throws(() => finalizeAggregateFunctionState(type, zero.subarray(0, -1)));
  assert.throws(() => finalizeAggregateFunctionState(type, Buffer.from([2, ...Buffer.alloc(8)])));
});

test('anyHeavy handles nullable, binary, and compound values', () => {
  const nullable = aggregateFunctionDataType('anyHeavy', ['Nullable(UInt64)']);
  const state = aggregateFunctionStateForRows(nullable, [[null], [4n], [null], [4n]]);
  assert.equal(finalizeAggregateFunctionState(nullable, state), 4n);
  assert.equal(finalizeAggregateFunctionState(nullable, createEmptyAggregateFunctionState(nullable)), null);
  const string = aggregateFunctionDataType('anyHeavy', ['String']);
  const bytes = Buffer.from([0, 255, 128]);
  const stringState = aggregateFunctionStateForRows(string, [[bytes], [bytes]]);
  assert.equal(hex(stringState), '0400000000FF80000200000000000000');
  assert.deepEqual(finalizeAggregateFunctionState(string, stringState), bytes);
  const array = aggregateFunctionDataType('anyHeavy', ['Array(UInt8)']);
  const arrayState = aggregateFunctionStateForRows(array, [[[1, 2]], [[3]], [[3]], [[3]]]);
  assert.deepEqual(finalizeAggregateFunctionState(array, arrayState), [3]);
  assert.equal(hex(arrayState), '0101030200000000000000');
});

test('anyHeavy SQL, conditions, and state combinators', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(
      'SELECT toString(anyHeavy(number % 3)) AS a,' +
      'toString(anyHeavyIf(number, number % 2 = 0)) AS b,' +
      'toTypeName(anyHeavy(number)) AS t,' +
      'hex(anyHeavyIfState(number, number % 2 = 0)) AS h FROM numbers(5)',
    );
    assert.deepEqual(result.rows, [{ a: '1', b: '4', t: 'UInt64', h: '0104000000000000000100000000000000' }]);
    const merged = await engine.execute(
      'SELECT toString(anyHeavyMerge(s)) AS v FROM (' +
      'SELECT anyHeavyState(number % 3) AS s FROM numbers(10) GROUP BY number % 2)',
    );
    assert.equal(typeof merged.rows[0].v, 'string');
    assert.deepEqual((await engine.execute(
      "SELECT anyHeavy(CAST(NULL AS Nullable(UInt64))) AS n, " +
      "anyHeavyIf(toUInt8(7), 0) AS d, hex(anyHeavyState('abc')) AS h",
    )).rows, [{ n: null, d: 0, h: '04000000616263000100000000000000' }]);
    await assert.rejects(engine.execute('SELECT anyHeavy(1, 2)'));
    assert.deepEqual((await engine.execute(
      "SELECT name FROM system.functions WHERE name = 'anyHeavy'",
    )).rows, [{ name: 'anyHeavy' }]);
  });
});

const wireSql = 'SELECT number % 3 AS g,anyHeavyState(number % 5) AS a,' +
  'anyHeavyState(toString(number % 5)) AS b,anyHeavyState([number % 5,number % 2]) AS c,' +
  'anyHeavyState(tuple(toString(number % 2),toUInt16(number % 4))) AS d,' +
  'anyHeavyIfState(CAST(number % 3 AS Nullable(UInt64)),number % 2 = 0) AS e ' +
  'FROM numbers(15) GROUP BY g ORDER BY g';

test('anyHeavy states round-trip across Native and RowBinary', async () => {
  await withEngine(async (engine) => {
    const result = await engine.execute(wireSql, { nativeOutput: true });
    assert.deepEqual((await decodeNativeBlocks(encodeNativeBlock(result), 0))[0].rows, result.rows);
    assert.deepEqual(decodeRowBinary(encodeRowBinary(result, 'RowBinary'), 'RowBinary', result), result.rows);
  });
});

test('anyHeavy state bytes and merges match ClickHouse', { skip: !binary }, async () => {
  await withEngine(async (engine) => {
    const expressions = [
      'toUInt8(9)', 'toInt64(-9)', 'toUInt128(19)', 'toFloat32(1.25)', 'toBFloat16(1.1)',
      'toDecimal32(1.23,2)', "toDate('2020-01-02')", "'abc'", "unhex('00ff80')",
      "toFixedString('abc',4)", "toUUID('00000000-0000-0000-0000-000000000001')",
      "toIPv4('127.0.0.1')", "toIPv6('::1')", '[1,2]', '[[1,2],[3]]',
      "tuple('a',toUInt16(2))", "map('a',1,'b',2)", 'CAST(NULL AS Nullable(UInt64))',
    ];
    const sql = 'SELECT ' + expressions.map((value, index) =>
      'hex(anyHeavyState(' + value + ')) AS h' + index).join(',');
    assert.deepEqual((await engine.execute(sql)).rows[0], JSON.parse(reference(sql, 'JSONEachRow').toString()));
    const nanSql = "SELECT hex(anyHeavyState(toFloat64('nan'))) AS scalar," +
      "hex(anyHeavyState([toFloat64('nan')])) AS array," +
      "hex(anyHeavyState(CAST(toFloat64('nan') AS Dynamic))) AS dynamic FROM numbers(2)";
    assert.deepEqual((await engine.execute(nanSql)).rows[0], JSON.parse(reference(nanSql, 'JSONEachRow').toString()));
    for (const query of [
      wireSql,
      'SELECT hex(anyHeavyMergeState(s)) AS h FROM (' +
        'SELECT anyHeavyState(number % 3) AS s FROM numbers(10) GROUP BY intDiv(number,3) ORDER BY intDiv(number,3))',
      'SELECT hex(anyHeavyIfMergeState(s)) AS h FROM (' +
        'SELECT anyHeavyIfState(number % 3,number % 2 = 0) AS s FROM numbers(10) GROUP BY intDiv(number,3) ORDER BY intDiv(number,3))',
    ]) {
      const result = await engine.execute(query, { nativeOutput: true });
      assert.deepEqual(encodeNativeBlock(result), reference(query, 'Native'));
      assert.deepEqual(encodeRowBinary(result, 'RowBinary'), reference(query, 'RowBinary'));
      assert.deepEqual((await decodeNativeBlocks(reference(query, 'Native'), 0))[0].rows, result.rows);
      assert.deepEqual(decodeRowBinary(reference(query, 'RowBinary'), 'RowBinary', result), result.rows);
    }
  });
});

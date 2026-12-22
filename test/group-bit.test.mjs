import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore,
} from '../dist/index.js';

test('bitwise aggregate states retain width, identity and nullability', () => {
  for (const [name, expected, empty] of [
    ['groupBitAnd', 2, 255], ['groupBitOr', 7, 0], ['groupBitXor', 5, 0],
  ]) {
    const type = aggregateFunctionDataType(name, ['UInt8']);
    const state = aggregateFunctionStateForRows(type, [[3], [6]]);
    assert.equal(finalizeAggregateFunctionState(type, state), expected);
    assert.equal(finalizeAggregateFunctionState(type, aggregateFunctionStateForRows(type, [])), empty);
    const merged = mergeAggregateFunctionStates(type, aggregateFunctionStateForRows(type, [[3]]),
      aggregateFunctionStateForRows(type, [[6]]));
    assert.deepEqual(merged, state);
    const nullable = aggregateFunctionDataType(name, ['Nullable(UInt8)']);
    const missing = aggregateFunctionStateForRows(nullable, [[null]]);
    assert.equal(Buffer.from(missing).toString('hex'), '00');
    assert.equal(finalizeAggregateFunctionState(nullable, missing), null);
    const signed = aggregateFunctionDataType(name, ['Int128']);
    const wide = aggregateFunctionStateForRows(signed, [[-1n], [1n << 100n]]);
    assert.equal(Buffer.from(wide).length, 16);
    assert.equal(finalizeAggregateFunctionState(signed, wide),
      name === 'groupBitAnd' ? 1n << 100n : name === 'groupBitOr' ? -1n : -(1n << 100n) - 1n);
  }
  assert.throws(() => aggregateFunctionDataType('groupBitAnd', ['Float64']));
});

test('bitwise aggregates support SQL aliases, conditions and simple states', async () => {
  const root = await mkdtemp(join(tmpdir(), 'group-bit-sql-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute('SELECT groupBitAnd(toUInt8(number)) AS a, bit_or(toUInt8(number)) AS b, ' +
      'bitwise_xor_aggIf(toNullable(toUInt8(number)),number%2=0) AS c, ' +
      'toTypeName(groupBitAndSimpleState(toBool(number))) AS t FROM numbers(4)');
    assert.deepEqual(result.rows[0], { a: 0, b: 3, c: 2, t: 'SimpleAggregateFunction(groupBitAnd, UInt8)' });
    const merged = await engine.execute('SELECT groupBitXorMerge(s) AS a FROM ' +
      '(SELECT groupBitXorState(toUInt8(number)) AS s FROM numbers(6) GROUP BY number%2)');
    assert.equal(merged.rows[0].a, 1);
    await engine.execute('CREATE TABLE bits (id UInt8, v SimpleAggregateFunction(groupBitOr, UInt8)) ' +
      'ENGINE = AggregatingMergeTree ORDER BY id');
    await engine.execute('INSERT INTO bits VALUES (1,3),(1,6)');
    await engine.execute('OPTIMIZE TABLE bits FINAL');
    assert.equal((await engine.execute('SELECT v FROM bits')).rows[0].v, 7);
    assert.equal((await engine.execute('SELECT groupBitOr(v) AS v FROM bits')).rows[0].v, 7);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
test('bitwise state bytes match ClickHouse', { skip: !binary }, () => {
  const reference = spawnSync(binary, ['local', '--query',
    'SELECT groupBitAndState(toInt128(number-2)),groupBitOrState(toUInt16(number)), ' +
    'groupBitXorState(toNullable(toUInt8(number))) FROM numbers(4) FORMAT RowBinary'], { timeout: 60000 });
  assert.equal(reference.status, 0, reference.stderr.toString());
  const cases = [
    ['groupBitAnd', 'Int128', [[-2n], [-1n], [0n], [1n]]],
    ['groupBitOr', 'UInt16', [[0], [1], [2], [3]]],
    ['groupBitXor', 'Nullable(UInt8)', [[0], [1], [2], [3]]],
  ];
  const actual = Buffer.concat(cases.map(([name, type, rows]) =>
    Buffer.from(aggregateFunctionStateForRows(aggregateFunctionDataType(name, [type]), rows))));
  assert.deepEqual(actual, reference.stdout);
});
